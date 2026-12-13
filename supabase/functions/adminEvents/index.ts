// Admin-only event & content oversight: unpublish / cancel / delete any event,
// remove an event chat message, and set the platform fee (the default for
// every event, or one event's own fee). Gated by requireAdmin(); every
// mutation is written to admin_audit_log.
//
// This function is the ONLY writer of the fee columns: clients have no grant
// on them (see the per_event_fees migration), so a host cannot set a fee.
import { requireAdmin, auditAdmin, json, preflight, serviceClient } from '../_shared/db.ts';
import {
  FEE_PERCENT_MAX, feeFixedMaxMinor, loadEventFee, loadFeeDefaults,
} from '../_shared/fees.ts';
import { minTierPriceMinor } from '../_shared/tickets.ts';

const FEE_CURRENCIES = ['gbp', 'eur', 'usd', 'aed'];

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
