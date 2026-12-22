// Words and grouping for the Discover and Activity pages. No imports, so the
// unit tests run it as is (tests/unit/social.test.mjs).

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// An event's wall date ("2026-12-19") as a local noon, so no zone shift moves it.
function wallDate(date) {
  const d = new Date(`${String(date).slice(0, 10)}T12:00:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Whole days from the viewer's today to an event date: 0 tonight, 1 tomorrow,
// negative for the past.
export function daysFromToday(date, now = new Date()) {
  const d = wallDate(date);
  if (!d) return null;
  const today = new Date(now); today.setHours(12, 0, 0, 0);
  return Math.round((d.getTime() - today.getTime()) / 864e5);
}

// "Tonight", "Tomorrow", "Sat 19 Dec".
export function dayLabel(date, now = new Date()) {
  const n = daysFromToday(date, now);
  if (n === 0) return "Tonight";
  if (n === 1) return "Tomorrow";
  const d = wallDate(date);
  return d ? `${DOW[d.getDay()]} ${d.getDate()} ${MON[d.getMonth()]}` : "";
}

// "Sat 19 Dec", always the date (for the small caps line on an event row).
export function shortDate(date) {
  const d = wallDate(date);
  return d ? `${DOW[d.getDay()]} ${d.getDate()} ${MON[d.getMonth()]}` : "";
}

// "5 minutes ago", "an hour ago", "3 days ago": moment's fromNow wording
// and thresholds, without loading moment (61 KB) on Discover and Activity.
export function timeAgo(ts, now = new Date()) {
  const then = new Date(ts).getTime();
  if (!Number.isFinite(then)) return "";
  const sec = Math.max(0, (now.getTime() - then) / 1000);
  const min = sec / 60, hr = min / 60, day = hr / 24;
  const n = (v) => Math.round(v);
  if (sec < 45) return "a few seconds ago";
  if (sec < 90) return "a minute ago";
  if (min < 45) return `${n(min)} minutes ago`;
  if (min < 90) return "an hour ago";
  if (hr < 22) return `${n(hr)} hours ago`;
  if (hr < 36) return "a day ago";
  if (day < 26) return `${n(day)} days ago`;
  if (day < 45) return "a month ago";
  if (day < 320) return `${n(day / 30.4)} months ago`;
  if (day < 548) return "a year ago";
  return `${n(day / 365)} years ago`;
}

export function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "";
}

function firsts(people) {
  return (people || []).map((p) => firstName(p?.name ?? p?.full_name ?? p)).filter(Boolean);
}

// The line under a poster: "Ella is going", "Ella and Theo are going",
// "Ella + 3 friends going".
export function friendsLine(friends) {
  const names = firsts(friends);
  if (!names.length) return "";
  if (names.length === 1) return `${names[0]} is going`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are going`;
  return `${names[0]} + ${names.length - 1} friends going`;
}

// The longer line on a featured night: "Ella, Theo and 2 more are going".
export function goingSentence(friends) {
  const names = firsts(friends);
  if (!names.length) return "";
  if (names.length === 1) return `${names[0]} is going`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are going`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more are going`;
}

// "3 you may know" / "1 you may know is going".
export function mayKnowLine(count, { verb = false } = {}) {
  if (!count) return "";
  return verb ? `${count} you may know ${count === 1 ? "is" : "are"} going` : `${count} you may know`;
}

// Why someone is in People you may know (get_friend_suggestions):
// "Friends with Ella and Theo", "Friends with Ella + 2 more", "Going to X too",
// "Also at X", "Also in Bristol". Null when there is no reason to give.
export function reasonText(s) {
  if (!s) return null;
  if (s.reason === "mutual") {
    const via = firsts(s.via);
    const n = Number(s.mutual) || via.length;
    if (!via.length) return `${n} mutual friend${n === 1 ? "" : "s"}`;
    if (n <= 1) return `Friends with ${via[0]}`;
    if (n === 2 && via.length >= 2) return `Friends with ${via[0]} and ${via[1]}`;
    return `Friends with ${via[0]} + ${n - 1} more`;
  }
  if (s.reason === "going" && s.event?.title) return `Going to ${s.event.title} too`;
  if (s.reason === "night" && s.event?.title) return `Also at ${s.event.title}`;
  if (s.reason === "city" && s.city) return `Also in ${titleCase(s.city)}`;
  return null;
}

function titleCase(text) {
  return String(text).trim().replace(/\S+/g, (w) => (w === w.toLowerCase() ? w[0].toUpperCase() + w.slice(1) : w));
}

// The Discover feed split for the pages. `events` is get_discover_feed's list
// (soonest first). next: the soonest night I hold a ticket for. listed: what's
// on Discover, without the next night (it has its own card). nights: upcoming
// nights with friends or people I may know going, most friends first, then
// soonest.
// A night stays upcoming until 05:00 the morning after its date (the rule of
// get_discover_feed), so a 23:00 start is still listed after midnight.
export const NIGHT_ENDS_HOUR = 5;
export function splitFeed(events = [], now = new Date()) {
  const cutoff = new Date(new Date(now).getTime() - NIGHT_ENDS_HOUR * 36e5);
  const upcoming = events.filter((it) => (daysFromToday(it?.event?.date, cutoff) ?? -1) >= 0);
  const next = upcoming.find((it) => it.holdsTicket) || null;
  const discover = upcoming.filter((it) => it.onDiscover);
  const listed = discover.filter((it) => it !== next);
  const nights = upcoming
    .filter((it) => (it.friends?.length || 0) + (it.mayKnow?.length || 0) > 0)
    .map((it, i) => ({ it, i }))
    .sort((a, b) => (b.it.friends?.length || 0) - (a.it.friends?.length || 0) || a.i - b.i)
    .map(({ it }) => it);
  return { upcoming, next, discover, listed, nights };
}

// For each friend's email, the soonest upcoming night they're going to.
export function friendNextNights(events = []) {
  const out = new Map();
  for (const it of events) {
    for (const f of it.friends || []) {
      const key = String(f.email || "").toLowerCase();
      if (key && !out.has(key)) out.set(key, it.event);
    }
  }
  return out;
}

// The tag on a night in the Invites tab, from the guest-list status.
export const ENTRY_TAG = {
  approved: "Your ticket",
  invited: "Invited",
  checked_in: "Checked in",
  requested: "Requested",
  waitlist: "Waitlist",
  denied: "Not approved",
  revoked: "Removed",
};
