// Weekly "here are the new events" digest: every account holder gets one email
// listing the public events posted in the last 7 days. Sends nothing when no
// events were posted. Triggered by pg_cron every Thursday; guarded by
// AUTOMATION_SECRET. verify_jwt=false.
import { hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import { uniqueRecipients } from '../_shared/emailRetry.ts';
import {
  appOrigin, brandedEmail, DETAIL_LABELS, detailRows, emailCard, escapeHtml, formatEventDateLong,
  formatTimeRange, sendBulkEmails,
} from '../_shared/email.ts';

const WINDOW_DAYS = 7;
const MAX_LISTED = 10;       // events shown in full; the rest are counted

// deno-lint-ignore no-explicit-any
type EventRow = any;

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const svc = serviceClient();

    const now = new Date();
    const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
    const today = now.toISOString().split('T')[0];

    // Same visibility rule as the Discover tab: published and either public or
    // listed on Discover. Only upcoming events — nothing that already happened.
    const { data: events, error: eventsError } = await svc.from('events')
      .select('id, title, date, start_time, end_time, timezone, venue_name, address, cover_image_url, hide_location_until_approved')
      .eq('status', 'published')
      .or('is_public.eq.true,discoverable.eq.true')
      .gte('published_at', since)
      .gte('date', today)
      .order('date', { ascending: true })
      .order('start_time', { ascending: true });
    if (eventsError) throw new Error(eventsError.message);
    if (!events?.length) return json({ ok: true, skipped: 'no new events' });

    // Every account, read in pages: one request returns at most 1000 rows and
    // drops the rest with no error. Oldest account first (id breaks ties), so
    // the order is stable from page to page and from one run to the next.
    const users = await selectAll<{ email: string | null; full_name: string | null }>((from, to) =>
      svc.from('profiles')
        .select('email, full_name')
        .is('banned_at', null)
        .order('created_at', { ascending: true }).order('id', { ascending: true })
        .range(from, to));
    const recipients = uniqueRecipients(users) as { email: string; full_name: string | null }[];
    if (!recipients.length) return json({ ok: true, events: events.length, skipped: 'no recipients' });

    const bodyHtml = digestBody(events);
    const subject = events.length === 1
      ? `New this week: ${events[0].title}`
      : `${events.length} new events posted this week`;

    const { sent, skipped, failed } = await sendBulkEmails(recipients.map((user) => ({
      to: user.email,
      subject,
      html: brandedEmail({
        kicker: 'New This Week',
        title: events.length === 1 ? 'A new event just dropped' : `${events.length} new events posted`,
        subtitle: `${user.full_name ? `Hi ${user.full_name}, these` : 'These'} are recently posted events that we think you'd enjoy.`,
        bodyHtml,
        buttons: [{ label: 'Browse all events', href: `${appOrigin()}/guest?tab=discover` }],
        footnote: 'You get this once a week, only when new events have been posted.',
      }),
    })), { idempotencyScope: `digest:${today}` });

    console.log(`sendNewEventsDigest: events=${events.length} recipients=${recipients.length} sent=${sent} skipped=${skipped} failed=${failed}`);
    return json({ ok: true, events: events.length, recipients: recipients.length, sent, skipped, failed });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

function digestBody(events: EventRow[]): string {
  const origin = appOrigin();
  const cards = events.slice(0, MAX_LISTED).map((event) => {
    const url = `${origin}/event/${event.id}`;
    const cover = event.cover_image_url
      ? `<img src="${escapeHtml(event.cover_image_url)}" alt="${escapeHtml(event.title)}" style="display:block;width:100%;max-height:180px;object-fit:cover;border-radius:12px;margin-bottom:12px;">`
      : '';
    return emailCard(null, `${cover}
      <p style="margin:0 0 8px;font-size:17px;font-weight:700;color:#ffffff;">
        <a href="${url}" style="color:#ffffff;text-decoration:none;">${escapeHtml(event.title)}</a>
      </p>
      ${detailRows([
        [DETAIL_LABELS.date, formatEventDateLong(event.date)],
        [DETAIL_LABELS.time, formatTimeRange(event)],
        // Don't broadcast the venue/address of an event whose host chose to
        // hide the location until a guest is approved — digest recipients are
        // not approved guests.
        ...(event.hide_location_until_approved
          ? [[DETAIL_LABELS.location, 'Revealed once the host approves you'] as [string, unknown]]
          : [
              [DETAIL_LABELS.venue, event.venue_name] as [string, unknown],
              [DETAIL_LABELS.address, event.address] as [string, unknown],
            ]),
      ])}
      <p style="margin:12px 0 0;"><a href="${url}" style="color:#a78bfa;font-weight:600;text-decoration:none;">View event →</a></p>`);
  }).join('');
  const more = events.length > MAX_LISTED
    ? `<p style="margin:16px 0 0;text-align:center;color:#b0b0c8;font-size:14px;">…and ${events.length - MAX_LISTED} more on Discover.</p>`
    : '';
  return cards + more;
}
