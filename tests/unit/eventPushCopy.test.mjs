// Unit tests for the words of the new-event push
// (supabase/functions/_shared/eventPushCopy.ts).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { newEventPushCopy, shortEventDate } from "../../supabase/functions/_shared/eventPushCopy.ts";

const base = {
  title: "Warehouse Sessions",
  date: "2026-12-19",
  start_time: "21:00:00",
  timezone: "Europe/London",
  venue_name: "Fabric",
  address: "77a Charterhouse St, London",
  hide_location_until_approved: false,
};

test("title is the event name; body is date, time in the event's zone, venue", () => {
  assert.deepEqual(newEventPushCopy(base), {
    title: "Warehouse Sessions",
    body: "Sat 19 Dec, 21:00 GMT · Fabric",
  });
});

test("the time is the event's own wall clock, labelled with its zone", () => {
  assert.equal(newEventPushCopy({ ...base, date: "2026-07-04", timezone: "America/New_York" }).body,
    "Sat 4 Jul, 21:00 EDT · Fabric");
  assert.equal(newEventPushCopy({ ...base, date: "2026-07-04" }).body, "Sat 4 Jul, 21:00 BST · Fabric");
  // Dubai has no short name in en-GB; the offset is used.
  assert.match(newEventPushCopy({ ...base, timezone: "Asia/Dubai" }).body, /^Sat 19 Dec, 21:00 \S+ · Fabric$/);
});

test("no venue: the address is used; neither: date and time only", () => {
  assert.equal(newEventPushCopy({ ...base, venue_name: "" }).body,
    "Sat 19 Dec, 21:00 GMT · 77a Charterhouse St, London");
  assert.equal(newEventPushCopy({ ...base, venue_name: null, address: null }).body, "Sat 19 Dec, 21:00 GMT");
});

test("a hidden location is never in the push", () => {
  const { body } = newEventPushCopy({ ...base, hide_location_until_approved: true });
  assert.equal(body, "Sat 19 Dec, 21:00 GMT");
});

test("long or untidy text is cleaned and cut", () => {
  const copy = newEventPushCopy({ ...base, title: `  ${"A".repeat(200)}  `, venue_name: "The\n  Big   Room" });
  assert.equal(copy.title.length, 80);
  assert.ok(copy.title.endsWith("…"));
  assert.ok(copy.body.endsWith("· The Big Room"));
});

test("missing fields never throw and never leave an empty push", () => {
  assert.deepEqual(newEventPushCopy({}), { title: "New event", body: "New event on DoorMan" });
  assert.equal(shortEventDate("not a date"), "");
  assert.equal(shortEventDate("2027-01-01"), "Fri 1 Jan");
});
