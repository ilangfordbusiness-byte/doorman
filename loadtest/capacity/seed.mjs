#!/usr/bin/env node
// Load-test fixtures for one big live-QR event. See loadtest/capacity/README.md.
//
//   node loadtest/capacity/seed.mjs seed       create users, event, tier, staff, entries
//   node loadtest/capacity/seed.mjs tokens     write fresh access tokens to the state file
//   node loadtest/capacity/seed.mjs reset      free all seats, undo all check-ins, delete chat
//   node loadtest/capacity/seed.mjs verify     check the database after a run (exit 1 on a violation)
//   node loadtest/capacity/seed.mjs teardown   delete what `seed` created, and nothing else
//
// Env: SUPABASE_URL, SERVICE_ROLE_KEY, and for `tokens` either JWT_SECRET
// (tokens are signed locally) or ANON_KEY (each user signs in with a password).
// No key is ever written to a committed file: the state file lives in
// loadtest/capacity/out/, which is gitignored.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.STATE_FILE || path.join(HERE, "out", "state.json");

const PROD_REF = "egxopdlzcxapfpjwfyki";
const URL_BASE = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SERVICE = process.env.SERVICE_ROLE_KEY || "";
const ANON = process.env.ANON_KEY || "";
const JWT_SECRET = process.env.JWT_SECRET || "";

const USERS = int("USERS", 1300);          // loadtest+1 .. loadtest+USERS
const TICKETS = int("TICKETS", 1250);      // tier quantity
const GUESTS = int("GUESTS", Math.min(USERS, TICKETS)); // users that get an approved entry; the rest are door staff
const CONCURRENCY = int("SEED_CONCURRENCY", 8);
const TOKEN_TTL_S = int("TOKEN_TTL_S", 7200);
const HOST_STRIPE_ACCOUNT_ID = process.env.HOST_STRIPE_ACCOUNT_ID || "";

const EMAIL_RE = /^loadtest\+\d+@loadtest\.invalid$/;
const EVENT_TITLE = "LOADTEST live-QR event";
const email = (n) => `loadtest+${n}@loadtest.invalid`;

function int(name, dflt) {
  const v = process.env[name];
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) die(`${name} must be a whole number`);
  return n;
}

function die(msg) {
  console.error(`loadtest: ${msg}`);
  process.exit(1);
}

// The seed must never touch production. A hosted target must also be named a
// second time (CONFIRM_TARGET) so a stale SUPABASE_URL cannot seed the wrong project.
function guardTarget() {
  if (!URL_BASE) die("SUPABASE_URL is required");
  if (!SERVICE) die("SERVICE_ROLE_KEY is required");
  if (URL_BASE.includes(PROD_REF) || /thedoorman\.app/i.test(URL_BASE)) {
    die("SUPABASE_URL is the production project. Refusing to run.");
  }
  const host = new URL(URL_BASE).hostname;
  const local = host === "127.0.0.1" || host === "localhost";
  if (!local) {
    const ref = host.split(".")[0];
    if (process.env.CONFIRM_TARGET !== ref) {
      die(`hosted target ${host}: set CONFIRM_TARGET=${ref} to confirm it is a throwaway project`);
    }
  }
}

const svcHeaders = (extra = {}) => ({
  apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json", ...extra,
});

async function call(method, url, body, headers = svcHeaders()) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if ((res.status === 429 || res.status >= 502) && attempt < 6) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      continue;
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { ok: res.ok, status: res.status, data, text };
  }
}

async function rest(method, pathAndQuery, body, prefer = "return=representation") {
  const r = await call(method, `${URL_BASE}/rest/v1/${pathAndQuery}`, body, svcHeaders({ Prefer: prefer }));
  if (!r.ok) throw new Error(`${method} ${pathAndQuery.split("?")[0]} -> ${r.status}: ${r.text.slice(0, 300)}`);
  return r.data;
}

// Reads every row. The API returns at most 1000 rows for each request.
async function restAll(pathAndQuery) {
  const all = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await rest("GET", `${pathAndQuery}&order=id&limit=1000&offset=${offset}`);
    all.push(...rows);
    if (rows.length < 1000) return all;
  }
}

async function pmap(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

function loadState() {
  if (!fs.existsSync(STATE_FILE)) die(`no state file at ${STATE_FILE}. Run \`seed\` first.`);
  const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  if (st.target !== URL_BASE) die(`state file is for ${st.target}, but SUPABASE_URL is ${URL_BASE}`);
  return st;
}

function saveState(st) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(st), { mode: 0o600 });
}

// ---------------------------------------------------------------------------
async function createUser(n, password) {
  const r = await call("POST", `${URL_BASE}/auth/v1/admin/users`, {
    email: email(n),
    password,
    email_confirm: true,
    // handle_new_user copies these into the profile row.
    user_metadata: {
      full_name: n === 0 ? "Loadtest Host" : `Loadtest User ${n}`,
      phone: `+4477009${String(n).padStart(5, "0")}`,
      instagram: `loadtest_${n}`,
    },
  });
  if (!r.ok) {
    throw new Error(`create ${email(n)} -> ${r.status}: ${r.text.slice(0, 200)}`
      + (/already|exists|registered/i.test(r.text) ? " (old fixtures exist: run `teardown --by-pattern` first)" : ""));
  }
  return r.data.id;
}

async function seed() {
  if (fs.existsSync(STATE_FILE)) die(`state file ${STATE_FILE} exists. Run \`teardown\` first.`);
  if (GUESTS > USERS) die("GUESTS must not be more than USERS");
  console.log(`target ${URL_BASE}: ${USERS} users (${GUESTS} guests, ${USERS - GUESTS} door staff), ${TICKETS} tickets`);

  const st = {
    version: 1, target: URL_BASE, created_at: new Date().toISOString(),
    password: crypto.randomBytes(18).toString("base64url"),
    event_id: null, tier_id: null, tickets: TICKETS,
    host: null, users: [],
  };
  // Saved after each stage, so `teardown` can remove a seed that failed half-way.
  const hostId = await createUser(0, st.password);
  st.host = { n: 0, id: hostId, email: email(0), payout_ready: !!HOST_STRIPE_ACCOUNT_ID };
  saveState(st);

  let t0 = Date.now();
  const numbers = Array.from({ length: USERS }, (_, i) => i + 1);
  const ids = await pmap(numbers, CONCURRENCY, async (n) => {
    const id = await createUser(n, st.password);
    st.users[n - 1] = { n, id, email: email(n), role: n <= GUESTS ? "guest" : "staff" };
    if (n % 200 === 0) saveState({ ...st, users: st.users.filter(Boolean) });
    return id;
  });
  saveState(st);
  console.log(`  ${ids.length} users in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // Onboarding needs phone, instagram and a picture. The trigger never sets the picture.
  const allIds = [hostId, ...ids];
  for (const part of chunks(allIds, 200)) {
    await rest("PATCH", `profiles?id=in.(${part.join(",")})`, { avatar_url: "https://loadtest.invalid/avatar.png" }, "return=minimal");
  }
  if (HOST_STRIPE_ACCOUNT_ID) {
    await rest("PATCH", `profiles?id=eq.${hostId}`,
      { stripe_account_id: HOST_STRIPE_ACCOUNT_ID, stripe_onboarding_status: "active" }, "return=minimal");
  } else {
    console.log("  HOST_STRIPE_ACCOUNT_ID is not set: the host is not payout-ready, so only `MODE=db` of onsale.js can run");
  }

  const date = new Date(Date.now() + 14 * 86400e3).toISOString().slice(0, 10);
  const [event] = await rest("POST", "events?select=id", {
    host_id: hostId, title: EVENT_TITLE, date, start_time: "21:00", end_time: "03:00",
    venue_name: "Loadtest Venue", address: "1 Test Street, London",
    description: "Synthetic event for load tests. Safe to delete.",
    status: "published", is_public: true, discoverable: false, requests_open: true,
    is_paid: true, currency: "gbp", fee_mode: "pass_on", visibility: "count_only",
    capacity: TICKETS, live_qr: true,
  });
  st.event_id = event.id;
  saveState(st);
  const [tier] = await rest("POST", "ticket_tiers?select=id", {
    event_id: event.id, name: "General", price_minor: 1000, quantity: TICKETS, sort_order: 0,
  });
  st.tier_id = tier.id;
  saveState(st);

  const staff = st.users.filter((u) => u.role === "staff");
  if (staff.length) {
    await rest("POST", "event_staff", staff.map((u) => ({
      event_id: event.id, user_id: u.id, email: u.email, name: `Loadtest User ${u.n}`, role: "doorman", created_by: hostId,
    })), "return=minimal");
  }

  // Approved entries, one for each guest. qr_secret lets door.js build live
  // codes without a liveQrBatch call (SCAN_CODE_SOURCE=local).
  t0 = Date.now();
  const guests = st.users.filter((u) => u.role === "guest");
  for (const part of chunks(guests, 500)) {
    const rows = await rest("POST", "guestlist_entries?select=id,guest_user_id,qr_secret", part.map((u) => ({
      event_id: event.id, guest_user_id: u.id, guest_email: u.email, guest_name: `Loadtest User ${u.n}`,
      status: "approved", source: "manual", can_chat: true, created_by: hostId,
    })));
    const byUser = new Map(rows.map((r) => [r.guest_user_id, r]));
    for (const u of part) {
      u.entry_id = byUser.get(u.id).id;
      u.qr_secret = byUser.get(u.id).qr_secret;
    }
  }
  saveState(st);
  console.log(`  event ${event.id}, tier ${tier.id}, ${guests.length} entries, ${staff.length} staff in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log(`wrote ${STATE_FILE}. Next: \`tokens\`.`);
}

// ---------------------------------------------------------------------------
const b64url = (v) => Buffer.from(v).toString("base64url");

function mintToken(user, exp) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({
    iss: `${URL_BASE}/auth/v1`, aud: "authenticated", role: "authenticated",
    sub: user.id, email: user.email, iat: Math.floor(Date.now() / 1000), exp,
    app_metadata: { provider: "email", providers: ["email"] }, user_metadata: {},
    is_anonymous: false, session_id: crypto.randomUUID(),
  }));
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

async function signIn(user, password) {
  const r = await call("POST", `${URL_BASE}/auth/v1/token?grant_type=password`,
    { email: user.email, password }, { apikey: ANON, "Content-Type": "application/json" });
  if (!r.ok) throw new Error(`sign-in ${user.email} -> ${r.status}: ${r.text.slice(0, 200)}`);
  return { token: r.data.access_token, exp: Math.floor(Date.now() / 1000) + Number(r.data.expires_in || 3600) };
}

async function tokens() {
  const st = loadState();
  const everyone = [st.host, ...st.users];
  const t0 = Date.now();
  if (JWT_SECRET) {
    const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_S;
    for (const u of everyone) { u.access_token = mintToken(u, exp); u.token_exp = exp; }
    // One real request proves that the target accepts the signature.
    const r = await call("GET", `${URL_BASE}/rest/v1/profiles?select=id&id=eq.${st.host.id}`, undefined,
      { apikey: ANON || SERVICE, Authorization: `Bearer ${st.host.access_token}` });
    if (!r.ok || r.data.length !== 1) die(`the target rejected a locally signed token (${r.status}). Is JWT_SECRET correct for this project?`);
    console.log(`signed ${everyone.length} tokens locally (valid ${TOKEN_TTL_S} s)`);
  } else {
    if (!ANON) die("set JWT_SECRET (sign tokens locally) or ANON_KEY (password sign-in)");
    await pmap(everyone, int("SIGNIN_CONCURRENCY", 4), async (u) => {
      const s = await signIn(u, st.password);
      u.access_token = s.token; u.token_exp = s.exp;
    });
    console.log(`${everyone.length} password sign-ins in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }
  saveState(st);
}

// ---------------------------------------------------------------------------
async function reset() {
  const st = loadState();
  const E = st.event_id;
  await rest("DELETE", `ticket_orders?event_id=eq.${E}`, undefined, "return=minimal");
  await rest("PATCH", `ticket_tiers?id=eq.${st.tier_id}`, { sold: 0, reserved: 0, sales_status: "open" }, "return=minimal");
  await rest("PATCH", `guestlist_entries?event_id=eq.${E}&status=eq.checked_in`,
    { status: "approved", checked_in_at: null, checked_in_by: null }, "return=minimal");
  await rest("DELETE", `event_messages?event_id=eq.${E}`, undefined, "return=minimal");
  console.log("reset: orders deleted, seats freed, check-ins undone, chat deleted");
}

async function verify() {
  const st = loadState();
  const E = st.event_id;
  let bad = 0;
  const line = (ok, msg) => { if (!ok) bad++; console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`); };
  const count = (rows, key) => rows.reduce((a, r) => ((a[r[key]] = (a[r[key]] || 0) + 1), a), {});

  const [tier] = await rest("GET", `ticket_tiers?select=quantity,sold,reserved,sales_status&id=eq.${st.tier_id}`);
  const orders = await restAll(`ticket_orders?select=id,status,quantity,guest_user_id&event_id=eq.${E}`);
  const entries = await restAll(`guestlist_entries?select=id,status,checked_in_at,checked_in_by&event_id=eq.${E}`);
  const messages = await restAll(`event_messages?select=id&event_id=eq.${E}`);
  const qty = (status) => orders.filter((o) => o.status === status).reduce((a, o) => a + o.quantity, 0);

  console.log(`tier: quantity ${tier.quantity}, sold ${tier.sold}, reserved ${tier.reserved}, status ${tier.sales_status}`);
  console.log(`orders by status: ${JSON.stringify(count(orders, "status"))}`);
  console.log(`entries by status: ${JSON.stringify(count(entries, "status"))}`);
  console.log(`chat messages: ${messages.length}`);

  line(tier.sold + tier.reserved <= tier.quantity, `no oversell: sold + reserved = ${tier.sold + tier.reserved} of ${tier.quantity}`);
  line(qty("pending") === tier.reserved, `held seats match pending orders: ${qty("pending")} seats in pending orders, ${tier.reserved} reserved`);
  line(qty("paid") === tier.sold, `sold seats match paid orders: ${qty("paid")} seats in paid orders, ${tier.sold} sold`);
  const buyers = orders.filter((o) => o.status === "pending" || o.status === "paid").map((o) => o.guest_user_id);
  line(new Set(buyers).size === buyers.length, `each buyer has one open order at most (${buyers.length} open orders)`);
  const checkedIn = entries.filter((e) => e.status === "checked_in");
  line(checkedIn.every((e) => e.checked_in_at && e.checked_in_by), `${checkedIn.length} checked-in entries all have a time and a scanner`);
  process.exit(bad ? 1 : 0);
}

// ---------------------------------------------------------------------------
async function deleteUsers(users) {
  // The server-side email is checked again: only loadtest+N@loadtest.invalid accounts are deleted.
  const confirmed = [];
  for (const part of chunks(users.map((u) => u.id), 150)) {
    const rows = await rest("GET", `profiles?select=id,email&id=in.(${part.join(",")})`);
    confirmed.push(...rows.filter((r) => EMAIL_RE.test(r.email)));
  }
  let failed = 0;
  await pmap(confirmed, CONCURRENCY, async (u) => {
    const r = await call("DELETE", `${URL_BASE}/auth/v1/admin/users/${u.id}`);
    if (!r.ok && r.status !== 404) { failed++; console.log(`  delete ${u.email} -> ${r.status} ${r.text.slice(0, 120)}`); }
  });
  console.log(`  deleted ${confirmed.length - failed} users` + (failed ? `, ${failed} failed` : ""));
  return failed;
}

async function deleteEvent(eventId, hostId) {
  const rows = await rest("GET", `events?select=id,title,host_id&id=eq.${eventId}`);
  if (!rows.length) return;
  if (rows[0].title !== EVENT_TITLE || rows[0].host_id !== hostId) die(`event ${eventId} is not a load-test event. Nothing was deleted.`);
  await rest("DELETE", `ticket_orders?event_id=eq.${eventId}`, undefined, "return=minimal"); // orders block the event delete
  await rest("DELETE", `events?id=eq.${eventId}`, undefined, "return=minimal");              // cascades tier, entries, staff, chat
  console.log(`  deleted event ${eventId}`);
}

async function teardown() {
  let failed = 0;
  if (process.argv.includes("--by-pattern")) {
    // Fallback when the state file is lost: find the fixtures by their email pattern.
    const users = (await restAll("profiles?select=id,email&email=like.loadtest%2B*@loadtest.invalid"))
      .filter((u) => EMAIL_RE.test(u.email));
    const host = users.find((u) => u.email === email(0));
    if (host) {
      const events = await rest("GET", `events?select=id&host_id=eq.${host.id}&title=eq.${encodeURIComponent(EVENT_TITLE)}`);
      for (const e of events) await deleteEvent(e.id, host.id);
    }
    failed = await deleteUsers(users);
  } else {
    const st = loadState();
    if (st.event_id) await deleteEvent(st.event_id, st.host.id);
    failed = await deleteUsers([st.host, ...st.users]);
  }
  if (failed) die("some users were not deleted. The state file was kept. Run `teardown` again.");
  if (fs.existsSync(STATE_FILE)) fs.rmSync(STATE_FILE);
  console.log("teardown done");
}

guardTarget();
const commands = { seed, tokens, reset, verify, teardown };
const run = commands[process.argv[2]];
if (!run) die(`usage: seed.mjs <${Object.keys(commands).join("|")}>`);
run().catch((e) => { console.error(`loadtest: ${e.message}`); process.exit(1); });
