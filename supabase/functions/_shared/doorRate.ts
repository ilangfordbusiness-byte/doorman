// Rate limit for requests that come with a door scanner link: validateQR with
// the x-door-link header, and doorLinks `info`. Signed-in callers never come
// here. The counters are in Postgres (door_rate_counters, one row for each key
// and minute) because an edge function isolate does not live long enough to
// count anything itself. One call to the SQL function door_link_rate_gate
// counts the request and gives the answer.
//
// The limits, for one minute:
//   DOOR_LINK_RATE   requests with one link's token. A guest costs two requests
//                    (scan, then check in). One phone at one guest every two
//                    seconds sends 60 a minute, so 300 is five phones at full
//                    speed on the same link. Each link has its own count.
//   DOOR_FAIL_RATE   requests from one address with a token that is not a
//                    link's token. An honest phone sends one of these (a link
//                    that lost characters) and then shows a message.
// A wrong token never blocks a right one: phones on one venue Wi-Fi or mobile
// carrier share an address, so the address count is only for wrong tokens.
//
// If the count itself fails (database error), the request goes on: the link is
// still checked in full by resolveDoorLink, and a door must not stop because a
// counter did.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { parseDoorToken } from './doorLink.ts';

export const DOOR_LINK_RATE = 300;
export const DOOR_FAIL_RATE = 20;
export const DOOR_RATE_ERROR = 'Too many attempts. Wait a moment and try again.';

export type DoorRateAnswer = 'ok' | 'unknown' | 'limited';

// The caller's address as the platform reports it: Cloudflare's header when it
// is there, then the first address in X-Forwarded-For, then X-Real-IP. A caller
// can write X-Forwarded-For, so this is not proof of who they are. It is only
// the counter key for wrong tokens: a caller who fakes it gets a fresh count
// and still has a 256-bit token to guess. It never decides if a link works.
export function clientAddress(req: Request): string {
  const h = req.headers;
  const raw = h.get('cf-connecting-ip') || (h.get('x-forwarded-for') || '').split(',')[0].trim() ||
    h.get('x-real-ip') || '';
  return raw.trim().slice(0, 64) || 'unknown';
}

// Count this request. 'unknown' means the token has no row, so the caller can
// answer "not a valid link" with no further read.
export async function doorRateGate(svc: SupabaseClient, req: Request, rawToken: unknown): Promise<DoorRateAnswer> {
  try {
    const { data, error } = await svc.rpc('door_link_rate_gate', {
      p_token: parseDoorToken(rawToken),
      p_addr: clientAddress(req),
      p_link_limit: DOOR_LINK_RATE,
      p_fail_limit: DOOR_FAIL_RATE,
    });
    if (error) throw new Error(error.message);
    if (data === 'limited' || data === 'unknown') return data;
    return 'ok';
  } catch (e) {
    console.log('door_link_rate_gate failed, request allowed:', e instanceof Error ? e.message : String(e));
    return 'ok';
  }
}

// Seconds until the next minute starts, which is when the counts start again.
export function doorRateRetryAfter(now: Date = new Date()): number {
  return 60 - (Math.floor(now.getTime() / 1000) % 60);
}

// Body of the HTTP 429 answer. `valid: false` so a scanner that does not know
// `rate_limited` still shows the text and never a green result.
export function doorRateLimitedBody(now: Date = new Date()) {
  return { valid: false, rate_limited: true, error: DOOR_RATE_ERROR, retry_after: doorRateRetryAfter(now) };
}
