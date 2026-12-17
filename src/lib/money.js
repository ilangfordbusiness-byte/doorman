// Currency helpers shared by pages. Money is integer minor units everywhere
// except display (see docs/STANDARDS.md); the fee maths and feeLabel live in
// fees.js. Keep this file free of the phone library (libphonenumber is ~37 KB
// gzipped): every page that shows a price imports it. The host's default
// currency, which reads their phone's country, lives in hostCurrency.js.

// Currencies an event can be priced in, in picker order.
export const EVENT_CURRENCIES = [
  { code: "gbp", label: "GBP (£)" },
  { code: "eur", label: "EUR (€)" },
  { code: "usd", label: "USD ($)" },
  { code: "aed", label: "AED" },
];

// AED has no single-character symbol in common use: "AED 20.00".
export const CURRENCY_SYMBOL = { gbp: "£", eur: "€", usd: "$", aed: "AED " };

// "£" / "€" / "$" / "AED " for a currency code; "" for anything unknown,
// never a hardcoded pound sign.
export function currencySymbol(code) {
  return CURRENCY_SYMBOL[String(code || "gbp").toLowerCase()] || "";
}

// Major units in ("12.5") -> "$12.50".
export function formatMajor(major, code) {
  return `${currencySymbol(code)}${(Number(major) || 0).toFixed(2)}`;
}

// Minor units in (1250) -> "$12.50". Mirrors formatMoney in
// supabase/functions/_shared/tickets.ts.
export function formatMoney(minor, code) {
  return formatMajor((Number(minor) || 0) / 100, code);
}

const EURO_COUNTRIES = new Set([
  "IE", "FR", "DE", "ES", "IT", "PT", "NL", "BE", "AT", "FI", "GR", "EE", "LV",
  "LT", "LU", "MT", "CY", "SI", "SK", "HR",
]);

// Sensible event currency for a host in `country` (ISO-3166 alpha-2).
export function defaultCurrencyForCountry(country) {
  const c = String(country || "").toUpperCase();
  if (c === "US" || c === "CA") return "usd";
  if (EURO_COUNTRIES.has(c)) return "eur";
  if (c === "AE") return "aed";
  return "gbp";
}

// Countries a host's Stripe account can be in. Checkout uses destination
// charges from a UK platform, and Stripe only moves those funds to accounts in
// the UK, EEA, Switzerland, the US and Canada. The server enforces this
// (PAYOUT_COUNTRIES in supabase/functions/stripeConnect); this copy only keeps
// unsupported countries out of the picker.
const PAYOUT_COUNTRIES = new Set([
  "GB", "CH", "US", "CA",
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
  "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES",
  "SE", "IS", "LI", "NO",
]);

export function isPayoutCountry(country) {
  return PAYOUT_COUNTRIES.has(String(country || "").toUpperCase());
}
