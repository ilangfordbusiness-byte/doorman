// Rules and words of the guest invite email (sendGuestInvite). No imports and
// no Deno APIs, so the unit tests (tests/unit/guestInvite.test.mjs) load it.

// The same person is not emailed again about one entry inside this time.
export const RESEND_AFTER_MS = 60 * 60_000;
// Invite emails for all of one host's events in 24 hours. They go to addresses
// the host typed in, so a limit keeps one account from mailing the world.
export const MAX_INVITES_PER_DAY = 1000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const isEmail = (v: unknown): boolean => EMAIL_RE.test(String(v ?? '').trim());

// Why no invite can go out for this event, or null. `today` is YYYY-MM-DD on
// the event's own clock. Yesterday still counts: a club night runs past midnight.
export function inviteBlocked(
  event: { status?: unknown; date?: unknown }, today: string,
): string | null {
  if (event.status === 'draft') return 'Publish the event first, then send the invites.';
  if (event.status !== 'published') return 'This event is not live, so no invites were sent.';
  const day = String(event.date ?? '').slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  if (day && day < yesterday) return 'This event is over, so no invites were sent.';
  return null;
}

// Subject and text. Plain text: the caller escapes what goes into HTML.
export function inviteCopy(opts: {
  eventTitle: string; hostName?: string | null; guestName?: string | null;
  isPaid: boolean; hasAccount: boolean;
}) {
  const host = opts.hostName?.trim();
  const name = opts.guestName?.trim();
  return {
    subject: `You're on the guestlist for ${opts.eventTitle}`,
    subtitle: `${name ? `Hi ${name}, ` : ''}${host ? `${host} has put you` : name ? "you're" : "You're"} on the guestlist.`,
    body: opts.isPaid
      ? "Your entry is covered, so you don't need to buy a ticket. Show your QR pass at the door."
      : 'Show your QR pass at the door.',
    // The email address itself is shown large between these two lines.
    accessLabel: opts.hasAccount ? 'Sign in with this email' : 'Sign up with this email',
    accessNote: opts.hasAccount
      ? 'Your pass is in this account.'
      : 'Your pass is linked to this address, so use exactly this one. It takes a minute.',
  };
}
