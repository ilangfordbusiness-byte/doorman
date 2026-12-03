// Pure logic of the live (rotating) guest pass and of the door scanner's frame
// crop. No React, no network and no imports, so `npm run test:unit` covers it
// (tests/unit/liveQr.test.mjs).
//
// A batch comes from the liveQrBatch edge function:
//   { eid, gid, period_ms, start_window, sigs[], compact?, now_ms? }
// sigs[i] is the signature for time window start_window + i.

// The compact code carries this many hex characters of the signature.
// Same value as COMPACT_SIG_CHARS in supabase/functions/_shared/qrCode.ts.
export const COMPACT_SIG_CHARS = 20;
// Ask for the next batch when this many windows are left.
export const REFETCH_MARGIN = 7;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 15000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]+$/i;

// How far the server clock is ahead of this device, in ms. The server time is
// taken to be correct at the middle of the request, so the error is at most
// half of the round trip. 0 when the server sent no time (an older
// liveQrBatch): the pass then uses the device clock, as it always did.
export function clockOffsetMs(serverNowMs, sentAtMs, receivedAtMs) {
  if (typeof serverNowMs !== "number" || !Number.isFinite(serverNowMs)) return 0;
  if (!Number.isFinite(sentAtMs) || !Number.isFinite(receivedAtMs) || receivedAtMs < sentAtMs) return 0;
  return Math.round(serverNowMs - (sentAtMs + receivedAtMs) / 2);
}

// The batch as the pass keeps it: the server fields plus the clock offset.
// Returns null when the response is not a usable batch.
export function prepareBatch(data, entryId, sentAtMs, receivedAtMs) {
  if (!data || !Array.isArray(data.sigs) || data.sigs.length === 0) return null;
  if (!(data.period_ms > 0) || !Number.isInteger(data.start_window)) return null;
  const synced = typeof data.now_ms === "number" && Number.isFinite(data.now_ms);
  return {
    ...data,
    entryId,
    synced,
    offsetMs: synced ? clockOffsetMs(data.now_ms, sentAtMs, receivedAtMs) : 0,
  };
}

// DM3.<gid: 32 hex>.<window: base 36>.<first 20 hex of the signature>, all in
// upper case. Every character is in the QR alphanumeric set, so the code needs
// a 33-module QR where the base64 JSON code needs 61 modules.
export function buildCompactCode(gid, win, sig) {
  return [
    "DM3",
    String(gid).replace(/-/g, "").toUpperCase(),
    win.toString(36).toUpperCase(),
    String(sig).slice(0, COMPACT_SIG_CHARS).toUpperCase(),
  ].join(".");
}

// The JSON code every app build up to iOS 1.0.5 shows. validateQR still reads it.
export function buildV2Code(eid, gid, win, sig) {
  return btoa(JSON.stringify({ v: 2, eid, gid, c: win, sig }));
}

// The text to show for one window. Compact only when the server said that the
// door reads it (`compact: true`) and the values have the expected form.
export function buildLiveCode(batch, win, sig) {
  const compactOk = batch.compact === true
    && UUID_RE.test(String(batch.gid))
    && typeof sig === "string" && sig.length >= COMPACT_SIG_CHARS
    && HEX_RE.test(sig.slice(0, COMPACT_SIG_CHARS));
  return compactOk
    ? buildCompactCode(batch.gid, win, sig)
    : buildV2Code(batch.eid, batch.gid, win, sig);
}

// What the pass must do now. `deviceNowMs` is Date.now().
//   code     the text to show, or null to keep what is on screen
//   refetch  true when a new batch is necessary
//   outOfRange  true when this batch has no signature for the current time
export function liveTick(batch, deviceNowMs) {
  const now = deviceNowMs + (batch.offsetMs || 0);
  const win = Math.floor(now / batch.period_ms);
  const idx = win - batch.start_window;
  if (idx < 0) {
    // The clock is before the batch. With server time this only happens when
    // the device clock was moved back after the fetch, and a new batch fixes
    // it. Without server time a new batch gives the same result, so wait.
    return { code: null, refetch: !!batch.synced, outOfRange: true };
  }
  if (idx >= batch.sigs.length) {
    return { code: null, refetch: true, outOfRange: true };
  }
  return {
    code: buildLiveCode(batch, win, batch.sigs[idx]),
    refetch: idx >= batch.sigs.length - REFETCH_MARGIN,
    outOfRange: false,
  };
}

// Delay before fetch attempt number `failures + 1`: 0, 1 s, 2 s, 4 s, 8 s,
// then 15 s. With 1,250 passes open, a retry each second from each pass is a
// request flood exactly when the server has a problem.
export function retryDelayMs(failures) {
  if (!(failures > 0)) return 0;
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
}

// True when a new attempt is permitted. A clock that moved back never blocks.
export function canFetch(nowMs, lastAttemptMs, failures) {
  if (!(failures > 0) || !Number.isFinite(lastAttemptMs)) return true;
  const waited = nowMs - lastAttemptMs;
  return waited < 0 || waited >= retryDelayMs(failures);
}

// The part of a camera frame that a `object-fit: cover` video shows in a box
// of boxW x boxH. The scanner decodes only this part: it is what the door
// staff see and aim with, and it is about a third of a 720x1280 frame, so a
// sharper camera costs no more decode time than the old 480x640 full frame.
// Returns integers { sx, sy, sw, sh } inside the frame; the full frame when a
// size is unknown.
export function visibleCrop(videoW, videoH, boxW, boxH) {
  const full = { sx: 0, sy: 0, sw: videoW, sh: videoH };
  if (!(videoW > 0) || !(videoH > 0) || !(boxW > 0) || !(boxH > 0)) return full;
  const boxRatio = boxW / boxH;
  let sw = videoW;
  let sh = videoH;
  if (videoW / videoH > boxRatio) sw = Math.max(1, Math.min(videoW, Math.round(videoH * boxRatio)));
  else sh = Math.max(1, Math.min(videoH, Math.round(videoW / boxRatio)));
  return { sx: Math.floor((videoW - sw) / 2), sy: Math.floor((videoH - sh) / 2), sw, sh };
}

// The centre square of a crop from visibleCrop(). The scanner's aiming frame
// is in the centre of the camera box, so the scanner decodes only this square:
// a tall camera box then costs no more decode time than a short one.
export function centerSquare({ sx, sy, sw, sh }) {
  const side = Math.min(sw, sh);
  if (!(side > 0)) return { sx, sy, sw, sh };
  return { sx: sx + Math.floor((sw - side) / 2), sy: sy + Math.floor((sh - side) / 2), sw: side, sh: side };
}
