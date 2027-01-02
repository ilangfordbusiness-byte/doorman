// Admin-only event & content oversight: unpublish / cancel / delete any event,
// remove an event chat message, set the platform fee (the default for every
// event, or one event's own fee), and fetch Stripe's fee on paid orders so the
// admin page can show what we keep. Gated by requireAdmin(); every mutation of
// an event, message or fee is written to admin_audit_log.
//
// This function is the ONLY writer of the fee columns: clients have no grant
// on them (see the per_event_fees migration), so a host cannot set a fee.
import { requireAdmin, auditAdmin, json, preflight, serviceClient } from '../_shared/db.ts';
import {
  FEE_PERCENT_MAX, feeFixedMaxMinor, loadEventFee, loadFeeDefaults,
} from '../_shared/fees.ts';
import { minTierPriceMinor } from '../_shared/tickets.ts';

const FEE_CURRENCIES = ['gbp', 'eur', 'usd', 'aed'];
const STRIPE_VERSION = '2025-10-29.clover';
// Orders looked up per call, and at the same time. The admin page calls again
// while `remaining` is above 0.
const STRIPE_SYNC_BATCH = 40;
const STRIPE_SYNC_PARALLEL = 5;

type StripeFee =
  | { fee_minor: number; balance_fee_minor: number; balance_currency: string; estimated: false }
  | { fee_minor: null; balance_fee_minor: null; balance_currency: null; estimated: true };

// Stripe's fee on one order's charge, in the order's currency, from the
// charge's balance transaction. Destination charges put this fee on the
// platform balance. `estimated: true` = this Stripe account has no such
// payment (the admin figures then use 1.5% + 20p, see the
// admin_stripe_fee_estimate migration). null = not known yet (a bank debit
// whose balance transaction is still pending) or Stripe did not answer.
async function stripeFeeForPaymentIntent(
  key: string, paymentIntentId: string, orderCurrency: string,
): Promise<StripeFee | null> {
  const url = `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`
    + '?expand[]=latest_charge.balance_transaction';
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': STRIPE_VERSION },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) {
    const body = await res.json().catch(() => null);
    if (body?.error?.code === 'resource_missing') {
      return { fee_minor: null, balance_fee_minor: null, balance_currency: null, estimated: true };
    }
    return null;
  }
  if (!res.ok) return null;
  const pi = await res.json();
  const bt = pi?.latest_charge?.balance_transaction;
  if (!bt || typeof bt !== 'object' || !Number.isInteger(bt.fee)) return null;
  const balanceCurrency = String(bt.currency || '').toLowerCase();
  let fee = bt.fee as number;
  // Settled in another currency (e.g. a EUR sale on the GBP balance): Stripe's
  // exchange_rate turns charge-currency amounts into balance amounts, so the
  // fee in the charge currency is fee / exchange_rate.
  if (balanceCurrency !== orderCurrency.toLowerCase()) {
    const rate = Number(bt.exchange_rate);
    if (!(rate > 0)) return null;
    fee = Math.round(bt.fee / rate);
  }
  return { fee_minor: fee, balance_fee_minor: bt.fee, balance_currency: balanceCurrency, estimated: false };
}

// A percent typed by the admin: a number from 0 to 20 with at most 2 decimals
// (2.4 means 2.4%). Returns the number, or an error message.
function parsePercent(raw: unknown): { value?: number; error?: string } {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return { error: 'The percent must be a number' };
  if (raw < 0 || raw > FEE_PERCENT_MAX) return { error: `The percent must be between 0 and ${FEE_PERCENT_MAX}` };
  if (Math.abs(raw * 100 - Math.round(raw * 100)) > 1e-9) return { error: 'The percent can have at most 2 decimals' };
  return { value: Math.round(raw * 100) / 100 };
}

// A fixed part in minor units: a whole number from 0 to the currency's limit.
function parseFixedMinor(raw: unknown, currency: string): { value?: number; error?: string } {
  const max = feeFixedMaxMinor(currency);
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    return { error: 'The fixed part must be a whole number of minor units' };
  }
  if (raw < 0 || raw > max) {
    return { error: `The fixed part for ${currency.toUpperCase()} must be between 0 and ${max} minor units` };
  }
  return { value: raw };
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    const admin = await requireAdmin(req, svc);
    if (!admin) return json({ error: 'Forbidden' }, 403);

    const body = await req.json();
    const { action } = body;

    if (action === 'delete_message') {
      const { message_id } = body;
      if (!message_id) return json({ error: 'Missing message_id' }, 400);
      const { error } = await svc.from('event_messages').delete().eq('id', message_id);
      if (error) return json({ error: error.message }, 400);
      await auditAdmin(svc, admin, 'delete_message', 'event_message', message_id, {});
      return json({ ok: true });
    }

    // The default fee, for every event without its own. All five values are
    // required so a request can never change part of it by accident.
    if (action === 'set_default_fee') {
      const percent = parsePercent(body.fee_percent);
      if (percent.error) return json({ error: percent.error }, 400);
      const fixedIn = body.fee_fixed_minor && typeof body.fee_fixed_minor === 'object' ? body.fee_fixed_minor : {};
      const patch: Record<string, unknown> = { fee_percent: percent.value };
      for (const cur of FEE_CURRENCIES) {
        const fixed = parseFixedMinor(fixedIn[cur], cur);
        if (fixed.error) return json({ error: fixed.error }, 400);
        patch[`fee_fixed_${cur}_minor`] = fixed.value;
      }
      const before = await loadFeeDefaults(svc);
      const now = new Date().toISOString();
      const { data: rows, error } = await svc.from('app_config')
        .update({ ...patch, fee_updated_by: admin.id, fee_updated_at: now, updated_at: now })
        .eq('id', true).select('id');
      if (error) return json({ error: error.message }, 400);
      if (!rows?.length) return json({ error: 'The settings row is missing' }, 500);
      const after = await loadFeeDefaults(svc);
      await auditAdmin(svc, admin, 'set_default_fee', 'app_config', 'fee', { before, after });
      return json({ ok: true, defaults: after });
    }

    // Every event that has its own fee, with tickets sold, so all special
    // deals are visible in one place. Read-only.
    if (action === 'list_custom_fees') {
      const { data: events, error } = await svc.from('events')
        .select('id, title, date, status, currency, fee_mode, fee_percent, fee_fixed_minor, fee_updated_at, ticket_tiers(sold)')
        .or('fee_percent.not.is.null,fee_fixed_minor.not.is.null')
        .order('fee_updated_at', { ascending: false, nullsFirst: false })
        .limit(500);
      if (error) return json({ error: error.message }, 400);
      // deno-lint-ignore no-explicit-any
      return json({ events: (events ?? []).map(({ ticket_tiers, ...e }: any) => ({
        ...e,
        // deno-lint-ignore no-explicit-any
        tickets_sold: (ticket_tiers ?? []).reduce((n: number, t: any) => n + Number(t.sold || 0), 0),
      })) });
    }

    // Fetch Stripe's fee for paid orders that do not have it yet, newest first,
    // a batch per call. `before` (the previous call's next_before) walks to
    // older orders, so orders Stripe cannot answer for yet never block the
    // rest. Stores into ticket_order_stripe_fees, which only the service role
    // can read; nothing else changes, so no audit row.
    if (action === 'sync_stripe_fees') {
      const key = Deno.env.get('STRIPE_TEST_SECRET_KEY') || Deno.env.get('STRIPE_SECRET_KEY');
      if (!key) return json({ error: 'Stripe is not configured' }, 500);
      // Paid orders with a charge and no row in ticket_order_stripe_fees yet
      // (an anti-join through the foreign key).
      const before = typeof body.before === 'string' && !Number.isNaN(Date.parse(body.before)) ? body.before : null;
      let query = svc.from('ticket_orders')
        .select('id, currency, created_at, stripe_payment_intent_id, ticket_order_stripe_fees!left(order_id)')
        .eq('status', 'paid').gt('paid_minor', 0)
        .not('stripe_payment_intent_id', 'is', null).neq('stripe_payment_intent_id', '')
        .is('ticket_order_stripe_fees', null);
      if (before) query = query.lt('created_at', before);
      const { data: todo, error: todoErr } = await query
        .order('created_at', { ascending: false }).limit(STRIPE_SYNC_BATCH);
      if (todoErr) return json({ error: todoErr.message }, 400);
      const batch = todo ?? [];
      let updated = 0;
      let unknown = 0;
      for (let i = 0; i < batch.length; i += STRIPE_SYNC_PARALLEL) {
        const rows = await Promise.all(batch.slice(i, i + STRIPE_SYNC_PARALLEL).map(async (
          o: { id: string; currency: string; created_at: string; stripe_payment_intent_id: string },
        ) => {
          try {
            const fee = await stripeFeeForPaymentIntent(key, o.stripe_payment_intent_id, o.currency || 'gbp');
            return fee ? { order_id: o.id, ...fee, fetched_at: new Date().toISOString() } : null;
          } catch {
            return null;
          }
        }));
        const found = rows.filter((r): r is NonNullable<typeof r> => r !== null);
        unknown += rows.length - found.length;
        if (found.length) {
          const { error } = await svc.from('ticket_order_stripe_fees').upsert(found, { onConflict: 'order_id' });
          if (error) return json({ error: error.message }, 400);
          updated += found.length;
        }
      }
      // next_before: call again with it for older orders; null = no more.
      const last = batch[batch.length - 1] as { created_at?: string } | undefined;
      return json({
        ok: true, updated, unknown,
        next_before: batch.length === STRIPE_SYNC_BATCH && last?.created_at ? last.created_at : null,
      });
    }

    const { event_id } = body;
    if (!event_id) return json({ error: 'Missing event_id' }, 400);

    // One event's own fee. Both keys are required: a number sets that part,
    // null puts that part back on the default. Both null = reset to default.
    if (action === 'set_fee') {
      if (!('fee_percent' in body) || !('fee_fixed_minor' in body)) {
        return json({ error: 'Send both fee_percent and fee_fixed_minor (null = use the default)' }, 400);
      }
      const { data: evt, error: evtErr } = await svc.from('events')
        .select('id, currency, fee_mode, fee_percent, fee_fixed_minor').eq('id', event_id).maybeSingle();
      if (evtErr) return json({ error: evtErr.message }, 400);
      if (!evt) return json({ error: 'Event not found' }, 404);
      const currency = String(evt.currency || 'gbp').toLowerCase();
      let feePercent: number | null = null;
      let feeFixedMinor: number | null = null;
      if (body.fee_percent !== null) {
        const percent = parsePercent(body.fee_percent);
        if (percent.error) return json({ error: percent.error }, 400);
        feePercent = percent.value!;
      }
      if (body.fee_fixed_minor !== null) {
        const fixed = parseFixedMinor(body.fee_fixed_minor, currency);
        if (fixed.error) return json({ error: fixed.error }, 400);
        feeFixedMinor = fixed.value!;
      }
      const { data: rows, error } = await svc.from('events').update({
        fee_percent: feePercent,
        fee_fixed_minor: feeFixedMinor,
        fee_updated_by: admin.id,
        fee_updated_at: new Date().toISOString(),
      }).eq('id', event_id).select('id, currency, fee_percent, fee_fixed_minor');
      if (error) return json({ error: error.message }, 400);
      if (!rows?.length) return json({ error: 'Event not found' }, 404);
      const effective = await loadEventFee(svc, rows[0]);
      // A higher fee raises the lowest price a ticket can be sold at. Tell the
      // admin which open tiers checkout will now refuse.
      const minPriceMinor = minTierPriceMinor(evt.fee_mode, currency, effective);
      const { data: tiers } = await svc.from('ticket_tiers')
        .select('name, price_minor').eq('event_id', event_id).eq('sales_status', 'open')
        .lt('price_minor', minPriceMinor);
      await auditAdmin(svc, admin, 'set_fee', 'event', event_id, {
        before: { fee_percent: evt.fee_percent, fee_fixed_minor: evt.fee_fixed_minor },
        after: { fee_percent: feePercent, fee_fixed_minor: feeFixedMinor },
      });
      return json({
        ok: true,
        event: rows[0],
        effective,
        min_price_minor: minPriceMinor,
        tiers_below_minimum: (tiers ?? []).map((t: { name: string }) => t.name),
      });
    }

    if (action === 'unpublish' || action === 'cancel') {
      const status = action === 'unpublish' ? 'draft' : 'cancelled';
      const { error } = await svc.from('events').update({ status }).eq('id', event_id);
      if (error) return json({ error: error.message }, 400);
      await auditAdmin(svc, admin, action, 'event', event_id, { status });
      return json({ ok: true });
    }

    if (action === 'delete') {
      const { error } = await svc.from('events').delete().eq('id', event_id);
      if (error) return json({ error: error.message }, 400);
      await auditAdmin(svc, admin, 'delete', 'event', event_id, {});
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
