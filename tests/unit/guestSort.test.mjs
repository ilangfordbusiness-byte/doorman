// Unit tests for the order of the guestlist (src/lib/guestSort.js).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { activeSort, groupOf, sortGuests, sortOptions, tierOrder } from "../../src/lib/guestSort.js";

const g = (guest_name, created_at, tier_name, extra = {}) => ({ guest_name, created_at, order_id: tier_name ? "o" : null, tier_name, ...extra });
const list = [
  g("Cara", "2026-12-03T10:00:00Z", "VIP"),
  g("adam", "2026-12-05T10:00:00Z", null),
  g("Bea", "2026-12-04T10:00:00+00:00", "General", { checked_in_at: "2026-12-21T23:30:00Z" }),
  g("Dan", "2026-12-01T10:00:00Z", "General", { checked_in_at: "2026-12-21T23:45:00Z" }),
];
const names = (sort) => sortGuests(list, sort).map((x) => x.guest_name).join(" ");

test("each sort", () => {
  assert.equal(names("name"), "adam Bea Cara Dan");
  assert.equal(names("newest"), "adam Bea Cara Dan");
  assert.equal(names("oldest"), "Dan Cara Bea adam");
  assert.equal(names("purchase"), "Bea Cara Dan adam");
  assert.equal(names("tier"), "Bea Dan Cara adam");
  assert.equal(names("checkin"), "Dan Bea adam Cara");
});

test("ticket types are in the order they first sold", () => {
  const sold = [g("A", "2026-12-09T10:00:00Z", "Final release"), g("B", "2026-12-05T10:00:00Z", "Second release"),
    g("C", "2026-12-08T10:00:00Z", "First release"), g("D", "2026-12-01T10:00:00Z", "First release"), g("E", "2026-11-01T10:00:00Z", null)];
  assert.deepEqual(tierOrder(sold), ["First release", "Second release", "Final release"]);
  assert.equal(sortGuests(sold, "tier").map((x) => x.guest_name).join(""), "CDBAE");
});

test("sorting does not change the list it is given, and missing fields do not throw", () => {
  const before = [...list];
  names("oldest");
  assert.deepEqual(list, before);
  assert.equal(sortGuests([{}, { guest_email: "a@x.test" }], "purchase").length, 2);
  assert.equal(groupOf({ order_id: "o" }), "Ticket");
  assert.equal(groupOf({}), "Guestlist");
});

test("a list offers only the sorts that fit it, and falls back to its own default", () => {
  const on = { tickets: true, checkedIn: true };
  assert.deepEqual(sortOptions("all", on), ["name", "purchase", "newest", "oldest", "tier", "checkin"]);
  assert.deepEqual(sortOptions("requests", on), ["name", "newest", "oldest"]);
  assert.deepEqual(sortOptions("all", {}), ["name", "newest", "oldest"]);
  assert.equal(activeSort("all", "tier", sortOptions("all", on)), "tier");
  assert.equal(activeSort("requests", "tier", sortOptions("requests", on)), "newest");
  assert.equal(activeSort("in", null, sortOptions("in", on)), "checkin");
});
