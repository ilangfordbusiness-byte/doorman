// Unit tests for the door scanner link rules
// (supabase/functions/_shared/doorLink.ts and eventEndUtc in eventTime.ts).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  DOOR_LINK_GRACE_HOURS, doorLinkExpiresAt, doorLinkState, doorLinkStatus, newDoorToken, parseDoorToken,
} from "../../supabase/functions/_shared/doorLink.ts";
import { eventEndUtc } from "../../supabase/functions/_shared/eventTime.ts";

const HOUR = 3_600_000;
const iso = (d) => d.toISOString();
const live = { revoked_at: null };

test("a new token is 43 URL-safe characters and never repeats", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const t = newDoorToken();
    assert.match(t, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(parseDoorToken(t), t);
    seen.add(t);
  }
  assert.equal(seen.size, 200);
});

test("parseDoorToken refuses everything that is not a whole token", () => {
  const good = newDoorToken();
  for (const bad of [
    "", "0412", "1234", null, undefined, 42, {}, [good], good.slice(1), `${good}A`, ` ${good}`, `${good}\n`,
    good.replace(/.$/, "="), good.replace(/.$/, "+"), good.replace(/.$/, "/"), "x".repeat(100_000),
    "5dd25691-b8a7-4aca-93cb-37687c9b5b53",
  ]) {
    assert.equal(parseDoorToken(bad), null);
  }
});

test("event end: same-day end time, in the event's zone", () => {
  // London in December is UTC.
  assert.equal(iso(eventEndUtc({ date: "2026-12-21", start_time: "20:00", end_time: "23:30", timezone: "Europe/London" })),
    "2026-12-21T23:30:00.000Z");
  // Dubai is UTC+4 all year.
  assert.equal(iso(eventEndUtc({ date: "2026-12-21", start_time: "20:00:00", end_time: "23:30:00", timezone: "Asia/Dubai" })),
    "2026-12-21T19:30:00.000Z");
  // London in July is UTC+1.
  assert.equal(iso(eventEndUtc({ date: "2026-07-10", start_time: "18:00", end_time: "22:00", timezone: "Europe/London" })),
    "2026-07-10T21:00:00.000Z");
});

test("event end: an end time at or before the start is on the next day", () => {
  assert.equal(iso(eventEndUtc({ date: "2026-12-21", start_time: "22:00", end_time: "04:00", timezone: "Europe/London" })),
    "2026-12-22T04:00:00.000Z");
  assert.equal(iso(eventEndUtc({ date: "2026-12-31", start_time: "22:00", end_time: "22:00", timezone: "Europe/London" })),
    "2027-01-01T22:00:00.000Z");
  assert.equal(iso(eventEndUtc({ date: "2026-12-21", start_time: "22:00", end_time: "03:00", timezone: "America/New_York" })),
    "2026-12-22T08:00:00.000Z");
});

test("event end: no end time means the end of the event's day; a bad zone means London", () => {
  assert.equal(iso(eventEndUtc({ date: "2026-12-21", start_time: "22:00", end_time: null, timezone: "Europe/London" })),
    "2026-12-22T00:00:00.000Z");
  assert.equal(iso(eventEndUtc({ date: "2026-12-21", start_time: "22:00", timezone: "Asia/Dubai" })),
    "2026-12-21T20:00:00.000Z");
  assert.equal(iso(eventEndUtc({ date: "2026-12-21", start_time: "22:00", end_time: "23:00", timezone: "Not/AZone" })),
    "2026-12-21T23:00:00.000Z");
});

test("a link works until 12 hours after the event ends, to the millisecond", () => {
  const event = { date: "2026-12-21", start_time: "22:00", end_time: "04:00", timezone: "Europe/London", status: "published" };
  const limit = doorLinkExpiresAt(event);
  assert.equal(DOOR_LINK_GRACE_HOURS, 12);
  assert.equal(iso(limit), "2026-12-22T16:00:00.000Z");
  assert.equal(doorLinkState(live, event, new Date("2026-11-01T00:00:00Z")), "ok"); // weeks before
  assert.equal(doorLinkState(live, event, new Date("2026-12-22T01:00:00Z")), "ok"); // during
  assert.equal(doorLinkState(live, event, new Date(limit.getTime())), "ok");
  assert.equal(doorLinkState(live, event, new Date(limit.getTime() + 1)), "expired");
  assert.equal(doorLinkState(live, event, new Date(limit.getTime() + 400 * 24 * HOUR)), "expired");
});

test("link state: the order is missing, revoked, cancelled, expired", () => {
  const event = { date: "2026-12-21", start_time: "22:00", end_time: "04:00", timezone: "Europe/London", status: "published" };
  const during = new Date("2026-12-21T23:00:00Z");
  const after = new Date("2027-01-10T00:00:00Z");
  assert.equal(doorLinkState(null, event, during), "invalid");
  assert.equal(doorLinkState(live, null, during), "invalid"); // event deleted
  assert.equal(doorLinkState({ revoked_at: "2026-12-21T22:30:00Z" }, event, during), "revoked");
  assert.equal(doorLinkState({ revoked_at: "2026-12-21T22:30:00Z" }, { ...event, status: "cancelled" }, after), "revoked");
  assert.equal(doorLinkState(live, { ...event, status: "cancelled" }, during), "cancelled");
  assert.equal(doorLinkState(live, { ...event, status: "draft" }, during), "ok");
  assert.equal(doorLinkState(live, { ...event, status: "completed" }, during), "ok");
  assert.equal(doorLinkState(live, { ...event, status: "completed" }, after), "expired");
});

test("HTTP status: 401 for an unknown token, 403 for a real link that is off", () => {
  assert.equal(doorLinkStatus("invalid"), 401);
  for (const s of ["revoked", "cancelled", "expired"]) assert.equal(doorLinkStatus(s), 403);
});
