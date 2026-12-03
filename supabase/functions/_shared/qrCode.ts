// Parses the text of a scanned guest pass. Pure (no I/O, no imports), so the
// door's wire formats have unit tests: tests/unit/qrCode.test.mjs.
//
// Three formats reach validateQR:
//
//   static   base64(JSON {eid, gid, sec})            single-use pass, ticket emails, Wallet
//   live     base64(JSON {v:2, eid, gid, c, sig})    rotating pass of iOS builds up to 1.0.5
//                                                    and of any client that got a batch
//                                                    without `compact`
//   compact  DM3.<gid>.<window>.<sig>                rotating pass, current clients
//
// The compact code holds the same data as the live one, in fewer characters:
//   gid     the entry id as 32 hex characters (a UUID without dashes)
//   window  the time window in base 36
//   sig     the first COMPACT_SIG_CHARS hex characters of the same HMAC
// It has no event id: the door reads the event from the entry. Every character
// is in the QR alphanumeric set when written in upper case, so the code is
// about 65 characters at 5.5 bits each. That gives a 33-module QR, where the
// base64 JSON form gives 61 modules, and a phone camera reads the larger
// modules from much further away.
//
// src/lib/liveQr.js builds the compact code. Change both files together.

export const COMPACT_PREFIX = 'DM3';
// 20 hex characters = 80 bits of the HMAC-SHA256. A code is valid for about
// two minutes, and each guess needs a request from a signed-in door account.
export const COMPACT_SIG_CHARS = 20;

const COMPACT_RE = /^DM3\.([0-9A-F]{32})\.([0-9A-Z]{1,9})\.([0-9A-F]{20})$/i;

export type ParsedQr =
  | { kind: 'static'; eid: string; gid: string; sec: string }
  | { kind: 'live'; eid: string; gid: string; window: number; sig: string }
  | { kind: 'compact'; gid: string; window: number; sig: string }
  | { kind: 'invalid'; error: string };

const invalid = (error: string): ParsedQr => ({ kind: 'invalid', error });

function hexToUuid(hex: string): string {
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Never throws. Error texts for the two base64 formats are the ones validateQR
// always returned, because old scanner builds show them as they are.
export function parseQrData(raw: unknown, liveVersion = 2): ParsedQr {
  if (typeof raw !== 'string') return invalid('Invalid QR code format');
  const text = raw.trim();
  if (!text) return invalid('No QR data provided');

  if (/^DM3\./i.test(text)) {
    const m = COMPACT_RE.exec(text);
    if (!m) return invalid('Invalid QR code format');
    return {
      kind: 'compact',
      gid: hexToUuid(m[1]),
      window: parseInt(m[2], 36),
      sig: m[3].toLowerCase(),
    };
  }

  // deno-lint-ignore no-explicit-any
  let payload: any;
  try {
    payload = JSON.parse(atob(text));
  } catch {
    return invalid('Invalid QR code format');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return invalid('Invalid QR code format');
  }
  const { eid, gid } = payload;
  if (!eid || !gid || typeof eid !== 'string' || typeof gid !== 'string') {
    return invalid('Incomplete QR data');
  }
  if (payload.v === liveVersion) {
    const { c, sig } = payload;
    if (typeof c !== 'number' || typeof sig !== 'string') return invalid('Incomplete QR data');
    return { kind: 'live', eid, gid, window: c, sig };
  }
  if (!payload.sec || typeof payload.sec !== 'string') return invalid('Incomplete QR data');
  return { kind: 'static', eid, gid, sec: payload.sec };
}
