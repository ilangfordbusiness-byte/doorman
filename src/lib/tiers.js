import { longDateTime } from "@/lib/eventDates";

// Ticket-tier availability as the buyer sees it. A tier's seats are either
// sold, held by a checkout that is still in progress (`reserved`), or free;
// only the free ones can be bought right now.
export function tierRemaining(tier) {
  const quantity = Number(tier?.quantity || 0);
  const sold = Number(tier?.sold || 0);
  const reserved = Number(tier?.reserved || 0);
  return Math.max(0, quantity - sold - reserved);
}

// Sold out or ended. A tier that is not on sale yet (waiting for another tier,
// or scheduled) is not sold out: see tierScheduled.
export function tierSoldOut(tier) {
  if (tierWaiting(tier)) return false;
  return tier?.sales_status !== "open" || tierRemaining(tier) <= 0 || tierSalesEnded(tier);
}

// Release rules: the tier goes on sale when another tier sells out (or at
// its fallback time). Until then it is "Up next" and cannot be bought.
export function tierWaiting(tier) {
  return tier?.sales_status === "waiting";
}

// The host set a time the tier stops selling, and it has passed.
export function tierSalesEnded(tier) {
  const at = tier?.sales_end_at;
  if (!at) return false;
  const ts = new Date(at).getTime();
  return Number.isFinite(ts) && ts <= Date.now();
}

// The line under a tier that is not on sale yet: "Opens when First Release
// sells out", with the fallback time when there is one, or "On sale Friday
// 3 October, 6pm". `tiers` are the event's tiers the viewer can see.
export function tierUpcomingText(tier, tiers = []) {
  if (tierWaiting(tier)) {
    const after = tiers.find((t) => t.id === tier.opens_after_tier_id);
    const when = after ? `Opens when ${after.name} sells out` : "Up next";
    return tier.release_at ? `${when}, or ${longDateTime(tier.release_at)}` : when;
  }
  if (tier?.release_at) return `On sale ${longDateTime(tier.release_at)}`;
  return "";
}

// Not on sale yet: waiting for another tier (release rules), or the host set
// `release_at` and it has not arrived yet.
// The tier is shown ("On sale from ...") but cannot be bought; the database
// (reserve_tier_seats) and createTicketCheckout enforce the same rule.
export function tierScheduled(tier) {
  if (tierWaiting(tier)) return true;
  const at = tier?.release_at;
  if (!at) return false;
  const ts = new Date(at).getTime();
  return Number.isFinite(ts) && ts > Date.now();
}

// Earliest upcoming release across a list of tiers, or null when none is scheduled.
export function nextTierRelease(tiers) {
  let best = null;
  for (const t of tiers || []) {
    if (!tierScheduled(t) || !t.release_at) continue;
    const ts = new Date(t.release_at).getTime();
    if (!Number.isFinite(ts)) continue;
    if (best === null || ts < best) best = ts;
  }
  return best === null ? null : new Date(best);
}

// "Friday 3 October, 6pm" in the viewer's own zone (weekday in full).
export function formatReleaseAt(at) {
  return longDateTime(at);
}

// <input type="datetime-local"> value ("YYYY-MM-DDTHH:MM", browser-local time)
// for an ISO timestamp, or "" when unset.
export function releaseAtToLocalInput(at) {
  if (!at) return "";
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// datetime-local value -> ISO timestamp (interpreted in the browser's zone),
// or null when empty/invalid.
export function localInputToReleaseAt(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}
