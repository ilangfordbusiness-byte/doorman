// Stripe webhook. checkout.session.completed (when paid) and
// checkout.session.async_payment_succeeded: the order becomes paid and its
// tickets are issued in one transaction (fulfil_ticket_order), then the QR
// email goes out. checkout.session.expired and async_payment_failed: the
// pending order is cancelled and its seats freed.
// verify_jwt=false — authentication is the Stripe signature.
import { json, serviceClient } from '../_shared/db.ts';
import { sendTicketConfirmationEmail, ticketTypeLabel } from '../_shared/tickets.ts';
import { sendMetaPurchase } from '../_shared/meta.ts';

async function verifyStripeSignature(rawBody: string, sigHeader: string, secret: string) {
  const parts = (sigHeader || '').split(',').map((p) => p.trim());
  let t: string | null = null;
  const sigs: string[] = [];
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx);
    const v = part.slice(idx + 1);
    if (k === 't') t = v;
    else if (k === 'v1') sigs.push(v);
  }
  if (!t || sigs.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(`${t}.${rawBody}`),
  );
  const expected = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  return sigs.includes(expected);
}

// How long seats stay held for a checkout paid by a delayed method.
const ASYNC_HOLD_MS = 14 * 24 * 60 * 60 * 1000;

// Paid, or nothing to pay (a checkout whose total is zero).
// deno-lint-ignore no-explicit-any
export function sessionIsPaid(session: any): boolean {
  return session?.payment_status === 'paid' || session?.payment_status === 'no_payment_required';
}

// The ticket email (every QR in one email) and the organiser's Meta purchase.
// deno-lint-ignore no-explicit-any
async function sendAfterPayment(svc: any, orderId: string, entryIds: string[]): Promise<void> {
  const [{ data: order }, { data: entries }] = await Promise.all([
    svc.from('ticket_orders').select('*').eq('id', orderId).single(),
    svc.from('guestlist_entries').select('*').in('id', entryIds),
  ]);
  if (!order) return;
  const [{ data: tier }, { data: event }] = await Promise.all([
    order.tier_id
      ? svc.from('ticket_tiers').select('name, description').eq('id', order.tier_id).single()
      : Promise.resolve({ data: null }),
    svc.from('events').select('*').eq('id', order.event_id).single(),
  ]);
  if (!event) return;
  // Keep the email's order: 1 of 3, 2 of 3, 3 of 3.
  const ordered = entryIds.map((id) => (entries ?? []).find((e: { id: string }) => e.id === id)).filter(Boolean);
  try {
    if (ordered.length) await sendTicketConfirmationEmail(svc, ordered, event, ticketTypeLabel(tier));
  } catch (e) {
    console.log('ticketWebhook email send error', e instanceof Error ? e.message : String(e));
  }
  // Organiser ad attribution: server-side Purchase to the business's Meta
  // pixel (Conversions API), if it has one configured. Never throws.
  await sendMetaPurchase(svc, order, event);
}

Deno.serve(async (req) => {
  try {
    const rawBody = await req.text();
    const sigHeader = req.headers.get('stripe-signature') || '';
    // Accept live + test secrets so one endpoint serves both Stripe modes.
    const secrets = [
      Deno.env.get('STRIPE_TEST_WEBHOOK_SECRET'),
      Deno.env.get('STRIPE_WEBHOOK_SECRET'),
    ].filter(Boolean) as string[];
    if (!secrets.length) {
      console.log('ticketWebhook: no webhook secret configured');
      return json({ error: 'Webhook secret not configured' }, 500);
    }
    let ok = false;
    for (const s of secrets) {
      if (await verifyStripeSignature(rawBody, sigHeader, s)) { ok = true; break; }
    }
    if (!ok) return json({ error: 'Invalid signature' }, 400);

    const stripeEvent = JSON.parse(rawBody);
    const session = stripeEvent.data?.object ?? {};
    const orderId = session.metadata?.order_id;
    if (!orderId) return json({ received: true });

    const svc = serviceClient();

    // The buyer never paid: free the seats the checkout was holding. A
    // delayed payment method (a bank debit) that failed ends the same way.
    if (stripeEvent.type === 'checkout.session.expired'
      || stripeEvent.type === 'checkout.session.async_payment_failed') {
      const { error } = await svc.rpc('cancel_pending_ticket_order', { p_order: orderId });
      if (error) console.log('cancel_pending_ticket_order error', error.message);
      return json({ received: true });
    }
    if (stripeEvent.type !== 'checkout.session.completed'
      && stripeEvent.type !== 'checkout.session.async_payment_succeeded') {
      return json({ received: true });
    }
    // A completed checkout with a delayed payment method is not paid yet: its
    // tickets come with checkout.session.async_payment_succeeded.
    if (!sessionIsPaid(session)) {
      // The buyer has committed (a bank debit takes days): keep their seats
      // until the payment succeeds or fails, instead of letting the unpaid-hold
      // sweep give them away after 30 minutes. 14 days covers the slowest
      // methods; async_payment_failed frees them sooner.
      const until = new Date(Date.now() + ASYNC_HOLD_MS).toISOString();
      const { error } = await svc.from('ticket_orders')
        .update({ expires_at: until }).eq('id', orderId).eq('status', 'pending');
      if (error) throw new Error(`keep hold: ${error.message}`);
      console.log(`ticketWebhook: order ${orderId} completed but not paid yet (${session.payment_status}); seats held until ${until}`);
      return json({ received: true });
    }

    // The order becomes paid, its tickets are issued and every counter is
    // updated in one transaction (fulfil_ticket_order). A failure leaves no
    // trace, so Stripe's retry starts clean; a duplicate delivery waits on the
    // row lock and then finds the order paid.
    const { data: result, error: fulfilErr } = await svc.rpc('fulfil_ticket_order', {
      p_order: orderId,
      p_payment_intent: typeof session.payment_intent === 'string' ? session.payment_intent : '',
    });
    if (fulfilErr) throw new Error(`fulfil_ticket_order: ${fulfilErr.message}`);
    if (!result?.new) {
      if (result?.state === 'missing') console.log(`ticketWebhook ERROR: paid session for unknown order ${orderId}`);
      else if (result?.state !== 'already') console.log(`ticketWebhook ERROR: paid session for ${result?.state} order ${orderId}`);
      return json({ received: true });
    }
    if (result.state === 'late') {
      console.log(`ticketWebhook WARNING: order ${orderId} was paid after it was cancelled; tickets issued`);
    }
    if (Number(result.oversold) > 0) {
      console.log(`ticketWebhook ERROR: order ${orderId} paid late into a full tier: ${result.oversold} ticket(s) over capacity`);
    }

    // The ticket email and the Meta purchase run after Stripe has its answer:
    // the tickets exist already, and a slow mail service must not hold the
    // webhook until Stripe gives up and retries.
    const after = sendAfterPayment(svc, orderId, result.entry_ids ?? [])
      .catch((e) => console.log('ticketWebhook after-payment error', e instanceof Error ? e.message : String(e)));
    // deno-lint-ignore no-explicit-any
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(after);
    else await after;

    return json({ received: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log('ticketWebhook error', msg);
    return json({ error: msg }, 500);
  }
});
