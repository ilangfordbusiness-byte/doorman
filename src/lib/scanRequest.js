// What the door scanners do when a validateQR request gets no usable answer.
// Used by the signed-in scanner and the link scanner (pages/DoormanScanner.jsx).
// No imports: the transport (`send`), the clock and the timers are passed in,
// so the rules run under node --test (tests/unit/scanRequest.test.mjs).
//
// A scan is two requests:
//   1. look-up  (read-only)  -> lookupPass: one automatic retry, 8 s in all.
//   2. check-in (a write)    -> checkInPass: never retried automatically. A
//      check-in whose ANSWER was lost may have been applied, and a blind retry
//      would then say "already used" for a guest who was just let in. The door
//      person taps again, and createCheckInTracker decides what the second
//      answer means.
//
// `send(body, { signal })` resolves to { status, data, retryAfter } for every
// HTTP answer (data = the JSON body or null) and rejects when there is no
// answer at all (no network, aborted).

// Look-up: the whole wait, both tries and the pause included.
export const LOOKUP_BUDGET_MS = 8000;
// The first try gets half of it, so a hung request still leaves a full retry.
export const LOOKUP_FIRST_TRY_MS = 4000;
// Pause before the retry: 300 ms plus up to 200 ms of jitter, so phones that
// failed together (one worker restart) do not all come back at the same instant.
export const LOOKUP_RETRY_PAUSE_MS = 300;
export const LOOKUP_RETRY_JITTER_MS = 200;
// No retry when less than this is left of the budget.
export const LOOKUP_MIN_RETRY_MS = 1000;
export const CHECKIN_TIMEOUT_MS = 8000;
// "A moment ago": how long a failed check-in attempt is remembered, and how
// old a check-in can be and still be the one this phone sent.
export const RECENT_CHECKIN_MS = 120_000;

export const NO_ANSWER_ERROR = "Failed to validate QR code";
export const RATE_LIMITED_ERROR = "Too many attempts. Wait a moment and try again.";

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const defaultNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One HTTP answer -> what the scanner does with it.
//   { kind: "answer", data }        the server judged the request: show it, never retry
//   { kind: "rate_limited", data }  HTTP 429: show "Too many attempts", never retry
//   { kind: "failed", reason }      nothing usable came back: the only kind that is retried
export function classifyResponse(res) {
  const status = Number(res?.status) || 0;
  const data = isObject(res?.data) ? res.data : null;
  if (status === 429) {
    const seconds = Number(data?.retry_after ?? res?.retryAfter);
    return {
      kind: "rate_limited",
      data: {
        ...data,
        valid: false,
        rate_limited: true,
        error: data?.error || RATE_LIMITED_ERROR,
        retry_after: Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) : 0,
      },
    };
  }
  if (status >= 200 && status < 300) {
    // validateQR always answers 2xx with a JSON object that has `valid`. An
    // empty body, HTML from a gateway, or anything else is not an answer.
    if (data && typeof data.valid === "boolean") return { kind: "answer", data };
    return { kind: "failed", reason: "bad_body", status };
  }
  if (status >= 400 && status < 500) {
    // A refusal (401, 403, any 4xx) is a real answer and can never be green.
    return { kind: "answer", data: { error: NO_ANSWER_ERROR, ...data, valid: false } };
  }
  // 5xx, and anything that is not an HTTP answer to this request.
  return { kind: "failed", reason: "server", status };
}

// One try with a time limit. Never rejects.
async function attempt(send, body, timeoutMs) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller?.abort();
      resolve({ kind: "failed", reason: "timeout" });
    }, timeoutMs);
  });
  const call = Promise.resolve()
    .then(() => send(body, { signal: controller?.signal }))
    .then(classifyResponse, () => ({ kind: "failed", reason: "network" }));
  try {
    return await Promise.race([call, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

// The look-up. Retries once, only after { kind: "failed" }, and gives up when
// the budget is spent. The result has `tries` (1 or 2).
export async function lookupPass(send, body, opts = {}) {
  const {
    budgetMs = LOOKUP_BUDGET_MS, firstTryMs = LOOKUP_FIRST_TRY_MS,
    pauseMs = LOOKUP_RETRY_PAUSE_MS, jitterMs = LOOKUP_RETRY_JITTER_MS, minRetryMs = LOOKUP_MIN_RETRY_MS,
    now = defaultNow, sleep = defaultSleep, random = Math.random,
  } = opts;
  const started = now();
  const first = await attempt(send, body, Math.min(firstTryMs, budgetMs));
  if (first.kind !== "failed") return { ...first, tries: 1 };
  const pause = pauseMs + Math.floor(random() * jitterMs);
  const left = budgetMs - (now() - started) - pause;
  if (left < minRetryMs) return { ...first, tries: 1 };
  await sleep(pause);
  const second = await attempt(send, body, left);
  return { ...second, tries: 2 };
}

// The check-in: one try, never repeated here.
export async function checkInPass(send, body, opts = {}) {
  const out = await attempt(send, body, opts.timeoutMs ?? CHECKIN_TIMEOUT_MS);
  return { ...out, tries: 1 };
}

// How long the camera waits before it reads a code again after a failed
// look-up. The first failure waits nothing, so the door person can scan the
// same pass again at once. Failures in a row wait a little, so a scanner that
// looks at a pass while the server is down does not send requests non-stop.
export function rescanDelayMs(failuresInARow) {
  if (failuresInARow <= 1) return 0;
  return failuresInARow === 2 ? 1000 : 2000;
}

// The key that says "the same entry": the entry id when the server sent one
// (a live pass shows a new code every few seconds), else the code itself.
export function entryKey(data, qrData) {
  return (isObject(data) && typeof data.entry_id === "string" && data.entry_id) || qrData || "";
}

// What an `already_used` answer means on a phone whose check-in for this same
// entry got no answer (`pending`: { firstStartedAt, lastFailedAt }).
//   "confirmed"  it was this phone's check-in: show "Checked In"
//   "unsure"     it may have been: show the neutral "confirm with the guest"
//   "used"       it was not: show "Already Used", as for any used ticket
//
// "confirmed" needs proof from the server, in two fields of the answer:
//   checked_in_by_caller  the check-in was made by this same account, or
//                         through this same scanner link
//   checked_in_ms_ago     its age, measured by the server's own clock
// The server measured the age between `sentAt` and `receivedAt` of this
// request, so the check-in happened between `sentAt - checked_in_ms_ago` and
// `receivedAt - checked_in_ms_ago`: this phone knows the moment to within one
// round trip. This phone's own check-in cannot be older than the moment it
// was first sent (`firstStartedAt`), so:
//   - latest possible moment before firstStartedAt   -> "used": certainly not
//     this phone's check-in;
//   - else, when the round trip was short (ANSWER_SLACK_MS or less), or even
//     the earliest possible moment is not before firstStartedAt -> "confirmed";
//   - else (a slow answer, so the moment is too vague)  -> "unsure".
// So green is never given to a check-in made by another account or link, nor
// to one made more than ANSWER_SLACK_MS before this phone first sent its own.
// All times are this phone's monotonic clock and the server's age: a wrong
// clock on the phone or on the server changes nothing.
export const ANSWER_SLACK_MS = 3000;
export function judgeAlreadyUsed({ answer, pending, sentAt, receivedAt, wallNow = Date.now() }) {
  if (!pending) return "used";
  if (sentAt - pending.lastFailedAt > RECENT_CHECKIN_MS) return "used";
  const byCaller = answer?.checked_in_by_caller;
  const ago = answer?.checked_in_ms_ago;
  if (byCaller === false) return "used"; // another account or another link
  if (byCaller === true && typeof ago === "number" && Number.isFinite(ago) && ago >= 0) {
    if (ago > RECENT_CHECKIN_MS) return "used";
    if (receivedAt - ago < pending.firstStartedAt) return "used";
    if (receivedAt - sentAt <= ANSWER_SLACK_MS || sentAt - ago >= pending.firstStartedAt) return "confirmed";
    return "unsure";
  }
  // A server that does not send the proof (an older validateQR): never green.
  const at = answer?.checked_in_at ? Date.parse(answer.checked_in_at) : NaN;
  if (Number.isFinite(at) && Math.abs(wallNow - at) > RECENT_CHECKIN_MS) return "used";
  return "unsure";
}

// Remembers, on this phone only, the check-ins that got no answer.
export function createCheckInTracker({ now = defaultNow } = {}) {
  const pending = new Map();
  function prune() {
    const t = now();
    for (const [key, p] of pending) if (t - p.lastFailedAt > RECENT_CHECKIN_MS) pending.delete(key);
  }
  return {
    // A check-in for `key`, sent at `startedAt`, got no answer.
    failed(key, startedAt) {
      if (!key) return;
      prune();
      const p = pending.get(key);
      pending.set(key, { firstStartedAt: p ? p.firstStartedAt : startedAt, lastFailedAt: now() });
    },
    has(key) {
      prune();
      return pending.has(key);
    },
    // The server answered `already_used` for `key`. The attempt is forgotten:
    // the next scan of this ticket is judged like any other.
    judge(key, answer, { sentAt, receivedAt = now(), wallNow = Date.now() }) {
      prune();
      const verdict = judgeAlreadyUsed({ answer, pending: pending.get(key) || null, sentAt, receivedAt, wallNow });
      pending.delete(key);
      return verdict;
    },
    forget(key) {
      pending.delete(key);
    },
  };
}

// ---------------------------------------------------------------------------
// Speed mode (pages/DoormanScanner.jsx): a scan checks the guest in at once,
// in one request (checkInPass with action "check_in"), and the camera never
// stops. The helpers below hold its rules.
// ---------------------------------------------------------------------------

// The two ways a scanner can work, remembered on the phone (localStorage).
export const SCAN_MODES = ["speed", "detail"];
export const DEFAULT_SCAN_MODE = "speed";
export const SCAN_MODE_KEY = "doorman.scanMode";
export function readScanMode(value) {
  return SCAN_MODES.includes(value) ? value : DEFAULT_SCAN_MODE;
}

// How long the green "Checked in" stays before the camera reads again. A
// plus-one stays longer, so the door sees that two people go in.
export const SPEED_OK_MS = 1200;
export const SPEED_OK_PLUS_ONE_MS = 2500;
// "No answer" clears by itself too: the door scans the same pass again.
export const SPEED_NO_ANSWER_MS = 2500;
export function speedFlashMs(data) {
  return data?.plus_one ? SPEED_OK_PLUS_ONE_MS : SPEED_OK_MS;
}

// After a green check-in the pass is often still in front of the camera.
// Reading it again would show "Already used" for the guest who was just let
// in, so this phone ignores that entry until it has been out of view for this
// long (each sighting restarts the wait). Only passes this phone checked in
// itself are ignored, and they are checked in already.
export const SPEED_IGNORE_SAME_MS = 10_000;

// The guest-list entry a scanned pass is for, read from the code itself, or
// null. The three pass formats are parsed by the server in
// supabase/functions/_shared/qrCode.ts (tests/unit/scanRequest.test.mjs checks
// that both agree):
//   DM3.<32 hex>.<window>.<sig>   compact live code: the entry id as hex
//   base64(JSON { gid, ... })     static and older live codes
// It lets this phone know a pass by its entry even when the code changes every
// few seconds (live passes), before any answer from the server.
const COMPACT_RE = /^DM3\.([0-9A-F]{32})\.[0-9A-Z]{1,9}\.[0-9A-F]{20}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function passEntryId(raw, decodeBase64 = defaultBase64) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const m = COMPACT_RE.exec(text);
  if (m) {
    const h = m[1].toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  try {
    const obj = JSON.parse(decodeBase64(text));
    const gid = isObject(obj) && typeof obj.gid === "string" ? obj.gid.toLowerCase() : null;
    return gid && UUID_RE.test(gid) ? gid : null;
  } catch {
    return null;
  }
}
// atob is in every browser, the iOS WebView and node (used by the unit tests).
function defaultBase64(text) {
  return atob(text);
}

// The passes this phone checked in a moment ago (speed mode), by entry id.
export function createRecentCheckIns({ now = defaultNow, ignoreMs = SPEED_IGNORE_SAME_MS } = {}) {
  const seen = new Map();
  return {
    add(entryId) {
      if (entryId) seen.set(entryId, now());
    },
    // True while a scan of this entry should be ignored without a word.
    ignores(entryId) {
      if (!entryId || !seen.has(entryId)) return false;
      if (now() - seen.get(entryId) > ignoreMs) {
        seen.delete(entryId);
        return false;
      }
      seen.set(entryId, now()); // still in view: wait again from now
      return true;
    },
  };
}

// What the speed scanner shows for one answer (the overlay over the camera):
//   "ok"       green, clears by itself after speedFlashMs
//   "used"     amber, stays until tapped
//   "invalid"  red, stays until tapped
//   "unsure"   blue "checked in a moment ago, confirm with the guest", stays
//   "wait"     grey "too many attempts" (scanner links), stays until the wait is over
// `verdict` is the tracker's reading of an already_used answer, when there was one.
export function speedOutcome(data, verdict = null) {
  if (data?.rate_limited) return "wait";
  if (data?.valid && data?.checked_in) return "ok";
  if (data?.already_used) {
    if (verdict === "confirmed") return "ok";
    if (verdict === "unsure") return "unsure";
    return "used";
  }
  return "invalid";
}
