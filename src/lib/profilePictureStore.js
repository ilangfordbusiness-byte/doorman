import { api } from "@/api/data";

// Module-level cache of live profile details keyed by lowercased email: the
// profile picture and the initials look (profiles.avatar_look). Shared across
// all avatars so each user's details are fetched at most once per session and
// stay current (read straight from the profile via getProfiles), instead of
// relying on denormalized snapshots that go stale when the person later sets
// or changes their photo or look.
const cache = new Map(); // email -> { picture, look } ("" when fetched-but-empty)
const subscribers = new Set();
const queue = new Set();
let scheduled = false;

const EMPTY = { picture: "", look: "" };

function notify() {
  subscribers.forEach((cb) => cb());
}

function scheduleFlush() {
  if (scheduled) return;
  scheduled = true;
  Promise.resolve().then(() => {
    scheduled = false;
    flush();
  });
}

async function flush() {
  const emails = Array.from(queue).filter((e) => !cache.has(e));
  queue.clear();
  if (!emails.length) return;
  // Mark pending so we don't refetch the same email before the first
  // response arrives.
  emails.forEach((e) => { if (!cache.has(e)) cache.set(e, EMPTY); });
  try {
    const res = await api.functions.invoke("getProfiles", { emails });
    const profiles = res.data?.profiles || {};
    for (const [email, p] of Object.entries(profiles)) {
      cache.set(email, { picture: p.picture || "", look: p.avatar_look || "" });
    }
    notify();
  } catch (e) {
    // Leave entries empty so we don't retry forever on hard failures.
    notify();
  }
}

export function requestPictures(emails) {
  for (const raw of emails || []) {
    if (!raw) continue;
    const e = String(raw).toLowerCase();
    if (!cache.has(e)) queue.add(e);
  }
  scheduleFlush();
}

export function getPicture(email) {
  if (!email) return "";
  return cache.get(String(email).toLowerCase())?.picture || "";
}

// The person's chosen initials look, "" when they have not picked one (or it
// has not loaded yet).
export function getLook(email) {
  if (!email) return "";
  return cache.get(String(email).toLowerCase())?.look || "";
}

// After the signed-in person saves a new look, show it everywhere at once.
export function setLook(email, look) {
  if (!email) return;
  const e = String(email).toLowerCase();
  cache.set(e, { ...(cache.get(e) || EMPTY), look: look || "" });
  notify();
}

export function subscribe(cb) {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}
