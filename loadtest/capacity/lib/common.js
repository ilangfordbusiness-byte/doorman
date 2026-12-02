// Shared k6 helpers for the load tests. See loadtest/capacity/README.md.
import http from "k6/http";
import { SharedArray } from "k6/data";

const PROD_REF = "egxopdlzcxapfpjwfyki";

export const BASE = (__ENV.SUPABASE_URL || "").replace(/\/$/, "");
export const ANON = __ENV.ANON_KEY || "";

if (!BASE || !ANON) throw new Error("SUPABASE_URL and ANON_KEY are required");
if (BASE.includes(PROD_REF) || /thedoorman\.app/i.test(BASE)) {
  throw new Error("SUPABASE_URL is the production project. Refusing to run.");
}

// p50 (med), p95 and p99 for every latency metric in the k6 summary.
export const TREND_STATS = ["min", "med", "p(95)", "p(99)", "max", "count"];

export function num(name, dflt) {
  const v = __ENV[name];
  return v === undefined || v === "" ? dflt : Number(v);
}

// The state file is parsed one time and shared, not one time for each VU.
// `statePath` is the absolute default path, from import.meta.resolve() in the entry script.
export function loadState(statePath) {
  const file = __ENV.STATE_FILE || statePath.replace(/^file:\/\//, "");
  const meta = new SharedArray("meta", () => {
    const st = JSON.parse(open(file));
    return [{ target: st.target, event_id: st.event_id, tier_id: st.tier_id, tickets: st.tickets, host: st.host }];
  })[0];
  const users = new SharedArray("users", () => JSON.parse(open(file)).users);
  if (meta.target !== BASE) throw new Error(`state file is for ${meta.target}, but SUPABASE_URL is ${BASE}`);
  if (!meta.host.access_token) throw new Error("state file has no tokens. Run `seed.mjs tokens`.");
  return { meta, users };
}

// Fails early when the tokens would expire during the run.
export function requireTokenLife(meta, seconds) {
  const left = meta.host.token_exp - Date.now() / 1000;
  if (left < seconds + 60) {
    throw new Error(`tokens expire in ${Math.round(left)} s, but the run needs ${seconds} s. Run \`seed.mjs tokens\`.`);
  }
}

export function userHeaders(token, extra) {
  return Object.assign({ apikey: ANON, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, extra || {});
}

export const ok2xx = (r) => r.status >= 200 && r.status < 300;

export function restGet(token, pathAndQuery, name) {
  return http.get(`${BASE}/rest/v1/${pathAndQuery}`, { headers: userHeaders(token), tags: { name } });
}

export function invoke(token, fn, body, name) {
  return http.post(`${BASE}/functions/v1/${fn}`, JSON.stringify(body), {
    headers: userHeaders(token), tags: { name: name || fn },
  });
}

// The Event entity select in src/api/data.js (ENTITIES.Event.select). Keep the two the same.
const EVENT_SELECT = [
  "id,host_id,business_id,title,cover_image_url,date,start_time,end_time,timezone,dress_code",
  "description,entry_notes,instagram,is_public,discoverable,capacity,requests_open,plus_one_allowed",
  "status,is_paid,currency,fee_mode,visibility,lineup_style,live_qr,hide_location_until_approved",
  "created_at,updated_at",
  "host:profiles!events_host_id_fkey(email,full_name,avatar_url)",
  "co_host_rows:event_co_hosts(id,email,status,user_id,profile:profiles(full_name,avatar_url,email))",
  "dj_rows:event_dj_lineup(id,dj_user_id,dj_name,set_time,sort_order,profile:profiles(full_name,avatar_url,email))",
].join(",");

// What `api.entities.Event.filter({ id })` sends for a signed-in guest of a
// personal (non-business) event: the event row with its embeds, then the three
// `enrich` requests, one after the other. Returns { ok, ms, live_qr }.
export function eventFilterById(user, eventId) {
  const t0 = Date.now();
  const ev = restGet(user.access_token, `events?select=${encodeURIComponent(EVENT_SELECT)}&id=eq.${eventId}`, "Event.filter: events");
  const loc = http.post(`${BASE}/rest/v1/rpc/get_events_location`, JSON.stringify({ p_event_ids: [eventId] }),
    { headers: userHeaders(user.access_token), tags: { name: "Event.filter: get_events_location" } });
  const me = restGet(user.access_token, `profiles?select=email&id=eq.${user.id}`, "Event.filter: profiles email");
  const biz = restGet(user.access_token, "business_accounts?select=id", "Event.filter: business_accounts");
  let rows = [];
  try { rows = ev.json(); } catch { rows = []; }
  const found = ev.status === 200 && Array.isArray(rows) && rows.length === 1;
  return {
    ok: found && ok2xx(loc) && ok2xx(me) && ok2xx(biz),
    ms: Date.now() - t0,
    live_qr: found ? rows[0].live_qr : null,
  };
}

// PROFILE_COLS in src/api/data.js. select=* fails on profiles because of column grants.
const PROFILE_COLS = "id,email,full_name,phone,instagram,snapchat,location,bio,booking_email,music_link,genres,avatar_url,avatar_prompt_dismissed_at,role,stripe_onboarding_status,stripe_account_country,stripe_default_currency,active_business_id,created_at";

// What `api.auth.me()` sends.
export const meUrl = (user) => `${BASE}/rest/v1/profiles?select=${PROFILE_COLS}&id=eq.${user.id}`;

// The block list. The app reads it one time for each session (blockedSets in data.js).
export function blockedSets(user) {
  return restGet(user.access_token,
    `user_blocks?select=${encodeURIComponent("blocked_id,blocked:profiles!user_blocks_blocked_id_fkey(email)")}&blocker_id=eq.${user.id}`,
    "user_blocks");
}

// Spreads `count` arrivals over `windowS` seconds. `index` starts at 0.
//   uniform  the same rate for the full window
//   front    front-loaded: half of the users arrive in the first quarter
//   instant  all at t = 0
export function arrivalDelay(index, count, windowS, shape) {
  const x = count > 1 ? index / count : 0;
  if (shape === "instant") return 0;
  if (shape === "front") return windowS * x * x;
  return windowS * x;
}
