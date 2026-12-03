// Scenario (b): the door, steady state.
//
//   guests    GUESTS users keep a live pass open. Each one opens the pass, then
//             polls the event every POLL_INTERVAL_S and gets a new liveQrBatch
//             every BATCH_INTERVAL_S.
//   scanners  SCANNERS door staff scan a different guest every SCAN_MIN_S to
//             SCAN_MAX_S: validateQR to look, then validateQR with check_in.
//
// See loadtest/capacity/README.md for the env vars.
import crypto from "k6/crypto";
import http from "k6/http";
import encoding from "k6/encoding";
import { sleep } from "k6";
import exec from "k6/execution";
import { Counter, Rate, Trend } from "k6/metrics";
import {
  TREND_STATS, arrivalDelay, blockedSets, eventFilterById, invoke, loadState, meUrl, num, ok2xx,
  requireTokenLife, restGet, userHeaders,
} from "./lib/common.js";

const { meta, users } = loadState(import.meta.resolve("./out/state.json"));
const guestCount = users.filter((u) => u.role === "guest").length;
const staffCount = users.length - guestCount; // staff are the last users in the file

const GUESTS = Math.min(num("GUESTS", guestCount), guestCount);
const SCANNERS = Math.min(num("SCANNERS", 20), 50, staffCount);
const DURATION_S = num("DURATION_S", 600);
const POLL_INTERVAL_S = num("POLL_INTERVAL_S", 30);     // 30 = production today, 300 = PR #254
// GuestPass.jsx gets a new batch when 7 codes are left: 23 windows of 10 s after the last one.
const BATCH_INTERVAL_S = num("BATCH_INTERVAL_S", 230);
const RAMP_S = num("RAMP_S", Math.min(BATCH_INTERVAL_S, DURATION_S / 2)); // pass opens are spread over this time
const RAMP_SHAPE = __ENV.RAMP_SHAPE || "uniform";
const SCAN_START_S = num("SCAN_START_S", RAMP_S); // scans start when every pass is open
const SCAN_MIN_S = num("SCAN_MIN_S", 2);
const SCAN_MAX_S = num("SCAN_MAX_S", 3);
// batch: the scanner gets the guest's code from liveQrBatch (as the guest), as the pass does.
// local: the code is signed in k6 from the seeded qr_secret, so scans add no liveQrBatch load.
const SCAN_CODE_SOURCE = __ENV.SCAN_CODE_SOURCE || "batch";

// auto: the compact DM3 code (from a batch only when the batch says `compact`).
// v2: the JSON code of old app builds, to test that validateQR still reads it.
const SCAN_CODE_FORMAT = __ENV.SCAN_CODE_FORMAT || "auto";
if (SCAN_CODE_FORMAT !== "auto" && SCAN_CODE_FORMAT !== "v2") throw new Error("SCAN_CODE_FORMAT must be auto or v2");

if (GUESTS < 1) throw new Error("the state file has no guests with entries");
if (SCANNERS < 1) throw new Error("the state file has no door staff. Seed with USERS greater than GUESTS.");
if (SCAN_CODE_SOURCE !== "batch" && SCAN_CODE_SOURCE !== "local") throw new Error("SCAN_CODE_SOURCE must be batch or local");
requireTokenLife(meta, DURATION_S + 60);

const LIVE_QR_PERIOD_MS = 10000; // LIVE_QR_PERIOD_MS in supabase/functions/_shared/tickets.ts

const passOpenMs = new Trend("pass_open_ms", true);
const pollMs = new Trend("event_poll_ms", true);
const batchMs = new Trend("live_batch_ms", true);
const validateMs = new Trend("scan_validate_ms", true);
const checkinMs = new Trend("scan_checkin_ms", true);
const errors = new Rate("door_errors");
const checkedIn = new Counter("scans_checked_in");
const rejected = new Counter("scans_rejected");
const batches = new Counter("guest_batches_ok");
const polls = new Counter("guest_polls");

export const options = {
  scenarios: {
    guests: { executor: "per-vu-iterations", vus: GUESTS, iterations: 1, maxDuration: `${DURATION_S + 60}s`, exec: "guest" },
    scanners: {
      executor: "per-vu-iterations", vus: SCANNERS, iterations: 1, maxDuration: `${DURATION_S + 60}s`,
      exec: "scanner", startTime: `${SCAN_START_S}s`,
    },
  },
  summaryTrendStats: TREND_STATS,
  thresholds: {
    door_errors: [`rate<${num("MAX_ERROR_RATE", 0.01)}`],
    scan_validate_ms: [`p(95)<${num("SCAN_P95_MS", 1500)}`, `p(99)<${num("SCAN_P99_MS", 3000)}`],
    scan_checkin_ms: [`p(95)<${num("SCAN_P95_MS", 1500)}`, `p(99)<${num("SCAN_P99_MS", 3000)}`],
    live_batch_ms: [`p(95)<${num("BATCH_P95_MS", 1500)}`],
    event_poll_ms: [`p(95)<${num("POLL_P95_MS", 2000)}`],
    // The run fails if no scan checked a guest in.
    scans_checked_in: ["count>0"],
  },
};

// The same deadline for every VU, measured from the start of the test.
const secondsLeft = () => DURATION_S - exec.instance.currentTestRunDuration / 1000;

// The two codes the pass can show (src/lib/liveQr.js). The compact one is what
// current clients show when liveQrBatch sends `compact: true`; the JSON one is
// what iOS builds up to 1.0.5 show.
const compactCode = (gid, win, sig) =>
  `DM3.${gid.replace(/-/g, "").toUpperCase()}.${win.toString(36).toUpperCase()}.${sig.slice(0, 20).toUpperCase()}`;
const v2Code = (eid, gid, win, sig) => encoding.b64encode(JSON.stringify({ v: 2, eid, gid, c: win, sig }));

function liveCode(batch) {
  // The server clock when the batch has it, as the pass does.
  const now = typeof batch.now_ms === "number" ? batch.now_ms : Date.now();
  const win = Math.floor(now / batch.period_ms);
  const sig = batch.sigs[win - batch.start_window];
  if (!sig) return null;
  return batch.compact === true && SCAN_CODE_FORMAT !== "v2"
    ? compactCode(batch.gid, win, sig)
    : v2Code(batch.eid, batch.gid, win, sig);
}

function localCode(guest) {
  const win = Math.floor(Date.now() / LIVE_QR_PERIOD_MS);
  const sig = crypto.hmac("sha256", guest.qr_secret, `v2.${meta.event_id}.${guest.entry_id}.${win}`, "hex");
  return SCAN_CODE_FORMAT === "v2"
    ? v2Code(meta.event_id, guest.entry_id, win, sig)
    : compactCode(guest.entry_id, win, sig);
}

// Returns "ok", "inactive" (the guest is checked in: the pass stops) or "error".
function fetchBatch(guest) {
  const res = invoke(guest.access_token, "liveQrBatch", { entry_id: guest.entry_id });
  batchMs.add(res.timings.duration);
  let j = {};
  try { j = res.json() || {}; } catch { j = {}; }
  if (res.status === 200 && Array.isArray(j.sigs) && j.sigs.length) { batches.add(1); errors.add(false); return "ok"; }
  if (res.status === 400 && /not active/i.test(String(j.error))) return "inactive";
  errors.add(true);
  console.log(`liveQrBatch failed: ${res.status} ${String(res.body).slice(0, 160)}`);
  return "error";
}

export function guest() {
  const index = exec.scenario.iterationInTest; // 0 .. GUESTS-1, one for each VU
  const user = users[index];
  const startDelay = arrivalDelay(index, GUESTS, RAMP_S, RAMP_SHAPE);
  if (startDelay >= secondsLeft()) return;
  sleep(startDelay);

  // Open the pass (loadPass in GuestPass.jsx): profile, event, own entries, pending transfer, first batch.
  const t0 = Date.now();
  const me = http.get(meUrl(user), { headers: userHeaders(user.access_token), tags: { name: "auth.me: profiles" } });
  const blocks = blockedSets(user);
  const ev = eventFilterById(user, meta.event_id);
  const entries = restGet(user.access_token, `guestlist_entries_view?select=*&event_id=eq.${meta.event_id}`, "GuestlistEntry.filter");
  const transfer = restGet(user.access_token,
    `ticket_transfers?select=id,guestlist_entry_id,event_id,recipient_email,status,accepted_at,cancelled_at,created_at&guestlist_entry_id=eq.${user.entry_id}&status=eq.pending`,
    "TicketTransfer.filter");
  passOpenMs.add(Date.now() - t0);
  errors.add(!(ok2xx(me) && ok2xx(blocks) && ev.ok && ev.live_qr === true && ok2xx(entries) && ok2xx(transfer)));
  let active = fetchBatch(user) !== "inactive";

  const end = Date.now() + secondsLeft() * 1000;
  let nextPoll = Date.now() + POLL_INTERVAL_S * 1000;
  let nextBatch = Date.now() + BATCH_INTERVAL_S * 1000;
  for (;;) {
    const next = active ? Math.min(nextPoll, nextBatch) : nextPoll;
    if (next >= end) break;
    sleep(Math.max(0, (next - Date.now()) / 1000));
    if (next === nextPoll) {
      const p = eventFilterById(user, meta.event_id);
      pollMs.add(p.ms);
      polls.add(1);
      errors.add(!p.ok);
      nextPoll += POLL_INTERVAL_S * 1000;
    } else {
      if (fetchBatch(user) === "inactive") active = false;
      nextBatch += BATCH_INTERVAL_S * 1000;
    }
  }
}

export function scanner() {
  const lane = exec.scenario.iterationInTest; // 0 .. SCANNERS-1, one for each VU
  const staff = users[guestCount + (lane % staffCount)];
  // Each scanner has its own guests, so no ticket is scanned two times.
  for (let i = lane; i < GUESTS; i += SCANNERS) {
    if (secondsLeft() < 5) return;
    const guestUser = users[i];

    let code = null;
    if (SCAN_CODE_SOURCE === "local") {
      code = localCode(guestUser);
    } else {
      const res = invoke(guestUser.access_token, "liveQrBatch", { entry_id: guestUser.entry_id }, "liveQrBatch (for scan)");
      try { code = res.status === 200 ? liveCode(res.json()) : null; } catch { code = null; }
      if (!code) {
        errors.add(true);
        console.log(`no live code for a scan: ${res.status} ${String(res.body).slice(0, 160)}`);
        continue;
      }
    }

    const look = invoke(staff.access_token, "validateQR", { qr_data: code, event_id: meta.event_id }, "validateQR (look)");
    validateMs.add(look.timings.duration);
    let lj = {};
    try { lj = look.json() || {}; } catch { lj = {}; }
    const lookOk = look.status === 200 && lj.valid === true && lj.checked_in === false;

    const tap = invoke(staff.access_token, "validateQR", { qr_data: code, action: "check_in", event_id: meta.event_id }, "validateQR (check_in)");
    checkinMs.add(tap.timings.duration);
    let tj = {};
    try { tj = tap.json() || {}; } catch { tj = {}; }
    const tapOk = tap.status === 200 && tj.valid === true && tj.checked_in === true;

    if (tapOk) checkedIn.add(1);
    else {
      rejected.add(1);
      console.log(`scan rejected: look ${look.status} ${String(look.body).slice(0, 120)} | check_in ${tap.status} ${String(tap.body).slice(0, 120)}`);
    }
    errors.add(!(lookOk && tapOk));
    sleep(SCAN_MIN_S + Math.random() * (SCAN_MAX_S - SCAN_MIN_S));
  }
}
