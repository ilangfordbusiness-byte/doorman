// Unit tests for the short-link helpers (src/lib/shortLinks.js): name
// validation, which link form is shown/copied/shared, and how a resolved short
// link turns back into the long one. Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  EVENT_SLUG_HINT, LINK_NAME_HINT, cleanName, displayUrl, eventShareUrl, eventSlugError, isNameFormatError,
  isNameTakenError, isShortUrl, linkNameError, promoterShareUrl, shortLinkTarget,
  EVENT_SLUG_FIELD_HASH, eventSlugEditPath, hasEventSlug, wantsEventSlugField,
} from "../../src/lib/shortLinks.js";

const D = "https://thedoorman.app";
const EID = "5dd25691-b8a7-4aca-93cb-37687c9b5b53";

test("cleanName trims and lower-cases", () => {
  assert.equal(cleanName("  White-Party "), "white-party");
  assert.equal(cleanName(null), "");
  assert.equal(cleanName(undefined), "");
});

test("event slug: empty is allowed (no short link)", () => {
  assert.equal(eventSlugError(""), "");
  assert.equal(eventSlugError("   "), "");
  assert.equal(eventSlugError(null), "");
});

test("event slug: valid names", () => {
  for (const ok of ["abc", "white-party", "nye-2026", "a1b", "a-b-c", "a".repeat(40), " White-Party "]) {
    assert.equal(eventSlugError(ok), "", ok);
  }
});

test("event slug: invalid names get the plain message", () => {
  for (const bad of ["ab", "a".repeat(41), "white party", "-white", "white-", "white--party",
    "white_party", "wh!te", "white/party", "é-party", "white.party"]) {
    assert.equal(eventSlugError(bad), EVENT_SLUG_HINT, bad);
  }
  assert.equal(EVENT_SLUG_HINT, "Use 3-40 lowercase letters, numbers or hyphens");
});

test("promoter link name: 2-30 characters, same alphabet", () => {
  for (const ok of ["", "ab", "reframe", "dj-max", "a".repeat(30), "REFRAME"]) {
    assert.equal(linkNameError(ok), "", ok);
  }
  for (const bad of ["a", "a".repeat(31), "re frame", "-re", "re-", "re--frame", "re_frame", "re?frame"]) {
    assert.equal(linkNameError(bad), LINK_NAME_HINT, bad);
  }
});

test("database errors are recognised by the constraint they name", () => {
  assert.equal(isNameTakenError(new Error('duplicate key value violates unique constraint "events_slug_key"')), true);
  assert.equal(isNameTakenError(new Error('duplicate key value violates unique constraint "promoters_event_link_name_key"')), true);
  assert.equal(isNameTakenError(new Error('duplicate key value violates unique constraint "promoters_tracking_code_key"')), false);
  assert.equal(isNameTakenError(null), false);
  assert.equal(isNameFormatError(new Error('new row for relation "events" violates check constraint "events_slug_format"')), true);
  assert.equal(isNameFormatError(new Error('violates check constraint "promoters_link_name_format"')), true);
  assert.equal(isNameFormatError(new Error("network down")), false);
});

test("eventShareUrl: short with a slug, long without", () => {
  assert.equal(eventShareUrl(D, { id: EID, slug: "white-party" }), `${D}/e/white-party`);
  assert.equal(eventShareUrl(D, { id: EID, slug: null }), `${D}/event/${EID}`);
  assert.equal(eventShareUrl(D, { id: EID }), `${D}/event/${EID}`);
  assert.equal(eventShareUrl(D, { id: EID, slug: "" }), `${D}/event/${EID}`);
  // A slug that is not a valid name never produces a broken short link.
  assert.equal(eventShareUrl(D, { id: EID, slug: "not valid" }), `${D}/event/${EID}`);
  // The domain may carry a trailing slash.
  assert.equal(eventShareUrl(`${D}/`, { id: EID, slug: "white-party" }), `${D}/e/white-party`);
});

test("promoterShareUrl: short only when BOTH names are set", () => {
  const p = { event_id: EID, tracking_code: "ab12cd34ef", link_name: "reframe" };
  const long = `${D}/event/${EID}?ref=ab12cd34ef`;
  assert.equal(promoterShareUrl(D, { id: EID, slug: "white-party" }, p), `${D}/e/white-party/reframe`);
  assert.equal(promoterShareUrl(D, { id: EID, slug: null }, p), long);
  assert.equal(promoterShareUrl(D, { id: EID, slug: "white-party" }, { ...p, link_name: null }), long);
  assert.equal(promoterShareUrl(D, { id: EID, slug: "white-party" }, { ...p, link_name: "" }), long);
  // The event may not be loaded yet: the promoter row carries the event id.
  assert.equal(promoterShareUrl(D, undefined, p), long);
  // Without a promoter event_id the event id is used (PromoterPanel).
  assert.equal(
    promoterShareUrl(D, { id: EID }, { tracking_code: "ab12cd34ef" }), long);
});

test("the long promoter link is byte-for-byte the old one", () => {
  const p = { event_id: EID, tracking_code: "ZXCV1234" };
  assert.equal(promoterShareUrl(D, { id: EID }, p), `${D}/event/${EID}?ref=${p.tracking_code}`);
});

test("isShortUrl", () => {
  assert.equal(isShortUrl(`${D}/e/white-party`), true);
  assert.equal(isShortUrl(`${D}/e/white-party/reframe`), true);
  assert.equal(isShortUrl(`${D}/event/${EID}`), false);
  assert.equal(isShortUrl(`${D}/event/${EID}?ref=x`), false);
  assert.equal(isShortUrl("not a url"), false);
});

test("displayUrl: a short link drops the scheme, a long link is unchanged", () => {
  assert.equal(displayUrl(`${D}/e/white-party/reframe`), "thedoorman.app/e/white-party/reframe");
  assert.equal(displayUrl("http://localhost:5173/e/white-party"), "localhost:5173/e/white-party");
  assert.equal(displayUrl(`${D}/event/${EID}?ref=x`), `${D}/event/${EID}?ref=x`);
});

test("shortLinkTarget: event only", () => {
  assert.equal(shortLinkTarget(EID, null, ""), `/event/${EID}`);
  assert.equal(shortLinkTarget(EID, null), `/event/${EID}`);
});

test("shortLinkTarget: promoter becomes ?ref=", () => {
  assert.equal(shortLinkTarget(EID, "ab12cd34ef", ""), `/event/${EID}?ref=ab12cd34ef`);
});

test("shortLinkTarget: other query parameters are kept", () => {
  assert.equal(
    shortLinkTarget(EID, "ab12cd34ef", "?utm_source=ig&utm_campaign=white%20party&fbclid=XYZ"),
    `/event/${EID}?ref=ab12cd34ef&utm_source=ig&utm_campaign=white+party&fbclid=XYZ`);
  assert.equal(shortLinkTarget(EID, null, "?utm_source=ig"), `/event/${EID}?utm_source=ig`);
  // Repeated keys survive.
  assert.equal(shortLinkTarget(EID, null, "?a=1&a=2"), `/event/${EID}?a=1&a=2`);
});

test("shortLinkTarget: the named promoter wins over a typed ?ref=", () => {
  assert.equal(shortLinkTarget(EID, "ab12cd34ef", "?ref=other&utm_source=ig"),
    `/event/${EID}?ref=ab12cd34ef&utm_source=ig`);
});

test("shortLinkTarget: a typed ?ref= is kept when the link names no promoter", () => {
  assert.equal(shortLinkTarget(EID, null, "?ref=ab12cd34ef"), `/event/${EID}?ref=ab12cd34ef`);
});

test("shortLinkTarget output parses back to the same event id and ref", () => {
  const u = new URL(shortLinkTarget(EID, "ab12cd34ef", "?utm_source=ig"), D);
  assert.equal(u.pathname, `/event/${EID}`);
  assert.equal(u.searchParams.get("ref"), "ab12cd34ef");
  assert.equal(u.searchParams.get("utm_source"), "ig");
});

test("hasEventSlug: only a valid, non-empty event slug turns short links on", () => {
  assert.equal(hasEventSlug({ id: EID, slug: "white-party" }), true);
  assert.equal(hasEventSlug({ id: EID, slug: " White-Party " }), true);
  for (const off of [null, undefined, {}, { id: EID }, { slug: null }, { slug: "" }, { slug: "   " }, { slug: "ab" }, { slug: "white party" }]) {
    assert.equal(hasEventSlug(off), false, JSON.stringify(off));
  }
});

test("hasEventSlug agrees with promoterShareUrl: no event slug means the long link", () => {
  const promoter = { event_id: EID, tracking_code: "ab12cd34ef", link_name: "reframe" };
  for (const event of [{ id: EID, slug: null }, { id: EID, slug: "white-party" }, { id: EID, slug: "ab" }]) {
    assert.equal(isShortUrl(promoterShareUrl(D, event, promoter)), hasEventSlug(event), JSON.stringify(event));
  }
});

test("eventSlugEditPath: the edit page, at the short link field", () => {
  assert.equal(eventSlugEditPath(EID), `/event/${EID}/edit#short-link`);
  const u = new URL(eventSlugEditPath(EID), D);
  assert.equal(u.pathname, `/event/${EID}/edit`);
  assert.equal(u.hash, EVENT_SLUG_FIELD_HASH);
  assert.equal(wantsEventSlugField(u.hash), true);
});

test("wantsEventSlugField: only the short link hash", () => {
  assert.equal(wantsEventSlugField("#short-link"), true);
  for (const no of ["", null, undefined, "#", "#tickets", "short-link", "#short-link-2", "#Short-Link"]) {
    assert.equal(wantsEventSlugField(no), false, String(no));
  }
});
