// Emails approved guestlist guests their ticket: the QR code, the event details,
// a link to the pass and "Add to Apple Wallet". A guest approved from a
// guestlist link gets no email (the link page shows the answer), so this is
// how the host sends them their tickets. Called by the guestlist link sheet.
//
//   { event_id, count_only: true } -> { approved, due }
//   { event_id }                   -> { approved, due, sent, failed, left, reason? }
//
// `approved` is every approved guest with no order (a bought ticket has its own
// email); `due` is those never emailed their pass. One call sends at most
// PER_CALL emails and says how many are `left`, so the page calls again.
//
// - Only a manager of the event (SQL is_event_manager, asked as the caller).
// - The caller never names the recipients: they come from the database.
// - Claimed before the send (guestlist_entries.invite_emailed_at, the column
//   sendGuestInvite uses for "emailed their pass"): one email per entry, ever.
// - The QR code is inside the email (an inline image), never loaded from
//   another website: spam filters distrust remote images on other domains,
//   and the code is the ticket.
// - Sent one at a time, as transactional mail (it is their ticket).
import { createClient } from 'npm:@supabase/supabase-js@2';
import QRCode from 'npm:qrcode@1.5.4';
import { getCaller, json, preflight, selectAll, serviceClient } from '../_shared/db.ts';
import { normalizeEmail, sendEmail } from '../_shared/email.ts';
import { eventZone, localDate } from '../_shared/eventTime.ts';
import { inviteBlocked, isEmail } from '../_shared/guestInvite.ts';
import { buildQrPayload, buildTicketEmailHtml } from '../_shared/tickets.ts';

const PER_CALL = 25;

type Entry = {
  id: string; event_id: string; guest_email: string | null; guest_name: string | null;
  qr_secret: string; invite_emailed_at: string | null;
};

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

    const entries = (await selectAll<Entry>((from, to) =>
      svc.from('guestlist_entries')
        .select('id, event_id, guest_email, guest_name, qr_secret, invite_emailed_at')
        .eq('event_id', eventId).eq('status', 'approved').is('order_id', null)
        .order('id').range(from, to))).filter((e) => isEmail(e.guest_email));
    const due = entries.filter((e) => !e.invite_emailed_at);
    const counts = { approved: entries.length, due: due.length };
    if (body.count_only === true) return json(counts);

    if (event.live_qr) {
      return json({ ...counts, sent: 0, failed: 0, left: 0, reason: 'This event uses live passes, which only work in the app, so no tickets were emailed.' });
    }
    const blocked = inviteBlocked(event, localDate(eventZone(event), new Date()));
    if (blocked) return json({ ...counts, sent: 0, failed: 0, left: 0, reason: 'This event is over or not live, so no tickets were emailed.' });

    // One email per address: someone with two places gets both codes in it.
    const byEmail = new Map<string, Entry[]>();
    for (const e of due) {
      const to = normalizeEmail(e.guest_email!);
      byEmail.set(to, [...(byEmail.get(to) ?? []), e]);
    }
    const groups = [...byEmail.entries()];
    const now = groups.slice(0, PER_CALL);

    let sent = 0;
    let failed = 0;
    for (const [to, group] of now) {
      // Claim: of two calls at the same time, one gets the row.
      const { data: won, error: claimError } = await svc.from('guestlist_entries')
        .update({ invite_emailed_at: new Date().toISOString() })
        .in('id', group.map((e) => e.id)).is('invite_emailed_at', null).select('id');
      if (claimError) throw new Error(claimError.message);
      const wonIds = new Set((won ?? []).map((r) => r.id));
      const mine = group.filter((e) => wonIds.has(e.id));
      if (!mine.length) continue;

      const attachments = await Promise.all(mine.map(async (e, i) => ({
        filename: `ticket-${i + 1}.png`,
        content_id: `ticket-qr-${i + 1}`,
        content: (await QRCode.toDataURL(buildQrPayload(e), { width: 300, margin: 2 })).split(',')[1],
      })));
      const html = buildTicketEmailHtml(mine, event, null, (_e, i) => `cid:ticket-qr-${i + 1}`);
      const result = await sendEmail({
        to,
        subject: mine.length > 1 ? `Your ${mine.length} tickets for ${event.title}` : `Your ticket for ${event.title}`,
        html,
        attachments,
      });
      if (result.sent) {
        sent += 1;
      } else {
        failed += 1;
        // Not sent: give the claim back, so the host can try again.
        await svc.from('guestlist_entries').update({ invite_emailed_at: null }).in('id', mine.map((e) => e.id));
      }
    }
    return json({ ...counts, sent, failed, left: groups.length - now.length });
  } catch (error) {
    console.error('emailGuestTickets error:', error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
