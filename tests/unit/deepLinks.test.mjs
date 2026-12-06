// Unit tests for the deep-link rules of the iOS app (src/lib/deepLinks.js):
// which incoming URL is a repeat, and which URL becomes an in-app path.
// The short-link cases also use shortLinkTarget (src/lib/shortLinks.js) to
// show that /e/<event>/<promoter> ends on the same long link as before.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { DEEP_LINK_REPEAT_MS, appPathOf, isRepeatDeepLink } from "../../src/lib/deepLinks.js";
import { shortLinkTarget } from "../../src/lib/shortLinks.js";

const SITE = "https://thedoorman.app";
// Stand-in for the WebView origin. The real one is capacitor://localhost, but
// Node's URL gives a custom scheme the origin "null" (WebKit does not), so an
// https origin is used here.
const WEBVIEW = "https://webview.test";
const OURS = [WEBVIEW, SITE, SITE, SITE];
const SHORT = `${SITE}/e/white-party/sam`;
const EID = "5dd25691-b8a7-4aca-93cb-37687c9b5b53";

test("an empty URL is never handled", () => {
  assert.equal(isRepeatDeepLink("", {}), true);
  assert.equal(isRepeatDeepLink(null, { fromLaunch: true }), true);
});

test("the first URL is handled, from launch or as an event", () => {
  assert.equal(isRepeatDeepLink(SHORT, { fromLaunch: true, last: null, storedLaunchUrl: null, now: 1000 }), false);
  assert.equal(isRepeatDeepLink(SHORT, { fromLaunch: false, last: null, storedLaunchUrl: null, now: 1000 }), false);
});

test("cold start: the launch URL and its appUrlOpen event are handled once, in either order", () => {
  // getLaunchUrl first, then the event a moment later.
  assert.equal(isRepeatDeepLink(SHORT, { last: { url: SHORT, at: 1000 }, now: 1040 }), true);
  // The event first, then getLaunchUrl.
  assert.equal(isRepeatDeepLink(SHORT, { fromLaunch: true, last: { url: SHORT, at: 1000 }, now: 1040 }), true);
});

test("a launch URL is not replayed after a page reload or much later", () => {
  // Reload: the in-memory record is gone, the stored one is not.
  assert.equal(isRepeatDeepLink(SHORT, { fromLaunch: true, last: null, storedLaunchUrl: SHORT, now: 9e9 }), true);
  // Same page, an hour later (the hook asks getLaunchUrl again after each navigation).
  assert.equal(isRepeatDeepLink(SHORT, { fromLaunch: true, last: { url: SHORT, at: 0 }, now: 3_600_000 }), true);
});

test("warm start: the same link tapped again later opens again", () => {
  const last = { url: SHORT, at: 1000 };
  assert.equal(isRepeatDeepLink(SHORT, { last, storedLaunchUrl: SHORT, now: 1000 + DEEP_LINK_REPEAT_MS - 1 }), true);
  assert.equal(isRepeatDeepLink(SHORT, { last, storedLaunchUrl: SHORT, now: 1000 + DEEP_LINK_REPEAT_MS }), false);
  assert.equal(isRepeatDeepLink(SHORT, { last, storedLaunchUrl: SHORT, now: 60_000 }), false);
});

test("a different URL is always handled", () => {
  const last = { url: SHORT, at: 1000 };
  assert.equal(isRepeatDeepLink(`${SITE}/e/white-party`, { last, now: 1001 }), false);
  assert.equal(isRepeatDeepLink(`${SITE}/e/white-party`, { fromLaunch: true, last, storedLaunchUrl: SHORT, now: 1001 }), false);
});

test("short universal links become in-app paths", () => {
  assert.equal(appPathOf(`${SITE}/e/white-party`, WEBVIEW, OURS), "/e/white-party");
  assert.equal(appPathOf(SHORT, WEBVIEW, OURS), "/e/white-party/sam");
  assert.equal(appPathOf(`${SHORT}?utm_source=ig&v=abc`, WEBVIEW, OURS), "/e/white-party/sam?utm_source=ig&v=abc");
});

test("long links, relative paths and fragments are kept whole", () => {
  assert.equal(appPathOf(`${SITE}/event/${EID}?ref=abc123`, WEBVIEW, OURS), `/event/${EID}?ref=abc123`);
  assert.equal(appPathOf("/guest", WEBVIEW, OURS), "/guest");
  assert.equal(appPathOf(`${WEBVIEW}/pass/1`, WEBVIEW, OURS), "/pass/1");
  assert.equal(appPathOf(`${SITE}/scan#tok_123`, WEBVIEW, OURS), "/scan#tok_123");
});

test("URLs of other sites are refused", () => {
  assert.equal(appPathOf("https://evil.example/e/white-party", WEBVIEW, OURS), null);
  assert.equal(appPathOf("https://thedoorman.app.evil.example/e/x", WEBVIEW, OURS), null);
  assert.equal(appPathOf("javascript:alert(1)", WEBVIEW, OURS), null);
  assert.equal(appPathOf("", WEBVIEW, OURS), null);
  assert.equal(appPathOf(null, WEBVIEW, OURS), null);
});

test("the public site stays ours when the share domain was changed on the phone", () => {
  const custom = "https://staging.example";
  // toAppPath passes [webview origin, appBaseUrl(), getLinkDomain(), DEFAULT_LINK_DOMAIN].
  const ours = [WEBVIEW, custom, custom, SITE];
  assert.equal(appPathOf(SHORT, WEBVIEW, ours), "/e/white-party/sam");
  assert.equal(appPathOf(`${custom}/e/white-party`, WEBVIEW, ours), "/e/white-party");
  // Without the default domain in the list (the old behaviour) the link was dropped.
  assert.equal(appPathOf(SHORT, WEBVIEW, [WEBVIEW, custom, custom]), null);
});

test("a short link in the app ends on the same long link as on the web", () => {
  // useDeepLinks navigates to the path; ShortLink resolves the names and
  // goes to shortLinkTarget(), which is what stashRefFromUrl then reads.
  const path = appPathOf(`${SHORT}?utm_source=ig`, WEBVIEW, OURS);
  const search = path.slice(path.indexOf("?"));
  const target = shortLinkTarget(EID, "abc123", search);
  assert.equal(target, `/event/${EID}?ref=abc123&utm_source=ig`);
  // The long form matches the pattern stashRefFromUrl needs: /event/<uuid> + ?ref=.
  const url = new URL(target, WEBVIEW);
  assert.match(url.pathname, /^\/event\/([0-9a-f-]{36})$/i);
  assert.equal(url.searchParams.get("ref"), "abc123");
});
