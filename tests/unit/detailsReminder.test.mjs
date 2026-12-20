// Unit tests for the "finish your account" email (supabase/functions/_shared/detailsReminder.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { missingDetails, reminderCopy, REMIND_STATUSES } from "../../supabase/functions/_shared/detailsReminder.ts";

test("names only what is missing", () => {
  assert.equal(missingDetails({ phone: null, instagram: null }), "phone number and Instagram");
  assert.equal(missingDetails({ phone: "+447700900123", instagram: " " }), "Instagram");
  assert.equal(missingDetails({ phone: "", instagram: "ruby" }), "phone number");
  assert.equal(missingDetails({ phone: "+447700900123", instagram: "ruby" }), "");
});

test("someone still waiting is not told they have a place", () => {
  const o = { guestName: "Ruby Ellison", missing: "Instagram" };
  assert.match(reminderCopy({ ...o, approved: true }).body, /on the guestlist.*open your ticket/);
  const waiting = reminderCopy({ ...o, approved: false });
  assert.match(waiting.body, /You asked/);
  assert.doesNotMatch(waiting.subject + waiting.body, /ticket|You're on/);
  assert.match(waiting.subtitle, /^Hi Ruby, your/);
  assert.match(reminderCopy({ ...o, guestName: null, approved: false }).subtitle, /^Your account/);
});

test("guests who were turned down or are inside get nothing", () => {
  for (const s of ["denied", "revoked", "checked_in"]) assert.ok(!REMIND_STATUSES.includes(s));
});
