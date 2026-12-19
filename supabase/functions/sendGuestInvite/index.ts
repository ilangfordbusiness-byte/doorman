// Emails people a manager put on the guestlist: who invited them, when and
// where, and a link to their pass. Called by the guestlist page after an add,
// and by its "send" and "send again" buttons.
//
//   { event_id, entry_ids, resend? } -> { sent, skipped, failed, reason? }
//
// - Only a manager of the event (SQL is_event_manager, asked as the caller).
// - Only entries of that event that are `invited`, have an email and did not
//   come from an order (a bought ticket has its own email).
// - Claimed before the send (guestlist_entries.invite_emailed_at): an entry is
//   emailed once, and again only with `resend` after RESEND_AFTER_MS.
// - Sent as bulk mail, so an address that opted out is skipped.
// - The limits and the words are in _shared/guestInvite.ts.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { chunk, getCaller, json, preflight, serviceClient } from '../_shared/db.ts';
import {
  appOrigin, brandedEmail, DETAIL_LABELS, detailRows, emailCard, escapeHtml, formatEventDateLong,
  formatTimeRange, normalizeEmail, sendBulkEmails,
} from '../_shared/email.ts';
import { eventZone, localDate } from '../_shared/eventTime.ts';
import {
  inviteBlocked, inviteCopy, isEmail, MAX_INVITES_PER_DAY, RESEND_AFTER_MS,
} from '../_shared/guestInvite.ts';

type Entry = { id: string; guest_email: string; guest_name: string | null; invite_emailed_at: string | null };

async function isEventManager(req: Request, eventId: string): Promise<boolean> {
  const asCaller = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    {
      auth: { persistSession: false },
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    },
  );
  const { data, error } = await asCaller.rpc('is_event_manager', { eid: eventId });
  if (error) console.log('is_event_manager failed:', error.message);
  return !error && data === true;
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    const user = await getCaller(req, svc);
    if (!user) return json({ error: 'Unauthorized' }, 401);

    const body = await req.json().catch(() => ({}));
    const eventId = String(body.event_id || '');
    const ids: string[] = Array.isArray(body.entry_ids) ? [...new Set<string>(body.entry_ids.map(String))] : [];
    const resend = body.resend === true;
    if (!eventId || !ids.length) return json({ error: 'event_id and entry_ids are required' }, 400);
    if (ids.length > MAX_INVITES_PER_DAY) return json({ error: `Send at most ${MAX_INVITES_PER_DAY} at a time` }, 400);
    if (!(await isEventManager(req, eventId))) return json({ error: 'Forbidden' }, 403);

    const { data: event } = await svc.from('events').select('*').eq('id', eventId).single();
    if (!event) return json({ error: 'Event not found' }, 404);
    const blocked = inviteBlocked(event, localDate(eventZone(event), new Date()));
    if (blocked) return json({ sent: 0, skipped: ids.length, failed: 0, reason: blocked });

    const { count, error: countError } = await svc.from('guestlist_entries')
      .select('id, events!inner(host_id)', { count: 'exact', head: true })
      .eq('events.host_id', event.host_id)
      .gte('invite_emailed_at', new Date(Date.now() - 86_400_000).toISOString());
    if (countError) throw new Error(countError.message);
    if ((count ?? 0) + ids.length > MAX_INVITES_PER_DAY) {
      return json({
        sent: 0, skipped: ids.length, failed: 0,
        reason: `You can email ${MAX_INVITES_PER_DAY} invites in 24 hours. Try again later.`,
      });
    }

    // The name the event page shows: the business, or the host.
    let hostName = '';
    if (event.business_id) {
      const { data: b } = await svc.from('business_accounts').select('business_name').eq('id', event.business_id).maybeSingle();
      hostName = b?.business_name ?? '';
    }
    if (!hostName && event.host_id) {
      const { data: h } = await svc.from('profiles').select('full_name').eq('id', event.host_id).maybeSingle();
      hostName = h?.full_name ?? '';
    }

    const details = emailCard('Event Details', detailRows([
      [DETAIL_LABELS.date, formatEventDateLong(event.date)],
      [DETAIL_LABELS.time, formatTimeRange(event)],
      // Like the reminders: an invited guest is not "approved", so a hidden
      // location stays out of the email.
      ...(event.hide_location_until_approved ? [] : [
        [DETAIL_LABELS.venue, event.venue_name] as [string, unknown],
        [DETAIL_LABELS.address, event.address] as [string, unknown],
      ]),
      [DETAIL_LABELS.dressCode, event.dress_code],
      [DETAIL_LABELS.entryNotes, event.entry_notes],
    ]));
    const passUrl = `${appOrigin()}/pass/${event.id}`;
    const eventUrl = `${appOrigin()}/event/${event.id}`;

    let sent = 0;
    let failed = 0;
    const mailed = new Set<string>(); // one email per address in this call
    for (const part of chunk(ids, 100)) {
      const { data: rows, error } = await svc.from('guestlist_entries')
        .select('id, guest_email, guest_name, invite_emailed_at')
        .in('id', part).eq('event_id', eventId).eq('status', 'invited').is('order_id', null);
      if (error) throw new Error(error.message);
      const cutoff = new Date(Date.now() - RESEND_AFTER_MS).toISOString();
      const due = ((rows ?? []) as Entry[]).filter((e) => isEmail(e.guest_email)
        && (!e.invite_emailed_at || (resend && Date.parse(e.invite_emailed_at) < Date.parse(cutoff))));
      if (!due.length) continue;

      // Claim: of two calls at the same time, one gets the row.
      const claim = svc.from('guestlist_entries')
        .update({ invite_emailed_at: new Date().toISOString() })
        .in('id', due.map((e) => e.id));
      const { data: won, error: claimError } = await (resend
        ? claim.or(`invite_emailed_at.is.null,invite_emailed_at.lt."${cutoff}"`)
        : claim.is('invite_emailed_at', null)).select('id');
      if (claimError) throw new Error(claimError.message);
      const wonIds = new Set((won ?? []).map((r) => r.id));
      const claimed = due.filter((e) => wonIds.has(e.id));
      const batch = claimed.filter((e) => {
        const to = normalizeEmail(e.guest_email);
        if (mailed.has(to)) return false;
        mailed.add(to);
        return true;
      });
      if (!batch.length) continue;

      const { data: accounts } = await svc.from('profiles').select('email')
        .in('email', batch.map((e) => normalizeEmail(e.guest_email)));
      const known = new Set((accounts ?? []).map((a) => normalizeEmail(a.email)));

      const result = await sendBulkEmails(batch.map((e) => {
        const to = normalizeEmail(e.guest_email);
        const copy = inviteCopy({
          eventTitle: event.title, hostName, guestName: e.guest_name, guestEmail: to,
          isPaid: !!event.is_paid, hasAccount: known.has(to),
        });
        return {
          to,
          subject: copy.subject,
          html: brandedEmail({
            kicker: 'Guestlist',
            title: event.title,
            subtitle: copy.subtitle,
            bodyHtml: `${details}${emailCard(null, [copy.body, copy.access].map((t, i) =>
              `<p style="margin:${i ? '10px' : '0'} 0 0;font-size:14px;color:#e8e8f0;line-height:1.7;">${escapeHtml(t)}</p>`).join(''))}`,
            buttons: [
              { label: 'Open my pass', href: passUrl },
              { label: 'Event details', href: eventUrl, secondary: true },
            ],
          }),
        };
      }));
      sent += result.sent;
      failed += result.failed;

      // Nothing went out: give the claims back, so the host can try again.
      if (result.sent === 0 && result.failed > 0) {
        for (const e of claimed) {
          await svc.from('guestlist_entries')
            .update({ invite_emailed_at: e.invite_emailed_at }).eq('id', e.id);
        }
      }
    }
    return json({ sent, failed, skipped: ids.length - sent - failed });
  } catch (error) {
    console.error('sendGuestInvite error:', error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
