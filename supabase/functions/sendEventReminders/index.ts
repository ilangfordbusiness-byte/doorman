// Daily reminder emails for events happening today, tomorrow, or in 7 days.
// Triggered by pg_cron; guarded by AUTOMATION_SECRET. verify_jwt=false.
import { hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import {
  appOrigin, brandedEmail, DETAIL_LABELS, detailRows, emailCard, formatEventDateLong, formatTimeRange, sendBulkEmails,
} from '../_shared/email.ts';
import { daysUntil, eventZone, localDate } from '../_shared/eventTime.ts';
import { notifyGuestsPush } from '../_shared/push.ts';

type Guest = { guest_email: string | null; guest_name: string | null; guest_user_id: string | null };

const LABELS: Record<number, string> = { 0: 'today', 1: 'tomorrow', 7: 'in 7 days' };

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const svc = serviceClient();

    // "Today" is the event's own calendar day, so fetch a loose UTC window and
    // pick the 0 / 1 / 7-day matches per event zone.
    const now = new Date();
    const utcDay = (offset: number) =>
      new Date(now.getTime() + offset * 86_400_000).toISOString().split('T')[0];
    // deno-lint-ignore no-explicit-any
    const candidates = await selectAll<any>((from, to) => svc.from('events').select('*')
      .eq('status', 'published')
      .gte('date', utcDay(-1))
      .lte('date', utcDay(8))
      .order('id').range(from, to));
    const events = candidates
      .map((event) => ({ event, offset: daysUntil(event.date, localDate(eventZone(event), now)) }))
      .filter(({ offset }) => offset in LABELS);
    if (!events.length) return json({ ok: true, skipped: 'no upcoming events' });

    let totalNotified = 0;
    let totalPushed = 0;
    for (const { event, offset } of events) {
      const label = LABELS[offset];

      const guests = await selectAll<Guest>((from, to) => svc.from('guestlist_entries')
        .select('guest_email, guest_name, guest_user_id')
        .eq('event_id', event.id)
        .in('status', ['approved', 'invited', 'checked_in'])
        .order('id').range(from, to));
      if (!guests.length) continue;

      const eventUrl = `${appOrigin()}/event/${event.id}`;
      const passUrl = `${appOrigin()}/pass/${event.id}`;

      const { sent } = await sendBulkEmails(guests.map((guest) => ({
        to: guest.guest_email,
        subject: `Reminder: ${event.title} is ${label}`,
        html: brandedEmail({
          kicker: 'Event Reminder',
          title: event.title,
          subtitle: `${guest.guest_name ? `Hi ${guest.guest_name}, this` : 'This'} event is happening ${label}.`,
          bodyHtml: emailCard('Event Details', detailRows([
            [DETAIL_LABELS.date, formatEventDateLong(event.date)],
            [DETAIL_LABELS.time, formatTimeRange(event)],
            // Reminders go to invited guests too, who aren't "approved" for a
            // hidden-location event — so don't put the venue in the email.
            // Approved guests still have it in the app / on their pass.
            ...(event.hide_location_until_approved
              ? [[DETAIL_LABELS.location, 'See the app once you’re approved'] as [string, unknown]]
              : [
                  [DETAIL_LABELS.venue, event.venue_name] as [string, unknown],
                  [DETAIL_LABELS.address, event.address] as [string, unknown],
                ]),
            [DETAIL_LABELS.dressCode, event.dress_code],
            [DETAIL_LABELS.entryNotes, event.entry_notes],
          ])),
          buttons: [
            { label: 'Open QR Pass', href: passUrl },
            { label: 'Event Details', href: eventUrl, secondary: true },
          ],
          footnote: 'See you there! 🙌',
        }),
      })));
      totalNotified += sent;

      const time = formatTimeRange(event);
      const push = await notifyGuestsPush(svc, guests, {
        title: event.title,
        body: `Happening ${label}${time ? ` · ${time}` : ''}`,
        url: `/event/${event.id}`,
        threadId: event.id,
        collapseId: `reminder-${event.id}`,
        ttlSeconds: 6 * 3600,
      });
      totalPushed += push.sent;
    }

    return json({ ok: true, events: events.length, notified: totalNotified, pushed: totalPushed });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
