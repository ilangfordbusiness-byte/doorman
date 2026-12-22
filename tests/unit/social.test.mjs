// Unit tests for the Discover and Activity wording and grouping
// (src/lib/social.js). Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import {
  daysFromToday, dayLabel, shortDate, friendsLine, goingSentence, mayKnowLine,
  reasonText, splitFeed, friendNextNights, timeAgo,
} from "../../src/lib/social.js";

const NOW = new Date("2026-12-16T21:30:00"); // a Wednesday evening

test("days and day labels use the event's wall date", () => {
  assert.equal(daysFromToday("2026-12-16", NOW), 0);
  assert.equal(daysFromToday("2026-12-17", NOW), 1);
  assert.equal(daysFromToday("2026-12-15", NOW), -1);
  assert.equal(dayLabel("2026-12-16", NOW), "Tonight");
  assert.equal(dayLabel("2026-12-17", NOW), "Tomorrow");
  assert.equal(dayLabel("2026-12-19", NOW), "Sat 19 Dec");
  assert.equal(shortDate("2027-01-01"), "Fri 1 Jan");
  assert.equal(dayLabel("not a date", NOW), "");
});

test("friends lines", () => {
  const p = (name) => ({ name });
  assert.equal(friendsLine([]), "");
  assert.equal(friendsLine([p("Ella Hart")]), "Ella is going");
  assert.equal(friendsLine([p("Ella Hart"), p("Theo Grant")]), "Ella and Theo are going");
  assert.equal(friendsLine([p("Ella Hart"), p("Theo Grant"), p("Priya Shah"), p("Leo Park")]), "Ella + 3 friends going");
  assert.equal(goingSentence([p("Ella Hart"), p("Theo Grant"), p("Priya Shah"), p("Leo Park")]), "Ella, Theo and 2 more are going");
  assert.equal(goingSentence([p("Ella Hart"), p("Theo Grant")]), "Ella and Theo are going");
  assert.equal(mayKnowLine(0), "");
  assert.equal(mayKnowLine(3), "3 you may know");
  assert.equal(mayKnowLine(1, { verb: true }), "1 you may know is going");
  assert.equal(mayKnowLine(2, { verb: true }), "2 you may know are going");
});

test("suggestion reasons", () => {
  assert.equal(reasonText({ reason: "mutual", mutual: 1, via: ["Vic Social"] }), "Friends with Vic");
  assert.equal(reasonText({ reason: "mutual", mutual: 2, via: ["Ella Hart", "Theo Grant"] }), "Friends with Ella and Theo");
  assert.equal(reasonText({ reason: "mutual", mutual: 4, via: ["Ella Hart", "Theo Grant"] }), "Friends with Ella + 3 more");
  assert.equal(reasonText({ reason: "mutual", mutual: 3, via: [] }), "3 mutual friends");
  assert.equal(reasonText({ reason: "going", event: { title: "Clapham Grand" } }), "Going to Clapham Grand too");
  assert.equal(reasonText({ reason: "night", event: { title: "Basement Sessions" } }), "Also at Basement Sessions");
  assert.equal(reasonText({ reason: "city", city: "bristol" }), "Also in Bristol");
  assert.equal(reasonText({ reason: "city", city: "New York" }), "Also in New York");
  assert.equal(reasonText({ reason: null }), null);
  assert.equal(reasonText({ reason: "going", event: null }), null);
});

test("splitFeed: next night, Discover list without it, nights with people", () => {
  const ev = (id, date, extra = {}) => ({ event: { id, date }, onDiscover: true, holdsTicket: false, friends: [], mayKnow: [], ...extra });
  const past = ev("past", "2026-12-10", { friends: [{ name: "A" }] });
  const a = ev("a", "2026-12-17", { friends: [{ name: "Ella" }] });
  const mine = ev("mine", "2026-12-19", { holdsTicket: true, friends: [{ name: "Ella" }, { name: "Theo" }], mayKnow: [{ name: "Xan" }] });
  const priv = ev("priv", "2026-12-20", { onDiscover: false, holdsTicket: true });
  const quiet = ev("quiet", "2026-12-24");
  const s = splitFeed([past, a, mine, priv, quiet], NOW);
  assert.equal(s.next.event.id, "mine");
  assert.deepEqual(s.listed.map((x) => x.event.id), ["a", "quiet"]);
  assert.deepEqual(s.discover.map((x) => x.event.id), ["a", "mine", "quiet"]);
  assert.deepEqual(s.nights.map((x) => x.event.id), ["mine", "a"]);
  assert.equal(splitFeed([], NOW).next, null);
});

test("friendNextNights keeps each friend's soonest night", () => {
  const m = friendNextNights([
    { event: { id: "a" }, friends: [{ email: "Ella@x.dev" }] },
    { event: { id: "b" }, friends: [{ email: "ella@x.dev" }, { email: "theo@x.dev" }] },
  ]);
  assert.equal(m.get("ella@x.dev").id, "a");
  assert.equal(m.get("theo@x.dev").id, "b");
});

test("timeAgo uses moment's fromNow wording", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  const ago = (ms) => timeAgo(new Date(now.getTime() - ms).toISOString(), now);
  const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;
  assert.equal(ago(10 * S), "a few seconds ago");
  assert.equal(ago(60 * S), "a minute ago");
  assert.equal(ago(5 * M), "5 minutes ago");
  assert.equal(ago(60 * M), "an hour ago");
  assert.equal(ago(5 * H), "5 hours ago");
  assert.equal(ago(30 * H), "a day ago");
  assert.equal(ago(3 * D), "3 days ago");
  assert.equal(ago(30 * D), "a month ago");
  assert.equal(ago(90 * D), "3 months ago");
  assert.equal(ago(400 * D), "a year ago");
  assert.equal(timeAgo(new Date(now.getTime() + 5 * M).toISOString(), now), "a few seconds ago");
  assert.equal(timeAgo("not a date", now), "");
});

test("splitFeed: last night stays upcoming until 05:00", () => {
  const lastNight = { event: { id: "n", date: "2026-12-21" }, onDiscover: true, holdsTicket: false };
  const at = (h, m = 0) => new Date(2026, 11, 22, h, m);
  assert.equal(splitFeed([lastNight], at(0, 15)).discover.length, 1);
  assert.equal(splitFeed([lastNight], at(4, 59)).discover.length, 1);
  assert.equal(splitFeed([lastNight], at(5, 0)).discover.length, 0);
  assert.equal(splitFeed([lastNight], at(12)).discover.length, 0);
});
