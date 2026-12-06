// Unit tests for the words of the new-tier push
// (supabase/functions/_shared/tierPushCopy.ts).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { buyerPriceMinor, newTierPushCopy, pushPrice } from "../../supabase/functions/_shared/tierPushCopy.ts";
import { buyerPrice } from "../../src/lib/fees.js";

const fee = { percent: 2.4, fixedMinor: 45 };
const event = { title: "Warehouse Sessions", currency: "gbp", fee_mode: "absorb" };
const second = { name: "Second release", price_minor: 2500 };
const vip = { name: "VIP", price_minor: 6000 };

test("one tier: title is the event name; body names the tier and its price", () => {
  assert.deepEqual(newTierPushCopy(event, [second], fee), {
    title: "Warehouse Sessions",
    body: "New tickets on sale: Second release · £25",
  });
});

test("several tiers: one body with the lowest price", () => {
  assert.equal(newTierPushCopy(event, [vip, second], fee).body, "New tickets on sale from £25");
});

test("when the event passes the fee on, the price is what the buyer pays", () => {
  // 25.00 + 45p + 2.4% of 25.00 (60p) = 26.05
  const passOn = { ...event, fee_mode: "pass_on" };
  assert.equal(newTierPushCopy(passOn, [second], fee).body, "New tickets on sale: Second release · £26.05");
  assert.equal(newTierPushCopy(passOn, [vip, second], fee).body, "New tickets on sale from £26.05");
  // an event with its own fee: 1% and no fixed part
  assert.equal(newTierPushCopy(passOn, [second], { percent: 1, fixedMinor: 0 }).body,
    "New tickets on sale: Second release · £25.25");
});

test("the buyer price is the same as the web app's (src/lib/fees.js)", () => {
  for (const mode of ["absorb", "pass_on"]) {
    for (const minor of [100, 999, 2500, 12345]) {
      assert.equal(buyerPriceMinor(minor, mode, fee), Math.round(buyerPrice(minor / 100, mode, fee) * 100));
    }
  }
});

test("the event's currency is used", () => {
  assert.equal(pushPrice(2500, "eur"), "€25");
  assert.equal(pushPrice(2550, "usd"), "$25.50");
  assert.equal(pushPrice(15000, "aed"), "AED 150");
  assert.equal(pushPrice(2500, null), "£25");
  assert.equal(newTierPushCopy({ ...event, currency: "aed" }, [{ name: "Table", price_minor: 50000 }], fee).body,
    "New tickets on sale: Table · AED 500");
});

test("long or untidy text is cleaned and cut", () => {
  const copy = newTierPushCopy({ ...event, title: "A".repeat(200) },
    [{ name: `  Early\n bird ${"x".repeat(100)}`, price_minor: 1000 }], fee);
  assert.equal(copy.title.length, 80);
  assert.match(copy.body, /^New tickets on sale: Early bird x+… · £10$/);
});

test("missing fields never throw and never leave an empty push", () => {
  assert.deepEqual(newTierPushCopy({}, [], fee), { title: "New tickets", body: "New tickets on sale" });
  assert.equal(newTierPushCopy(event, [{ name: "", price_minor: 2500 }], fee).body, "New tickets on sale · £25");
});
