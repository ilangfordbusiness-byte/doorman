// The words of the new-tier push. No Deno APIs, so the unit tests
// (tests/unit/tierPushCopy.test.mjs) load it as is.
//
//   title  the event's name
//   body   one tier:      "New tickets on sale: Second release · £25"
//          several tiers: "New tickets on sale from £25"
//
// The price is what the buyer pays for one ticket: the tier price, plus the
// platform fee when the event passes the fee on (fee_mode 'pass_on'), as
// createTicketCheckout charges it and the checkout page shows it. The fee is
// the one resolved for the event (loadEventFee); it is never a constant here.
import { clean, clip } from './eventPushCopy.ts';
import { computeFeeMinor, type Fee } from './fees.ts';

// deno-lint-ignore no-explicit-any
type Row = any;

const TITLE_MAX = 80;
const TIER_NAME_MAX = 60;

// Same symbols as currencySymbol in tickets.ts (which the unit tests cannot
// load: it imports the email code).
const SYMBOL: Record<string, string> = { gbp: '£', eur: '€', usd: '$', aed: 'AED ' };

// What a buyer pays for one ticket of a tier, in minor units.
export function buyerPriceMinor(priceMinor: number, feeMode: unknown, fee: Fee): number {
  const price = Math.round(Number(priceMinor) || 0);
  if (feeMode !== 'pass_on' || price <= 0) return price;
  return price + computeFeeMinor(price, fee);
}

// "£25", "£25.50", "AED 20": a whole amount has no decimals.
export function pushPrice(minor: number, currency: unknown): string {
  const symbol = SYMBOL[String(currency || 'gbp').toLowerCase()] ?? '';
  const whole = minor % 100 === 0;
  return `${symbol}${whole ? String(minor / 100) : (minor / 100).toFixed(2)}`;
}

// `tiers` are the tiers that opened together (at least one), each with
// name and price_minor.
export function newTierPushCopy(event: Row, tiers: Row[], fee: Fee): { title: string; body: string } {
  const title = clip(clean(event?.title) || 'New tickets', TITLE_MAX);
  const prices = (tiers ?? [])
    .map((t) => buyerPriceMinor(Number(t?.price_minor), event?.fee_mode, fee))
    .filter((p) => Number.isFinite(p) && p > 0);
  if (!prices.length) return { title, body: 'New tickets on sale' };
  if (tiers.length === 1) {
    const name = clip(clean(tiers[0]?.name), TIER_NAME_MAX);
    const price = pushPrice(prices[0], event?.currency);
    return { title, body: name ? `New tickets on sale: ${name} · ${price}` : `New tickets on sale · ${price}` };
  }
  return { title, body: `New tickets on sale from ${pushPrice(Math.min(...prices), event?.currency)}` };
}
