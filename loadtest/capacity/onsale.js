// Scenario (a): on-sale rush. BUYERS signed-in users arrive in WINDOW_S seconds.
// Each one loads the event page and the checkout page data, then buys one ticket.
//
//   MODE=full  calls the createTicketCheckout edge function (Stripe is on the path)
//   MODE=db    replays the database work of that function through the REST API
//              with the service-role key: no edge runtime, no Stripe
//
// See loadtest/capacity/README.md for the env vars and for what each mode measures.
import http from "k6/http";
import { sleep } from "k6";
import exec from "k6/execution";
import { Counter, Rate, Trend } from "k6/metrics";
import {
  BASE, TREND_STATS, arrivalDelay, blockedSets, eventFilterById, invoke, loadState, meUrl, num, ok2xx,
  requireTokenLife, restGet, userHeaders,
} from "./lib/common.js";

const { meta, users } = loadState(import.meta.resolve("./out/state.json"));

const MODE = __ENV.MODE || "full";
const BUYERS = Math.min(num("BUYERS", Math.min(users.length, meta.tickets)), users.length);
const WINDOW_S = num("WINDOW_S", 60);
const RAMP_SHAPE = __ENV.RAMP_SHAPE || "uniform";
const PAGE_READS = __ENV.PAGE_READS !== "0";
const THINK_S = num("THINK_S", 0); // pause between page load and "Buy"
const SERVICE = __ENV.SERVICE_ROLE_KEY || "";

if (MODE !== "full" && MODE !== "db") throw new Error("MODE must be full or db");
if (MODE === "db" && !SERVICE) throw new Error("MODE=db needs SERVICE_ROLE_KEY");
if (MODE === "full" && !meta.host.payout_ready) {
  throw new Error("MODE=full needs a payout-ready host. Seed again with HOST_STRIPE_ACCOUNT_ID, or use MODE=db.");
}
requireTokenLife(meta, WINDOW_S + THINK_S + 60);

const pageMs = new Trend("page_reads_ms", true);
const checkoutMs = new Trend("checkout_ms", true);
const reserveMs = new Trend("reserve_rpc_ms", true);
const errors = new Rate("onsale_errors");
const held = new Counter("checkout_seat_held");
const soldOut = new Counter("checkout_sold_out");
const stripeLimited = new Counter("checkout_stripe_rate_limited");
const failed = new Counter("checkout_failed");

export const options = {
  scenarios: {
    rush: { executor: "per-vu-iterations", vus: BUYERS, iterations: 1, maxDuration: `${WINDOW_S + THINK_S + 180}s` },
  },
  summaryTrendStats: TREND_STATS,
  thresholds: {
    onsale_errors: [`rate<${num("MAX_ERROR_RATE", 0.01)}`],
    checkout_ms: [`p(95)<${num("CHECKOUT_P95_MS", MODE === "db" ? 1500 : 4000)}`, `p(99)<${num("CHECKOUT_P99_MS", MODE === "db" ? 3000 : 8000)}`],
    page_reads_ms: [`p(95)<${num("PAGE_P95_MS", 2000)}`],
  },
};

// The data requests of the event page, then of the checkout page, for a signed-in guest.
// The core loader requests only: no images, no analytics, no realtime socket.
function pageReads(user) {
  const t = user.access_token;
  const E = meta.event_id;
  const t0 = Date.now();
  // EventDetails loader: profile, event, own guestlist rows, staff list and tiers, in parallel.
  const first = http.batch([
    ["GET", meUrl(user), null, { headers: userHeaders(t), tags: { name: "auth.me: profiles" } }],
    ["GET", `${BASE}/rest/v1/guestlist_entries_view?select=*&event_id=eq.${E}`, null, { headers: userHeaders(t), tags: { name: "GuestlistEntry.filter" } }],
    ["GET", `${BASE}/rest/v1/event_staff?select=*&event_id=eq.${E}`, null, { headers: userHeaders(t), tags: { name: "EventStaff.filter" } }],
    ["GET", `${BASE}/rest/v1/ticket_tiers?select=*&event_id=eq.${E}`, null, { headers: userHeaders(t), tags: { name: "TicketTier.filter" } }],
  ]);
  const blocks = blockedSets(user);
  const ev1 = eventFilterById(user, E);
  // TicketCheckout page: the event again, and the tiers again.
  const ev2 = eventFilterById(user, E);
  const tiers = restGet(t, `ticket_tiers?select=*&event_id=eq.${E}`, "TicketTier.filter");
  pageMs.add(Date.now() - t0);
  return first.every(ok2xx) && ok2xx(blocks) && ev1.ok && ev2.ok && ok2xx(tiers);
}

function classify(status, message) {
  if (status === 400 && /sold out|left in this tier/i.test(message)) { soldOut.add(1); return true; }
  // Stripe refused the session because of its own request limit: a limit of the test, not of the app.
  if (/rate limit|too many requests/i.test(message)) { stripeLimited.add(1); return true; }
  failed.add(1);
  console.log(`checkout failed: ${status} ${message.slice(0, 160)}`);
  return false;
}

function checkoutFull(user) {
  const res = invoke(user.access_token, "createTicketCheckout", { tier_id: meta.tier_id, quantity: 1 });
  checkoutMs.add(res.timings.duration);
  let j = {};
  try { j = res.json() || {}; } catch { j = {}; }
  if (res.status === 200 && j.url && j.order_id) { held.add(1); return true; }
  return classify(res.status, String(j.error || j.message || res.body || ""));
}

// The same reads and writes as createTicketCheckout for a plain purchase
// (no promo code, no promoter, personal event), in the same order.
function checkoutDb(user) {
  const svc = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };
  const one = Object.assign({ Accept: "application/vnd.pgrst.object+json" }, svc);
  const rest = `${BASE}/rest/v1`;
  const t0 = Date.now();
  const steps = [];
  const get = (q, name, headers) => { const r = http.get(`${rest}/${q}`, { headers: headers || one, tags: { name } }); steps.push(r); return r; };

  get(`profiles?select=*&id=eq.${user.id}`, "db: getCaller profile");
  const tier = get(`ticket_tiers?select=*&id=eq.${meta.tier_id}`, "db: tier");
  get(`events?select=*&id=eq.${meta.event_id}`, "db: event");
  get(`profiles?select=stripe_account_id,stripe_onboarding_status,stripe_account_country&id=eq.${meta.host.id}`, "db: payout account", svc);

  const reserve = http.post(`${rest}/rpc/reserve_tier_seats`, JSON.stringify({ p_tier: meta.tier_id, p_qty: 1 }),
    { headers: svc, tags: { name: "db: rpc reserve_tier_seats" } });
  steps.push(reserve);
  reserveMs.add(reserve.timings.duration);
  if (reserve.status === 200 && reserve.body === "false") {
    checkoutMs.add(Date.now() - t0);
    soldOut.add(1);
    return steps.every(ok2xx);
  }

  let price = 1000;
  try { price = tier.json().price_minor; } catch { /* keep the seed price */ }
  const fee = 45 + Math.round(0.024 * price);
  const order = http.post(`${rest}/ticket_orders?select=*`, JSON.stringify({
    event_id: meta.event_id, tier_id: meta.tier_id, guest_user_id: user.id, guest_email: user.email,
    guest_name: `Loadtest User ${user.n}`, quantity: 1, unit_price_minor: price, discount_minor: 0,
    promoter_discount_minor: 0, paid_minor: price + fee, platform_fee_minor: fee, commission_minor: 0,
    host_net_minor: price, currency: "gbp", status: "pending",
    expires_at: new Date(Date.now() + 31 * 60 * 1000).toISOString(),
  }), { headers: Object.assign({ Prefer: "return=representation" }, one), tags: { name: "db: insert ticket_orders" } });
  steps.push(order);
  let orderId = null;
  try { orderId = order.json().id; } catch { orderId = null; }
  if (orderId) {
    steps.push(http.patch(`${rest}/ticket_orders?id=eq.${orderId}`, JSON.stringify({ stripe_session_id: `loadtest_${orderId}` }),
      { headers: svc, tags: { name: "db: update ticket_orders" } }));
  }
  checkoutMs.add(Date.now() - t0);
  const good = !!orderId && steps.every(ok2xx);
  if (good) held.add(1);
  else {
    failed.add(1);
    const badStep = steps.find((r) => !ok2xx(r));
    console.log(`db checkout failed: ${badStep ? `${badStep.status} ${String(badStep.body).slice(0, 160)}` : "no order id"}`);
  }
  return good;
}

export default function () {
  const index = exec.scenario.iterationInTest; // 0 .. BUYERS-1, one for each VU
  const user = users[index];
  sleep(arrivalDelay(index, BUYERS, WINDOW_S, RAMP_SHAPE));
  if (PAGE_READS) {
    errors.add(!pageReads(user));
    if (THINK_S) sleep(THINK_S);
  }
  errors.add(!(MODE === "db" ? checkoutDb(user) : checkoutFull(user)));
}
