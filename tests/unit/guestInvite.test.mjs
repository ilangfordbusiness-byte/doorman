// Unit tests for the guest invite email rules and words
// (supabase/functions/_shared/guestInvite.ts). Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { inviteBlocked, inviteCopy, isEmail } from "../../supabase/functions/_shared/guestInvite.ts";

const base = { eventTitle: "Warehouse", guestEmail: "maya@example.com", isPaid: true, hasAccount: false };

test("invites go out only for a published event that is not over", () => {
  const on = (status, date) => inviteBlocked({ status, date }, "2026-12-21");
  assert.equal(on("published", "2026-12-21"), null);
  assert.equal(on("published", "2027-01-02"), null);
  assert.equal(on("published", "2026-12-20"), null, "last night's event can still be running");
  assert.match(on("published", "2026-12-19"), /over/);
  assert.match(on("draft", "2026-12-30"), /Publish/);
  assert.match(on("cancelled", "2026-12-30"), /not live/);
});

test("the opening line works with and without names", () => {
  const sub = (o) => inviteCopy({ ...base, ...o }).subtitle;
  assert.equal(sub({ hostName: "Night Co", guestName: "Maya" }), "Hi Maya, Night Co has put you on the guestlist.");
  assert.equal(sub({ hostName: "Night Co" }), "Night Co has put you on the guestlist.");
  assert.equal(sub({ guestName: "Maya" }), "Hi Maya, you're on the guestlist.");
  assert.equal(sub({}), "You're on the guestlist.");
});

test("says no ticket is needed only for a paid event, and how to reach the pass", () => {
  assert.match(inviteCopy(base).body, /don't need to buy a ticket/);
  assert.doesNotMatch(inviteCopy({ ...base, isPaid: false }).body, /ticket/);
  assert.match(inviteCopy(base).access, /Sign up with maya@example\.com/);
  assert.match(inviteCopy({ ...base, hasAccount: true }).access, /Sign in to DoorMan with maya@example\.com/);
});

test("isEmail", () => {
  for (const ok of ["a@b.co", " maya@example.com "]) assert.ok(isEmail(ok));
  for (const no of ["", null, "maya", "maya@", "a b@c.com", "maya@example"]) assert.ok(!isEmail(no));
});
