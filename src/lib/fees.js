// Client side of the platform fee: a fixed part + a percent per ticket, on the
// post-discount price in minor units.
//
// The fee is NOT a constant. The default is in public.app_config and an admin
// can give one event its own fee (events.fee_percent / events.fee_fixed_minor,
// null = default). Pages get the fee for an event from useEventFee (or
// effectiveFee below) and pass it to these helpers.
//
// Units, the same as the database and supabase/functions/_shared/fees.ts:
//   * percent is a PERCENTAGE NUMBER with at most 2 decimals: 2.4 means 2.4%.
//   * the fixed part is integer minor units of the event's currency.
//
// This only shows the fee (the booking fee line when an event passes it to
// buyers, the label on the host's pages, the low-price warning). The server
// computes the real charge independently at checkout.
//
// No imports here, so the unit tests can load this file with plain Node.

const code = (currency) => String(currency || "gbp").toLowerCase();
const isSet = (v) => v !== null && v !== undefined && v !== "";

// The standard default (4% + 45 / 45 / 45 / 200 since migration
// 20261223120000). Used only until the real default has loaded, or when the
// database does not have the fee columns yet.
/** @type {{ percent: number, fixedMinor: Record<string, number> }} */
export const FALLBACK_FEE_DEFAULTS = Object.freeze({
  percent: 4,
  fixedMinor: Object.freeze({ gbp: 45, eur: 45, usd: 45, aed: 200 }),
});

// Limits an admin can set, mirrored by CHECK constraints in the database.
export const FEE_PERCENT_MAX = 20;
export function feeFixedMaxMinor(currency) {
  return code(currency) === "aed" ? 2000 : 500;
}

// The ONE way to get the fee for an event: each part is the event's own
// override when set, else the default for the event's currency.
//   event:    { currency, fee_percent, fee_fixed_minor } (the last two may be
//             null or missing)
//   defaults: { percent, fixedMinor: { gbp, eur, usd, aed } } from
//             api.appConfig.feeDefaults(); the fallback is used when omitted.
// Returns { percent, fixedMinor, custom } where custom = the event has an
// override of at least one part.
export function effectiveFee(event, defaults = FALLBACK_FEE_DEFAULTS) {
  const d = defaults || FALLBACK_FEE_DEFAULTS;
  const hasPercent = isSet(event?.fee_percent);
  const hasFixed = isSet(event?.fee_fixed_minor);
  return {
    percent: hasPercent ? Number(event.fee_percent) : Number(d.percent),
    fixedMinor: hasFixed
      ? Number(event.fee_fixed_minor)
      : Number(d.fixedMinor?.[code(event?.currency)] ?? 45),
    custom: hasPercent || hasFixed,
  };
}

// Fee in minor units for one ticket at `priceMinor`. Integer maths, the same
// as computeFeeMinor on the server: the percent is held in hundredths
// (2.4% -> 240), so a half always rounds up the same way on both sides.
export function bookingFeeMinor(priceMinor, fee) {
  const hundredths = Math.round(fee.percent * 100);
  return fee.fixedMinor + Math.round((hundredths * priceMinor) / 10000);
}

// Major units in, major units out (mirrors the server's minor-unit rounding).
export function bookingFee(price, fee) {
  return bookingFeeMinor(Math.round(Number(price) * 100), fee) / 100;
}

// The fee as copy: "45p + 2.4% per ticket", "45¢ + 2.4% per ticket",
// "€0.45 + 2.4% per ticket", "AED 2.00 + 2.4% per ticket". A part that is zero
// is left out ("2.4% per ticket", "45p per ticket"); both zero is
// "No platform fee".
const FEE_SYMBOL = { gbp: "£", eur: "€", usd: "$", aed: "AED " };
export function feeLabel(currency, fee) {
  const c = code(currency);
  const fixedMinor = Number(fee?.fixedMinor) || 0;
  const percent = Number(fee?.percent) || 0;
  // Under 1.00, pence and cents read better than "£0.45"; from 1.00 up they
  // would not ("150p").
  const fixed = fixedMinor < 100 && c === "gbp" ? `${fixedMinor}p`
    : fixedMinor < 100 && c === "usd" ? `${fixedMinor}¢`
    : `${FEE_SYMBOL[c] || ""}${(fixedMinor / 100).toFixed(2)}`;
  // Number() drops trailing zeros: 2.40 -> "2.4", 3.00 -> "3", 2.25 -> "2.25".
  const pct = `${Number(percent.toFixed(2))}%`;
  if (fixedMinor <= 0 && percent <= 0) return "No platform fee";
  if (fixedMinor <= 0) return `${pct} per ticket`;
  if (percent <= 0) return `${fixed} per ticket`;
  return `${fixed} + ${pct} per ticket`;
}

// Lowest price (major units) a discount can bring a ticket down to. Mirrors
// minPaidMinor on the server.
const MIN_PAID_MINOR = { gbp: 50, eur: 50, usd: 50, aed: 200 };
export function minPaid(currency) {
  return (MIN_PAID_MINOR[code(currency)] ?? 50) / 100;
}

// The price a buyer actually pays for a ticket priced `price`, given the
// event's fee mode and fee. Under 'absorb' (and for free tickets) it is
// unchanged.
export function buyerPrice(price, feeMode, fee) {
  const p = Number(price) || 0;
  if (feeMode !== "pass_on" || p <= 0) return p;
  return p + bookingFee(p, fee);
}

// Stripe's minimum charge per currency, in minor units. Anything else gets the
// highest of these.
const STRIPE_MIN_CHARGE_MINOR = { gbp: 30, usd: 50, eur: 50, aed: 200 };

export function stripeMinChargeMinor(currency) {
  return STRIPE_MIN_CHARGE_MINOR[code(currency)] ?? 50;
}

// The lowest tier price (minor units) a buyer can actually check out at, for
// an event with this fee. The charge has to reach Stripe's minimum and the fee
// has to stay below the charge. Under 'pass_on' the charge is price + fee;
// otherwise it is the price alone. Mirrors minTierPriceMinor on the server.
// This only warns the host early; the server recomputes independently.
export function minTierPriceMinor(feeMode, currency, fee) {
  const stripeMin = stripeMinChargeMinor(currency);
  const chargeable = (p) => {
    const feeMinor = bookingFeeMinor(p, fee);
    const charge = feeMode === "pass_on" ? p + feeMinor : p;
    return feeMinor < charge && charge >= stripeMin;
  };
  let price = 1;
  // The fee limits (20%, 20.00 fixed) put the answer far below this bound.
  while (!chargeable(price) && price < 1000000) price += 1;
  return price;
}

// Why a tier price typed by the host (major units, raw input value) can't be
// bought, or null when it can. Empty and 0 are not flagged here.
// reason: "fee_larger" | "fee_equal" | "stripe_minimum".
export function tierPriceProblem(price, feeMode, currency, fee) {
  const major = Number(price);
  if (!Number.isFinite(major) || major <= 0) return null;
  const priceMinor = Math.round(major * 100);
  const minMinor = minTierPriceMinor(feeMode, currency, fee);
  if (priceMinor >= minMinor) return null;
  const feeMinor = bookingFeeMinor(priceMinor, fee);
  let reason = "stripe_minimum";
  if (feeMode !== "pass_on" && feeMinor >= priceMinor) reason = feeMinor > priceMinor ? "fee_larger" : "fee_equal";
  return { minMinor, reason };
}

// --- Admin margin estimate ---------------------------------------------------
// What DoorMan keeps from one ticket after Stripe's own costs. An ESTIMATE for
// the admin page only: real Stripe pricing depends on the card and the account.
//   processing: a percent of the charged amount + a fixed amount per charge
//   payout:     0.25% of what is paid out to the host (Connect payout fee)
// Card cases shown on the admin page: percent of the charge + 20 minor units
// (1.00 for AED, where 20 fils would be far too low). Currency conversion
// costs are not included.
export const STRIPE_CARD_CASES = [
  { id: "uk", label: "UK card", percent: 1.5, fixedMinor: 20 },
  { id: "eea", label: "EEA card", percent: 2.5, fixedMinor: 20 },
  { id: "intl", label: "International card", percent: 3.25, fixedMinor: 20 },
];
export const STRIPE_PAYOUT_PERCENT = 0.25;

// priceMinor: the ticket's face price. Returns minor units (may be fractional
// before rounding, so each part is rounded to a whole minor unit).
export function estimateMargin(priceMinor, feeMode, fee, card = STRIPE_CARD_CASES[0], currency = "gbp") {
  const feeMinor = bookingFeeMinor(priceMinor, fee);
  const chargeMinor = feeMode === "pass_on" ? priceMinor + feeMinor : priceMinor;
  const hostMinor = chargeMinor - feeMinor;
  const processingMinor = Math.round((card.percent / 100) * chargeMinor) + (code(currency) === "aed" ? 100 : card.fixedMinor);
  const payoutMinor = Math.round((STRIPE_PAYOUT_PERCENT / 100) * hostMinor);
  return {
    feeMinor, chargeMinor, hostMinor, processingMinor, payoutMinor,
    marginMinor: feeMinor - processingMinor - payoutMinor,
  };
}

// --- Admin inputs ------------------------------------------------------------
// What the admin types -> the value to send. Both return { value } or
// { error }. An empty input gives { value: null }: "use the default" for an
// event's override (the default itself refuses null in the form).
export function parseFeePercentInput(text) {
  const raw = String(text ?? "").trim();
  if (raw === "") return { value: null };
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { error: "Percent: a number with at most 2 decimals, for example 2.4" };
  const value = Number(raw);
  if (value > FEE_PERCENT_MAX) return { error: `Percent: between 0 and ${FEE_PERCENT_MAX}` };
  return { value };
}

// Typed in major units ("0.45"), returned in minor units (45).
export function parseFeeFixedInput(text, currency) {
  const raw = String(text ?? "").trim();
  if (raw === "") return { value: null };
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { error: "Fixed part: an amount with at most 2 decimals, for example 0.45" };
  const value = Math.round(Number(raw) * 100);
  const max = feeFixedMaxMinor(currency);
  if (value > max) return { error: `Fixed part: between 0 and ${(max / 100).toFixed(2)} ${code(currency).toUpperCase()}` };
  return { value };
}
