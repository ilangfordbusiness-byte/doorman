// Unit tests for the push registration state machine of the iOS app
// (src/lib/pushRegistrar.js). Native calls, the server call, the clock and the
// timers are fakes. Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  PUSH_REFRESH_AFTER_MS, PUSH_RETRY_DELAYS_MS, PUSH_TOKEN_WAIT_MS, createPushRegistrar, describePushStatus,
} from "../../src/lib/pushRegistrar.js";

const TOKEN = "ab".repeat(32);
const TOKEN2 = "cd".repeat(32);
const tick = () => new Promise((r) => setImmediate(r));

// A fake phone + server. `iosAnswers` decides what iOS does on requestToken().
function setup(over = {}) {
  const h = {
    time: 1_000_000,
    perm: "granted",
    promptAnswer: "granted",
    prompts: 0,
    requests: 0,
    listeners: null,
    listenCalls: 0,
    unlistenCalls: 0,
    saves: [],
    saveResults: [],          // per call: undefined = ok, Error = reject
    statuses: [],
    timers: [],
    skip: false,
    iosAnswers: (hh) => hh.listeners?.onToken(TOKEN),
  };
  h.registrar = createPushRegistrar({
    checkPermission: async () => h.perm,
    requestPermission: async () => { h.prompts++; h.perm = h.promptAnswer; return h.perm; },
    listen: async (l) => { h.listenCalls++; h.listeners = l; return () => { h.unlistenCalls++; h.listeners = null; }; },
    requestToken: async () => { h.requests++; h.iosAnswers?.(h); },
    saveToken: async (token) => {
      h.saves.push(token);
      const result = h.saveResults.shift();
      if (result instanceof Error) throw result;
    },
    shouldSkip: () => h.skip,
    onStatus: (s) => h.statuses.push(s),
    now: () => h.time,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; h.timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    ...over,
  });
  h.states = () => h.statuses.map((s) => s.state);
  h.last = () => h.statuses[h.statuses.length - 1];
  // Fire the pending timers with the given delay.
  h.fire = async (ms) => {
    const due = h.timers.filter((t) => !t.cleared && t.ms === ms);
    for (const t of due) { t.cleared = true; h.time += ms; t.fn(); }
    await tick();
    return due.length;
  };
  return h;
}

test("permission granted: listens first, asks iOS, saves the token", async () => {
  const h = setup();
  let listeningWhenAsked = false;
  h.iosAnswers = (hh) => { listeningWhenAsked = !!hh.listeners; hh.listeners.onToken(TOKEN); };
  await h.registrar.start();
  await tick();
  assert.equal(listeningWhenAsked, true, "listeners are added before iOS is asked");
  assert.equal(h.prompts, 0);
  assert.deepEqual(h.saves, [TOKEN]);
  assert.deepEqual(h.states(), ["requesting", "saving", "registered"]);
  assert.equal(h.last().token, TOKEN);
});

test("undecided permission: start shows the prompt, resume never does", async () => {
  const h = setup();
  h.perm = "prompt";
  await h.registrar.resume();
  assert.equal(h.prompts, 0);
  assert.equal(h.last().state, "not_allowed");
  assert.equal(h.requests, 0);

  await h.registrar.start();
  await tick();
  assert.equal(h.prompts, 1);
  assert.deepEqual(h.saves, [TOKEN]);
});

test("permission denied: nothing is asked or saved", async () => {
  const h = setup();
  h.perm = "denied";
  await h.registrar.start();
  assert.equal(h.requests, 0);
  assert.equal(h.listenCalls, 0);
  assert.deepEqual(h.saves, []);
  assert.deepEqual(h.last().state, "not_allowed");
  assert.equal(h.last().detail, "denied");
});

test("permission turned on later in iOS Settings is picked up on the next foreground", async () => {
  const h = setup();
  h.perm = "denied";
  await h.registrar.start();
  assert.deepEqual(h.saves, []);
  h.perm = "granted";
  await h.registrar.resume();
  await tick();
  assert.deepEqual(h.saves, [TOKEN]);
  assert.equal(h.last().state, "registered");
});

test("an admin acting as another user is skipped, and registers after that ends", async () => {
  const h = setup();
  h.skip = true;
  await h.registrar.start();
  assert.equal(h.requests, 0);
  assert.equal(h.last().state, "skipped");
  h.skip = false;
  await h.registrar.resume();
  await tick();
  assert.deepEqual(h.saves, [TOKEN]);
});

test("a failed save is sent again after each retry delay, then stops", async () => {
  const h = setup();
  h.saveResults = [new Error("network down"), new Error("network down"), new Error("network down"), new Error("network down")];
  await h.registrar.start();
  await tick();
  assert.equal(h.saves.length, 1);
  assert.equal(h.last().state, "save_failed");
  assert.equal(h.last().detail, "network down");
  for (const [i, ms] of PUSH_RETRY_DELAYS_MS.entries()) {
    assert.equal(await h.fire(ms), 1, `retry ${i + 1} is scheduled`);
    assert.equal(h.saves.length, i + 2);
  }
  // All retries used: no more timers.
  assert.equal(h.timers.filter((t) => !t.cleared).length, 0);
  assert.equal(h.last().state, "save_failed");
});

test("a retry that works ends in registered", async () => {
  const h = setup();
  h.saveResults = [new Error("503")];
  await h.registrar.start();
  await tick();
  assert.equal(h.last().state, "save_failed");
  await h.fire(PUSH_RETRY_DELAYS_MS[0]);
  assert.deepEqual(h.saves, [TOKEN, TOKEN]);
  assert.equal(h.last().state, "registered");
});

test("after the retries are used up, the next foreground tries again", async () => {
  const h = setup();
  h.saveResults = PUSH_RETRY_DELAYS_MS.map(() => new Error("offline")).concat(new Error("offline"));
  await h.registrar.start();
  await tick();
  for (const ms of PUSH_RETRY_DELAYS_MS) await h.fire(ms);
  const before = h.saves.length;
  await h.registrar.resume();
  await tick();
  assert.equal(h.saves.length, before + 1);
  assert.equal(h.last().state, "registered");
});

test("foreground soon after a save does not ask or save again", async () => {
  const h = setup();
  await h.registrar.start();
  await tick();
  h.time += PUSH_REFRESH_AFTER_MS - 1;
  await h.registrar.resume();
  await tick();
  assert.equal(h.requests, 1);
  assert.deepEqual(h.saves, [TOKEN]);
});

test("foreground after the refresh time registers again (brings back a removed row)", async () => {
  const h = setup();
  await h.registrar.start();
  await tick();
  h.time += PUSH_REFRESH_AFTER_MS;
  await h.registrar.resume();
  await tick();
  assert.equal(h.requests, 2);
  assert.deepEqual(h.saves, [TOKEN, TOKEN]);
  assert.equal(h.listenCalls, 1, "listeners are added once");
  assert.equal(h.last().state, "registered");
});

test("a new token from iOS is saved at once, also inside the refresh time", async () => {
  const h = setup();
  await h.registrar.start();
  await tick();
  h.listeners.onToken(TOKEN2);
  await tick();
  assert.deepEqual(h.saves, [TOKEN, TOKEN2]);
  assert.equal(h.last().token, TOKEN2);
});

test("the same token two times in a row is saved once", async () => {
  const h = setup();
  h.iosAnswers = (hh) => { hh.listeners.onToken(TOKEN); hh.listeners.onToken(TOKEN); };
  await h.registrar.start();
  await tick();
  assert.deepEqual(h.saves, [TOKEN]);
});

test("iOS refuses a token: the error is reported and the next foreground asks again", async () => {
  const h = setup();
  h.iosAnswers = (hh) => hh.listeners.onError({ error: "no valid aps-environment entitlement string found for application" });
  await h.registrar.start();
  await tick();
  assert.equal(h.last().state, "apns_error");
  assert.match(h.last().detail, /aps-environment/);
  assert.deepEqual(h.saves, []);
  h.iosAnswers = (hh) => hh.listeners.onToken(TOKEN);
  await h.registrar.resume();
  await tick();
  assert.deepEqual(h.saves, [TOKEN]);
});

test("iOS gives no answer: no_token is reported, a late token is still saved", async () => {
  const h = setup();
  h.iosAnswers = null;
  await h.registrar.start();
  await tick();
  assert.equal(h.last().state, "requesting");
  assert.equal(await h.fire(PUSH_TOKEN_WAIT_MS), 1);
  assert.equal(h.last().state, "no_token");
  h.listeners.onToken(TOKEN);
  await tick();
  assert.deepEqual(h.saves, [TOKEN]);
  assert.equal(h.last().state, "registered");
});

test("a native call that throws is reported, not thrown", async () => {
  const h = setup({ checkPermission: async () => { throw new Error("plugin missing"); } });
  await h.registrar.start();
  assert.equal(h.last().state, "setup_failed");
  assert.equal(h.last().detail, "plugin missing");
});

test("start and a foreground event at the same time make one run", async () => {
  const h = setup();
  const a = h.registrar.start();
  const b = h.registrar.resume();
  await Promise.all([a, b]);
  await tick();
  assert.equal(h.requests, 1);
  assert.equal(h.listenCalls, 1);
  assert.deepEqual(h.saves, [TOKEN]);
});

test("stop removes the listeners and cancels retries", async () => {
  const h = setup();
  h.saveResults = [new Error("offline")];
  await h.registrar.start();
  await tick();
  h.registrar.stop();
  assert.equal(h.unlistenCalls, 1);
  assert.equal(h.timers.filter((t) => !t.cleared).length, 0);
  await h.registrar.resume();
  assert.equal(h.requests, 1);
  assert.equal(h.saves.length, 1);
});

test("stopped while the listeners are being added: they are removed at once", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let removed = 0;
  const h = setup({
    listen: async () => { await gate; return () => { removed++; }; },
  });
  const run = h.registrar.start();
  await tick();
  h.registrar.stop();
  release();
  await run;
  assert.equal(removed, 1);
  assert.equal(h.requests, 0);
});

test("a save that ends after stop reports nothing", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = setup({ saveToken: async () => { await gate; } });
  await h.registrar.start();
  await tick();
  assert.equal(h.last().state, "saving");
  h.registrar.stop();
  release();
  await tick();
  assert.equal(h.last().state, "saving");
});

test("describePushStatus makes one readable line", () => {
  assert.equal(describePushStatus(null), "Push: no attempt recorded");
  assert.equal(
    describePushStatus({ state: "registered", detail: "", token: TOKEN, at: Date.UTC(2026, 11, 6, 14, 2), appVersion: "1.0.7 (202612061400)" }),
    "Push: registered …ababab · 1.0.7 (202612061400) · 2026-12-06 14:02 UTC",
  );
  assert.equal(
    describePushStatus({ state: "not_allowed", detail: "denied", token: null, at: 0, appVersion: null }),
    "Push: not_allowed (denied)",
  );
});
