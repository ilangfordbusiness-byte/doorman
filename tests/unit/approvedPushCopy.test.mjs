// Unit tests for the words of the "you're on the list" push
// (supabase/functions/_shared/approvedPushCopy.ts).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { approvedPushCopy } from "../../supabase/functions/_shared/approvedPushCopy.ts";

const event = { title: "Warehouse  Sessions", date: "2026-12-12", start_time: "21:00:00", timezone: "Europe/London" };

test("says they are on the list, for what and when", () => {
  assert.deepEqual(approvedPushCopy(event), {
    title: "You’re on the list",
    body: "Warehouse Sessions · Sat 12 Dec, 21:00 GMT. Tap for your pass.",
  });
});

test("a long name is cut and the way to the pass stays", () => {
  const { body } = approvedPushCopy({ ...event, title: "x".repeat(300) });
  assert.ok(body.length <= 180, `${body.length} characters`);
  assert.ok(body.endsWith("Tap for your pass."));
});

test("an event with nothing to say still gives a push", () => {
  assert.equal(approvedPushCopy({}).body, "Tap for your pass.");
});
