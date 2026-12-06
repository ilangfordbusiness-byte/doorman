// Short links: /e/<event slug> and /e/<event slug>/<promoter link name>.
//
// This file is the one place that decides which link form the app shows,
// copies or shares, and how a short link turns back into the long one. It has
// no imports, so the unit tests (tests/unit/shortLinks.test.mjs) load it as is.
// The same format rules are enforced by the database (check constraints in
// supabase/migrations/20261206120000_short_links.sql); this is only the
// friendly message before the save.

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const EVENT_SLUG_MIN = 3;
export const EVENT_SLUG_MAX = 40;
export const LINK_NAME_MIN = 2;
export const LINK_NAME_MAX = 30;

export const EVENT_SLUG_HINT = "Use 3-40 lowercase letters, numbers or hyphens";
export const LINK_NAME_HINT = "Use 2-30 lowercase letters, numbers or hyphens";
export const NAME_TAKEN = "That name is taken";

// What the host typed -> what is stored: trimmed, lower case.
export function cleanName(raw) {
  return String(raw ?? "").trim().toLowerCase();
}

function formatError(raw, min, max, hint) {
  const v = cleanName(raw);
  if (!v) return ""; // empty means "no short link"
  return v.length >= min && v.length <= max && NAME_RE.test(v) ? "" : hint;
}

// "" when the value is empty or valid, otherwise the message to show.
export function eventSlugError(raw) {
  return formatError(raw, EVENT_SLUG_MIN, EVENT_SLUG_MAX, EVENT_SLUG_HINT);
}

export function linkNameError(raw) {
  return formatError(raw, LINK_NAME_MIN, LINK_NAME_MAX, LINK_NAME_HINT);
}

// A save refused by one of the unique indexes (the message names the index).
export function isNameTakenError(err) {
  return /events_slug_key|promoters_event_link_name_key/.test(String(err?.message || err || ""));
}

// A save refused by one of the format check constraints.
export function isNameFormatError(err) {
  return /events_slug_format|promoters_link_name_format/.test(String(err?.message || err || ""));
}

const trimDomain = (domain) => String(domain || "").replace(/\/+$/, "");

// The link to copy or share for an event: short when it has a slug, otherwise
// the long /event/<id> link, exactly as before.
export function eventShareUrl(domain, event) {
  const d = trimDomain(domain);
  const slug = cleanName(event?.slug);
  return slug && !eventSlugError(slug) ? `${d}/e/${slug}` : `${d}/event/${event?.id}`;
}

// True when the event has a short link name, so short links (/e/<slug> and
// /e/<slug>/<promoter link name>) are in use. Without one every link is the
// long form, whatever link names the promoters have.
export function hasEventSlug(event) {
  const slug = cleanName(event?.slug);
  return !!slug && !eventSlugError(slug);
}

// The "Short link" field on the event edit page. A link that ends in this hash
// opens the edit page with the field scrolled into view and focused.
export const EVENT_SLUG_FIELD_ID = "event-slug";
export const EVENT_SLUG_FIELD_HASH = "#short-link";

export function eventSlugEditPath(eventId) {
  return `/event/${eventId}/edit${EVENT_SLUG_FIELD_HASH}`;
}

export function wantsEventSlugField(hash) {
  return String(hash || "") === EVENT_SLUG_FIELD_HASH;
}

// True when a link built by eventShareUrl / promoterShareUrl is the short form.
export function isShortUrl(url) {
  try {
    return /^\/e\//.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// How a link is shown on a card. A short link drops the scheme so that the
// whole of it fits on a phone; a long link is shown as it always was. What is
// copied is always the full URL.
export function displayUrl(url) {
  return isShortUrl(url) ? String(url).replace(/^https?:\/\//, "") : url;
}

// A promoter's tracking link: short only when the event has a slug AND the
// promoter has a link name; otherwise the long ?ref= link, exactly as before.
// `event` may be missing (not loaded yet): the promoter row carries event_id.
export function promoterShareUrl(domain, event, promoter) {
  const d = trimDomain(domain);
  const slug = cleanName(event?.slug);
  const name = cleanName(promoter?.link_name);
  if (slug && name && !eventSlugError(slug) && !linkNameError(name)) {
    return `${d}/e/${slug}/${name}`;
  }
  return `${d}/event/${promoter?.event_id || event?.id}?ref=${promoter?.tracking_code}`;
}

// Where a resolved short link goes: the long event path, with the promoter's
// tracking code as ?ref= (when the link named an active promoter) and every
// other query parameter of the short link kept (utm_*, fbclid, v, ...).
// A ?ref= typed on the short link itself is kept only when the link named no
// promoter, so /e/<slug>?ref=<code> behaves like /event/<id>?ref=<code>.
export function shortLinkTarget(eventId, trackingCode, search = "") {
  const params = new URLSearchParams(search || "");
  if (trackingCode) {
    params.delete("ref");
  }
  const out = new URLSearchParams();
  const ref = trackingCode || params.get("ref");
  if (ref) out.set("ref", ref);
  params.forEach((v, k) => {
    if (k !== "ref") out.append(k, v);
  });
  const q = out.toString();
  return `/event/${eventId}${q ? `?${q}` : ""}`;
}
