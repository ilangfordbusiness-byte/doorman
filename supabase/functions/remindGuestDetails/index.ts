// Emails guests who asked through a guestlist link and whose account has no
// phone number or Instagram: accounts made before the link asked for them.
// Called by the host's guestlist link sheet.
//
//   { event_id, count_only: true } -> { missing, due }
//   { event_id }                   -> { missing, due, sent, skipped, failed, reason? }
//
// `missing` is everyone with a detail missing; `due` is those not emailed
// about this event in the last REMIND_AFTER_MS.
//
// - Only a manager of the event (SQL is_event_manager, asked as the caller).
// - The caller never names the recipients: they come from the database.
// - Claimed before the send (guestlist_entries.details_emailed_at).
// - Sent as bulk mail, so an address that opted out is skipped.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { chunk, getCaller, json, preflight, selectAll, serviceClient } from '../_shared/db.ts';
import {
  appOrigin, brandedEmail, DETAIL_LABELS, detailRows, emailCard, escapeHtml, formatEventDateLong,
  formatTimeRange, normalizeEmail, sendBulkEmails,
} from '../_shared/email.ts';
import { eventZone, localDate } from '../_shared/eventTime.ts';
import { inviteBlocked, isEmail } from '../_shared/guestInvite.ts';
import { missingDetails, REMIND_AFTER_MS, REMIND_STATUSES, reminderCopy } from '../_shared/detailsReminder.ts';

type Entry = { id: string; guest_user_id: string; status: string; details_emailed_at: string | null };
type Profile = { id: string; email: string; full_name: string | null; phone: string | null; instagram: string | null };

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    const user = await getCaller(req, svc);
    if (!user) return json({ error: 'Unauthorized' }, 401);
    const body = await req.json().catch(() => ({}));
    const eventId = String(body.event_id || '');
    if (!eventId) return json({ error: 'event_id is required' }, 400);

    const asCaller = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      auth: { persistSession: false },
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    });
    const { data: manager, error: managerError } = await asCaller.rpc('is_event_manager', { eid: eventId });
    if (managerError || manager !== true) return json({ error: 'Forbidden' }, 403);

    const { data: event } = await svc.from('events').select('*').eq('id', eventId).single();
    if (!event) return json({ error: 'Event not found' }, 404);

    const entries = await selectAll<Entry>((from, to) =>
      svc.from('guestlist_entries').select('id, guest_user_id, status, details_emailed_at')
        .eq('event_id', eventId).not('guest_link_id', 'is', null).not('guest_user_id', 'is', null)
        .is('order_id', null).in('status', REMIND_STATUSES).order('id').range(from, to));
    const people = new Map<string, Profile>();
    for (const part of chunk([...new Set(entries.map((e) => e.guest_user_id))], 100)) {
      const { data, error } = await svc.from('profiles')
        .select('id, email, full_name, phone, instagram').in('id', part).is('banned_at', null);
      if (error) throw new Error(error.message);
      for (const p of (data ?? []) as Profile[]) if (missingDetails(p) && isEmail(p.email)) people.set(p.id, p);
    }
    const missing = entries.filter((e) => people.has(e.guest_user_id));
    const cutoff = new Date(Date.now() - REMIND_AFTER_MS).toISOString();
    const due = missing.filter((e) => !e.details_emailed_at || Date.parse(e.details_emailed_at) < Date.parse(cutoff));
    const counts = { missing: missing.length, due: due.length };
    if (body.count_only === true) return json(counts);

    const blocked = inviteBlocked(event, localDate(eventZone(event), new Date()));
    if (blocked) return json({ ...counts, sent: 0, skipped: due.length, failed: 0, reason: 'This event is over or not live, so no emails were sent.' });

    const details = emailCard('Event Details', detailRows([
      [DETAIL_LABELS.date, formatEventDateLong(event.date)],
      [DETAIL_LABELS.time, formatTimeRange(event)],
      // Not everyone here is approved, so a hidden location stays out.
      ...(event.hide_location_until_approved ? [] : [[DETAIL_LABELS.venue, event.venue_name] as [string, unknown]]),
    ]));
    // Signed in or not, this page asks for what is missing (PhoneSetupGate),
    // in the browser and in the app.
    const href = `${appOrigin()}/guest?tab=invites`;

    let sent = 0;
    let skipped = 0;
    let failed = 0;
    for (const part of chunk(due, 100)) {
      // Claim: of two calls at the same time, one gets the row.
      const { data: won, error: claimError } = await svc.from('guestlist_entries')
        .update({ details_emailed_at: new Date().toISOString() })
        .in('id', part.map((e) => e.id))
        .or(`details_emailed_at.is.null,details_emailed_at.lt."${cutoff}"`)
        .select('id');
      if (claimError) throw new Error(claimError.message);
      const wonIds = new Set((won ?? []).map((r) => r.id));
      const claimed = part.filter((e) => wonIds.has(e.id));
      if (!claimed.length) continue;

      const result = await sendBulkEmails(claimed.map((e) => {
        const p = people.get(e.guest_user_id)!;
        const copy = reminderCopy({
          guestName: p.full_name, missing: missingDetails(p),
          approved: ['approved', 'invited'].includes(e.status),
        });
        return {
          to: normalizeEmail(p.email),
          subject: copy.subject,
          html: brandedEmail({
            kicker: 'Guestlist',
            title: event.title,
            subtitle: copy.subtitle,
            bodyHtml: `${emailCard(null, `<p style="margin:0;font-size:16px;color:#ffffff;line-height:1.6;">${escapeHtml(copy.body)}</p><p style="margin:8px 0 0;font-size:14px;color:#b0b0c8;">${escapeHtml(copy.note)}</p>`)}${details}`,
            buttons: [{ label: 'Finish my account', href }],
            footnote: `Sign in with ${escapeHtml(normalizeEmail(p.email))}`,
          }),
        };
      }));
      sent += result.sent;
      skipped += result.skipped;
      failed += result.failed;

      // Nothing went out: give the claims back, so the host can try again.
      if (result.sent === 0 && result.failed > 0) {
        for (const e of claimed) {
          await svc.from('guestlist_entries').update({ details_emailed_at: e.details_emailed_at }).eq('id', e.id);
        }
      }
    }
    return json({ ...counts, sent, skipped, failed });
  } catch (error) {
    console.error('remindGuestDetails error:', error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
