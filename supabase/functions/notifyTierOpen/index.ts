// New-tier push: when new tickets of a live event go on sale to the public,
// people who have no ticket for the event get one push that opens the event.
//
// Called by the database: the sweep sweep_tier_open_pushes (pg_cron, each
// minute, through pg_net) finds the tiers that opened, gives each its one
// decision, and calls this function with the batch of one event's tiers that
// may push. Guarded by AUTOMATION_SECRET. verify_jwt=false.
// Body: { batch_id }.
//
// The database decides, not this function (migration 20261214120000): which
// tiers are new (not the ones an event launches with), one decision per tier
// for its whole life, one push for the tiers of an event that open together,
// and the caps (1 push per event in 6 hours, 3 per event in total).
// take_tier_open_push gives a batch out one time, so a second call or a retry
// sends nothing. The batch is taken before the send, so a failed send is not
// tried again: a missed push is better than a double one.
//
// Sent to: users with a device and no ticket for the event (no guest-list
// entry that is invited, approved or checked in; pushAudience.ts). Someone
// who asked to join or is on the waitlist wants a ticket and gets it. Not
// sent to: the host, banned accounts, people in a block with the host.
import { hasAutomationSecret, json, serviceClient } from '../_shared/db.ts';
import { loadEventFee } from '../_shared/fees.ts';
import { usersWithoutEntry } from '../_shared/pushAudience.ts';
import { sendPushToUsers } from '../_shared/push.ts';
import { minTierPriceMinor } from '../_shared/tickets.ts';
import { newTierPushCopy } from '../_shared/tierPushCopy.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const body = await req.json().catch(() => ({}));
    const batchId = typeof body?.batch_id === 'string' ? body.batch_id : '';
    if (!UUID.test(batchId)) return json({ error: 'batch_id is required' }, 400);

    const svc = serviceClient();
    const { data: take, error: takeError } = await svc.rpc('take_tier_open_push', { p_batch_id: batchId });
    if (takeError) throw new Error(`take failed: ${takeError.message}`);
    if (take?.outcome !== 'send') return json({ ok: true, skipped: take?.outcome ?? 'unknown' });

    // From here the batch is used. Any failure is logged and reported, and
    // these tiers do not push again.
    const used = (error: string) => {
      console.log(`notifyTierOpen: batch ${batchId} taken, nothing sent: ${error}`);
      return json({ ok: false, taken: true, error });
    };
    const [{ data: event, error: eventError }, { data: rows, error: tiersError }] = await Promise.all([
      svc.from('events')
        .select('id, host_id, title, currency, fee_mode, fee_percent, fee_fixed_minor')
        .eq('id', take.event_id).maybeSingle(),
      svc.from('ticket_tiers')
        .select('id, name, price_minor, door_only, sort_order')
        .in('id', take.tier_ids).order('sort_order'),
    ]);
    if (eventError || !event) return used(`event not read ${eventError?.message ?? ''}`.trim());
    if (tiersError) return used(`tiers not read: ${tiersError.message}`);

    // Checkout refuses a tier below the event's minimum price (a host can
    // change the fee mode or currency after adding a tier), so such a tier is
    // not "on sale" for a buyer. A door tier is not for the public.
    let fee, tiers;
    try {
      fee = await loadEventFee(svc, event);
      const minPriceMinor = minTierPriceMinor(event.fee_mode, event.currency, fee);
      tiers = (rows ?? []).filter((t: { door_only: boolean; price_minor: number }) =>
        !t.door_only && Number(t.price_minor) >= minPriceMinor);
    } catch (e) {
      return used(e instanceof Error ? e.message : String(e));
    }
    if (!tiers.length) return json({ ok: true, taken: true, skipped: 'no_sellable_tier' });

    let users: string[];
    try {
      users = await usersWithoutEntry(svc, event.id, { exclude: [event.host_id] });
    } catch (e) {
      return used(e instanceof Error ? e.message : String(e));
    }

    const message = { ...newTierPushCopy(event, tiers, fee), url: `/event/${event.id}` };
    const result = await sendPushToUsers(svc, users, {
      ...message,
      threadId: event.id,
      collapseId: `new-tier:${event.id}`,
      ttlSeconds: 6 * 3600,
    });
    console.log(`notifyTierOpen: event=${event.id} tiers=${tiers.length} users=${users.length} ${JSON.stringify(result)}`);
    return json({ ok: !result.skipped, taken: true, tiers: tiers.length, users: users.length, message, result });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log('notifyTierOpen error', msg);
    return json({ error: msg }, 500);
  }
});
