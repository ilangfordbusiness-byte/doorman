// Unit tests for the door scanner link rules
// (supabase/functions/_shared/doorLink.ts and eventEndUtc in eventTime.ts).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  DOOR_LINK_GRACE_HOURS, doorLinkExpiresAt, doorLinkState, doorLinkStatus, newDoorToken, parseDoorToken,
} from "../../supabase/functions/_shared/doorLink.ts";
import { eventEndUtc } from "../../supabase/functions/_shared/eventTime.ts";
import {
  clientAddress, DOOR_FAIL_RATE, DOOR_LINK_RATE, DOOR_RATE_ERROR, doorRateGate, doorRateLimitedBody, doorRateRetryAfter,
} from "../../supabase/functions/_shared/doorRate.ts";
import { tokenFromFragment } from "../../src/lib/doorLinkCapture.js";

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

test("rate limit: the numbers and the text the scanner shows", () => {
  // 300 a minute for one link: five phones at one guest every two seconds
  // (a guest is two requests). 20 a minute for wrong tokens from one address.
  assert.equal(DOOR_LINK_RATE, 300);
  assert.equal(DOOR_FAIL_RATE, 20);
  assert.equal(DOOR_RATE_ERROR, "Too many attempts. Wait a moment and try again.");
  const body = doorRateLimitedBody(new Date("2026-12-21T22:00:15Z"));
  assert.deepEqual(body, { valid: false, rate_limited: true, error: DOOR_RATE_ERROR, retry_after: 45 });
  assert.equal(doorRateRetryAfter(new Date("2026-12-21T22:00:00Z")), 60);
  assert.equal(doorRateRetryAfter(new Date("2026-12-21T22:00:59.999Z")), 1);
});

test("rate limit: the client address comes from the platform headers", () => {
  const req = (headers) => new Request("http://x/", { headers });
  assert.equal(clientAddress(req({ "cf-connecting-ip": "198.51.100.7", "x-forwarded-for": "10.0.0.1" })), "198.51.100.7");
  assert.equal(clientAddress(req({ "x-real-ip": "10.0.0.1", "x-forwarded-for": " 198.51.100.9 , 10.0.0.2" })), "198.51.100.9");
  assert.equal(clientAddress(req({ "x-real-ip": "198.51.100.8" })), "198.51.100.8");
  assert.equal(clientAddress(req({ "x-real-ip": "198.51.100.8", "x-forwarded-for": " , " })), "198.51.100.8");
  assert.equal(clientAddress(req({})), "unknown");
  assert.equal(clientAddress(req({ "x-forwarded-for": "a".repeat(500) })).length, 64);
});

test("rate limit: the gate passes the parsed token and the limits, and fails open", async () => {
  const good = newDoorToken();
  const calls = [];
  const svc = (answer) => ({ rpc: async (name, args) => { calls.push([name, args]); return answer; } });
  const req = new Request("http://x/", { headers: { "x-forwarded-for": "198.51.100.9" } });
  assert.equal(await doorRateGate(svc({ data: "ok", error: null }), req, good), "ok");
  assert.deepEqual(calls[0], ["door_link_rate_gate",
    { p_token: good, p_addr: "198.51.100.9", p_link_limit: 300, p_fail_limit: 20 }]);
  // a token that is not a token is sent as null: it can never match a row
  assert.equal(await doorRateGate(svc({ data: "unknown", error: null }), req, "1234"), "unknown");
  assert.equal(calls[1][1].p_token, null);
  assert.equal(await doorRateGate(svc({ data: "limited", error: null }), req, good), "limited");
  // a counter that fails must not stop the door: the link is still checked after it
  assert.equal(await doorRateGate(svc({ data: null, error: { message: "boom" } }), req, good), "ok");
  assert.equal(await doorRateGate({ rpc: async () => { throw new Error("down"); } }, req, good), "ok");
  assert.equal(await doorRateGate(svc({ data: "something else", error: null }), req, good), "ok");
});

test("the scanner page takes the token from the link's fragment", () => {
  const t = newDoorToken();
  assert.equal(tokenFromFragment(`#${t}`), t);
  assert.equal(tokenFromFragment(t), t);
  // text a chat app or a sentence put after the link
  for (const tail of [".", ",", ")", "!", "?utm_source=chat", "&fbclid=abc", "%20", " more text", "\n"]) {
    assert.equal(tokenFromFragment(`#${t}${tail}`), t, `tail ${JSON.stringify(tail)}`);
  }
  // a link that lost or gained token characters is not a token
  for (const bad of ["", "#", `#${t.slice(0, 42)}`, `#${t.slice(0, 20)}`, `#${t}A`, `#${t}-`, `#.${t}`, "#1234",
    `# ${t}`, `#token=${t}`, null, undefined, 42]) {
    assert.equal(tokenFromFragment(bad), null, `bad ${JSON.stringify(bad)}`);
  }
});
