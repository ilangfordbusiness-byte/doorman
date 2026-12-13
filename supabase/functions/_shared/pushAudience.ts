// Who gets a push about one event: users with a device who do not already
// have a guest-list entry for it. Every ticket is a guest-list entry (bought,
// comp, added by the host, transferred in), so this is also "no ticket".
//
// The work is one set-based query, the SQL function push_users_without_entry
// (migration 20261213120000): an entry belongs to a user by guest_user_id, or
// by email ignoring case when the entry has no user id; never by phone (same
// rule as owner.ts). It also leaves out banned accounts and anyone in a block
// with the event's host.
//
// Give the result to sendPushToUsers (push.ts), which finds the devices,
// sends, and removes dead tokens.

// deno-lint-ignore no-explicit-any
type Svc = any;

// An entry in one of these is a ticket or a place on the list.
export const HOLDING_STATUSES = ['invited', 'approved', 'checked_in'];
// Every entry, whatever came of it. For "do not tell people who already know
// this event": someone who asked to join, was refused or gave the ticket away
// has seen it.
export const ANY_ENTRY_STATUSES = [
  'invited', 'requested', 'approved', 'denied', 'waitlist', 'checked_in', 'revoked',
];

export interface AudienceOptions {
  statuses?: string[];   // entry statuses that take a user out; default HOLDING_STATUSES
  exclude?: string[];    // user ids to leave out as well (for example the host)
}

// User ids, each one time. Throws when the query fails: the caller decides
// what a failed audience means (for a push: send nothing).
export async function usersWithoutEntry(
  svc: Svc, eventId: string, opts: AudienceOptions = {},
): Promise<string[]> {
  const { data, error } = await svc.rpc('push_users_without_entry', {
    p_event_id: eventId,
    p_statuses: opts.statuses ?? HOLDING_STATUSES,
    p_exclude: (opts.exclude ?? []).filter(Boolean),
  });
  if (error) throw new Error(`push audience: ${error.message}`);
  return Array.isArray(data) ? data.map(String) : [];
}
