// One-off email about one event to every account (for example "tickets are
// on sale"). Run by hand by the platform owner; there is no UI and no
// schedule. Guarded by AUTOMATION_SECRET. verify_jwt=false. The email partner
// of announcePush.
//
// An email cannot be recalled, so the default is a dry run that only counts
// and returns the subject and the HTML to look at. To send, the body must
// carry confirm: "send".
//
//   { event_id, subject, title, message, button }          dry run
//   { ..., only_email: "a@b.c", confirm: "send" }          test: that address only
//   { ..., confirm: "send" }                               everyone
//
// Who gets it: every account with an email address, less banned accounts and
// people who already have a place on the event's list (invited, approved,
// checked in). It is sent as `bulk`, so addresses that unsubscribed are
// skipped and the footer carries an unsubscribe link. Sending the same email
// again within 24 hours sends nothing new (Resend idempotency keys made from
// the event, the subject and each batch).
import { hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import { uniqueRecipients } from '../_shared/emailRetry.ts';
import {
  appOrigin, brandedEmail, DETAIL_LABELS, detailRows, emailCard, escapeHtml, formatEventDateLong,
  formatTimeRange, normalizeEmail, sendBulkEmails,
} from '../_shared/email.ts';
import { pushPrice } from '../_shared/tierPushCopy.ts';

const SUBJECT_MAX = 120;
const TITLE_MAX = 80;
const MESSAGE_MAX = 600;
const BUTTON_MAX = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const input = await req.json().catch(() => null);
    if (!input || typeof input !== 'object') return json({ error: 'JSON body required' }, 400);

    const eventId = String(input.event_id ?? '').trim();
    const subject = String(input.subject ?? '').trim();
    const title = String(input.title ?? '').trim();
    const message = String(input.message ?? '').trim();
    const button = String(input.button ?? 'Get tickets').trim();
    const onlyEmail = normalizeEmail(input.only_email ?? '');
    const send = input.confirm === 'send';

    if (!UUID.test(eventId)) return json({ error: 'event_id must be an event id' }, 400);
    if (!subject || subject.length > SUBJECT_MAX) return json({ error: `subject is required, at most ${SUBJECT_MAX} characters` }, 400);
    if (!title || title.length > TITLE_MAX) return json({ error: `title is required, at most ${TITLE_MAX} characters` }, 400);
    if (!message || message.length > MESSAGE_MAX) return json({ error: `message is required, at most ${MESSAGE_MAX} characters` }, 400);
    if (!button || button.length > BUTTON_MAX) return json({ error: `button is at most ${BUTTON_MAX} characters` }, 400);

    const svc = serviceClient();
    const { data: event, error: eventErr } = await svc.from('events')
      .select('id, title, date, start_time, end_time, timezone, venue_name, address, cover_image_url, hide_location_until_approved, status, currency')
      .eq('id', eventId).maybeSingle();
    if (eventErr) throw new Error(eventErr.message);
    if (!event) return json({ error: 'Event not found' }, 404);
    if (event.status !== 'published') return json({ error: `Event is ${event.status}, not published` }, 400);

    // Cheapest ticket on public sale now, at the ticket's own price (the price
    // the event page lists), without the booking fee.
    const { data: tiers } = await svc.from('ticket_tiers')
      .select('price_minor, quantity, sold, reserved, sales_status, door_only, release_at, sales_end_at')
      .eq('event_id', eventId);
    const now = Date.now();
    const onSale = (tiers ?? []).filter((t) =>
      t.sales_status === 'open' && !t.door_only && Number(t.price_minor) > 0 &&
      Number(t.quantity) - Number(t.sold) - Number(t.reserved ?? 0) > 0 &&
      (!t.release_at || Date.parse(t.release_at) <= now) &&
      (!t.sales_end_at || Date.parse(t.sales_end_at) > now));
    const fromMinor = onSale.length
      ? Math.min(...onSale.map((t) => Number(t.price_minor)))
      : null;

    // Everyone with an email, less banned accounts and people already on the list.
    const [users, entries] = await Promise.all([
      selectAll<{ id: string; email: string | null; full_name: string | null }>((from, to) =>
        svc.from('profiles').select('id, email, full_name').is('banned_at', null)
          .order('created_at', { ascending: true }).order('id', { ascending: true })
          .range(from, to)),
      selectAll<{ guest_user_id: string | null; guest_email: string | null }>((from, to) =>
        svc.from('guestlist_entries').select('guest_user_id, guest_email')
          .eq('event_id', eventId).in('status', ['invited', 'approved', 'checked_in'])
          .order('id').range(from, to)),
    ]);
    const goingIds = new Set(entries.map((e) => e.guest_user_id).filter(Boolean));
    const goingEmails = new Set(entries.map((e) => normalizeEmail(e.guest_email)).filter(Boolean));
    let recipients = uniqueRecipients(users.filter((u) =>
      !goingIds.has(u.id) && !goingEmails.has(normalizeEmail(u.email)))) as { email: string; full_name: string | null }[];
    if (onlyEmail) recipients = recipients.filter((u) => normalizeEmail(u.email) === onlyEmail);

    const html = emailHtml(event, { title, message, button, fromMinor });
    const summary = {
      mode: send ? (onlyEmail ? 'test' : 'send') : 'dry_run',
      event: { id: event.id, title: event.title, date: event.date },
      recipients: recipients.length,
      already_going: users.length - uniqueRecipients(users.filter((u) =>
        !goingIds.has(u.id) && !goingEmails.has(normalizeEmail(u.email)))).length,
      price_from: fromMinor === null ? null : pushPrice(fromMinor, event.currency),
      subject,
    };
    if (!send) return json({ ok: true, ...summary, html });
    if (!recipients.length) return json({ ok: false, ...summary, error: 'no recipients' }, 400);

    const result = await sendBulkEmails(
      recipients.map((u) => ({ to: u.email, subject, html })),
      { idempotencyScope: `announce:${event.id}:${subject}` },
    );
    console.log(`announceEmail ${summary.mode}: event=${event.id} recipients=${recipients.length} ${JSON.stringify(result)}`);
    return json({ ok: true, ...summary, result });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

// deno-lint-ignore no-explicit-any
function emailHtml(event: any, opts: { title: string; message: string; button: string; fromMinor: number | null }): string {
  const url = `${appOrigin()}/event/${event.id}`;
  const cover = event.cover_image_url
    ? `<img src="${escapeHtml(event.cover_image_url)}" alt="${escapeHtml(event.title)}" style="display:block;width:100%;max-height:220px;object-fit:cover;border-radius:12px;margin-bottom:12px;">`
    : '';
  const paragraphs = opts.message.split(/\n{2,}/).map((p) =>
    `<p style="margin:0 0 12px;font-size:15px;color:#e8e8f0;line-height:1.6;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
  const card = emailCard(null, `${cover}
      <p style="margin:0 0 8px;font-size:17px;font-weight:700;color:#ffffff;">
        <a href="${url}" style="color:#ffffff;text-decoration:none;">${escapeHtml(event.title)}</a>
      </p>
      ${detailRows([
        [DETAIL_LABELS.date, formatEventDateLong(event.date)],
        [DETAIL_LABELS.time, formatTimeRange(event)],
        // A hidden location stays hidden: these people are not approved guests.
        ...(event.hide_location_until_approved
          ? [[DETAIL_LABELS.location, 'Revealed once you have a ticket'] as [string, unknown]]
          : [[DETAIL_LABELS.venue, event.venue_name] as [string, unknown]]),
        [DETAIL_LABELS.tickets, opts.fromMinor === null ? null : `from ${pushPrice(opts.fromMinor, event.currency)}`],
      ])}`);
  return brandedEmail({
    kicker: 'Tickets',
    title: opts.title,
    bodyHtml: paragraphs + card,
    buttons: [{ label: opts.button, href: url }],
  });
}
