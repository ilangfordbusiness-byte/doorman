// Unit tests for the door scanners' request rules (src/lib/scanRequest.js):
// which answers are retried, the time budget, and when an "already used"
// answer after a lost check-in counts as this phone's own check-in.
// The transport is a fake. Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  CHECKIN_TIMEOUT_MS, LOOKUP_BUDGET_MS, LOOKUP_FIRST_TRY_MS, LOOKUP_RETRY_JITTER_MS, LOOKUP_RETRY_PAUSE_MS,
  NO_ANSWER_ERROR, RECENT_CHECKIN_MS,
  checkInPass, classifyResponse, createCheckInTracker, entryKey, judgeAlreadyUsed, lookupPass, rescanDelayMs,
} from "../../src/lib/scanRequest.js";

const VALID = { valid: true, checked_in: false, guest_name: "Ada" };
const ok = (data = VALID) => ({ status: 200, data });
const hang = (_body, { signal }) => new Promise((_resolve, reject) => {
  signal.addEventListener("abort", () => reject(new Error("aborted")));
});
// A transport that gives the listed answers in order. A function is called, an
// Error is thrown, anything else is the answer.
function transport(...steps) {
  const calls = [];
  const send = async (body, opts) => {
    calls.push({ body, at: Date.now() });
    const step = steps[Math.min(calls.length, steps.length) - 1];
    if (typeof step === "function") return step(body, opts);
    if (step instanceof Error) throw step;
    return step;
  };
  return { send, calls };
}
const fast = { pauseMs: 5, jitterMs: 0 };

// --- classifyResponse: the decision table ----------------------------------

test("classify: 2xx with a JSON verdict is an answer, valid or not", () => {
  assert.deepEqual(classifyResponse(ok()), { kind: "answer", data: VALID });
  const bad = { valid: false, error: "Invalid QR code. Possible forgery." };
  assert.deepEqual(classifyResponse(ok(bad)), { kind: "answer", data: bad });
  const used = { valid: false, already_used: true };
  assert.equal(classifyResponse(ok(used)).kind, "answer");
});

test("classify: every 5xx is a failure, with or without a body", () => {
  for (const status of [500, 502, 503, 504, 520, 599]) {
    assert.equal(classifyResponse({ status, data: null }).kind, "failed", String(status));
    assert.equal(classifyResponse({ status, data: { error: "boom" } }).kind, "failed", String(status));
  }
});

test("classify: a 2xx with no usable body is a failure, never a verdict", () => {
  for (const data of [null, undefined, "", "<html>", [], {}, { error: "x" }, { valid: "true" }]) {
    assert.equal(classifyResponse({ status: 200, data }).kind, "failed", JSON.stringify(data));
  }
  assert.equal(classifyResponse({ status: 204, data: null }).kind, "failed");
});

test("classify: no status, or a 3xx, is a failure", () => {
  for (const res of [undefined, null, {}, { status: 0 }, { status: 302, data: VALID }]) {
    assert.equal(classifyResponse(res).kind, "failed");
  }
});

test("classify: 401, 403 and every other 4xx is an answer and can never be green", () => {
  for (const status of [400, 401, 403, 404, 408, 409, 422, 499]) {
    const out = classifyResponse({ status, data: { valid: true, error: "Not authorized for this event" } });
    assert.equal(out.kind, "answer", String(status));
    assert.equal(out.data.valid, false);
    assert.equal(out.data.error, "Not authorized for this event");
  }
  assert.deepEqual(classifyResponse({ status: 401, data: null }).data, { error: NO_ANSWER_ERROR, valid: false });
  // A scanner link that was turned off keeps its link_state.
  assert.equal(classifyResponse({ status: 403, data: { valid: false, link_state: "revoked", error: "off" } }).data.link_state, "revoked");
});

test("classify: 429 is rate_limited, with the wait from the body or the header", () => {
  const body = classifyResponse({ status: 429, data: { valid: false, rate_limited: true, error: "Too many attempts. Wait a moment and try again.", retry_after: 17 } });
  assert.equal(body.kind, "rate_limited");
  assert.equal(body.data.retry_after, 17);
  assert.equal(body.data.rate_limited, true);
  assert.equal(body.data.valid, false);
  assert.equal(classifyResponse({ status: 429, data: null, retryAfter: 9 }).data.retry_after, 9);
  const bare = classifyResponse({ status: 429, data: null });
  assert.equal(bare.data.retry_after, 0);
  assert.match(bare.data.error, /Too many attempts/);
  assert.equal(classifyResponse({ status: 429, data: { retry_after: 99999 } }).data.retry_after, 60);
});

// --- lookupPass: one retry, only after a failure ----------------------------

test("look-up: an answer on the first try is not retried", async () => {
  for (const answer of [ok(), ok({ valid: false, error: "Guest not found" }), ok({ valid: false, already_used: true }),
    { status: 401, data: { error: "Unauthorized" } }, { status: 403, data: { valid: false, error: "Not authorized for this event" } },
    { status: 400, data: null }, { status: 404, data: null }, { status: 429, data: { retry_after: 5 } }]) {
    const t = transport(answer, ok());
    const out = await lookupPass(t.send, { qr_data: "x" }, fast);
    assert.equal(t.calls.length, 1, JSON.stringify(answer));
    assert.equal(out.tries, 1);
    assert.notEqual(out.kind, "failed");
  }
});

test("look-up: 429 is not retried and comes back as rate_limited", async () => {
  const t = transport({ status: 429, data: { rate_limited: true, retry_after: 12, error: "Too many attempts. Wait a moment and try again." } }, ok());
  const out = await lookupPass(t.send, { qr_data: "x" }, fast);
  assert.equal(out.kind, "rate_limited");
  assert.equal(t.calls.length, 1);
});

test("look-up: 503, a network error, an empty 200 and a timeout are each retried once", async () => {
  const failures = [{ status: 503, data: null }, { status: 500, data: { error: "x" } }, new TypeError("Failed to fetch"),
    { status: 200, data: null }, hang];
  for (const failure of failures) {
    const t = transport(failure, ok());
    const out = await lookupPass(t.send, { qr_data: "x" }, { ...fast, firstTryMs: 30, budgetMs: 2000 });
    assert.equal(t.calls.length, 2);
    assert.deepEqual(out, { kind: "answer", data: VALID, tries: 2 });
    assert.deepEqual(t.calls[1].body, { qr_data: "x" }, "the retry sends the same body");
  }
});

test("look-up: two failures give 'failed' after exactly two tries", async () => {
  const t = transport({ status: 503, data: null }, { status: 503, data: null }, ok());
  const out = await lookupPass(t.send, { qr_data: "x" }, fast);
  assert.equal(out.kind, "failed");
  assert.equal(out.tries, 2);
  assert.equal(t.calls.length, 2);
});

test("look-up: the retry's answer is final, also when it is a refusal or a 429", async () => {
  const t = transport({ status: 503, data: null }, { status: 429, data: { retry_after: 3 } });
  assert.equal((await lookupPass(t.send, {}, fast)).kind, "rate_limited");
  const u = transport(new Error("offline"), ok({ valid: false, error: "Guest not found" }));
  assert.deepEqual((await lookupPass(u.send, {}, fast)).data, { valid: false, error: "Guest not found" });
});

test("look-up: the pause before the retry is 300 to 500 ms", async () => {
  const pauses = [];
  for (const r of [0, 0.5, 0.999]) {
    const t = transport({ status: 503, data: null }, ok());
    await lookupPass(t.send, {}, { random: () => r, sleep: async (ms) => { pauses.push(ms); } });
  }
  assert.deepEqual(pauses, [300, 400, 499]);
  assert.equal(LOOKUP_RETRY_PAUSE_MS, 300);
  assert.equal(LOOKUP_RETRY_JITTER_MS, 200);
});

test("look-up: the defaults are 4 s for the first try and 8 s in all", () => {
  assert.equal(LOOKUP_FIRST_TRY_MS, 4000);
  assert.equal(LOOKUP_BUDGET_MS, 8000);
  assert.equal(CHECKIN_TIMEOUT_MS, 8000);
});

test("look-up: two hung requests end inside the budget, and both are aborted", async () => {
  let aborted = 0;
  const send = (_b, { signal }) => new Promise((_res, rej) => {
    signal.addEventListener("abort", () => { aborted += 1; rej(new Error("aborted")); });
  });
  const t0 = Date.now();
  const out = await lookupPass(send, {}, { budgetMs: 400, firstTryMs: 200, pauseMs: 30, jitterMs: 0, minRetryMs: 50 });
  const took = Date.now() - t0;
  assert.equal(out.kind, "failed");
  assert.equal(out.reason, "timeout");
  assert.equal(out.tries, 2);
  assert.equal(aborted, 2);
  assert.ok(took >= 380 && took < 600, `took ${took} ms`);
});

test("look-up: the second try gets what is left of the budget, never more", async () => {
  // A fake clock: the first try "takes" 4000 ms, the pause is 400 ms.
  let clock = 0;
  const limits = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => { limits.push(ms); return realSetTimeout(fn, 0, ...rest); };
  try {
    const send = async () => { clock += 4000; return { status: 503, data: null }; };
    await lookupPass(send, {}, { now: () => clock, sleep: async (ms) => { clock += ms; }, random: () => 0.5 });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.deepEqual(limits, [4000, 3600]);
});

test("look-up: no retry when the budget is nearly spent", async () => {
  let clock = 0;
  const t = transport(() => { clock += 7500; return { status: 503, data: null }; }, ok());
  const out = await lookupPass(t.send, {}, { now: () => clock, sleep: async () => {}, firstTryMs: 8000 });
  assert.equal(t.calls.length, 1);
  assert.equal(out.kind, "failed");
  assert.equal(out.tries, 1);
});

test("look-up: a transport that throws at once (not a promise) is a failure, not a crash", async () => {
  let n = 0;
  const send = () => { n += 1; throw new Error("sync"); };
  const out = await lookupPass(send, {}, fast);
  assert.equal(out.kind, "failed");
  assert.equal(n, 2);
});

// --- checkInPass: never retried ---------------------------------------------

test("check-in: every kind of failure is one request, never two", async () => {
  for (const failure of [{ status: 503, data: null }, { status: 500, data: { error: "x" } }, new TypeError("Failed to fetch"),
    { status: 200, data: null }, hang]) {
    const t = transport(failure, ok({ valid: true, checked_in: true }));
    const out = await checkInPass(t.send, { qr_data: "x", action: "check_in" }, { timeoutMs: 40 });
    assert.equal(out.kind, "failed");
    assert.equal(t.calls.length, 1);
  }
});

test("check-in: answers pass through (checked in, already used, refused, rate limited)", async () => {
  const done = { valid: true, checked_in: true };
  assert.deepEqual(await checkInPass(transport(ok(done)).send, {}), { kind: "answer", data: done, tries: 1 });
  assert.equal((await checkInPass(transport(ok({ valid: false, already_used: true })).send, {})).data.already_used, true);
  assert.equal((await checkInPass(transport({ status: 403, data: { error: "no" } }).send, {})).data.valid, false);
  assert.equal((await checkInPass(transport({ status: 429, data: { retry_after: 4 } }).send, {})).kind, "rate_limited");
});

// --- after a failed look-up --------------------------------------------------

test("re-scan: at once after the first failure, a short wait after failures in a row", () => {
  assert.equal(rescanDelayMs(0), 0);
  assert.equal(rescanDelayMs(1), 0);
  assert.equal(rescanDelayMs(2), 1000);
  assert.equal(rescanDelayMs(3), 2000);
  assert.equal(rescanDelayMs(50), 2000);
});

test("entryKey: the entry id when the server sent one, else the code", () => {
  assert.equal(entryKey({ entry_id: "e1" }, "QR"), "e1");
  assert.equal(entryKey({ valid: true }, "QR"), "QR");
  assert.equal(entryKey(null, "QR"), "QR");
  assert.equal(entryKey({ entry_id: 7 }, "QR"), "QR");
});

// --- the check-in rule -------------------------------------------------------
// Times are this phone's monotonic clock, in ms. The phone sent its check-in
// at 10_000 and it failed at 18_000.
const pending = { firstStartedAt: 10_000, lastFailedAt: 18_000 };
const mine = (ago) => ({ valid: false, already_used: true, checked_in_by_caller: true, checked_in_ms_ago: ago });
const judge = (answer, sentAt, receivedAt = sentAt + 200, p = pending) =>
  judgeAlreadyUsed({ answer, pending: p, sentAt, receivedAt, wallNow: Date.parse("2026-12-21T22:00:00Z") });

test("rule: no failed check-in on this phone -> 'used', whatever the answer says", () => {
  assert.equal(judge(mine(500), 20_000, 20_200, null), "used");
  assert.equal(judge({ already_used: true }, 20_000, 20_200, null), "used");
});

test("rule: checked in by this caller after this phone sent its check-in -> 'confirmed'", () => {
  assert.equal(judge(mine(9_000), 20_000), "confirmed"); // at 11_000 at the earliest
  assert.equal(judge(mine(10_000), 20_000), "confirmed"); // exactly when it was sent
  assert.equal(judge(mine(0), 20_000), "confirmed"); // the first request was still running
});

test("rule: the usual case, equal delays both ways -> 'confirmed'", () => {
  // Sent at 10_000, recorded at 10_150. Second tap sent at 20_000, the server
  // measured the age at 20_150 (10_000 ms), the answer came at 20_300.
  assert.equal(judge(mine(10_000), 20_000, 20_300), "confirmed");
});

test("rule: checked in before this phone sent anything -> never 'confirmed'", () => {
  // 11 s before the second tap = at 9_000..9_200, the first attempt was at 10_000.
  assert.equal(judge(mine(11_000), 20_000, 20_200), "used");
  assert.equal(judge(mine(60_000), 20_000), "used");
  assert.equal(judge(mine(10_201), 20_000, 20_200), "used");
  // Any age, any round trip: more than the slack before the first attempt is never green.
  for (const rtt of [0, 200, 3_000, 3_001, 8_000]) {
    for (const before of [3_001, 5_000, 30_000]) {
      // checked in at (10_000 - before); the server measured the age somewhere in the round trip
      for (const at of [0, rtt / 2, rtt]) {
        const ago = 20_000 + at - (10_000 - before);
        assert.notEqual(judge(mine(ago), 20_000, 20_000 + rtt), "confirmed", `rtt ${rtt} before ${before} at ${at}`);
      }
    }
  }
});

test("rule: a slow answer that cannot place the check-in -> 'unsure', not green", () => {
  // Round trip 8 s: the check-in was somewhere between 9_999 and 17_999.
  assert.equal(judge(mine(10_001), 20_000, 28_000), "unsure");
  assert.equal(judge(mine(10_001), 20_000, 23_001), "unsure");
  assert.equal(judge(mine(10_001), 20_000, 23_000), "confirmed");
});

test("rule: checked in by another account or another link -> 'used', however recent", () => {
  for (const ago of [0, 500, 9_000]) {
    assert.equal(judge({ already_used: true, checked_in_by_caller: false, checked_in_ms_ago: ago }, 20_000), "used");
  }
});

test("rule: older than two minutes, or a failure older than two minutes -> 'used'", () => {
  const old = { firstStartedAt: 10_000, lastFailedAt: 18_000 };
  assert.equal(judge(mine(RECENT_CHECKIN_MS + 1), 18_000 + RECENT_CHECKIN_MS, undefined, old), "used");
  assert.equal(judge(mine(1_000), 18_001 + RECENT_CHECKIN_MS, undefined, old), "used");
  assert.equal(judge(mine(1_000), 18_000 + RECENT_CHECKIN_MS, undefined, old), "confirmed");
});

test("rule: a server without the proof fields is never green", () => {
  const recent = { already_used: true, checked_in_at: "2026-12-21T21:59:30Z" };
  assert.equal(judge(recent, 20_000), "unsure");
  assert.equal(judge({ already_used: true }, 20_000), "unsure"); // the old race answer has no time
  assert.equal(judge({ already_used: true, checked_in_at: "2026-12-21T20:00:00Z" }, 20_000), "used");
  // Half of the proof is not proof.
  assert.equal(judge({ already_used: true, checked_in_by_caller: true, checked_in_at: "2026-12-21T21:59:30Z" }, 20_000), "unsure");
  assert.equal(judge({ already_used: true, checked_in_by_caller: true, checked_in_ms_ago: null }, 20_000), "unsure");
  assert.equal(judge({ already_used: true, checked_in_by_caller: true, checked_in_ms_ago: -5 }, 20_000), "unsure");
  assert.equal(judge({ already_used: true, checked_in_by_caller: "true", checked_in_ms_ago: 100 }, 20_000), "unsure");
  assert.equal(judge({ already_used: true, checked_in_ms_ago: 100 }, 20_000), "unsure");
});

test("tracker: a failed check-in, then 'already used' from this caller -> confirmed, once", () => {
  let clock = 10_000;
  const t = createCheckInTracker({ now: () => clock });
  const sent = clock;
  clock = 18_000;
  t.failed("e1", sent);
  assert.equal(t.has("e1"), true);
  clock = 20_000;
  assert.equal(t.judge("e1", mine(9_500), { sentAt: 20_000 }), "confirmed");
  // The attempt is used up: the same ticket again is a used ticket.
  assert.equal(t.has("e1"), false);
  assert.equal(t.judge("e1", mine(9_700), { sentAt: 20_200 }), "used");
});

test("tracker: only the same entry", () => {
  let clock = 10_000;
  const t = createCheckInTracker({ now: () => clock });
  t.failed("e1", 10_000);
  clock = 12_000;
  assert.equal(t.judge("e2", mine(1_000), { sentAt: 12_000 }), "used");
  assert.equal(t.judge("e1", mine(1_000), { sentAt: 12_000 }), "confirmed");
});

test("tracker: two failed taps keep the time of the first", () => {
  let clock = 10_000;
  const t = createCheckInTracker({ now: () => clock });
  t.failed("e1", 10_000);
  clock = 30_000;
  t.failed("e1", 22_000);
  clock = 31_000;
  // Checked in at 12_000: after the first attempt, before the second.
  assert.equal(t.judge("e1", mine(19_000), { sentAt: 31_000 }), "confirmed");
});

test("tracker: a success forgets the attempt, and attempts end after two minutes", () => {
  let clock = 10_000;
  const t = createCheckInTracker({ now: () => clock });
  t.failed("e1", 10_000);
  t.forget("e1");
  assert.equal(t.judge("e1", mine(100), { sentAt: 10_500 }), "used");
  t.failed("e2", 10_000);
  clock = 10_001 + RECENT_CHECKIN_MS;
  assert.equal(t.has("e2"), false);
  assert.equal(t.judge("e2", mine(100), { sentAt: clock }), "used");
  t.failed("", 1); // no key: nothing is remembered
  assert.equal(t.has(""), false);
});
