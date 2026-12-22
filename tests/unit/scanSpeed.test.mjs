// Unit tests for the speed scanner's rules (src/lib/scanRequest.js, the part
// after "Speed mode"): the mode setting, how long green stays, ignoring the
// pass that was just checked in, reading the entry id from a pass (checked
// against the server's own parser), and which overlay an answer gives.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SCAN_MODE, SPEED_IGNORE_SAME_MS, SPEED_OK_MS, SPEED_OK_PLUS_ONE_MS,
  createRecentCheckIns, passEntryId, readScanMode, speedFlashMs, speedOutcome,
} from "../../src/lib/scanRequest.js";
import { buildCompactCode, buildV2Code } from "../../src/lib/liveQr.js";
import { parseQrData } from "../../supabase/functions/_shared/qrCode.ts";

const EID = "5dd25691-b8a7-4aca-93cb-37687c9b5b53";
const GID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const SIG = "ab".repeat(32);
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64");

test("readScanMode: speed by default, detail when chosen, junk ignored", () => {
  assert.equal(DEFAULT_SCAN_MODE, "speed");
  assert.equal(readScanMode(null), "speed");
  assert.equal(readScanMode("detail"), "detail");
  assert.equal(readScanMode("speed"), "speed");
  assert.equal(readScanMode("fast"), "speed");
});

test("speedFlashMs: longer when a plus-one comes in", () => {
  assert.equal(speedFlashMs({ valid: true }), SPEED_OK_MS);
  assert.equal(speedFlashMs({ valid: true, plus_one: true }), SPEED_OK_PLUS_ONE_MS);
  assert.ok(SPEED_OK_PLUS_ONE_MS > SPEED_OK_MS);
});

test("passEntryId reads every pass format, and agrees with the server's parser", () => {
  const codes = [
    buildCompactCode(GID, 180000123, SIG),
    buildCompactCode(GID, 180000123, SIG).toLowerCase(),
    buildV2Code(EID, GID, 180000123, SIG),
    b64({ eid: EID, gid: GID, sec: "f".repeat(32) }),
    `  ${b64({ eid: EID, gid: GID.toUpperCase(), sec: "x" })}  `,
  ];
  for (const code of codes) {
    const server = parseQrData(code, 2);
    assert.notEqual(server.kind, "invalid", code);
    assert.equal(passEntryId(code), GID, code);
    assert.equal(passEntryId(code), server.gid.toLowerCase(), code);
  }
});

test("passEntryId gives null for anything that is not a pass", () => {
  for (const junk of [null, 42, "", "hello", "DM3.nothex.1.2", b64({ eid: EID }), b64({ gid: "not-a-uuid" }),
    b64(["a"]), "https://thedoorman.app/event/x"]) {
    assert.equal(passEntryId(junk), null, String(junk));
  }
});

test("createRecentCheckIns ignores the same entry until it has been out of view a while", () => {
  let t = 1000;
  const recent = createRecentCheckIns({ now: () => t });
  assert.equal(recent.ignores(GID), false);
  recent.add(GID);
  assert.equal(recent.ignores(GID), true);
  assert.equal(recent.ignores(EID), false); // another guest is never ignored
  // Held up in front of the camera for a minute: seen every few seconds, never judged again.
  for (let i = 0; i < 20; i++) {
    t += 3000;
    assert.equal(recent.ignores(GID), true);
  }
  // Out of view for the whole wait: the next scan is judged.
  t += SPEED_IGNORE_SAME_MS;
  assert.equal(recent.ignores(GID), true);
  t += SPEED_IGNORE_SAME_MS + 1;
  assert.equal(recent.ignores(GID), false);
  // Seen again later (after Undo or a dismissed card): ignored again until out of view.
  recent.add(GID);
  assert.equal(recent.ignores(GID), true);
  assert.equal(recent.ignores(null), false);
  recent.add(null); // nothing to remember
  assert.equal(recent.ignores(null), false);
});

test("speedOutcome: green only for a recorded check-in or this phone's own", () => {
  assert.equal(speedOutcome({ valid: true, checked_in: true }), "ok");
  // A look-up answer (not checked in) is never green in speed mode.
  assert.equal(speedOutcome({ valid: true, checked_in: false }), "invalid");
  assert.equal(speedOutcome({ valid: false, already_used: true }), "used");
  assert.equal(speedOutcome({ valid: false, already_used: true }, "used"), "used");
  assert.equal(speedOutcome({ valid: false, already_used: true }, "confirmed"), "ok");
  assert.equal(speedOutcome({ valid: false, already_used: true }, "unsure"), "unsure");
  assert.equal(speedOutcome({ valid: false, error: "Invalid QR code. Possible forgery." }), "invalid");
  assert.equal(speedOutcome({ valid: false, rate_limited: true }), "wait");
  assert.equal(speedOutcome(null), "invalid");
  // A verdict never turns a non-already-used answer green.
  assert.equal(speedOutcome({ valid: false, error: "x" }, "confirmed"), "invalid");
});
