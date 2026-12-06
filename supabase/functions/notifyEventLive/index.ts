// New-event push: when an event goes live (the public can see it for the
// first time), every device gets one push that opens the event.
//
// Called by the database (triggers events_live_push_insert / _update, through
// pg_net) each time an event may have gone live: created as published and
// public, a draft published, or a published private event made public or
// listed on Discover. Guarded by AUTOMATION_SECRET. verify_jwt=false.
// Body: { event_id }.
//
// The database decides, not this function: claim_event_live_push checks the
// live rule (same as the Discover tab: published, public or discoverable, not
// in the past), gives each event one claim for its whole life, and holds the
// cap of 2 pushes per host and per business in 24 hours. Only the answer
// 'send' sends. The claim comes before the send, so a failed send is not
// tried again: a missed push is better than a double one.
//
// Not sent to: the host, anyone who already has a guest-list entry for the
// event (pushAudience.ts), banned accounts, people in a block with the host.
// There is no per-user push setting in the app; a device with notifications
// off in iOS never gives a token, so it is not in push_devices.
import { hasAutomationSecret, json, serviceClient } from '../_shared/db.ts';
import { newEventPushCopy } from '../_shared/eventPushCopy.ts';
import { ANY_ENTRY_STATUSES, usersWithoutEntry } from '../_shared/pushAudience.ts';
import { sendPushToUsers } from '../_shared/push.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const body = await req.json().catch(() => ({}));
    const eventId = typeof body?.event_id === 'string' ? body.event_id : '';
    if (!UUID.test(eventId)) return json({ error: 'event_id is required' }, 400);

    const svc = serviceClient();
    const { data: claim, error: claimError } = await svc.rpc('claim_event_live_push', { p_event_id: eventId });
    if (claimError) throw new Error(`claim failed: ${claimError.message}`);
    if (claim !== 'send') return json({ ok: true, skipped: claim });

    // From here the claim is used. Any failure is logged and reported, and
    // the event does not push again.
    const { data: event, error: eventError } = await svc.from('events')
      .select('id, host_id, title, date, start_time, timezone, venue_name, address, hide_location_until_approved')
      .eq('id', eventId).maybeSingle();
    if (eventError || !event) {
      console.log(`notifyEventLive: event ${eventId} claimed but not read`, eventError?.message ?? '');
      return json({ ok: false, claimed: true, error: 'event not read' });
    }

    let users: string[];
    try {
      users = await usersWithoutEntry(svc, event.id, { statuses: ANY_ENTRY_STATUSES, exclude: [event.host_id] });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.log(`notifyEventLive: event ${eventId} claimed, audience failed: ${msg}`);
      return json({ ok: false, claimed: true, error: msg });
    }

    const message = { ...newEventPushCopy(event), url: `/event/${event.id}` };
    const result = await sendPushToUsers(svc, users, {
      ...message,
      threadId: event.id,
      collapseId: `new-event:${event.id}`,
      ttlSeconds: 6 * 3600,
    });
    console.log(`notifyEventLive: event=${event.id} users=${users.length} ${JSON.stringify(result)}`);
    return json({ ok: !result.skipped, claimed: true, users: users.length, message, result });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log('notifyEventLive error', msg);
    return json({ error: msg }, 500);
  }
});
