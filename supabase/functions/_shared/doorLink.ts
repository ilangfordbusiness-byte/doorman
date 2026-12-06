// Door scanner links: a link that lets its holder scan tickets for ONE event
// with no account. The token in the link is the permission. Rows live in
// event_door_links, which only the service role can read.
//
// When a link works (checked on every request, from the rows as they are now):
//   - the token is one we made (32 random bytes, base64url) and has a row
//   - the link is not revoked
//   - the event exists and is not cancelled
//   - now is not later than DOOR_LINK_GRACE_HOURS after the event ends
//     (eventEndUtc: the end time on the event's own clock; an end time at or
//     before the start time is on the next day; with no end time the event
//     ends at the end of its day)
// There is no "not before" limit: staff must be able to open and test the link
// before the doors open.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { eventEndUtc } from './eventTime.ts';

// Request header that carries the token to validateQR.
export const DOOR_LINK_HEADER = 'x-door-link';
export const DOOR_LINK_GRACE_HOURS = 12;

// Exactly what newDoorToken makes. The 4-digit events.staff_code, an empty
// value and anything oversized fail here, before any database read.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function parseDoorToken(raw: unknown): string | null {
  return typeof raw === 'string' && TOKEN_RE.test(raw) ? raw : null;
}

// 32 random bytes as base64url with no padding: 43 characters.
export function newDoorToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// deno-lint-ignore no-explicit-any
export function doorLinkExpiresAt(event: any): Date {
  return new Date(eventEndUtc(event).getTime() + DOOR_LINK_GRACE_HOURS * 3_600_000);
}

export type DoorLinkState = 'ok' | 'invalid' | 'revoked' | 'cancelled' | 'expired';

// Short texts: the scanner shows them as they are.
export const DOOR_LINK_ERRORS: Record<Exclude<DoorLinkState, 'ok'>, string> = {
  invalid: 'This scanner link is not valid. Ask the host for a new link.',
  revoked: 'This scanner link has been turned off. Ask the host for a new one.',
  cancelled: 'This event was cancelled.',
  expired: 'This scanner link has ended. It worked until 12 hours after the event.',
};

// State of a link row with its event row, at `now`. Pure.
// deno-lint-ignore no-explicit-any
export function doorLinkState(link: any, event: any, now: Date = new Date()): DoorLinkState {
  if (!link || !event) return 'invalid';
  if (link.revoked_at) return 'revoked';
  if (event.status === 'cancelled') return 'cancelled';
  if (now.getTime() > doorLinkExpiresAt(event).getTime()) return 'expired';
  return 'ok';
}

export interface DoorLinkCheck {
  state: DoorLinkState;
  error: string | null;
  // Set when the token has a row, whatever its state.
  // deno-lint-ignore no-explicit-any
  link: any | null;
  // deno-lint-ignore no-explicit-any
  event: any | null;
}

// The answer for a token that is not a link's token.
export function unknownDoorLink(): DoorLinkCheck {
  return { state: 'invalid', error: DOOR_LINK_ERRORS.invalid, link: null, event: null };
}

// Look a token up and say whether it works now. Never throws for a bad token.
export async function resolveDoorLink(svc: SupabaseClient, raw: unknown): Promise<DoorLinkCheck> {
  const bad = unknownDoorLink();
  const token = parseDoorToken(raw);
  if (!token) return bad;
  const { data: link, error: linkErr } = await svc.from('event_door_links')
    .select('id, event_id, label, revoked_at, last_used_at').eq('token', token).maybeSingle();
  if (linkErr) throw new Error(`door link lookup failed: ${linkErr.message}`);
  if (!link) return bad;
  const { data: event, error: eventErr } = await svc.from('events')
    .select('id, title, date, start_time, end_time, timezone, status').eq('id', link.event_id).maybeSingle();
  if (eventErr) throw new Error(`door link event lookup failed: ${eventErr.message}`);
  const state = doorLinkState(link, event);
  return { state, error: state === 'ok' ? null : DOOR_LINK_ERRORS[state], link, event: event ?? null };
}

// HTTP status for a link that does not work: 401 for a token we do not know,
// 403 for a real link that is off.
export function doorLinkStatus(state: DoorLinkState): number {
  return state === 'invalid' ? 401 : 403;
}

// Record that the link was used, at most one write a minute for each link.
// deno-lint-ignore no-explicit-any
export async function touchDoorLink(svc: SupabaseClient, link: any, force = false): Promise<void> {
  const last = link.last_used_at ? Date.parse(link.last_used_at) : 0;
  if (!force && Date.now() - last < 60_000) return;
  const { error } = await svc.from('event_door_links')
    .update({ last_used_at: new Date().toISOString() }).eq('id', link.id);
  if (error) console.log('touchDoorLink failed:', error.message);
}
