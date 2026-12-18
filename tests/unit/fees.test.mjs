// Unit tests for the platform fee helpers: the web app's copy (src/lib/fees.js)
// and the server's (supabase/functions/_shared/fees.ts), and that the two give
// the same number for the same input.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_FEE_DEFAULTS, bookingFee, bookingFeeMinor, buyerPrice, effectiveFee, estimateMargin,
  feeFixedMaxMinor, feeLabel, minTierPriceMinor, parseFeeFixedInput, parseFeePercentInput,
  tierPriceProblem, STRIPE_CARD_CASES,
} from "../../src/lib/fees.js";
import {
  SEEDED_FEE_DEFAULTS, computeFeeMinor, loadEventFee, loadFeeDefaults, resolveFee,
} from "../../supabase/functions/_shared/fees.ts";

const CURRENCIES = ["gbp", "eur", "usd", "aed"];
// The maths tests use a fixed 2.4% fixture, so they do not move with the default.
const DEFAULTS = { percent: 2.4, fixedMinor: { gbp: 45, eur: 45, usd: 45, aed: 200 } };

test("the fallback default is today's fee: 4% + 45 / 45 / 45 / 200", () => {
  assert.equal(FALLBACK_FEE_DEFAULTS.percent, 4);
  assert.deepEqual({ ...FALLBACK_FEE_DEFAULTS.fixedMinor }, { gbp: 45, eur: 45, usd: 45, aed: 200 });
  assert.deepEqual(SEEDED_FEE_DEFAULTS, { percent: 4, fixedMinor: { gbp: 45, eur: 45, usd: 45, aed: 200 } });
});

test("effectiveFee: no override gives the default, per currency", () => {
  assert.deepEqual(effectiveFee({ currency: "gbp" }, DEFAULTS), { percent: 2.4, fixedMinor: 45, custom: false });
  assert.deepEqual(effectiveFee({ currency: "eur" }, DEFAULTS), { percent: 2.4, fixedMinor: 45, custom: false });
  assert.deepEqual(effectiveFee({ currency: "usd" }, DEFAULTS), { percent: 2.4, fixedMinor: 45, custom: false });
  assert.deepEqual(effectiveFee({ currency: "aed" }, DEFAULTS), { percent: 2.4, fixedMinor: 200, custom: false });
  assert.deepEqual(effectiveFee({ currency: "AED", fee_percent: null, fee_fixed_minor: null }, DEFAULTS),
    { percent: 2.4, fixedMinor: 200, custom: false });
  // No currency reads as GBP; no defaults argument uses the fallback.
  assert.deepEqual(effectiveFee({}), { percent: 4, fixedMinor: 45, custom: false });
  assert.deepEqual(effectiveFee(null, null), { percent: 4, fixedMinor: 45, custom: false });
});

test("effectiveFee: the two overrides are independent", () => {
  assert.deepEqual(effectiveFee({ currency: "gbp", fee_percent: 1, fee_fixed_minor: null }, DEFAULTS),
    { percent: 1, fixedMinor: 45, custom: true });
  assert.deepEqual(effectiveFee({ currency: "aed", fee_percent: null, fee_fixed_minor: 100 }, DEFAULTS),
    { percent: 2.4, fixedMinor: 100, custom: true });
  assert.deepEqual(effectiveFee({ currency: "usd", fee_percent: 5.25, fee_fixed_minor: 30 }, DEFAULTS),
    { percent: 5.25, fixedMinor: 30, custom: true });
});

test("effectiveFee: zero is an override, not 'missing'", () => {
  assert.deepEqual(effectiveFee({ currency: "gbp", fee_percent: 0, fee_fixed_minor: 0 }, DEFAULTS),
    { percent: 0, fixedMinor: 0, custom: true });
  assert.deepEqual(effectiveFee({ currency: "gbp", fee_percent: 0 }, DEFAULTS),
    { percent: 0, fixedMinor: 45, custom: true });
  // PostgREST can hand a numeric back as a string.
  assert.deepEqual(effectiveFee({ currency: "gbp", fee_percent: "1.50", fee_fixed_minor: "20" }, DEFAULTS),
    { percent: 1.5, fixedMinor: 20, custom: true });
});

test("effectiveFee follows a changed default", () => {
  const changed = { percent: 3, fixedMinor: { gbp: 50, eur: 60, usd: 70, aed: 300 } };
  assert.deepEqual(effectiveFee({ currency: "eur" }, changed), { percent: 3, fixedMinor: 60, custom: false });
  assert.deepEqual(effectiveFee({ currency: "eur", fee_fixed_minor: 10 }, changed), { percent: 3, fixedMinor: 10, custom: true });
});

test("bookingFeeMinor: default fee, all four currencies", () => {
  for (const cur of ["gbp", "eur", "usd"]) {
    const fee = effectiveFee({ currency: cur }, DEFAULTS);
    assert.equal(bookingFeeMinor(2000, fee), 93, cur); // 45 + 48
    assert.equal(bookingFeeMinor(1000, fee), 69, cur); // 45 + 24
    assert.equal(bookingFeeMinor(0, fee), 45, cur);
  }
  const aed = effectiveFee({ currency: "aed" }, DEFAULTS);
  assert.equal(bookingFeeMinor(2000, aed), 248); // 200 + 48
  assert.equal(bookingFeeMinor(10000, aed), 440); // 200 + 240
});

test("bookingFeeMinor: override percent only, fixed only, both, zero", () => {
  assert.equal(bookingFeeMinor(2000, effectiveFee({ currency: "gbp", fee_percent: 1 }, DEFAULTS)), 65); // 45 + 20
  assert.equal(bookingFeeMinor(2000, effectiveFee({ currency: "gbp", fee_fixed_minor: 0 }, DEFAULTS)), 48); // 0 + 48
  assert.equal(bookingFeeMinor(2000, effectiveFee({ currency: "gbp", fee_percent: 5, fee_fixed_minor: 100 }, DEFAULTS)), 200);
  assert.equal(bookingFeeMinor(2000, effectiveFee({ currency: "gbp", fee_percent: 0, fee_fixed_minor: 0 }, DEFAULTS)), 0);
  assert.equal(bookingFeeMinor(2000, effectiveFee({ currency: "aed", fee_percent: 20, fee_fixed_minor: 2000 }, DEFAULTS)), 2400);
});

test("bookingFeeMinor: rounding is to the nearest minor unit, a half rounds up", () => {
  const fee = (percent) => ({ percent, fixedMinor: 0 });
  assert.equal(bookingFeeMinor(1020, fee(2.4)), 24); // 24.48
  assert.equal(bookingFeeMinor(1021, fee(2.4)), 25); // 24.504
  assert.equal(bookingFeeMinor(50, fee(1)), 1); // exactly 0.5 -> 1
  assert.equal(bookingFeeMinor(150, fee(1)), 2); // exactly 1.5 -> 2
  assert.equal(bookingFeeMinor(49, fee(1)), 0); // 0.49
  assert.equal(bookingFeeMinor(1, fee(2.4)), 0);
  assert.equal(bookingFeeMinor(21, fee(2.4)), 1); // 0.504
  // Two decimals of percent are kept: 2.25% of 20.00 = 45; 0.01% of 100.00 = 1.
  assert.equal(bookingFeeMinor(2000, fee(2.25)), 45);
  assert.equal(bookingFeeMinor(10000, fee(0.01)), 1);
  // Percent values that are not exact in binary (1.15 * 100 = 114.99999...).
  assert.equal(bookingFeeMinor(10000, fee(1.15)), 115);
  assert.equal(bookingFeeMinor(10000, fee(19.99)), 1999);
});

test("the default fee gives exactly what the old constant (45 + round(0.024 * price)) gave", () => {
  const fee = effectiveFee({ currency: "gbp" }, DEFAULTS);
  for (let price = 0; price <= 300000; price++) {
    const old = 45 + Math.round(0.024 * price);
    if (bookingFeeMinor(price, fee) !== old) assert.fail(`price ${price}: ${bookingFeeMinor(price, fee)} vs old ${old}`);
  }
});

test("server and app compute the same fee for every percent and a spread of prices", () => {
  for (let hundredths = 0; hundredths <= 2000; hundredths++) {
    const percent = hundredths / 100;
    for (const fixedMinor of [0, 45, 200]) {
      for (const price of [1, 49, 50, 99, 333, 1000, 1999, 2000, 12345, 99999]) {
        const app = bookingFeeMinor(price, { percent, fixedMinor });
        const server = computeFeeMinor(price, { percent, fixedMinor });
        if (app !== server) assert.fail(`${percent}% + ${fixedMinor} on ${price}: app ${app}, server ${server}`);
        assert.ok(Number.isInteger(server));
      }
    }
  }
});

test("server resolveFee matches the app's effectiveFee", () => {
  const events = [
    {}, { fee_percent: null, fee_fixed_minor: null }, { fee_percent: 1 }, { fee_fixed_minor: 10 },
    { fee_percent: 0, fee_fixed_minor: 0 }, { fee_percent: 20, fee_fixed_minor: 500 }, { fee_percent: 3.75, fee_fixed_minor: null },
  ];
  for (const cur of CURRENCIES) {
    for (const e of events) {
      const event = { currency: cur, ...e };
      const app = effectiveFee(event, FALLBACK_FEE_DEFAULTS);
      assert.deepEqual(resolveFee(event, SEEDED_FEE_DEFAULTS), { percent: app.percent, fixedMinor: app.fixedMinor }, JSON.stringify(event));
    }
  }
});

test("server resolveFee refuses a broken configuration instead of charging it", () => {
  assert.throws(() => resolveFee({ currency: "gbp", fee_percent: 25 }, SEEDED_FEE_DEFAULTS));
  assert.throws(() => resolveFee({ currency: "gbp", fee_percent: -1 }, SEEDED_FEE_DEFAULTS));
  assert.throws(() => resolveFee({ currency: "gbp", fee_fixed_minor: -5 }, SEEDED_FEE_DEFAULTS));
  assert.throws(() => resolveFee({ currency: "gbp", fee_fixed_minor: 4.5 }, SEEDED_FEE_DEFAULTS));
  assert.throws(() => resolveFee({ currency: "gbp" }, { percent: NaN, fixedMinor: { gbp: 45 } }));
});

// A stand-in for the service client: answers each table with a canned result.
function fakeDb(results) {
  const calls = [];
  return {
    calls,
    from(table) {
      calls.push(table);
      const q = { select: () => q, eq: () => q, maybeSingle: async () => results[table] };
      return q;
    },
  };
}
const CONFIG_ROW = { fee_percent: 3, fee_fixed_gbp_minor: 50, fee_fixed_eur_minor: 60, fee_fixed_usd_minor: 70, fee_fixed_aed_minor: 300 };

test("server loadFeeDefaults: reads the row; seeded values only when the columns do not exist", async () => {
  assert.deepEqual(await loadFeeDefaults(fakeDb({ app_config: { data: CONFIG_ROW, error: null } })),
    { percent: 3, fixedMinor: { gbp: 50, eur: 60, usd: 70, aed: 300 } });
  assert.deepEqual(await loadFeeDefaults(fakeDb({ app_config: { data: null, error: { code: "42703", message: "column does not exist" } } })),
    SEEDED_FEE_DEFAULTS);
  // Any other failure must stop the checkout, not charge a stale fee.
  await assert.rejects(loadFeeDefaults(fakeDb({ app_config: { data: null, error: { code: "57014", message: "timeout" } } })));
  await assert.rejects(loadFeeDefaults(fakeDb({ app_config: { data: null, error: null } })));
});

test("server loadEventFee: uses the row's override columns, fetches them when the row lacks them", async () => {
  const config = { data: CONFIG_ROW, error: null };
  // Row read with select('*'): no second read of events.
  let db = fakeDb({ app_config: config });
  assert.deepEqual(await loadEventFee(db, { id: "e", currency: "eur", fee_percent: null, fee_fixed_minor: 10 }), { percent: 3, fixedMinor: 10 });
  assert.deepEqual(db.calls, ["app_config"]);
  // Row read with a column list: the override is fetched.
  db = fakeDb({ app_config: config, events: { data: { fee_percent: 0, fee_fixed_minor: null }, error: null } });
  assert.deepEqual(await loadEventFee(db, { id: "e", currency: "aed" }), { percent: 0, fixedMinor: 300 });
  assert.deepEqual(db.calls.sort(), ["app_config", "events"]);
  // Functions deployed before the migration: both reads say "no such column".
  const missing = { data: null, error: { code: "42703", message: "column does not exist" } };
  db = fakeDb({ app_config: missing, events: missing });
  assert.deepEqual(await loadEventFee(db, { id: "e", currency: "aed" }), { percent: 4, fixedMinor: 200 });
  // A failed read of the override stops the checkout.
  db = fakeDb({ app_config: config, events: { data: null, error: { code: "57014", message: "timeout" } } });
  await assert.rejects(loadEventFee(db, { id: "e", currency: "gbp" }));
});

test("bookingFee and buyerPrice work in major units", () => {
  const gbp = effectiveFee({ currency: "gbp" }, DEFAULTS);
  assert.equal(bookingFee(20, gbp), 0.93);
  assert.equal(bookingFee("10.20", gbp), 0.69); // 45 + round(24.48)
  assert.equal(buyerPrice(20, "pass_on", gbp), 20.93);
  assert.equal(buyerPrice(20, "absorb", gbp), 20);
  assert.equal(buyerPrice(0, "pass_on", gbp), 0);
  const zero = effectiveFee({ currency: "gbp", fee_percent: 0, fee_fixed_minor: 0 }, DEFAULTS);
  assert.equal(bookingFee(20, zero), 0);
  assert.equal(buyerPrice(20, "pass_on", zero), 20);
});

test("feeLabel: default fee in each currency, with decimals", () => {
  assert.equal(feeLabel("gbp", effectiveFee({ currency: "gbp" }, DEFAULTS)), "45p + 2.4% per ticket");
  assert.equal(feeLabel("usd", effectiveFee({ currency: "usd" }, DEFAULTS)), "45¢ + 2.4% per ticket");
  assert.equal(feeLabel("eur", effectiveFee({ currency: "eur" }, DEFAULTS)), "€0.45 + 2.4% per ticket");
  assert.equal(feeLabel("aed", effectiveFee({ currency: "aed" }, DEFAULTS)), "AED 2.00 + 2.4% per ticket");
  assert.equal(feeLabel(undefined, effectiveFee({}, DEFAULTS)), "45p + 2.4% per ticket");
});

test("feeLabel: overrides, decimals and zero parts", () => {
  assert.equal(feeLabel("gbp", { percent: 2.25, fixedMinor: 30 }), "30p + 2.25% per ticket");
  assert.equal(feeLabel("gbp", { percent: 3, fixedMinor: 45 }), "45p + 3% per ticket");
  assert.equal(feeLabel("gbp", { percent: 0.5, fixedMinor: 45 }), "45p + 0.5% per ticket");
  assert.equal(feeLabel("gbp", { percent: "2.40", fixedMinor: 45 }), "45p + 2.4% per ticket");
  assert.equal(feeLabel("gbp", { percent: 2.4, fixedMinor: 150 }), "£1.50 + 2.4% per ticket");
  assert.equal(feeLabel("usd", { percent: 2.4, fixedMinor: 100 }), "$1.00 + 2.4% per ticket");
  assert.equal(feeLabel("gbp", { percent: 2.4, fixedMinor: 0 }), "2.4% per ticket");
  assert.equal(feeLabel("eur", { percent: 0, fixedMinor: 45 }), "€0.45 per ticket");
  assert.equal(feeLabel("gbp", { percent: 0, fixedMinor: 0 }), "No platform fee");
  assert.equal(feeLabel("aed", { percent: 20, fixedMinor: 2000 }), "AED 20.00 + 20% per ticket");
});

test("minTierPriceMinor: default fee", () => {
  const min = (mode, cur) => minTierPriceMinor(mode, cur, effectiveFee({ currency: cur }, DEFAULTS));
  assert.equal(min("absorb", "gbp"), 47); // 45 + round(1.128) = 46 < 47
  assert.equal(min("absorb", "usd"), 50);
  assert.equal(min("absorb", "eur"), 50);
  assert.equal(min("absorb", "aed"), 206);
  assert.equal(min("pass_on", "gbp"), 1);
  assert.equal(min("pass_on", "usd"), 5);
  assert.equal(min("pass_on", "eur"), 5);
  assert.equal(min("pass_on", "aed"), 1);
});

test("minTierPriceMinor: follows the event's fee", () => {
  // Zero fee: only Stripe's minimum charge is left.
  const zero = { percent: 0, fixedMinor: 0 };
  assert.equal(minTierPriceMinor("absorb", "gbp", zero), 30);
  assert.equal(minTierPriceMinor("pass_on", "gbp", zero), 30);
  assert.equal(minTierPriceMinor("absorb", "aed", zero), 200);
  // A bigger fixed part raises the absorb minimum above it.
  assert.equal(minTierPriceMinor("absorb", "gbp", { percent: 2.4, fixedMinor: 100 }), 103); // 100 + round(2.472) = 102 < 103
  // The top of the range still ends: 500 + 20%.
  assert.equal(minTierPriceMinor("absorb", "gbp", { percent: 20, fixedMinor: 500 }), 626); // 500 + 125 = 625 < 626
  assert.equal(minTierPriceMinor("absorb", "aed", { percent: 20, fixedMinor: 2000 }), 2501);
  // Whatever the fee, the result is sellable and one less is not.
  for (const mode of ["absorb", "pass_on"]) {
    for (const cur of CURRENCIES) {
      for (const fee of [zero, { percent: 2.4, fixedMinor: 45 }, { percent: 20, fixedMinor: feeFixedMaxMinor(cur) }, { percent: 7.5, fixedMinor: 1 }]) {
        const price = minTierPriceMinor(mode, cur, fee);
        assert.equal(tierPriceProblem(price / 100, mode, cur, fee), null);
        if (price > 1) assert.notEqual(tierPriceProblem((price - 1) / 100, mode, cur, fee), null);
      }
    }
  }
});

test("tierPriceProblem: reasons, with the event's fee", () => {
  const gbp = effectiveFee({ currency: "gbp" }, DEFAULTS);
  assert.equal(tierPriceProblem("", "absorb", "gbp", gbp), null);
  assert.equal(tierPriceProblem("0", "absorb", "gbp", gbp), null);
  assert.equal(tierPriceProblem("5", "absorb", "gbp", gbp), null);
  assert.deepEqual(tierPriceProblem("0.20", "absorb", "gbp", gbp), { minMinor: 47, reason: "fee_larger" });
  assert.deepEqual(tierPriceProblem("0.46", "absorb", "gbp", gbp), { minMinor: 47, reason: "fee_equal" });
  // 0.40 is fine on a zero-fee event, and refused on the default.
  assert.equal(tierPriceProblem("0.40", "absorb", "gbp", { percent: 0, fixedMinor: 0 }), null);
  assert.deepEqual(tierPriceProblem("0.20", "absorb", "gbp", { percent: 0, fixedMinor: 0 }), { minMinor: 30, reason: "stripe_minimum" });
  assert.deepEqual(tierPriceProblem("0.03", "pass_on", "usd", effectiveFee({ currency: "usd" }, DEFAULTS)), { minMinor: 5, reason: "stripe_minimum" });
});

test("estimateMargin: fee minus Stripe processing minus the payout fee", () => {
  const gbp = effectiveFee({ currency: "gbp" }, DEFAULTS);
  const [uk, eea, intl] = STRIPE_CARD_CASES;
  // pass_on, 20.00: fee 93, charge 2093, host 2000.
  // UK: 1.5% of 2093 = 31.395 -> 31, + 20 = 51; payout 0.25% of 2000 = 5.
  assert.deepEqual(estimateMargin(2000, "pass_on", gbp, uk, "gbp"),
    { feeMinor: 93, chargeMinor: 2093, hostMinor: 2000, processingMinor: 51, payoutMinor: 5, marginMinor: 37 });
  // absorb, 20.00: charge 2000, host 1907. UK: 30 + 20 = 50; payout round(4.7675) = 5.
  assert.deepEqual(estimateMargin(2000, "absorb", gbp, uk, "gbp"),
    { feeMinor: 93, chargeMinor: 2000, hostMinor: 1907, processingMinor: 50, payoutMinor: 5, marginMinor: 38 });
  // EEA 2.5%: round(52.325) = 52, + 20 = 72 -> 93 - 72 - 5 = 16.
  assert.equal(estimateMargin(2000, "pass_on", gbp, eea, "gbp").marginMinor, 16);
  // International 3.25%: round(68.0225) = 68, + 20 = 88 -> 93 - 88 - 5 = 0.
  assert.equal(estimateMargin(2000, "pass_on", gbp, intl, "gbp").marginMinor, 0);
  // Zero fee: DoorMan pays Stripe's cost.
  assert.equal(estimateMargin(2000, "pass_on", { percent: 0, fixedMinor: 0 }, uk, "gbp").marginMinor, -55);
  // AED uses 1.00 as the card's fixed part.
  assert.equal(estimateMargin(10000, "absorb", effectiveFee({ currency: "aed" }, DEFAULTS), uk, "aed").processingMinor, 250);
});

test("admin inputs: percent", () => {
  assert.deepEqual(parseFeePercentInput("2.4"), { value: 2.4 });
  assert.deepEqual(parseFeePercentInput(" 0 "), { value: 0 });
  assert.deepEqual(parseFeePercentInput("20"), { value: 20 });
  assert.deepEqual(parseFeePercentInput("2.25"), { value: 2.25 });
  assert.deepEqual(parseFeePercentInput(""), { value: null });
  for (const bad of ["20.01", "21", "-1", "2.345", "abc", "2,4", "1e1", "."]) {
    assert.ok(parseFeePercentInput(bad).error, bad);
  }
});

test("admin inputs: fixed part in major units, limits per currency", () => {
  assert.deepEqual(parseFeeFixedInput("0.45", "gbp"), { value: 45 });
  assert.deepEqual(parseFeeFixedInput("0", "gbp"), { value: 0 });
  assert.deepEqual(parseFeeFixedInput("5", "gbp"), { value: 500 });
  assert.deepEqual(parseFeeFixedInput("0.29", "usd"), { value: 29 }); // 0.29 * 100 = 28.999...
  assert.deepEqual(parseFeeFixedInput("20.00", "aed"), { value: 2000 });
  assert.deepEqual(parseFeeFixedInput("", "gbp"), { value: null });
  assert.ok(parseFeeFixedInput("5.01", "gbp").error);
  assert.ok(parseFeeFixedInput("5.01", "eur").error);
  assert.ok(parseFeeFixedInput("20.01", "aed").error);
  assert.ok(parseFeeFixedInput("-1", "gbp").error);
  assert.ok(parseFeeFixedInput("0.455", "gbp").error);
  assert.equal(feeFixedMaxMinor("aed"), 2000);
  assert.equal(feeFixedMaxMinor("usd"), 500);
});
