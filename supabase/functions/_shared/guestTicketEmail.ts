// Emailing approved guestlist guests their ticket: the QR code, the event
// details, a link to the pass and "Add to Apple Wallet". Sent by
// notifyGuestApproved, automatically, when the host approves a request.
//
// - Only approved entries with no order (a bought ticket has its own email).
// - Claimed before the send (guestlist_entries.invite_emailed_at, the column
//   sendGuestInvite uses for "emailed their pass"): one email per entry, ever.
//   A failed send gives the claim back.
// - The QR code is inside the email (an inline image), never loaded from
//   another website: spam filters distrust remote images on other domains,
//   and the code is the ticket.
// - One email per address: several places means several codes in one email.
// - Transactional mail (it is their ticket), sent a few at a time.
//
// Removing a guest later sends nothing: the door checks the entry's status on
// every scan, so the emailed code, a screenshot and a Wallet pass stop working.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import QRCode from 'npm:qrcode@1.5.4';
import { normalizeEmail, sendEmail } from './email.ts';
import { isEmail } from './guestInvite.ts';
import { buildQrPayload, buildTicketEmailHtml } from './tickets.ts';

export type TicketEntry = {
  id: string; event_id: string; guest_email: string | null; guest_name: string | null;
  qr_secret: string; invite_emailed_at: string | null;
};

export const TICKET_ENTRY_COLUMNS = 'id, event_id, guest_email, guest_name, qr_secret, invite_emailed_at';

// Resend allows 10 requests a second for the whole team; sendEmail retries a 429.
const AT_ONCE = 3;

// Entries not emailed yet, grouped by address, in a stable order.
export function ticketGroups(entries: TicketEntry[]): [string, TicketEntry[]][] {
  const byEmail = new Map<string, TicketEntry[]>();
  for (const e of entries) {
    if (e.invite_emailed_at || !isEmail(e.guest_email)) continue;
    const to = normalizeEmail(e.guest_email!);
    byEmail.set(to, [...(byEmail.get(to) ?? []), e]);
  }
  return [...byEmail.entries()];
}

// Why an event's tickets are not emailed, or null. A live-QR event's code
// rotates in the app, so an emailed code would not get in.
// deno-lint-ignore no-explicit-any
export function ticketEmailBlocked(event: any): string | null {
  if (event.live_qr) return 'This event uses live passes, which only work in the app, so no tickets were emailed.';
  return null;
}

// Sends one email per group. Returns how many emails went out and failed.
export async function emailTickets(
  // deno-lint-ignore no-explicit-any
  svc: SupabaseClient, event: any, groups: [string, TicketEntry[]][],
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  const queue = [...groups];
  async function worker() {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const r = await emailOne(svc, event, next[0], next[1]);
      if (r === 'sent') sent += 1;
      else if (r === 'failed') failed += 1;
    }
  }
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, worker));
  return { sent, failed };
}

async function emailOne(
  // deno-lint-ignore no-explicit-any
  svc: SupabaseClient, event: any, to: string, group: TicketEntry[],
): Promise<'sent' | 'failed' | 'none'> {
  // Claim: of two senders at the same time, one gets the row. Only entries
  // still approved with no order: a guest removed in the meantime is skipped.
  const { data: won, error: claimError } = await svc.from('guestlist_entries')
    .update({ invite_emailed_at: new Date().toISOString() })
    .in('id', group.map((e) => e.id)).is('invite_emailed_at', null)
    .eq('status', 'approved').is('order_id', null).select('id');
  if (claimError) throw new Error(claimError.message);
  const wonIds = new Set((won ?? []).map((r) => r.id));
  const mine = group.filter((e) => wonIds.has(e.id));
  if (!mine.length) return 'none';

  const attachments = await Promise.all(mine.map(async (e, i) => ({
    filename: `ticket-${i + 1}.png`,
    content_id: `ticket-qr-${i + 1}`,
    content: (await QRCode.toDataURL(buildQrPayload(e), { width: 300, margin: 2 })).split(',')[1],
  })));
  const result = await sendEmail({
    to,
    subject: mine.length > 1 ? `Your ${mine.length} tickets for ${event.title}` : `Your ticket for ${event.title}`,
    html: buildTicketEmailHtml(mine, event, null, (_e, i) => `cid:ticket-qr-${i + 1}`),
    attachments,
  });
  if (result.sent) return 'sent';
  // Not sent: give the claim back.
  await svc.from('guestlist_entries').update({ invite_emailed_at: null }).in('id', mine.map((e) => e.id));
  return 'failed';
}
