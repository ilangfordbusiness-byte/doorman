#!/usr/bin/env node
// End-to-end check of the new-tier push against a LOCAL stack: the real
// sweep (called here, and one time left to pg_cron), pg_net, the
// notifyTierOpen edge function and the push fan-out, with this script standing
// in for Apple (it is the APNs server, so it sees each push that would have
// gone to a phone). It refuses any URL that is not on this machine.
//
// Tiers are written with the service role, not through manageTicketCatalog:
// that function needs a Stripe account that can take payouts. The sweep reads
// the tier rows, so it does not know the difference.
//
// One-time setup of the local stack: the same as scripts/check-new-event-push.mjs
// (functions .env.local with the APNS_* stand-in values, `supabase functions
// serve`, the two Vault secrets). notifyEventLive must be served too: an
// event's launch is its row in event_live_pushes.
//
// Run (takes about 2 minutes; one check waits for the cron):
//   SUPABASE_URL=http://127.0.0.1:54321 SERVICE_ROLE_KEY=... \
//   AUTOMATION_SECRET=testsecret123 node scripts/check-new-tier-push.mjs
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_URL || "http://127.0.0.1:54321";
const KEY = process.env.SERVICE_ROLE_KEY || "";
const SECRET = process.env.AUTOMATION_SECRET || "testsecret123";
const STUB_PORT = Number(process.env.STUB_PORT || 8798);

if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(URL_)) {
  console.error(`Refusing to run against ${URL_}: local stacks only.`);
  process.exit(2);
}
if (!KEY) { console.error("SERVICE_ROLE_KEY is required"); process.exit(2); }

const svc = createClient(URL_, KEY, { auth: { persistSession: false } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- APNs stand-in -------------------------------------------------------------
const pushes = [];          // { token, status, payload, headers, at }
let stubMode = "ok";        // "ok" | "fail" (500 for every device)
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const token = (req.url || "").split("/3/device/")[1] || "";
    const status = stubMode === "fail" ? 500 : 200;
    let payload = null;
    try { payload = JSON.parse(body); } catch { /* keep null */ }
    pushes.push({ token, status, payload, headers: req.headers, at: Date.now() });
    res.writeHead(status, { "apns-id": randomUUID(), "content-type": "application/json" });
    res.end(status === 200 ? "" : JSON.stringify({ reason: "InternalServerError" }));
  });
});

// The new-tier pushes of one event. (The new-event push of the same event
// also comes here; its collapse id is `new-event:<id>`.)
const tierPushes = (id) => pushes.filter((p) => p.headers["apns-collapse-id"] === `new-tier:${id}`);
async function waitForTierPushes(id, count, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end && tierPushes(id).length < count) await sleep(250);
  await sleep(1500);        // a little longer: more than `count` is a failure too
  return tierPushes(id);
}

// --- Helpers ---------------------------------------------------------------------
let passed = 0;
function check(ok, what, detail = "") {
  if (!ok) throw new Error(`FAIL: ${what}${detail ? ` — ${detail}` : ""}`);
  passed += 1;
  console.log(`PASS ${String(passed).padStart(2, "0")}: ${what}`);
}
function must({ data, error }, what) {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}
const run = randomUUID().slice(0, 8);
const hex = () => (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
const users = {};
async function makeUser(name, device = true) {
  const email = `nt-${run}-${name}@test.dev`;
  const { data, error } = await svc.auth.admin.createUser({
    email, password: "pw-" + randomUUID(), email_confirm: true, user_metadata: { full_name: name },
  });
  if (error) throw new Error(`createUser ${name}: ${error.message}`);
  users[name] = { id: data.user.id, email, token: null };
  if (device) {
    users[name].token = hex();
    must(await svc.from("push_devices").insert({ token: users[name].token, user_id: data.user.id }), `device ${name}`);
  }
}
const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;

// An event that the public can see, as the host's save makes it. With
// `launchedAgo`, its launch (the row notifyEventLive writes) is moved back, so
// the event is past its launch window.
async function makeEvent(title, fields = {}, { launchedAgo = HOUR, live = true } = {}) {
  const event = must(await svc.from("events").insert({
    host_id: users.host.id, title: `NT ${run} ${title}`, date: soon, start_time: "21:00",
    timezone: "Europe/London", venue_name: "Fabric", status: "published", is_public: true, ...fields,
  }).select("id, title").single(), `event ${title}`);
  if (live) {
    const end = Date.now() + 15000;
    for (;;) {
      const { data } = await svc.from("event_live_pushes").select("outcome").eq("event_id", event.id).maybeSingle();
      if (data) break;
      if (Date.now() > end) throw new Error(`event ${title}: no launch row (is notifyEventLive served, are the Vault secrets set?)`);
      await sleep(250);
    }
    if (launchedAgo) {
      must(await svc.from("event_live_pushes").update({ created_at: ago(launchedAgo) }).eq("event_id", event.id), "launch time");
    }
  }
  return event;
}
// One insert statement, so the tiers open at the same instant.
async function addTiers(eventId, tiers) {
  return must(await svc.from("ticket_tiers")
    .insert(tiers.map((t) => ({ event_id: eventId, quantity: 100, ...t }))).select("id, name"), "tiers");
}
const sweep = async () => must(await svc.rpc("sweep_tier_open_pushes"), "sweep");
const decisions = async (eventId) => must(await svc.from("tier_open_pushes")
  .select("tier_id, outcome, batch_id, taken_at").eq("event_id", eventId), "decisions");
async function callFunction(body, secret = SECRET) {
  const res = await fetch(`${URL_}/functions/v1/notifyTierOpen`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret ? { "x-automation-secret": secret } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const tokensOf = (list) => list.map((p) => p.token).sort();
const same = (list, ...names) =>
  JSON.stringify(tokensOf(list)) === JSON.stringify(names.map((n) => users[n].token).sort());
const everyone = ["plain", "holder", "emailHolder", "asked", "waiting"];   // devices, less host and blocked

// --- The checks ------------------------------------------------------------------
async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, "0.0.0.0", r));
  // Devices left by an earlier run would also get each push.
  await svc.from("push_devices").delete().neq("token", "");

  for (const n of ["host", "plain", "holder", "emailHolder", "asked", "waiting", "blocked"]) await makeUser(n);
  must(await svc.from("user_blocks").insert({ blocker_id: users.blocked.id, blocked_id: users.host.id }), "block");

  // 1. A new tier on a live event: one push to people with no ticket.
  const a = await makeEvent("live");
  must(await svc.from("guestlist_entries").insert([
    { event_id: a.id, guest_user_id: users.holder.id, guest_email: users.holder.email, status: "approved" },
    { event_id: a.id, guest_user_id: null, guest_email: users.emailHolder.email.toUpperCase(), status: "invited" },
    { event_id: a.id, guest_user_id: users.asked.id, guest_email: users.asked.email, status: "requested" },
    { event_id: a.id, guest_user_id: users.waiting.id, guest_email: users.waiting.email, status: "waitlist" },
  ]), "entries");
  const [second] = await addTiers(a.id, [{ name: "Second release", price_minor: 2500 }]);
  await sweep();
  let got = await waitForTierPushes(a.id, 3);
  check(same(got, "plain", "asked", "waiting"),
    "a new tier on a live event pushes one time to people with no ticket: also to a requested and a waitlist user; not to ticket holders (by account, by email), the host or a blocked user",
    `${got.length} pushes`);
  const first = got.find((p) => p.token === users.plain.token);
  check(first.payload.aps.alert.title === a.title, "the title is the event name");
  check(first.payload.aps.alert.body === "New tickets on sale: Second release · £25",
    "the body names the tier and its price", first.payload.aps.alert.body);
  check(first.payload.url === `/event/${a.id}`, "a tap opens /event/<id> (payload.url, as app 1.0.6 reads it)");

  // 2. A second call, an edit and an off/on flip send nothing more.
  let rows = await decisions(a.id);
  check(rows.length === 1 && rows[0].outcome === "send" && !!rows[0].taken_at, "the tier has one decision: send, taken");
  let res = await callFunction({ batch_id: rows[0].batch_id });
  check(res.status === 200 && res.body?.skipped === "already", "a second call for the batch is answered 'already'", JSON.stringify(res.body));
  must(await svc.from("ticket_tiers").update({ name: "Second release (edited)", quantity: 150 }).eq("id", second.id), "edit");
  await sweep();
  must(await svc.from("ticket_tiers").update({ sales_status: "closed" }).eq("id", second.id), "close");
  await sweep();
  must(await svc.from("ticket_tiers").update({ sales_status: "open" }).eq("id", second.id), "open");
  await sweep();
  await sleep(4000);
  check(tierPushes(a.id).length === 3, "a second call, sweeps, an edit and an off/on flip send nothing more", `${tierPushes(a.id).length} pushes`);

  // 3. The cap: a second tier in the same 6 hours is recorded and never pushes.
  const [third] = await addTiers(a.id, [{ name: "Third release", price_minor: 3000 }]);
  await sweep();
  rows = await decisions(a.id);
  check(rows.find((r) => r.tier_id === third.id)?.outcome === "capped", "a second tier inside 6 hours is recorded as capped");
  await sleep(3000);
  check(tierPushes(a.id).length === 3, "a tier over the cap sends nothing");

  // 4. Launch tiers: added right after the event, as CreateEvent does. The
  //    new-event push covers them.
  const b = await makeEvent("launch", {}, { launchedAgo: 0 });
  await addTiers(b.id, [{ name: "Early bird", price_minor: 1000 }]);
  await addTiers(b.id, [{ name: "General", price_minor: 2000 }]);
  await sweep();
  rows = await decisions(b.id);
  check(rows.length === 2 && rows.every((r) => r.outcome === "launch"), "the tiers an event launches with are recorded as launch",
    JSON.stringify(rows.map((r) => r.outcome)));
  await sleep(3000);
  check(tierPushes(b.id).length === 0, "launch tiers send nothing");

  // 5. release_at passes. Nothing is written at that moment, and this script
  //    does not call the sweep: the cron job must find it.
  const c = await makeEvent("scheduled");
  const releaseAt = Date.now() + 6000;
  await addTiers(c.id, [{ name: "Final release", price_minor: 3550, release_at: new Date(releaseAt).toISOString() }]);
  await sweep();
  check((await decisions(c.id)).length === 0 && tierPushes(c.id).length === 0, "a tier before its release has no decision and no push");
  got = await waitForTierPushes(c.id, 5, 80000);
  check(same(got, ...everyone), "release_at passing pushes one time (the cron job found it)", `${got.length} pushes`);
  const delay = Math.round((Math.min(...got.map((p) => p.at)) - releaseAt) / 1000);
  check(delay >= 0 && delay <= 75, `the push came ${delay} s after release_at (at most about a minute)`);
  check(got[0].payload.aps.alert.body === "New tickets on sale: Final release · £35.50", "a price that is not whole keeps its pence",
    got[0].payload.aps.alert.body);
  await sweep();
  await sleep(3000);
  check(tierPushes(c.id).length === 5, "a sweep after the release sends nothing more");

  // 6. Two tiers together are one push. The event passes the fee on, so the
  //    price is the tier price plus the platform fee (default 2.4% + 45p).
  const d = await makeEvent("two tiers", { fee_mode: "pass_on" });
  await addTiers(d.id, [{ name: "VIP", price_minor: 6000 }, { name: "Standard", price_minor: 2500 }]);
  await sweep();
  got = await waitForTierPushes(d.id, 5);
  check(same(got, ...everyone), "two tiers that open together are one push for each device, not two", `${got.length} pushes`);
  check(got[0].payload.aps.alert.body === "New tickets on sale from £26.05",
    "the body has the lowest price a buyer pays (fee passed on)", got[0].payload.aps.alert.body);

  // 7. Events the public cannot see send nothing and use nothing up.
  const e = await makeEvent("private", { is_public: false, discoverable: false }, { live: false });
  const f = await makeEvent("draft", { status: "draft" }, { live: false });
  await addTiers(e.id, [{ name: "GA", price_minor: 2000 }]);
  await addTiers(f.id, [{ name: "GA", price_minor: 2000 }]);
  await sweep();
  await sleep(3000);
  check(tierPushes(e.id).length === 0 && (await decisions(e.id)).length === 0, "a tier of a private event sends nothing");
  check(tierPushes(f.id).length === 0 && (await decisions(f.id)).length === 0, "a tier of a draft event sends nothing");

  // 8. A free tier sends nothing.
  const g = await makeEvent("free and failing");
  await addTiers(g.id, [{ name: "Free entry", price_minor: 0 }]);
  await sweep();
  await sleep(3000);
  check(tierPushes(g.id).length === 0 && (await decisions(g.id)).length === 0, "a free tier sends nothing");

  // 9. Apple answers 500: nothing breaks, and nothing is tried again.
  stubMode = "fail";
  const [paid] = await addTiers(g.id, [{ name: "Paid", price_minor: 2000 }]);
  await sweep();
  got = await waitForTierPushes(g.id, 5);
  check(got.length === 5 && got.every((p) => p.status === 500), "each push was tried and failed while Apple answers 500", `${got.length} tried`);
  const kept = must(await svc.from("push_devices").select("token"), "devices");
  check(kept.length === 7, "failed pushes remove no device", `${kept.length} devices`);
  const held = must(await svc.rpc("reserve_tier_seats", { p_tier: paid.id, p_qty: 1 }), "reserve");
  check(held === true, "the tier is on sale and a checkout can hold a seat");
  must(await svc.rpc("release_tier_seats", { p_tier: paid.id, p_qty: 1 }), "release");
  stubMode = "ok";
  await sweep();
  await sleep(3000);
  check(tierPushes(g.id).length === 5, "the failed push is not tried again");

  // 10. Only the database (the automation secret) can ask for a push.
  res = await callFunction({ batch_id: randomUUID() }, "");
  check(res.status === 401, "a call without the automation secret is refused (401)", String(res.status));
  res = await callFunction({ batch_id: "not-a-uuid" });
  check(res.status === 400, "a bad batch id is refused (400)", String(res.status));
  res = await callFunction({ batch_id: randomUUID() });
  check(res.status === 200 && res.body?.skipped === "not_found", "an unknown batch sends nothing", JSON.stringify(res.body));

  // 11. Many sweeps and many calls at the same moment: one push.
  const h = await makeEvent("race");
  await addTiers(h.id, [{ name: "Race", price_minor: 2000 }]);
  await Promise.all(Array.from({ length: 6 }, () => sweep()));
  rows = await decisions(h.id);
  check(rows.length === 1 && rows[0].outcome === "send", "6 sweeps at the same moment make one decision");
  const answers = await Promise.all(Array.from({ length: 6 }, () => callFunction({ batch_id: rows[0].batch_id })));
  got = await waitForTierPushes(h.id, 5);
  check(got.length === 5 && new Set(tokensOf(got)).size === 5,
    "6 sweeps and 6 more calls at the same moment send one push to each device", `${got.length} pushes`);
  check(answers.filter((r) => r.body?.taken).length <= 1 && answers.every((r) => r.status === 200),
    "at most one of the calls got the batch; the others were answered 'already'");

  console.log(`\nALL ${passed} CHECKS PASSED (${pushes.length} pushes reached the stand-in for Apple)`);
}

async function cleanup() {
  const ids = Object.values(users).map((u) => u.id);
  if (ids.length) {
    await svc.from("events").delete().in("host_id", ids);
    await svc.from("push_devices").delete().in("user_id", ids);
    for (const id of ids) await svc.auth.admin.deleteUser(id).catch(() => {});
  }
  await new Promise((r) => stub.close(r));
}

main().then(cleanup).catch(async (e) => {
  console.error(e.message || e);
  await cleanup().catch(() => {});
  process.exit(1);
});
