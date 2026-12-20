// Rules and words of the "finish your account" email (remindGuestDetails). No
// imports and no Deno APIs, so tests/unit/detailsReminder.test.mjs loads it.

// The same guest is not emailed again about one event inside this time.
export const REMIND_AFTER_MS = 24 * 60 * 60_000;
// Guests who still want to come. Checked in or turned down: nothing to finish.
export const REMIND_STATUSES = ['requested', 'waitlist', 'approved', 'invited'];

// What the account still needs, in words, or "" when it has both.
export function missingDetails(p: { phone?: unknown; instagram?: unknown }): string {
  return [
    !String(p.phone ?? '').trim() && 'phone number',
    !String(p.instagram ?? '').trim() && 'Instagram',
  ].filter(Boolean).join(' and ');
}

// Plain text: the caller escapes what goes into HTML. It must not promise a
// place to someone the host has not approved.
export function reminderCopy(opts: {
  guestName?: string | null; missing: string; approved: boolean;
}) {
  const first = opts.guestName?.trim().split(/\s+/)[0];
  return {
    // Short enough to show whole on a phone; the event is the email's title.
    subject: opts.approved ? 'Finish your account to open your ticket' : 'Finish your guestlist request',
    subtitle: `${first ? `Hi ${first}, your` : 'Your'} account isn't finished yet.`,
    body: opts.approved
      ? `You're on the guestlist. Add your ${opts.missing} to open your ticket.`
      : `You asked to join the guestlist. Add your ${opts.missing} so the host knows who you are.`,
    note: 'It takes less than a minute.',
  };
}
