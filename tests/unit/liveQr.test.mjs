// Unit tests for the live pass logic (src/lib/liveQr.js) and for the door's
// QR parser (supabase/functions/_shared/qrCode.ts). Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPACT_SIG_CHARS, REFETCH_MARGIN, buildCompactCode, buildLiveCode, buildV2Code, canFetch,
  centerSquare, clockOffsetMs, liveTick, prepareBatch, retryDelayMs, visibleCrop,
} from "../../src/lib/liveQr.js";
import { COMPACT_SIG_CHARS as SERVER_SIG_CHARS, parseQrData } from "../../supabase/functions/_shared/qrCode.ts";

const EID = "5dd25691-b8a7-4aca-93cb-37687c9b5b53";
const GID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const PERIOD = 10_000;
const sig = (i) => i.toString(16).padStart(2, "0").repeat(32); // 64 hex characters
const SERVER_NOW = 1_800_000_000_000 + 4_321;
const SERVER_WIN = Math.floor(SERVER_NOW / PERIOD);

// The response of liveQrBatch at server time SERVER_NOW.
function serverBatch(extra = {}) {
  return {
    eid: EID, gid: GID, period_ms: PERIOD, start_window: SERVER_WIN - 3,
    sigs: Array.from({ length: 33 }, (_, i) => sig(i)),
    compact: true, now_ms: SERVER_NOW, ...extra,
  };
}
// The batch as the pass holds it, on a phone whose clock is `skew` ms wrong.
function phoneBatch(skew, extra = {}, rtt = 200) {
  const sent = SERVER_NOW + skew - rtt / 2;
  return prepareBatch(serverBatch(extra), "entry-1", sent, sent + rtt);
}

test("clockOffsetMs: server time minus the middle of the request", () => {
  assert.equal(clockOffsetMs(10_000, 4_000, 6_000), 5_000);
  assert.equal(clockOffsetMs(10_000, 14_900, 15_100), -5_000);
  assert.equal(clockOffsetMs(10_000, 10_000, 10_000), 0);
});

test("clockOffsetMs: 0 when the server sent no usable time", () => {
  for (const bad of [undefined, null, "1700000000000", NaN, Infinity, {}]) {
    assert.equal(clockOffsetMs(bad, 1, 2), 0);
  }
  assert.equal(clockOffsetMs(10_000, NaN, 5), 0);
  assert.equal(clockOffsetMs(10_000, 9, 5), 0, "received before sent");
});

test("prepareBatch: rejects a response that is not a batch", () => {
  for (const bad of [null, undefined, {}, { sigs: [] }, { sigs: "x" }, { error: "no" },
    { sigs: [sig(1)], period_ms: 0, start_window: 1 }, { sigs: [sig(1)], period_ms: PERIOD }]) {
    assert.equal(prepareBatch(bad, "e", 1, 2), null);
  }
});

test("prepareBatch: old server (no now_ms) gives offset 0 and synced false", () => {
  const b = prepareBatch(serverBatch({ now_ms: undefined, compact: undefined }), "e", 5, 9);
  assert.equal(b.offsetMs, 0);
  assert.equal(b.synced, false);
  assert.equal(b.entryId, "e");
});

test("compact code: format, characters and length", () => {
  const code = buildCompactCode(GID, SERVER_WIN, sig(171));
  assert.match(code, /^DM3\.[0-9A-F]{32}\.[0-9A-Z]{6}\.[0-9A-F]{20}$/);
  assert.match(code, /^[0-9A-Z $%*+\-./:]+$/, "QR alphanumeric set only");
  assert.ok(code.length <= 65, `length ${code.length}`);
  assert.equal(code, `DM3.0A1B2C3D4E5F4A6B8C7D9E0F1A2B3C4D.${SERVER_WIN.toString(36).toUpperCase()}.${"AB".repeat(10)}`);
});

test("buildLiveCode: compact only with compact === true", () => {
  const b = serverBatch();
  assert.ok(buildLiveCode(b, SERVER_WIN, sig(1)).startsWith("DM3."));
  for (const flag of [undefined, false, "true", 1, null]) {
    const code = buildLiveCode({ ...b, compact: flag }, SERVER_WIN, sig(1));
    assert.deepEqual(JSON.parse(atob(code)), { v: 2, eid: EID, gid: GID, c: SERVER_WIN, sig: sig(1) });
  }
});

test("buildLiveCode: falls back to v2 when the values do not fit the compact form", () => {
  const b = serverBatch();
  assert.ok(!buildLiveCode({ ...b, gid: "not-a-uuid" }, SERVER_WIN, sig(1)).startsWith("DM3."));
  assert.ok(!buildLiveCode(b, SERVER_WIN, "abc").startsWith("DM3."));
  assert.ok(!buildLiveCode(b, SERVER_WIN, "z".repeat(64)).startsWith("DM3."));
});

test("v2 code is the one old app builds make", () => {
  assert.equal(
    buildV2Code(EID, GID, 7, "ff"),
    btoa(JSON.stringify({ v: 2, eid: EID, gid: GID, c: 7, sig: "ff" })),
  );
});

test("liveTick: the code is for the server window, for any phone clock", () => {
  for (const skew of [0, -90_000, 90_000, -300_000, 300_000, -86_400_000, 86_400_000, 3 * 365 * 86_400_000]) {
    const b = phoneBatch(skew);
    const tick = liveTick(b, SERVER_NOW + skew); // phone clock at server time SERVER_NOW
    assert.equal(tick.outOfRange, false, `skew ${skew}`);
    assert.equal(tick.refetch, false);
    const parsed = parseQrData(tick.code);
    assert.equal(parsed.kind, "compact");
    assert.equal(parsed.window, SERVER_WIN, `skew ${skew}`);
    assert.equal(parsed.sig, sig(3).slice(0, 20), "sigs[3] is the server's current window");
  }
});

test("liveTick: rotates each period and asks for a batch before the end", () => {
  const b = phoneBatch(-300_000);
  const at = (ms) => liveTick(b, SERVER_NOW - 300_000 + ms);
  assert.notEqual(at(0).code, at(PERIOD).code);
  assert.equal(parseQrData(at(PERIOD).code).window, SERVER_WIN + 1);
  const lastQuiet = (33 - 3 - REFETCH_MARGIN - 1) * PERIOD;
  assert.equal(at(lastQuiet).refetch, false);
  assert.equal(at(lastQuiet + PERIOD).refetch, true);
  assert.ok(at(lastQuiet + PERIOD).code, "still shows a code while it refetches");
  const last = (33 - 3 - 1) * PERIOD;
  assert.ok(at(last).code);
  assert.deepEqual(at(last + PERIOD), { code: null, refetch: true, outOfRange: true });
});

test("liveTick: a large round trip moves the code by less than one window", () => {
  const b = phoneBatch(120_000, {}, 8_000);
  const w = parseQrData(liveTick(b, SERVER_NOW + 120_000).code).window;
  assert.ok(Math.abs(w - SERVER_WIN) <= 1);
});

test("liveTick: phone clock moved back after the fetch -> refetch (synced batch)", () => {
  const b = phoneBatch(0);
  assert.deepEqual(liveTick(b, SERVER_NOW - 120_000), { code: null, refetch: true, outOfRange: true });
});

test("liveTick with an old server: device clock, as before this change", () => {
  const old = (skew) => prepareBatch(serverBatch({ now_ms: undefined, compact: undefined }), "e", SERVER_NOW + skew, SERVER_NOW + skew);
  const ok = liveTick(old(0), SERVER_NOW);
  assert.deepEqual(JSON.parse(atob(ok.code)), { v: 2, eid: EID, gid: GID, c: SERVER_WIN, sig: sig(3) });
  // Clock behind: wait, do not refetch (a new batch gives the same result).
  assert.deepEqual(liveTick(old(-90_000), SERVER_NOW - 90_000), { code: null, refetch: false, outOfRange: true });
  // Clock far ahead: refetch (the page limits how often, see canFetch).
  assert.deepEqual(liveTick(old(400_000), SERVER_NOW + 400_000), { code: null, refetch: true, outOfRange: true });
});

test("retry delay: 0, 1 s, 2 s, 4 s, 8 s, then 15 s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map(retryDelayMs), [0, 1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  assert.equal(retryDelayMs(undefined), 0);
});

test("canFetch: waits for the delay, never blocks after a clock change", () => {
  assert.equal(canFetch(1_000, 999, 0), true, "no failures: always");
  assert.equal(canFetch(10_500, 10_000, 1), false);
  assert.equal(canFetch(11_000, 10_000, 1), true);
  assert.equal(canFetch(17_999, 10_000, 4), false);
  assert.equal(canFetch(18_000, 10_000, 4), true);
  assert.equal(canFetch(24_999, 10_000, 9), false);
  assert.equal(canFetch(25_000, 10_000, 9), true);
  assert.equal(canFetch(5_000, 10_000, 9), true, "clock moved back");
  assert.equal(canFetch(5_000, undefined, 3), true);
});

test("visibleCrop: portrait camera frame in a short wide box", () => {
  // 390 px wide phone: the video box is 358 x 214.5 CSS px.
  const c = visibleCrop(720, 1280, 358, 214.5);
  assert.deepEqual(c, { sx: 0, sy: 424, sw: 720, sh: 431 });
  assert.deepEqual(visibleCrop(480, 640, 358, 214.5), { sx: 0, sy: 176, sw: 480, sh: 288 });
});

test("visibleCrop: landscape frame wider than the box, and an exact fit", () => {
  assert.deepEqual(visibleCrop(1280, 720, 360, 360), { sx: 280, sy: 0, sw: 720, sh: 720 });
  assert.deepEqual(visibleCrop(1280, 720, 1280, 720), { sx: 0, sy: 0, sw: 1280, sh: 720 });
  assert.deepEqual(visibleCrop(640, 480, 1000, 360), { sx: 0, sy: 125, sw: 640, sh: 230 });
});

test("visibleCrop: stays inside the frame; full frame when a size is unknown", () => {
  for (const [vw, vh, bw, bh] of [[720, 1280, 358, 214.5], [1280, 720, 300, 900], [641, 479, 333, 111], [1, 1, 5000, 1]]) {
    const c = visibleCrop(vw, vh, bw, bh);
    assert.ok(c.sw >= 1 && c.sh >= 1 && c.sx >= 0 && c.sy >= 0 && c.sx + c.sw <= vw && c.sy + c.sh <= vh, JSON.stringify(c));
    assert.ok([c.sx, c.sy, c.sw, c.sh].every(Number.isInteger));
  }
  for (const args of [[720, 1280, 0, 0], [720, 1280, NaN, 10], [720, 1280, 10, undefined]]) {
    assert.deepEqual(visibleCrop(...args), { sx: 0, sy: 0, sw: 720, sh: 1280 });
  }
});

// ---- the door's parser ------------------------------------------------------

test("client and server agree on the signature length", () => {
  assert.equal(COMPACT_SIG_CHARS, SERVER_SIG_CHARS);
});

test("parseQrData: compact code from the client", () => {
  const code = buildCompactCode(GID, SERVER_WIN, sig(171));
  const want = { kind: "compact", gid: GID, window: SERVER_WIN, sig: "ab".repeat(10) };
  assert.deepEqual(parseQrData(code), want);
  assert.deepEqual(parseQrData(code.toLowerCase()), want);
  assert.deepEqual(parseQrData(`  ${code}\n`), want);
});

test("parseQrData: strict about the compact form", () => {
  const hex = GID.replace(/-/g, "").toUpperCase();
  const s = "A".repeat(20);
  for (const bad of [
    "DM3.", "DM3", `DM3.${hex}.ABC`, `DM3.${hex}.ABC.${s}.X`, `DM3.${hex}..${s}`,
    `DM3.${hex.slice(1)}.ABC.${s}`, `DM3.${hex}0.ABC.${s}`, `DM3.${GID}.ABC.${s}`,
    `DM3.${"G".repeat(32)}.ABC.${s}`, `DM3.${hex}.ABC.${s.slice(1)}`, `DM3.${hex}.ABC.${s}A`,
    `DM3.${hex}.ABC.${"G".repeat(20)}`, `DM3.${hex}.-1.${s}`, `DM3.${hex}.A C.${s}`,
    `DM3.${hex}.AB\nC.${s}`, `DM3.${hex}.ZZZZZZZZZZ.${s}`, `DM3.${hex}.ABC.${"a".repeat(64)}`,
    `xDM3.${hex}.ABC.${s}`, `DM3.${hex}.ABC.${s} extra`,
  ]) {
    assert.deepEqual(parseQrData(bad), { kind: "invalid", error: "Invalid QR code format" }, bad);
  }
  assert.equal(parseQrData(`DM4.${hex}.ABC.${s}`).kind, "invalid");
});

test("parseQrData: the largest window is still a safe integer", () => {
  const p = parseQrData(`DM3.${"0".repeat(32)}.ZZZZZZZZZ.${"0".repeat(20)}`);
  assert.equal(p.kind, "compact");
  assert.ok(Number.isSafeInteger(p.window));
});

test("parseQrData: live v2 JSON (old app builds) is unchanged", () => {
  const code = buildV2Code(EID, GID, SERVER_WIN, sig(5));
  assert.deepEqual(parseQrData(code), { kind: "live", eid: EID, gid: GID, window: SERVER_WIN, sig: sig(5) });
  const incomplete = { kind: "invalid", error: "Incomplete QR data" };
  assert.deepEqual(parseQrData(btoa(JSON.stringify({ v: 2, eid: EID, gid: GID, c: "1", sig: "a" }))), incomplete);
  assert.deepEqual(parseQrData(btoa(JSON.stringify({ v: 2, eid: EID, gid: GID, c: 1 }))), incomplete);
});

test("parseQrData: static code, compact JSON and the spaced JSON of my_qr_payload", () => {
  const want = { kind: "static", eid: EID, gid: GID, sec: "s3cret" };
  assert.deepEqual(parseQrData(btoa(JSON.stringify({ eid: EID, gid: GID, sec: "s3cret" }))), want);
  assert.deepEqual(parseQrData(btoa(`{"eid" : "${EID}", "gid" : "${GID}", "sec" : "s3cret"}`)), want);
  const incomplete = { kind: "invalid", error: "Incomplete QR data" };
  assert.deepEqual(parseQrData(btoa(JSON.stringify({ eid: EID, gid: GID }))), incomplete);
  assert.deepEqual(parseQrData(btoa(JSON.stringify({ eid: EID }))), incomplete);
  assert.deepEqual(parseQrData(btoa(JSON.stringify({ eid: 1, gid: 2, sec: "x" }))), incomplete);
  // An unknown version is read as a static code, as before, and needs `sec`.
  assert.deepEqual(parseQrData(btoa(JSON.stringify({ v: 3, eid: EID, gid: GID, c: 1, sig: "a" }))), incomplete);
});

test("parseQrData: never throws on other input", () => {
  const format = { kind: "invalid", error: "Invalid QR code format" };
  for (const bad of ["hello", "https://example.com/e/1?x=1", "héllo ✓", btoa("null"), btoa("[]"), btoa("5"),
    btoa('"x"'), "A".repeat(5000), 12345, { a: 1 }, ["DM3"], true, null, undefined]) {
    assert.deepEqual(parseQrData(bad), format, String(bad).slice(0, 30));
  }
  assert.equal(parseQrData("").kind, "invalid");
  assert.equal(parseQrData("   ").kind, "invalid");
  assert.deepEqual(parseQrData(btoa("{}")), { kind: "invalid", error: "Incomplete QR data" });
});

test("centerSquare: the centre square of a crop, inside the crop", () => {
  // Tall crop (a tall camera box on a 720x1280 frame).
  assert.deepEqual(centerSquare({ sx: 0, sy: 40, sw: 720, sh: 1200 }), { sx: 0, sy: 280, sw: 720, sh: 720 });
  // Wide crop.
  assert.deepEqual(centerSquare({ sx: 44, sy: 0, sw: 1192, sh: 720 }), { sx: 280, sy: 0, sw: 720, sh: 720 });
  // Already square, and an unknown size, are returned as they are.
  assert.deepEqual(centerSquare({ sx: 3, sy: 5, sw: 400, sh: 400 }), { sx: 3, sy: 5, sw: 400, sh: 400 });
  assert.deepEqual(centerSquare({ sx: 0, sy: 0, sw: 0, sh: 0 }), { sx: 0, sy: 0, sw: 0, sh: 0 });
});
