#!/usr/bin/env node
// End-to-end check of the new-event push against a LOCAL stack: the real
// triggers, pg_net, the notifyEventLive edge function and the push fan-out,
// with this script standing in for Apple (it is the APNs server, so it sees
// each push that would have gone to a phone). It refuses any URL that is not
// on this machine.
//
// One-time setup of the local stack (ports are those of `supabase status`):
//   1. supabase/functions/.env.local
//        AUTOMATION_SECRET=testsecret123
//        APNS_ENV=sandbox
//        APNS_TEAM_ID=TEAMID0000
//        APNS_KEY_ID=KEYID00000
//        APNS_BASE=http://host.docker.internal:8798
//        APNS_PRIVATE_KEY="<openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt, with \n for new lines>"
//   2. supabase functions serve --env-file supabase/functions/.env.local
//   3. Vault secrets, so the triggers can reach the functions (psql):
//        select vault.create_secret('http://supabase_kong_<project_id>:8000/functions/v1', 'functions_base_url');
//        select vault.create_secret('testsecret123', 'automation_secret');
//
// Run:
//   SUPABASE_URL=http://127.0.0.1:54321 SERVICE_ROLE_KEY=... \
//   AUTOMATION_SECRET=testsecret123 node scripts/check-new-event-push.mjs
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
const pushes = [];          // { token, status, payload, headers }
let stubMode = "ok";        // "ok" | "fail" (500 for every device)
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const token = (req.url || "").split("/3/device/")[1] || "";
    let status = 200, reason = "";
    if (stubMode === "fail") { status = 500; reason = "InternalServerError"; }
    else if (token.startsWith("dead")) { status = 410; reason = "Unregistered"; }
    let payload = null;
    try { payload = JSON.parse(body); } catch { /* keep null */ }
    pushes.push({ token, status, payload, headers: req.headers });
    res.writeHead(status, { "apns-id": randomUUID(), "content-type": "application/json" });
    res.end(reason ? JSON.stringify({ reason }) : "");
  });
});

// Pushes for one event, by the path the tap opens.
const forEvent = (id) => pushes.filter((p) => p.payload?.url === `/event/${id}`);
async function waitForPushes(id, count, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end && forEvent(id).length < count) await sleep(250);
  await sleep(1500);        // a little longer: more than `count` is a failure too
  return forEvent(id);
}
// The claim row of an event, once the function has answered.
async function waitForClaim(id, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const { data } = await svc.from("event_live_pushes").select("outcome").eq("event_id", id).maybeSingle();
    if (data || Date.now() > end) return data?.outcome ?? null;
    await sleep(250);
  }
}

// --- Helpers ---------------------------------------------------------------------
let passed = 0;
function check(ok, what, detail = "") {
  if (!ok) throw new Error(`FAIL: ${what}${detail ? ` — ${detail}` : ""}`);
  passed += 1;
  console.log(`PASS ${String(passed).padStart(2, "0")}: ${what}`);
}
const run = randomUUID().slice(0, 8);
const hex = (prefix) => (prefix + randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
const users = {};
async function makeUser(name) {
  const email = `np-${run}-${name}@test.dev`;
  const { data, error } = await svc.auth.admin.createUser({
    email, password: "pw-" + randomUUID(), email_confirm: true, user_metadata: { full_name: name },
  });
  if (error) throw new Error(`createUser ${name}: ${error.message}`);
  users[name] = { id: data.user.id, email, token: null };
  return users[name];
}
async function giveDevice(name, prefix = "") {
  const token = hex(prefix);
  const { error } = await svc.from("push_devices").insert({ token, user_id: users[name].id });
  if (error) throw new Error(`device ${name}: ${error.message}`);
  users[name].token = token;
}
const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
async function makeEvent(host, fields) {
  const { data, error } = await svc.from("events").insert({
    host_id: users[host].id, title: `NP ${run} event`, date: soon, start_time: "21:00",
    timezone: "Europe/London", venue_name: "Fabric", status: "published", is_public: true, ...fields,
  }).select("id, title").single();
  return { event: data, error };
}
async function callFunction(body, secret = SECRET) {
  const res = await fetch(`${URL_}/functions/v1/notifyEventLive`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret ? { "x-automation-secret": secret } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const tokensOf = (list) => list.map((p) => p.token).sort();
const expectTokens = (...names) => names.map((n) => users[n].token).sort();

// --- The checks ------------------------------------------------------------------
async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, "0.0.0.0", r));
  // Devices left by an earlier run would also get each push.
  await svc.from("push_devices").delete().neq("token", "");

  for (const n of ["host", "host2", "plain", "holder", "emailHolder", "gone"]) await makeUser(n);
  for (const n of ["host", "host2", "plain", "holder", "emailHolder"]) await giveDevice(n);
  await giveDevice("gone", "dead");

  // 1. A public event pushes one time, to everyone but its host.
  const a = await makeEvent("host", { title: `NP ${run} public` });
  check(!a.error, "the host creates a public event", a.error?.message);
  let got = await waitForPushes(a.event.id, 5);
  check(JSON.stringify(tokensOf(got)) === JSON.stringify(expectTokens("host2", "plain", "holder", "emailHolder", "gone")),
    "a public event pushes to each device one time, and not to its host", `${got.length} pushes`);
  const first = got.find((p) => p.token === users.plain.token);
  check(first.payload.aps.alert.title === `NP ${run} public`, "the title is the event name");
  check(/^\w{3} \d{1,2} \w{3}, 21:00 (GMT|BST) · Fabric$/.test(first.payload.aps.alert.body),
    "the body is the date, the time in the event's zone and the venue", first.payload.aps.alert.body);
  check(first.payload.url === `/event/${a.event.id}`, "a tap opens /event/<id> (payload.url, as app 1.0.6 reads it)");
  check(first.headers["apns-collapse-id"] === `new-event:${a.event.id}`, "the push has a collapse id for the event");

  // The token Apple reported dead is removed, as announcePush does.
  const { data: goneRows } = await svc.from("push_devices").select("token").eq("user_id", users.gone.id);
  check((goneRows ?? []).length === 0, "a dead token is removed from push_devices");

  // 2. A second call, an edit and a public/private flip send nothing more.
  let res = await callFunction({ event_id: a.event.id });
  check(res.status === 200 && res.body?.skipped === "already", "a second call is answered 'already'", JSON.stringify(res.body));
  await svc.from("events").update({ title: `NP ${run} public (edited)`, date: soon }).eq("id", a.event.id);
  await svc.from("events").update({ is_public: false }).eq("id", a.event.id);
  await svc.from("events").update({ is_public: true }).eq("id", a.event.id);
  await sleep(4000);
  check(forEvent(a.event.id).length === 5, "a second call and edits send nothing more", `${forEvent(a.event.id).length} pushes`);

  // 3. A private event sends nothing ...
  const b = await makeEvent("host", { title: `NP ${run} private`, is_public: false, discoverable: false });
  check(!b.error, "the host creates a private event", b.error?.message);
  res = await callFunction({ event_id: b.event.id });
  check(res.body?.skipped === "not_live", "a direct call for a private event is answered 'not_live'", JSON.stringify(res.body));
  await sleep(4000);
  check(forEvent(b.event.id).length === 0, "a private event sends nothing");

  // ... the host adds guests while it is private: one by account, one by an
  // email written in another case with no account linked ...
  let ins = await svc.from("guestlist_entries").insert([
    { event_id: b.event.id, guest_user_id: users.holder.id, guest_email: users.holder.email, status: "approved" },
    { event_id: b.event.id, guest_user_id: null, guest_email: users.emailHolder.email.toUpperCase(), status: "invited" },
  ]);
  if (ins.error) throw new Error(`entries: ${ins.error.message}`);

  // 4. ... then makes it public: one push, and not to people with a ticket.
  await svc.from("events").update({ is_public: true }).eq("id", b.event.id);
  got = await waitForPushes(b.event.id, 2);
  check(JSON.stringify(tokensOf(got)) === JSON.stringify(expectTokens("host2", "plain")),
    "private then public pushes one time: a user with no ticket gets it; ticket holders (by account, by email) and the host do not",
    `${got.length} pushes`);
  await svc.from("events").update({ is_public: false }).eq("id", b.event.id);
  await svc.from("events").update({ is_public: true }).eq("id", b.event.id);
  await sleep(4000);
  check(forEvent(b.event.id).length === 2, "made private and public again: nothing more");

  // 5. The cap: the host's third event in 24 hours does not push.
  const c = await makeEvent("host", { title: `NP ${run} third` });
  check(!c.error, "the host creates a third public event", c.error?.message);
  check(await waitForClaim(c.event.id) === "capped", "the third event in 24 hours is recorded as capped");
  await sleep(3000);
  check(forEvent(c.event.id).length === 0, "an event over the cap sends nothing");

  // 6. A draft sends nothing; published, it pushes.
  const d = await makeEvent("host2", { title: `NP ${run} draft`, status: "draft" });
  await sleep(4000);
  check(forEvent(d.event.id).length === 0, "a draft sends nothing");
  await svc.from("events").update({ status: "published" }).eq("id", d.event.id);
  got = await waitForPushes(d.event.id, 4);
  check(JSON.stringify(tokensOf(got)) === JSON.stringify(expectTokens("host", "plain", "holder", "emailHolder")),
    "a draft that is published pushes one time", `${got.length} pushes`);

  // 7. A push error does not break event creation.
  stubMode = "fail";
  const e = await makeEvent("host2", { title: `NP ${run} apns down` });
  check(!e.error && !!e.event?.id, "the event is created while Apple answers 500 to each push", e.error?.message);
  got = await waitForPushes(e.event.id, 4);
  check(got.length === 4 && got.every((p) => p.status === 500), "each push was tried and failed", `${got.length} tried`);
  const { data: kept } = await svc.from("push_devices").select("token");
  check((kept ?? []).length === 5, "failed pushes remove no device", `${(kept ?? []).length} devices`);
  check(await waitForClaim(e.event.id) === "send", "the failed push still used the event's one claim (no retry storm)");
  stubMode = "ok";

  // 8. Only the database (the automation secret) can ask for a push.
  res = await callFunction({ event_id: a.event.id }, "");
  check(res.status === 401, "a call without the automation secret is refused (401)", String(res.status));
  res = await callFunction({ event_id: "not-a-uuid" });
  check(res.status === 400, "a bad event id is refused (400)", String(res.status));

  // 9. Many calls at the same moment (the trigger's call and 8 more): one send.
  await makeUser("host3");
  const f = await makeEvent("host3", { title: `NP ${run} race` });
  const answers = await Promise.all(Array.from({ length: 8 }, () => callFunction({ event_id: f.event.id })));
  got = await waitForPushes(f.event.id, 5);
  check(got.length === 5 && new Set(tokensOf(got)).size === 5,
    "9 calls at the same moment send one push to each device", `${got.length} pushes`);
  check(answers.filter((r) => r.body?.claimed).length <= 1 && answers.every((r) => r.status === 200),
    "at most one of the calls got the claim; the others were answered 'already'");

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
