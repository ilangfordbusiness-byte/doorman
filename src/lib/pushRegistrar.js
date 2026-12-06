// Push registration state machine for the iOS app.
//
// This file has no imports: the hook (src/hooks/usePushRegistration.js) gives
// it the native and network calls, and the unit tests
// (tests/unit/pushRegistrar.test.mjs) give it fakes.
//
// What it guarantees while a user is signed in:
//   - the phone asks iOS for its device token when the app opens AND each time
//     the app comes back to the foreground, so a row that the server removed
//     (sign-out on this phone, a token Apple reported dead) comes back without
//     a cold start, and a permission turned on later in iOS Settings is seen;
//   - a token that the server did not save is sent again (a few timed retries,
//     then on the next foreground);
//   - the listeners are in place before iOS is asked, so the token event is
//     never missed;
//   - every step reports a status, so the phone can show why it has no row.
//
// iOS returns a token on each request. To keep writes low, a token that was
// saved less than `refreshAfterMs` ago is not saved again.

export const PUSH_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
export const PUSH_REFRESH_AFTER_MS = 15 * 60_000;
export const PUSH_TOKEN_WAIT_MS = 20_000;

// States reported through onStatus({ state, detail, token, at }):
//   skipped       shouldSkip() said so (an admin is acting as another user)
//   not_allowed   notifications are off or not yet decided (detail = iOS answer)
//   requesting    iOS was asked for a token
//   no_token      iOS gave neither a token nor an error in tokenWaitMs
//   apns_error    iOS refused to give a token (detail = its message)
//   saving        the token is on its way to the server
//   registered    the server saved the token
//   save_failed   the server did not save the token (detail = the error)
//   setup_failed  a native call threw (detail = the error)

function message(e) {
  return String(e?.message || e?.error || e || "unknown error").slice(0, 200);
}

export function createPushRegistrar({
  checkPermission,      // () => Promise<'granted' | 'denied' | 'prompt' | ...>
  requestPermission,    // () => Promise<same>; shows the iOS prompt
  listen,               // ({ onToken, onError }) => Promise<() => void>
  requestToken,         // () => Promise<void>; iOS answers through listen()
  saveToken,            // (token) => Promise<void>; rejects when not saved
  shouldSkip = () => false,
  onStatus = (_status) => {},
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  retryDelaysMs = PUSH_RETRY_DELAYS_MS,
  refreshAfterMs = PUSH_REFRESH_AFTER_MS,
  tokenWaitMs = PUSH_TOKEN_WAIT_MS,
}) {
  let stopped = false;
  let unlisten = null;
  let ensuring = null;
  let savedToken = null;
  let savedAt = 0;
  let saving = null;        // token being sent now
  let retryTimer = null;
  let waitTimer = null;
  let lastState = null;

  function status(state, detail = "", token = null) {
    lastState = state;
    try { onStatus({ state, detail, token, at: now() }); } catch { /* status is best effort */ }
  }

  function clearTimers() {
    if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null; }
    if (waitTimer != null) { clearTimer(waitTimer); waitTimer = null; }
  }

  function isFresh(token) {
    return token === savedToken && now() - savedAt < refreshAfterMs;
  }

  async function save(token, attempt) {
    if (stopped) return;
    if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null; }
    saving = token;
    status("saving", "", token);
    try {
      await saveToken(token);
      if (stopped) return;
      savedToken = token;
      savedAt = now();
      saving = null;
      status("registered", "", token);
    } catch (e) {
      if (stopped) return;
      saving = null;
      status("save_failed", message(e), token);
      const delay = retryDelaysMs[attempt];
      if (delay != null) retryTimer = setTimer(() => { retryTimer = null; save(token, attempt + 1); }, delay);
    }
  }

  function onToken(token) {
    if (stopped || !token) return;
    if (waitTimer != null) { clearTimer(waitTimer); waitTimer = null; }
    if (isFresh(token)) {
      // Saved a moment ago; the status may have moved to "requesting".
      status("registered", "", token);
      return;
    }
    if (saving === token) return;
    save(token, 0);
  }

  function onError(e) {
    if (stopped) return;
    if (waitTimer != null) { clearTimer(waitTimer); waitTimer = null; }
    status("apns_error", message(e));
  }

  async function run(prompt) {
    if (stopped) return;
    if (shouldSkip()) { status("skipped", "acting as another user"); return; }
    let perm = await checkPermission();
    if (stopped) return;
    if (prompt && (perm === "prompt" || perm === "prompt-with-rationale")) {
      perm = await requestPermission();
      if (stopped) return;
    }
    if (perm !== "granted") { status("not_allowed", String(perm)); return; }
    if (!unlisten) {
      const off = await listen({ onToken, onError });
      // Stopped while the listeners were being added: remove them now.
      if (stopped) { try { off?.(); } catch { /* already removed */ } return; }
      unlisten = off || (() => {});
    }
    // Saved a short time ago and nothing is wrong: no need to ask iOS again.
    if (savedToken && isFresh(savedToken) && lastState === "registered") return;
    // A retry is already on its way for this token.
    if (saving || retryTimer != null) return;
    status("requesting");
    if (waitTimer != null) clearTimer(waitTimer);
    waitTimer = setTimer(() => {
      waitTimer = null;
      if (!stopped && lastState === "requesting") status("no_token", "iOS has not returned a device token");
    }, tokenWaitMs);
    await requestToken();
  }

  // One run at a time: a foreground event during the first run joins it.
  function ensure({ prompt = false } = {}) {
    if (stopped) return Promise.resolve();
    if (!ensuring) {
      ensuring = run(prompt)
        .catch((e) => { if (!stopped) status("setup_failed", message(e)); })
        .finally(() => { ensuring = null; });
    }
    return ensuring;
  }

  return {
    // Call once when the user is signed in. Shows the permission prompt if
    // iOS has not asked yet.
    start: () => ensure({ prompt: true }),
    // Call when the app comes to the foreground. Never shows the prompt.
    resume: () => ensure({ prompt: false }),
    stop() {
      stopped = true;
      clearTimers();
      if (unlisten) { try { unlisten(); } catch { /* already removed */ } unlisten = null; }
    },
  };
}

// One line for the phone's Profile page from the last stored status.
export function describePushStatus(s) {
  if (!s || !s.state) return "Push: no attempt recorded";
  const when = s.at ? new Date(s.at).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "";
  const tail = s.token ? ` …${String(s.token).slice(-6)}` : "";
  const detail = s.detail ? ` (${s.detail})` : "";
  const version = s.appVersion ? ` · ${s.appVersion}` : "";
  return `Push: ${s.state}${detail}${tail}${version}${when ? ` · ${when}` : ""}`;
}
