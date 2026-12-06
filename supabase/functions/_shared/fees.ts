// The platform fee: what DoorMan keeps per paid ticket.
//
//   fee = fixed part + percent of the (post-discount) ticket price
//
// The default lives in public.app_config and an event can have its own
// override in events.fee_percent / events.fee_fixed_minor (null = default; the
// two are independent). Only an admin can change either, through adminEvents.
//
// Units, the same in the database, here and in the web app (src/lib/fees.js):
//   * percent is a PERCENTAGE NUMBER with at most 2 decimals: 2.4 means 2.4%.
//   * the fixed part is integer minor units of the event's currency.
//
// The value computed here at checkout is the only one that decides a charge.
// The web app shows the same maths (src/lib/fees.js; tests/unit/fees.test.mjs
// checks the two agree) but never decides it. An order keeps the fee it was
// created with in ticket_orders.platform_fee_minor: nothing recomputes it.
//
// This file has no imports so the unit tests can load it with plain Node.

export type FeeDefaults = { percent: number; fixedMinor: Record<string, number> };
// A fee resolved for one event: its currency's fixed part and the percent.
export type Fee = { percent: number; fixedMinor: number };

// The values the default was seeded with. Used only while the columns do not
// exist yet (functions deployed before the migration), never as a silent
// fallback for a failed read.
export const SEEDED_FEE_DEFAULTS: FeeDefaults = {
  percent: 2.4,
  fixedMinor: { gbp: 45, eur: 45, usd: 45, aed: 200 },
};
const FIXED_FALLBACK_MINOR = 45; // a currency outside the four: events only offer those

// Limits, mirrored by CHECK constraints in the database.
export const FEE_PERCENT_MAX = 20;
export function feeFixedMaxMinor(currency: unknown): number {
  return currencyCode(currency) === 'aed' ? 2000 : 500;
}

function currencyCode(currency: unknown): string {
  return String(currency || 'gbp').toLowerCase();
}

const isSet = (v: unknown) => v !== null && v !== undefined && v !== '';

// The fee for one event: each part is the event's override when set, else the
// default for the event's currency.
export function resolveFee(
  event: { currency?: unknown; fee_percent?: unknown; fee_fixed_minor?: unknown } | null | undefined,
  defaults: FeeDefaults,
): Fee {
  const code = currencyCode(event?.currency);
  const percent = isSet(event?.fee_percent) ? Number(event?.fee_percent) : Number(defaults.percent);
  const fixedMinor = isSet(event?.fee_fixed_minor)
    ? Number(event?.fee_fixed_minor)
    : Number(defaults.fixedMinor[code] ?? FIXED_FALLBACK_MINOR);
  if (!Number.isFinite(percent) || percent < 0 || percent > FEE_PERCENT_MAX
    || !Number.isInteger(fixedMinor) || fixedMinor < 0) {
    throw new Error('Invalid platform fee configuration');
  }
  return { percent, fixedMinor };
}

// Fee in minor units for one ticket paid at `paidMinor`. Integer maths: the
// percent is held in hundredths (2.4% -> 240) so a half rounds up the same way
// every time, with no floating-point drift between the server and the app.
export function computeFeeMinor(paidMinor: number, fee: Fee): number {
  const hundredths = Math.round(fee.percent * 100);
  return fee.fixedMinor + Math.round((hundredths * paidMinor) / 10000);
}

// deno-lint-ignore no-explicit-any
type Db = any; // a service-role SupabaseClient (kept untyped: no imports here)

const isMissingColumn = (error: { code?: string } | null) => !!error && String(error.code) === '42703';

// Reads the default from app_config. Before the migration the columns do not
// exist (Postgres error 42703): the seeded values apply, which is what the old
// constants were. Any other failure throws, so a checkout never charges a fee
// that an admin has since changed.
export async function loadFeeDefaults(svc: Db): Promise<FeeDefaults> {
  const { data, error } = await svc.from('app_config')
    .select('fee_percent, fee_fixed_gbp_minor, fee_fixed_eur_minor, fee_fixed_usd_minor, fee_fixed_aed_minor')
    .maybeSingle();
  if (isMissingColumn(error)) return SEEDED_FEE_DEFAULTS;
  if (error) throw new Error(`Could not read the platform fee: ${error.message}`);
  if (!data) throw new Error('Could not read the platform fee: app_config has no row');
  return {
    percent: Number(data.fee_percent),
    fixedMinor: {
      gbp: Number(data.fee_fixed_gbp_minor),
      eur: Number(data.fee_fixed_eur_minor),
      usd: Number(data.fee_fixed_usd_minor),
      aed: Number(data.fee_fixed_aed_minor),
    },
  };
}

// The fee for one event, for createTicketCheckout and manageTicketCatalog.
// Pass the event row. If it was read with select('*') it already carries the
// two override columns and only the default is fetched; if it was read with a
// column list that leaves them out, they are fetched here.
export async function loadEventFee(
  svc: Db,
  event: { id: string; currency?: unknown; fee_percent?: unknown; fee_fixed_minor?: unknown },
): Promise<Fee> {
  let override: { fee_percent?: unknown; fee_fixed_minor?: unknown } = event;
  const hasColumns = 'fee_percent' in event && 'fee_fixed_minor' in event;
  const [defaults, fetched] = await Promise.all([
    loadFeeDefaults(svc),
    hasColumns
      ? Promise.resolve(null)
      : svc.from('events').select('fee_percent, fee_fixed_minor').eq('id', event.id).maybeSingle(),
  ]);
  if (fetched) {
    if (isMissingColumn(fetched.error)) override = {};
    else if (fetched.error) throw new Error(`Could not read the event fee: ${fetched.error.message}`);
    else override = fetched.data ?? {};
  }
  return resolveFee({ currency: event.currency, ...pick(override) }, defaults);
}

function pick(o: { fee_percent?: unknown; fee_fixed_minor?: unknown }) {
  return { fee_percent: o.fee_percent, fee_fixed_minor: o.fee_fixed_minor };
}
