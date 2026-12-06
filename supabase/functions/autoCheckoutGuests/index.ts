// Auto-checks-out guests after an event ends, leaving the last 5 inside.
// Triggered by pg_cron; guarded by AUTOMATION_SECRET. verify_jwt=false.
// (The original version was admin-invoked; the logic is identical.)
import { chunk, hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import { eventZone, localDate, wallClockNow, zonedToUtc } from '../_shared/eventTime.ts';

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const svc = serviceClient();

    const now = new Date();
    const timeToMinutes = (t: string) => {
      const [h, m] = t.split(':').map(Number);
      return h * 60 + m;
    };

    // Each event is judged on its own clock. The date filter is loose (a zone
    // east of UTC can already be on "tomorrow"); the per-event check is exact.
    const utcTomorrow = new Date(now.getTime() + 86_400_000).toISOString().split('T')[0];
    // Every published event up to tomorrow, past ones included, so this list
    // only grows: read it in pages.
    // deno-lint-ignore no-explicit-any
    const events = await selectAll<any>((from, to) => svc.from('events').select('*')
      .eq('status', 'published')
      .not('end_time', 'is', null)
      .lte('date', utcTomorrow)
      .order('id').range(from, to));

    const activeEvents = events.filter((ev) => {
      if (!ev.end_time || !ev.start_time) return false;
      const tz = eventZone(ev);
      const today = localDate(tz, now);
      if (ev.date < today) return true;
      if (ev.date > today) return false;
      const currentMinutes = timeToMinutes(wallClockNow(tz, now).slice(11, 16));
      const startMin = timeToMinutes(String(ev.start_time));
      const endMin = timeToMinutes(String(ev.end_time));
      return currentMinutes >= startMin - 30 && currentMinutes >= endMin;
    });
    if (!activeEvents.length) {
      return json({ message: 'No events in active window', checked_out: 0 });
    }

    let checkedOut = 0;
    for (const event of activeEvents) {
      const inside = await selectAll<{ id: string }>((from, to) => svc.from('guestlist_entries')
        .select('id')
        .eq('event_id', event.id)
        .eq('status', 'checked_in')
        .is('checked_out_at', null)
        .order('checked_in_at', { ascending: true }).order('id')
        .range(from, to));
      if (inside.length <= 5) continue; // let the last few stay

      // The end time as a real instant in the event's zone (was stamped as UTC).
      const checkoutTime = zonedToUtc(event.date, String(event.end_time), eventZone(event)).toISOString();
      const toCheckOut = inside.slice(0, inside.length - 5).map((g) => g.id);
      for (const ids of chunk(toCheckOut, 200)) {
        const { error } = await svc.from('guestlist_entries')
          .update({ checked_out_at: checkoutTime })
          .in('id', ids);
        if (error) console.log('autoCheckoutGuests: update failed', error.message);
        else checkedOut += ids.length;
      }
    }

    return json({
      message: 'Auto-checkout complete',
      events_processed: activeEvents.length,
      checked_out: checkedOut,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
