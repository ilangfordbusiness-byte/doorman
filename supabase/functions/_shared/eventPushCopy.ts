// The words of the new-event push. No Deno APIs, so the unit tests
// (tests/unit/eventPushCopy.test.mjs) load it as is.
//
//   title  the event's name
//   body   "Sat 13 Dec, 21:00 GMT · Fabric"
//
// events.date and events.start_time are already the wall clock of the event's
// own zone (events.timezone), so they are printed as written and labelled
// with that zone; nothing is converted to the server's or the reader's zone.
import { timeZoneSuffix } from './eventTime.ts';

// deno-lint-ignore no-explicit-any
type EventRow = any;

const TITLE_MAX = 80;
const PLACE_MAX = 80;

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export const clean = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();

// "Sat 13 Dec" from "2026-12-13"; '' when the date cannot be read.
export function shortEventDate(date: unknown): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date ?? ''));
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (Number.isNaN(d.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short',
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.weekday} ${parts.day} ${parts.month}`;
}

// "Sat 13 Dec, 21:00 GMT"
export function eventWhen(event: EventRow): string {
  const time = typeof event?.start_time === 'string' && event.start_time
    ? `${event.start_time.slice(0, 5)}${timeZoneSuffix(event)}` : '';
  return [shortEventDate(event?.date), time].filter(Boolean).join(', ');
}

export function newEventPushCopy(event: EventRow): { title: string; body: string } {
  const when = eventWhen(event);
  // A host can hide the location until a guest is approved; the people this
  // push goes to are not approved guests.
  const place = event?.hide_location_until_approved
    ? '' : clip(clean(event?.venue_name) || clean(event?.address), PLACE_MAX);
  return {
    title: clip(clean(event?.title) || 'New event', TITLE_MAX),
    body: [when, place].filter(Boolean).join(' · ') || 'New event on DoorMan',
  };
}
