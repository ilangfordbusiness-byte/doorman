// Unit tests for the email send rules (supabase/functions/_shared/emailRetry.ts):
// when a failed Resend request is tried again, how long to wait, and who is on
// a bulk recipient list.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  isRetryableStatus, MAX_SEND_ATTEMPTS, retryDelayMs, uniqueRecipients,
} from "../../supabase/functions/_shared/emailRetry.ts";

test("with no Retry-After the wait doubles: 1s, 2s, 4s, 8s, 16s", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((a) => retryDelayMs(a, null)), [1000, 2000, 4000, 8000, 16000]);
  assert.equal(retryDelayMs(0, undefined), 1000);
  assert.equal(retryDelayMs(0, ""), 1000);
  assert.equal(retryDelayMs(-3, null), 1000);
});

test("the wait never passes the cap", () => {
  assert.equal(retryDelayMs(10, null), 20_000);
  assert.equal(retryDelayMs(0, "3600"), 20_000);
  assert.equal(retryDelayMs(5, null, 3000), 3000);
  assert.equal(retryDelayMs(0, "10", 3000), 3000);
});

test("a Retry-After header in seconds wins over the doubling wait", () => {
  assert.equal(retryDelayMs(4, "1"), 1000);
  assert.equal(retryDelayMs(0, "7"), 7000);
  assert.equal(retryDelayMs(0, "0.5"), 500);
});

test("a Retry-After that is not a positive number is ignored", () => {
  for (const bad of ["0", "-2", "soon", "Wed, 21 Oct 2026 07:28:00 GMT", "NaN", "Infinity"]) {
    assert.equal(retryDelayMs(2, bad), 4000, bad);
  }
});

test("all the waits of one batch together stay near half a minute", () => {
  let total = 0;
  for (let attempt = 0; attempt < MAX_SEND_ATTEMPTS - 1; attempt++) total += retryDelayMs(attempt, null);
  assert.equal(total, 31_000);
});

test("429 and 5xx are tried again; other errors are not", () => {
  for (const status of [429, 500, 502, 503, 504]) assert.equal(isRetryableStatus(status), true, String(status));
  for (const status of [400, 401, 403, 404, 409, 413, 422]) assert.equal(isRetryableStatus(status), false, String(status));
});

test("409 is tried again only when our earlier try is still in progress", () => {
  assert.equal(isRetryableStatus(409, "concurrent_idempotent_requests"), true);
  assert.equal(isRetryableStatus(409, "invalid_idempotent_request"), false);
  assert.equal(isRetryableStatus(409, ""), false);
  assert.equal(isRetryableStatus(409, null), false);
});

test("uniqueRecipients keeps one row per address, in order, first one wins", () => {
  const rows = [
    { email: "a@x.com", full_name: "A" },
    { email: " A@X.com ", full_name: "A again" },
    { email: "b@x.com", full_name: "B" },
    { email: null, full_name: "none" },
    { email: "", full_name: "empty" },
    { email: "not-an-address", full_name: "bad" },
    { email: 42, full_name: "number" },
    { full_name: "missing" },
    { email: "c@x.com", full_name: "C" },
  ];
  assert.deepEqual(uniqueRecipients(rows).map((r) => r.full_name), ["A", "B", "C"]);
});

test("uniqueRecipients keeps all 1344 distinct accounts", () => {
  const rows = Array.from({ length: 1344 }, (_, i) => ({ email: `user${i}@example.com` }));
  assert.equal(uniqueRecipients(rows).length, 1344);
  assert.deepEqual(uniqueRecipients([]), []);
});
