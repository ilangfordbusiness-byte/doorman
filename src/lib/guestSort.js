// How the guestlist page orders and narrows its list. No imports: unit tested
// as is (tests/unit/guestSort.test.mjs).
//
// A bought ticket is a guestlist entry made at the moment of purchase, so its
// created_at is the purchase time.

const added = (g) => Date.parse(g.created_at || g.created_date || "") || 0;
const nameOf = (g) => g.guest_name || g.guest_email || "";
const byName = (a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: "base", numeric: true });

export const GUESTLIST_GROUP = "Guestlist";
export const tierOf = (g) => (g.order_id ? g.tier_name || "Ticket" : null);
export const groupOf = (g) => tierOf(g) || GUESTLIST_GROUP;

export const SORT_LABELS = {
  name: "Name, A to Z",
  purchase: "Latest purchase",
  newest: "Newest first",
  oldest: "Oldest first",
  tier: "Ticket type",
  checkin: "Latest check-in",
};

// Ticket types in the order they first sold, so "First release" comes before
// "Final release". The page does not load the tiers' own order.
export function tierOrder(guests) {
  const first = new Map();
  for (const g of guests) {
    const t = tierOf(g);
    if (t && !(first.get(t) <= added(g))) first.set(t, added(g));
  }
  return [...first.keys()].sort((a, b) => first.get(a) - first.get(b) || a.localeCompare(b, undefined, { numeric: true }));
}

// The lists that can hold ticket buyers. Requests, the free guestlist and the
// waitlist have no tickets to sort or filter by.
const WITH_TICKETS = ["all", "notin", "in", "tickets"];
export const hasTickets = (view) => WITH_TICKETS.includes(view);

// The sorts that make sense for a list, in the order the sheet shows them.
export function sortOptions(view, { tickets = false, checkedIn = false } = {}) {
  const t = tickets && hasTickets(view);
  return [
    "name",
    ...(t ? ["purchase"] : []),
    "newest", "oldest",
    ...(t ? ["tier"] : []),
    ...(checkedIn && ["all", "in", "tickets"].includes(view) ? ["checkin"] : []),
  ];
}

export function defaultSort(view) {
  return view === "in" ? "checkin" : view === "requests" ? "newest" : "name";
}

// The host's choice when this list offers it, else the list's own default.
export function activeSort(view, chosen, options) {
  return options.includes(chosen) ? chosen : defaultSort(view);
}

const COMPARE = {
  name: byName,
  // Buyers first, newest purchase on top; then people added for free.
  purchase: (a, b) => (b.order_id ? 1 : 0) - (a.order_id ? 1 : 0) || added(b) - added(a) || byName(a, b),
  newest: (a, b) => added(b) - added(a) || byName(a, b),
  oldest: (a, b) => added(a) - added(b) || byName(a, b),
  checkin: (a, b) => (Date.parse(b.checked_in_at || "") || 0) - (Date.parse(a.checked_in_at || "") || 0) || byName(a, b),
};

// `tiers` is the order of the ticket types (tierOrder of the whole event); the
// free guestlist comes last.
export function sortGuests(list, sort, tiers = tierOrder(list)) {
  if (sort === "tier") {
    const at = (g) => { const i = tiers.indexOf(tierOf(g)); return i < 0 ? tiers.length : i; };
    return [...list].sort((a, b) => at(a) - at(b) || byName(a, b));
  }
  return [...list].sort(COMPARE[sort] || byName);
}
