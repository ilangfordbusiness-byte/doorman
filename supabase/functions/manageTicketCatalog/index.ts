// Host-only CRUD for ticket tiers and promo codes. Prices arrive in major
// units from the UI and are stored as minor units.
import { getCaller, json, preflight, serviceClient } from '../_shared/db.ts';
import { PAYOUT_SETUP_ERROR, resolvePayoutAccount } from '../_shared/connect.ts';
import { loadEventFee } from '../_shared/fees.ts';
import { formatMoney, minTierPriceMinor } from '../_shared/tickets.ts';

// Optional scheduled release. `undefined` = field absent, `null`/'' = clear the
// schedule (on sale now), string = ISO timestamp. Returns the normalised value
// or an error message.
function parseReleaseAt(raw: unknown): { value?: string | null; error?: string } {
  if (raw === undefined) return {};
  if (raw === null || raw === '') return { value: null };
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) return { error: 'Invalid release time' };
  return { value: d.toISOString() };
}

// Optional per-tier blurb shown to guests. Mirrors the database check
// constraint so the host gets a friendly error instead of a constraint name.
const DESCRIPTION_MAX = 280;
function normalizeDescription(raw: unknown): { value: string | null; error?: string } {
  const text = String(raw ?? '').trim();
  if (!text) return { value: null };
  if (text.length > DESCRIPTION_MAX) {
    return { value: null, error: `Tier description must be ${DESCRIPTION_MAX} characters or fewer` };
  }
  return { value: text };
}

// Optional time a tier stops selling. Same shape as parseReleaseAt.
function parseSalesEndAt(raw: unknown): { value?: string | null; error?: string } {
  if (raw === undefined) return {};
  if (raw === null || raw === '') return { value: null };
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) return { error: 'Invalid sales end time' };
  return { value: d.toISOString() };
}

const soldOut = (t: { sold: number; quantity: number; sales_status: string }) =>
  t.sales_status === 'sold_out' || (Number(t.quantity) > 0 && Number(t.sold) >= Number(t.quantity));

// Release rules (migration 20261222120000_tier_release_rules.sql). Checks the
// tier it opens after and the tiers it ends belong to this event, and that
// "opens after" does not loop back to the tier itself. Returns the clean
// values, or an error message for the host.
// deno-lint-ignore no-explicit-any
async function checkRules(svc: any, eventId: string, tierId: string | null, body: any): Promise<{
  error?: string; after?: string | null; ends?: string[];
}> {
  const out: { after?: string | null; ends?: string[] } = {};
  if ('opens_after_tier_id' in body) {
    const after = body.opens_after_tier_id ? String(body.opens_after_tier_id) : null;
    if (after) {
      if (after === tierId) return { error: "A tier can't open after itself." };
      // Walk the chain: the tier it waits for must not (in the end) wait for this one.
      let cur: string | null = after;
      for (let i = 0; cur && i < 50; i++) {
        const { data: t } = await svc.from('ticket_tiers')
          .select('id, event_id, opens_after_tier_id').eq('id', cur).maybeSingle();
        if (!t || t.event_id !== eventId) return { error: 'That tier is not part of this event.' };
        if (tierId && t.opens_after_tier_id === tierId) {
          return { error: 'Those two tiers would wait for each other. Pick a different tier.' };
        }
        cur = t.opens_after_tier_id;
      }
    }
    out.after = after;
  }
  if ('end_tier_ids' in body) {
    const ids = Array.isArray(body.end_tier_ids) ? [...new Set<string>(body.end_tier_ids.map(String))] : [];
    const wanted = ids.filter((id) => id !== tierId);
    if (wanted.length) {
      const { data: rows } = await svc.from('ticket_tiers').select('id').eq('event_id', eventId).in('id', wanted);
      if ((rows ?? []).length !== wanted.length) return { error: 'One of the tiers to end is not part of this event.' };
    }
    out.ends = wanted;
  }
  return out;
}

// Runs a tier's opening (and its rules) when it should be on sale now: on sale
// with its release time passed, or waiting with its fallback time passed or the
// tier it waits for already sold out. The database does it once (opened_at).
// deno-lint-ignore no-explicit-any
async function openIfDue(svc: any, tierId: string) {
  const { data: t } = await svc.from('ticket_tiers')
    .select('id, sales_status, release_at, opened_at, opens_after_tier_id').eq('id', tierId).single();
  if (!t || t.opened_at) return;
  const timeDue = !t.release_at || new Date(t.release_at).getTime() <= Date.now();
  let due = false;
  if (t.sales_status === 'open') due = timeDue;
  if (t.sales_status === 'waiting') {
    if (t.release_at && timeDue) due = true;
    if (!due && t.opens_after_tier_id) {
      const { data: a } = await svc.from('ticket_tiers')
        .select('sold, quantity, sales_status').eq('id', t.opens_after_tier_id).maybeSingle();
      due = !!a && soldOut(a);
    }
    if (!due && !t.opens_after_tier_id && !t.release_at) due = true;
  }
  if (due) await svc.rpc('open_ticket_tier', { p_tier: tierId });
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    const user = await getCaller(req, svc);
    if (!user) return json({ error: 'Unauthorized' }, 401);

    const body = await req.json();
    const { action } = body;

    let eventId: string | undefined = body.event_id;
    if ((action === 'delete_tier' || action === 'update_tier' || action === 'delete_promo') && !eventId && body.id) {
      const table = action === 'delete_promo' ? 'promo_codes' : 'ticket_tiers';
      const { data: rec } = await svc.from(table).select('event_id').eq('id', body.id).single();
      eventId = rec?.event_id;
    }
    if (!eventId) return json({ error: 'Missing event_id' }, 400);

    const { data: evt } = await svc.from('events').select('id, host_id, business_id, fee_mode, currency')
      .eq('id', eventId).single();
    if (!evt) return json({ error: 'Event not found' }, 404);
    // The host, or — for a business event — the business owner or an accepted
    // team member, may manage the ticket catalog (full host parity).
    let allowed = evt.host_id === user.id;
    if (!allowed && evt.business_id) {
      const { data: biz } = await svc.from('business_accounts')
        .select('owner_id').eq('id', evt.business_id).maybeSingle();
      allowed = biz?.owner_id === user.id;
      if (!allowed) {
        const { count } = await svc.from('business_members')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', evt.business_id).eq('status', 'accepted')
          .or(`user_id.eq.${user.id},email.eq.${user.email}`);
        allowed = (count ?? 0) > 0;
      }
    }
    if (!allowed) {
      return json({ error: 'Only the event host or business team can manage the ticket catalog' }, 403);
    }

    if (action === 'create_tier') {
      const { name, price, quantity } = body;
      if (!name || price == null || quantity == null) {
        return json({ error: 'Missing tier fields' }, 400);
      }
      // Selling tickets requires payout-ready Stripe onboarding — the host's
      // share is auto-routed at purchase, so there is no platform-held path.
      const payout = await resolvePayoutAccount(svc, evt);
      if (!payout.active) return json({ error: PAYOUT_SETUP_ERROR }, 400);
      // A tier must be sellable under the event's fee mode and currency. There
      // is no free path through checkout, so 0 is refused like any low price.
      // update_tier has no price field: a tier's price never changes after this.
      const priceMinor = Math.round(Number(price) * 100);
      const minPriceMinor = minTierPriceMinor(evt.fee_mode, evt.currency, await loadEventFee(svc, evt));
      if (!Number.isFinite(priceMinor) || priceMinor < minPriceMinor) {
        return json({
          error: `The minimum ticket price for this event is ${formatMoney(minPriceMinor, String(evt.currency || 'gbp'))}. To run a free event, don't add ticket tiers.`,
        }, 400);
      }
      const description = normalizeDescription(body.description);
      if (description.error) return json({ error: description.error }, 400);
      const release = parseReleaseAt(body.release_at);
      if (release.error) return json({ error: release.error }, 400);
      const salesEnd = parseSalesEndAt(body.sales_end_at);
      if (salesEnd.error) return json({ error: salesEnd.error }, 400);
      if (release.value && salesEnd.value && salesEnd.value <= release.value) {
        return json({ error: 'The sales end time must be after the release time.' }, 400);
      }
      const rules = await checkRules(svc, eventId, null, body);
      if (rules.error) return json({ error: rules.error }, 400);
      const { data: tier, error } = await svc.from('ticket_tiers').insert({
        event_id: eventId,
        name,
        description: description.value,
        price_minor: priceMinor,
        quantity: Math.round(Number(quantity)),
        sort_order: body.sort_order ?? 0,
        hide_remaining: !!body.hide_remaining,
        // Door tier: hidden from the public picker, sold only via the scanner.
        door_only: !!body.door_only,
        // Scheduled release: visible to guests but not buyable until then.
        release_at: release.value ?? null,
        // Release rules: waits for another tier to sell out, ends tiers when
        // it opens, stops selling at a time, hidden until it opens.
        opens_after_tier_id: rules.after ?? null,
        sales_status: rules.after ? 'waiting' : 'open',
        end_tier_ids: rules.ends ?? [],
        sales_end_at: salesEnd.value ?? null,
        hide_until_open: !!body.hide_until_open,
      }).select('*').single();
      if (error) return json({ error: error.message }, 400);
      await openIfDue(svc, tier.id);
      const { data: fresh } = await svc.from('ticket_tiers').select('*').eq('id', tier.id).single();
      return json({ tier: fresh ?? tier });
    }

    if (action === 'update_tier') {
      if (!body.id) return json({ error: 'Missing tier id' }, 400);
      // Editable fields: name, description, the remaining-count display flag,
      // quantity (as a new total, or as `remaining`: tickets left), and sales_status —
      // a host can manually end a tier ('closed') or reopen it ('open')
      // regardless of how many tickets are left. 'closed' (not 'sold_out') is
      // used for manual ends so a later refund doesn't auto-reopen it.
      const patch: Record<string, unknown> = {};
      if ('name' in body) {
        // A tier can be renamed at any time, even after tickets have sold.
        const nm = String(body.name ?? '').trim();
        if (!nm) return json({ error: 'Tier name required' }, 400);
        patch.name = nm;
      }
      if ('description' in body) {
        // Blank clears the description (it is optional).
        const description = normalizeDescription(body.description);
        if (description.error) return json({ error: description.error }, 400);
        patch.description = description.value;
      }
      if ('hide_remaining' in body) patch.hide_remaining = !!body.hide_remaining;
      if ('door_only' in body) patch.door_only = !!body.door_only;
      if ('release_at' in body) {
        // Schedule, move, or clear (null) a tier's release. A past value is
        // allowed and simply means "on sale now", the same as clearing it.
        const release = parseReleaseAt(body.release_at);
        if (release.error) return json({ error: release.error }, 400);
        patch.release_at = release.value;
      }
      if ('sales_end_at' in body) {
        const salesEnd = parseSalesEndAt(body.sales_end_at);
        if (salesEnd.error) return json({ error: salesEnd.error }, 400);
        patch.sales_end_at = salesEnd.value;
      }
      if ('hide_until_open' in body) patch.hide_until_open = !!body.hide_until_open;
      if ('opens_after_tier_id' in body || 'end_tier_ids' in body || body.open_now) {
        const { data: cur } = await svc.from('ticket_tiers')
          .select('sold, reserved, sales_status, opened_at, opens_after_tier_id').eq('id', body.id).eq('event_id', eventId).single();
        if (!cur) return json({ error: 'Tier not found' }, 404);
        const rules = await checkRules(svc, eventId, body.id, body);
        if (rules.error) return json({ error: rules.error }, 400);
        if ('ends' in rules) patch.end_tier_ids = rules.ends;
        if ('after' in rules) {
          if (rules.after && cur.opened_at && cur.opens_after_tier_id !== rules.after) {
            // A tier already on sale can only be made to wait if nobody holds a ticket.
            if (Number(cur.sold) + Number(cur.reserved) > 0) {
              return json({ error: 'This tier has already sold tickets, so it can\'t wait for another tier.' }, 400);
            }
            patch.opened_at = null;
          }
          patch.opens_after_tier_id = rules.after;
          if (rules.after && ['open', 'waiting'].includes(cur.sales_status) && (!cur.opened_at || 'opened_at' in patch)) {
            patch.sales_status = 'waiting';
          }
          if (!rules.after && cur.sales_status === 'waiting') patch.sales_status = 'open';
        }
        if (body.open_now) {
          // "Put on sale now": drop the wait and the schedule.
          patch.opens_after_tier_id = null;
          patch.release_at = null;
          if (['waiting', 'open'].includes(cur.sales_status)) patch.sales_status = 'open';
        }
      }
      if ('sales_status' in body) {
        if (!['open', 'closed', 'sold_out'].includes(body.sales_status)) {
          return json({ error: 'Invalid sales_status' }, 400);
        }
        patch.sales_status = body.sales_status;
      }
      if ('remaining' in body) {
        // "Tickets left" instead of a new total: the host says how many should
        // still be buyable and the total is worked out here from the live
        // sold + reserved counts, so sales that land while the host is typing
        // don't throw the number off. It replaces any quantity sent with it
        // (the web app sends both, so an older deploy of this function still
        // gets a total it understands).
        const left = Number(body.remaining);
        if (!Number.isInteger(left) || left < 0) {
          return json({ error: 'Tickets left must be a whole number of 0 or more' }, 400);
        }
        const { data: cur } = await svc.from('ticket_tiers')
          .select('sold, reserved').eq('id', body.id).eq('event_id', eventId).single();
        if (!cur) return json({ error: 'Tier not found' }, 404);
        body.quantity = Number(cur.sold ?? 0) + Number(cur.reserved ?? 0) + left;
      }
      if ('quantity' in body) {
        // Hosts can resize a live tier. It can never drop below what's already
        // committed (sold + reserved) — the DB constraint (sold + reserved <=
        // quantity) would reject it and it would mean overselling.
        const qty = Number(body.quantity);
        if (!Number.isInteger(qty) || qty < 0) {
          return json({ error: 'Quantity must be a whole number of 0 or more' }, 400);
        }
        const { data: cur } = await svc.from('ticket_tiers')
          .select('sold, reserved, sales_status').eq('id', body.id).eq('event_id', eventId).single();
        const committed = Number(cur?.sold ?? 0) + Number(cur?.reserved ?? 0);
        if (qty < committed) {
          return json({ error: `Can't set below ${committed} — that many are already sold or in checkout.` }, 400);
        }
        patch.quantity = qty;
        // Adding capacity to an auto- sold-out tier reopens it (mirrors the
        // refund auto-reopen); a manual 'closed' end is left untouched.
        if (!('sales_status' in body) && cur?.sales_status === 'sold_out' && qty > committed) {
          patch.sales_status = 'open';
        }
      }
      if (Object.keys(patch).length === 0) return json({ error: 'Nothing to update' }, 400);
      if ('release_at' in patch || 'sales_end_at' in patch) {
        const { data: times } = await svc.from('ticket_tiers')
          .select('release_at, sales_end_at').eq('id', body.id).eq('event_id', eventId).single();
        const rel = 'release_at' in patch ? patch.release_at : times?.release_at;
        const end = 'sales_end_at' in patch ? patch.sales_end_at : times?.sales_end_at;
        if (rel && end && new Date(String(end)).getTime() <= new Date(String(rel)).getTime()) {
          return json({ error: 'The sales end time must be after the release time.' }, 400);
        }
      }
      const { data: tier, error } = await svc.from('ticket_tiers')
        .update(patch)
        .eq('id', body.id).eq('event_id', eventId)
        .select('*').single();
      if (error) return json({ error: error.message }, 400);
      await openIfDue(svc, tier.id);
      const { data: fresh } = await svc.from('ticket_tiers').select('*').eq('id', tier.id).single();
      return json({ tier: fresh ?? tier });
    }

    if (action === 'delete_tier') {
      // A tier others are waiting for can't go: they would never open.
      const { data: waiting } = await svc.from('ticket_tiers')
        .select('name').eq('event_id', eventId).eq('opens_after_tier_id', body.id).eq('sales_status', 'waiting');
      if ((waiting ?? []).length) {
        return json({ error: `${waiting[0].name} opens when this tier sells out. Change that tier first.` }, 400);
      }
      const { error } = await svc.from('ticket_tiers').delete().eq('id', body.id).eq('event_id', eventId);
      if (error) {
        // A tier with orders can't be deleted — the FK (on delete restrict)
        // protects the order/payment history behind its sold tickets.
        if (error.code === '23503') {
          return json({ error: "This tier already has sold tickets, so it can't be deleted." }, 400);
        }
        return json({ error: error.message }, 400);
      }
      return json({ ok: true });
    }

    if (action === 'create_promo') {
      const { code, discount_percent, max_uses } = body;
      if (!code || discount_percent == null || max_uses == null) {
        return json({ error: 'Missing promo fields' }, 400);
      }
      const { data: promo, error } = await svc.from('promo_codes').insert({
        event_id: eventId,
        code: String(code).trim().toUpperCase(),
        discount_percent: Number(discount_percent),
        max_uses: Math.round(Number(max_uses)),
        created_by: user.id,
      }).select('*').single();
      if (error) return json({ error: error.message }, 400);
      return json({ promo });
    }

    if (action === 'delete_promo') {
      const { error } = await svc.from('promo_codes').delete().eq('id', body.id).eq('event_id', eventId);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (error) {
    console.error('manageTicketCatalog error:', error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
