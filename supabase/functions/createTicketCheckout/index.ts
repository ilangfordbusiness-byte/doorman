// Creates a Stripe Checkout session for a ticket purchase. Port of the original app
// createTicketCheckout function; amounts are minor units natively now.
import { getCaller, json, preflight, serviceClient } from '../_shared/db.ts';
import {
  capDiscountsMinor, clampCommissionMinor, computeFeeMinor, computePromoterDiscountMinor,
  formatMoney, minTierPriceMinor, promoterDiscountAvailable,
} from '../_shared/tickets.ts';
import { loadEventFee } from '../_shared/fees.ts';
import { PAYOUT_SETUP_ERROR, resolvePayoutAccount } from '../_shared/connect.ts';
import { metaConfigForEvent } from '../_shared/meta.ts';
import { allowedOrigins, safeRedirect, withParam } from '../_shared/origins.ts';

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    const user = await getCaller(req, svc);
    if (!user) return json({ error: 'Unauthorized' }, 401);

    const {
      tier_id, promo_code, promoter_code, quantity = 1, success_url, cancel_url,
      tracking = null, door_token = null,
    } = await req.json();
    if (!tier_id) return json({ error: 'A ticket tier is required' }, 400);
    const qty = Math.max(1, Math.round(Number(quantity) || 1));

    const { data: tier } = await svc.from('ticket_tiers').select('*').eq('id', tier_id).single();
    if (!tier) return json({ error: 'Ticket tier not found' }, 404);
    // 'waiting': opens when another tier sells out (release rules).
    if (tier.sales_status === 'waiting') return json({ error: 'This tier is not on sale yet' }, 400);
    if (tier.sales_status !== 'open') return json({ error: 'This tier is sold out' }, 400);
    // Sales end time: reserve_tier_seats enforces the same rule in the database.
    if (tier.sales_end_at && new Date(tier.sales_end_at).getTime() <= Date.now()) {
      return json({ error: 'Sales for this tier have ended' }, 400);
    }
    // Scheduled release: not buyable until release_at. reserve_tier_seats
    // enforces the same rule in the database; this is the friendly message.
    if (tier.release_at && new Date(tier.release_at).getTime() > Date.now()) {
      return json({ error: 'This tier is not on sale yet' }, 400);
    }

    const { data: event } = await svc.from('events').select('*').eq('id', tier.event_id).single();
    if (!event) return json({ error: 'Event not found' }, 404);

    // Door tiers are hidden from the public picker and sold only through the
    // scanner's door QR, which carries the event's secret door_sale_token. A
    // door tier can't be bought by guessing its id or appending ?door=anything:
    // the token must match, or the sale is refused here (service role, so this
    // is the real gate even though RLS already hides the tier from clients).
    if (tier.door_only && door_token !== event.door_sale_token) {
      return json({ error: 'This ticket is only available at the door' }, 403);
    }

    const currency = String(event.currency || 'gbp').toLowerCase();

    // Paid tickets require a payout-ready host: the host's share is routed to
    // their connected account inside the payment itself (destination charge),
    // so host money never accumulates on the platform balance.
    const payout = await resolvePayoutAccount(svc, event);
    if (!payout.active) return json({ error: PAYOUT_SETUP_ERROR }, 400);

    const unitMinor = Number(tier.price_minor);

    // The platform fee for this event: its own override where an admin set
    // one, else the default from app_config. Read once, here, and used for
    // every amount below. The order stores the result (platform_fee_minor) and
    // nothing recomputes it later, so a fee change never alters an old order.
    const fee = await loadEventFee(svc, event);

    // Tier creation refuses these prices, but older tiers exist and a host can
    // change the event's fee mode or currency after creating a tier. Stop here,
    // before any seat is held or order written, with a message the buyer can use.
    const minPriceMinor = minTierPriceMinor(event.fee_mode, currency, fee);
    if (unitMinor < minPriceMinor) {
      return json({
        error: `This ticket can't be sold online at ${formatMoney(unitMinor, currency)} because the minimum price is ${formatMoney(minPriceMinor, currency)}. Please let the host know.`,
      }, 400);
    }

    // Promoter attribution (last-touch, persisted client-side per event).
    let promoter = null;
    if (promoter_code) {
      const { data } = await svc.from('promoters').select('*')
        .eq('event_id', tier.event_id)
        .eq('tracking_code', String(promoter_code).trim())
        .eq('status', 'active')
        .maybeSingle();
      promoter = data;
    }
    let promoterDiscountMinor = 0;
    if (promoter && promoterDiscountAvailable(promoter)) {
      promoterDiscountMinor = computePromoterDiscountMinor(unitMinor, promoter);
    }

    // Promo code discount (percent of face value) on top of the promoter discount.
    let discountPercent = 0;
    let promo = null;
    if (promo_code) {
      const { data } = await svc.from('promo_codes').select('*')
        .eq('event_id', tier.event_id)
        .eq('code', String(promo_code).trim().toUpperCase())
        .maybeSingle();
      promo = data;
      if (!promo) return json({ error: 'Invalid promo code' }, 400);
      if (promo.status === 'disabled') {
        return json({ error: 'This promo code is no longer active' }, 400);
      }
      if (promo.used_count >= promo.max_uses) {
        return json({ error: 'This promo code has reached its usage limit' }, 400);
      }
      discountPercent = Number(promo.discount_percent || 0);
    }
    const promoDiscountMinor = promo ? Math.round(unitMinor * (discountPercent / 100)) : 0;

    // Combine discounts, floored per capDiscountsMinor. The amounts stored on the
    // order are these trimmed ones, so a discount trimmed to nothing records 0
    // and doesn't count as a use of the promoter discount (record_promoter_sale).
    const discounts = capDiscountsMinor(
      unitMinor, promoterDiscountMinor, promoDiscountMinor, event.fee_mode, currency, fee,
    );
    promoterDiscountMinor = discounts.promoter;
    const totalDiscountMinor = discounts.total;
    const paid = unitMinor - totalDiscountMinor; // per ticket, face value

    // Order-level money. The platform fee applies per ticket sold; all stored
    // amounts below are totals for the whole order (unit_price_minor stays
    // per-unit), which is what analytics/admin metrics sum as revenue.
    // fee_mode decides who pays the fee: 'pass_on' adds it to the buyer's
    // total (displayed all-in in the app); 'absorb' deducts it from the host.
    const passOn = event.fee_mode === 'pass_on';
    const feePerTicketMinor = computeFeeMinor(paid, fee);
    const feeMinor = feePerTicketMinor * qty;
    const orderFaceMinor = paid * qty;
    const orderPaidMinor = passOn ? orderFaceMinor + feeMinor : orderFaceMinor;
    let hostNetMinor = orderPaidMinor - feeMinor;

    // Commission comes out of the host's net, computed on the discounted face
    // value (never on the buyer-paid booking fee).
    let commissionMinor = 0;
    if (promoter) {
      commissionMinor = promoter.commission_type === 'flat'
        ? Number(promoter.commission_flat_minor || 0) * qty
        : Math.round(orderFaceMinor * (Number(promoter.commission_percent || 0) / 100));
      commissionMinor = clampCommissionMinor(commissionMinor, hostNetMinor);
      hostNetMinor -= commissionMinor;
    }

    // Everything is validated; hold the seats, atomically (sold + reserved <= quantity is enforced
    // by the database), so two buyers can't both be sold the last ticket. The
    // hold converts to a sale in ticketWebhook, and is released if the buyer
    // cancels, the Stripe session expires, or the order passes its deadline.
    const { data: held, error: holdErr } = await svc.rpc('reserve_tier_seats', { p_tier: tier.id, p_qty: qty });
    if (holdErr) throw new Error(holdErr.message);
    if (!held) {
      const left = Math.max(0, Number(tier.quantity) - Number(tier.sold) - Number(tier.reserved || 0));
      return json({
        error: left > 0
          ? `Only ${left} ticket${left === 1 ? '' : 's'} left in this tier right now`
          : 'This tier is sold out',
      }, 400);
    }
    // Stripe requires at least 30 minutes; the sweep frees seats two minutes
    // after this if the order is still pending.
    const expiresAt = new Date(Date.now() + 31 * 60 * 1000);

    const { data: order, error: orderErr } = await svc.from('ticket_orders').insert({
      event_id: tier.event_id,
      tier_id: tier.id,
      guest_user_id: user.id,
      guest_email: user.email,
      guest_name: user.full_name,
      // A promo code trimmed to nothing gave no discount, so it spends no use.
      promo_code_id: promoDiscountMinor > 0 && discounts.promo === 0 ? null : promo?.id ?? null,
      promoter_id: promoter?.id ?? null,
      quantity: qty,
      unit_price_minor: unitMinor,
      discount_minor: totalDiscountMinor * qty,
      promoter_discount_minor: promoterDiscountMinor * qty,
      paid_minor: orderPaidMinor,
      platform_fee_minor: feeMinor,
      commission_minor: commissionMinor,
      host_net_minor: hostNetMinor,
      currency,
      status: 'pending',
      payout_destination: payout.accountId,
      expires_at: expiresAt.toISOString(),
    }).select('*').single();
    if (orderErr || !order) {
      await svc.rpc('release_tier_seats', { p_tier: tier.id, p_qty: qty });
      throw new Error(orderErr?.message || 'Failed to create order');
    }
    // From here on a failure cancels the order, which releases the hold.
    const abandon = () => svc.rpc('cancel_pending_ticket_order', { p_order: order.id });

    // Organiser ad attribution: keep the browser match keys (Meta cookies,
    // IP, user agent) for the server-side Purchase in ticketWebhook — only
    // when the event's business actually has a Meta pixel + token set up, so
    // nothing is collected for everyone else. Best effort.
    try {
      if (await metaConfigForEvent(svc, event)) {
        const t = tracking && typeof tracking === 'object' ? tracking : {};
        const str = (v: unknown, max: number) => (typeof v === 'string' && v ? v.slice(0, max) : null);
        const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
          || req.headers.get('cf-connecting-ip') || null;
        // The iOS app sends allowed: false when the buyer declined tracking
        // (App Tracking Transparency): store only that answer, no match keys,
        // so ticketWebhook sends nothing to Meta for this order.
        const allowed = t.allowed !== false;
        const { error } = await svc.from('ticket_order_tracking').insert(allowed ? {
          order_id: order.id,
          fbp: str(t.fbp, 200),
          fbc: str(t.fbc, 500),
          client_ip: ip,
          client_user_agent: str(req.headers.get('user-agent'), 500),
          event_source_url: str(t.source_url, 500),
        } : { order_id: order.id, tracking_allowed: false });
        if (error) console.log('ticket_order_tracking insert error', error.message);
      }
    } catch (e) {
      console.log('ticket_order_tracking error', e instanceof Error ? e.message : String(e));
    }

    const stripeKey = Deno.env.get('STRIPE_TEST_SECRET_KEY') || Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeKey) { await abandon(); return json({ error: 'Stripe is not configured' }, 500); }

    // Redirects restricted to known origins (open-redirect guard). Both carry
    // the order id: the success page shows that order rather than guessing
    // the buyer's latest, and the cancel page frees its held seats straight
    // away via cancelTicketCheckout.
    const origins = allowedOrigins(req);
    const base = origins[0];
    const successUrl = withParam(
      safeRedirect(origins, success_url, `${base}/event/${tier.event_id}?payment=success`), 'order', order.id,
    );
    const cancelUrl = withParam(
      safeRedirect(origins, cancel_url, `${base}/event/${tier.event_id}?payment=cancelled`), 'order', order.id,
    );

    const params = new URLSearchParams();
    // Opt out of Managed Payments (on by default for new Stripe accounts): it
    // is a digital-products merchant-of-record mode that does not support
    // Connect platforms, and it rejects standard params like
    // payment_method_types. Payment methods come from the dashboard config.
    params.append('managed_payments[enabled]', 'false');
    params.append('mode', 'payment');
    // Destination charge: Stripe transfers the host's share to their connected
    // account on payment; the application fee (platform cut + any promoter
    // commission, paid out manually) stays on the platform balance.
    // Cross-border hosts (payout.country != the platform's): the transfer is
    // made from the platform balance in the charge currency, so the platform
    // account needs a settlement bank account in that currency (e.g. a USD
    // account for USD events) — otherwise Stripe converts to GBP here and back
    // to the host's currency at payout, costing two FX fees. That is a Stripe
    // dashboard setting, not a code path; see DEPLOYMENT.md.
    params.append('payment_intent_data[transfer_data][destination]', String(payout.accountId));
    // An event on a zero fee with no commission has nothing to keep back: the
    // parameter is left out (Stripe wants a positive amount) and the whole
    // charge goes to the host.
    if (feeMinor + commissionMinor > 0) {
      params.append('payment_intent_data[application_fee_amount]', String(feeMinor + commissionMinor));
    }
    params.append('line_items[0][quantity]', String(qty));
    params.append('line_items[0][price_data][currency]', currency);
    params.append('line_items[0][price_data][unit_amount]', String(paid));
    params.append('line_items[0][price_data][product_data][name]', `${event.title} — ${tier.name}`);
    if (passOn && feePerTicketMinor > 0) {
      // Buyer-paid booking fee as its own line so the Stripe receipt matches
      // the app's all-in price breakdown.
      params.append('line_items[1][quantity]', String(qty));
      params.append('line_items[1][price_data][currency]', currency);
      params.append('line_items[1][price_data][unit_amount]', String(feePerTicketMinor));
      params.append('line_items[1][price_data][product_data][name]', 'Booking fee');
    }
    params.append('success_url', successUrl);
    params.append('cancel_url', cancelUrl);
    params.append('expires_at', String(Math.floor(expiresAt.getTime() / 1000)));
    params.append('metadata[order_id]', order.id);
    params.append('metadata[tier_id]', tier.id);
    params.append('metadata[event_id]', tier.event_id);
    if (promoter) params.append('metadata[promoter_id]', promoter.id);
    params.append('customer_email', user.email);

    const sessionRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params,
    });
    const session = await sessionRes.json();
    if (!session.url) {
      console.log('Stripe checkout error', JSON.stringify(session));
      await abandon();
      return json({ error: session.error?.message || 'Failed to create checkout session' }, 500);
    }

    await svc.from('ticket_orders').update({ stripe_session_id: session.id }).eq('id', order.id);

    return json({ url: session.url, order_id: order.id });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log('createTicketCheckout error', msg);
    return json({ error: msg }, 500);
  }
});
