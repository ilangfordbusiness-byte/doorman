import { countryFromValue } from "@/lib/phone";
import { EVENT_CURRENCIES, defaultCurrencyForCountry } from "@/lib/money";

// Event currency to preselect for a host: their connected Stripe account's
// settlement currency when we know it (a payout in any other currency gets
// converted), otherwise inferred from their phone's country, else GBP.
// Separate from money.js so pages that only show prices don't load the
// phone library.
export function defaultCurrencyForUser(user) {
  const stripeCur = String(user?.stripe_default_currency || "").toLowerCase();
  if (EVENT_CURRENCIES.some((c) => c.code === stripeCur)) return stripeCur;
  return defaultCurrencyForCountry(countryFromValue(user?.phone));
}
