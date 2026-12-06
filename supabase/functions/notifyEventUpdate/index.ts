// Emails all live guests when meaningful event fields change. Triggered by a
// database webhook (pg_net) on events UPDATE; guarded by AUTOMATION_SECRET.
// verify_jwt=false — the secret header is the authentication.
import { hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import {
  appOrigin, brandedEmail, DETAIL_LABELS, detailRows, emailCard, formatEventDateLong, sendBulkEmails,
} from '../_shared/email.ts';
import { timeZoneSuffix } from '../_shared/eventTime.ts';
import { notifyGuestsPush } from '../_shared/push.ts';

type Guest = { guest_email: string | null; guest_name: string | null; guest_user_id: string | null };

const RELEVANT_FIELDS = [
  'title', 'date', 'start_time', 'end_time', 'venue_name', 'address',
  'dress_code', 'description', 'entry_notes', 'status',
];

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const body = await req.json().catch(() => ({}));

    // Supabase database-webhook payload: { record, old_record, ... }
    const record = body.record ?? {};
    const oldRecord = body.old_record ?? {};
    if (!record.id) return json({ ok: true, skipped: 'no record' });

    const changed = RELEVANT_FIELDS.filter((f) => record[f] !== oldRecord[f]);
    if (!changed.length) return json({ ok: true, skipped: 'no relevant change' });

    const svc = serviceClient();
    // Re-fetch from the DB so displayed values come from a real row.
    const { data: event } = await svc.from('events').select('*').eq('id', record.id).single();
    if (!event) return json({ ok: true, skipped: 'event not found' });

    const guests = await selectAll<Guest>((from, to) => svc.from('guestlist_entries')
      .select('guest_email, guest_name, guest_user_id')
      .eq('event_id', event.id)
      .in('status', ['approved', 'invited', 'checked_in'])
      .order('id').range(from, to));
    if (!guests.length) return json({ ok: true, skipped: 'no guests' });

    const fmt = (t: unknown) =>
      typeof t === 'string' ? t.slice(0, 5) + timeZoneSuffix(event) : String(t ?? '');
    const rows: [string, unknown][] = [];
    if (changed.includes('title')) rows.push(['✨ Title', event.title]);
    if (changed.includes('date')) rows.push([DETAIL_LABELS.date, formatEventDateLong(event.date)]);
    if (changed.includes('start_time')) rows.push(['🕐 Start time', fmt(event.start_time)]);
    if (changed.includes('end_time')) rows.push(['🕐 End time', fmt(event.end_time)]);
    // Invited (not-yet-approved) guests are notified too, so don't email the
    // venue/address of a hidden-location event; approved guests see it in-app.
    if (!event.hide_location_until_approved && changed.includes('venue_name')) rows.push([DETAIL_LABELS.venue, event.venue_name]);
    if (!event.hide_location_until_approved && changed.includes('address')) rows.push([DETAIL_LABELS.address, event.address]);
    if (changed.includes('dress_code')) rows.push([DETAIL_LABELS.dressCode, event.dress_code]);
    if (changed.includes('entry_notes')) rows.push([DETAIL_LABELS.entryNotes, event.entry_notes]);
    if (changed.includes('status')) rows.push([DETAIL_LABELS.status, event.status]);
    const cardBody = rows.length
      ? detailRows(rows)
      : `<p style="margin:0;font-size:14px;color:#e8e8f0;line-height:1.6;">The host has updated event details. Check the event page for more info.</p>`;

    const eventUrl = `${appOrigin()}/event/${event.id}`;
    const { sent } = await sendBulkEmails(guests.map((guest) => ({
      to: guest.guest_email,
      subject: `Update: ${event.title}`,
      html: brandedEmail({
        kicker: 'Event Update',
        title: event.title,
        subtitle: guest.guest_name
          ? `Hi ${guest.guest_name}, the host has updated this event.`
          : 'The host has updated this event.',
        bodyHtml: emailCard('What changed', cardBody),
        buttons: [{ label: 'View Event', href: eventUrl }],
      }),
    })));

    // Native push alongside the email. Bursty edits collapse into one banner.
    const labels: Record<string, string> = {
      title: 'Title', date: 'Date', start_time: 'Start time', end_time: 'End time',
      venue_name: 'Venue', address: 'Address', dress_code: 'Dress code',
      description: 'Description', entry_notes: 'Entry notes', status: 'Status',
    };
    const pushBody = event.status === 'cancelled' && changed.includes('status')
      ? 'This event has been cancelled.'
      : `${changed.map((f) => labels[f] || f).join(', ')} updated`;
    const push = await notifyGuestsPush(svc, guests, {
      title: `Update: ${event.title}`,
      body: pushBody,
      url: `/event/${event.id}`,
      threadId: event.id,
      collapseId: `event-update-${event.id}`,
    });
    return json({ ok: true, notified: sent, pushed: push.sent, guests: guests.length });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
