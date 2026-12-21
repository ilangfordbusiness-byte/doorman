// "You're on the list": when a host approves guests who asked to come, each of
// them with the app gets one push that opens their pass, and each of them gets
// their ticket by email (QR code, details, Apple Wallet; see
// _shared/guestTicketEmail.ts, which emails an entry once, ever).
//
// Called by the database trigger guestlist_entries_approved_push through
// pg_net, one time per approval statement ("Approve all" is one call).
// Guarded by AUTOMATION_SECRET. verify_jwt=false. Body: { batch_id }.
//
// The database decides who gets it and that it is sent once (migration
// 20261226120000): take_guest_approval_push gives a batch out one time, so a
// second call sends nothing. The batch is taken before the send, so a failed
// send is not tried again.
import { hasAutomationSecret, json, serviceClient } from '../_shared/db.ts';
import { approvedPushCopy } from '../_shared/approvedPushCopy.ts';
import { sendPushToUsers } from '../_shared/push.ts';
import {
  emailTickets, TICKET_ENTRY_COLUMNS, ticketEmailBlocked, type TicketEntry, ticketGroups,
} from '../_shared/guestTicketEmail.ts';

// The batch's entries that are still approved with no order: their ticket email.
// deno-lint-ignore no-explicit-any
async function emailBatchTickets(svc: any, batchId: string, event: any): Promise<string> {
  if (ticketEmailBlocked(event)) return 'live passes';
  const { data: rows, error } = await svc.from('guestlist_approval_pushes').select('entry_id').eq('batch_id', batchId);
  if (error) throw new Error(error.message);
  const ids = (rows ?? []).map((r: { entry_id: string }) => r.entry_id);
  if (!ids.length) return 'none';
  const { data: entries, error: entriesError } = await svc.from('guestlist_entries').select(TICKET_ENTRY_COLUMNS)
    .in('id', ids).eq('status', 'approved').is('order_id', null);
  if (entriesError) throw new Error(entriesError.message);
  const r = await emailTickets(svc, event, ticketGroups((entries ?? []) as TicketEntry[]));
  return JSON.stringify(r);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const body = await req.json().catch(() => ({}));
    const batchId = typeof body?.batch_id === 'string' ? body.batch_id : '';
    if (!UUID.test(batchId)) return json({ error: 'batch_id is required' }, 400);

    const svc = serviceClient();
    const { data: take, error: takeError } = await svc.rpc('take_guest_approval_push', { p_batch_id: batchId });
    if (takeError) throw new Error(`take failed: ${takeError.message}`);
    if (take?.outcome !== 'send') return json({ ok: true, skipped: take?.outcome ?? 'unknown' });

    const { data: event, error: eventError } = await svc.from('events')
      .select('*')
      .eq('id', take.event_id).maybeSingle();
    if (eventError || !event) {
      console.log(`notifyGuestApproved: batch ${batchId} taken, nothing sent: ${eventError?.message ?? 'no event'}`);
      return json({ ok: false, taken: true, error: 'event not read' });
    }

    const users: string[] = take.user_ids ?? [];
    const result = await sendPushToUsers(svc, users, {
      ...approvedPushCopy(event),
      url: `/pass/${event.id}`,
      threadId: event.id,
      collapseId: `approved:${event.id}`,
      ttlSeconds: 12 * 3600,
    });
    console.log(`notifyGuestApproved: event=${event.id} users=${users.length} ${JSON.stringify(result)}`);

    // The emails can take longer than the database waits for this call
    // (pg_net), so they run after the answer. A failure here never undoes the
    // push.
    const emails = emailBatchTickets(svc, batchId, event)
      .then((r) => console.log(`notifyGuestApproved: event=${event.id} ticket emails ${r}`))
      .catch((e) => console.log('notifyGuestApproved ticket emails failed', e instanceof Error ? e.message : String(e)));
    // deno-lint-ignore no-explicit-any
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(emails);
    else await emails;
    return json({ ok: !result.skipped, taken: true, users: users.length, result });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log('notifyGuestApproved error', msg);
    return json({ error: msg }, 500);
  }
});
