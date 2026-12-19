// The words of the "you're on the list" push. No Deno APIs, so the unit tests
// (tests/unit/approvedPushCopy.test.mjs) load it as is.
//
//   title  "You're on the list"
//   body   "Warehouse Sessions · Sat 13 Dec, 21:00 GMT. Tap for your pass."
import { clean, clip, eventWhen } from './eventPushCopy.ts';

// deno-lint-ignore no-explicit-any
type EventRow = any;

const NAME_MAX = 80;

export function approvedPushCopy(event: EventRow): { title: string; body: string } {
  const what = [clip(clean(event?.title), NAME_MAX), eventWhen(event)].filter(Boolean).join(' · ');
  return {
    title: 'You’re on the list',
    body: what ? `${what}. Tap for your pass.` : 'Tap for your pass.',
  };
}
