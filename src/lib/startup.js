import { queryClientInstance } from "@/lib/query-client";
import { notificationsQuery } from "@/hooks/useNotifications";
import { homeDashboardQuery } from "@/hooks/useHomeDashboard";
import { discoverFeedQuery } from "@/hooks/useDiscoverFeed";
import { friendSuggestionsQuery } from "@/hooks/useFriendSuggestions";

// Opening the app used to run three steps one after another: load the
// signed-in profile, then download the page's code, then ask for the page's
// data. Only the first needs the profile. As soon as a saved session is found
// (before the profile has loaded) this starts the other two for the page being
// opened, so all three run at once.
//
// Page code: import() is cached by module, so App.jsx's lazy() for the same
// page gets the module this already started. Data: the same query objects the
// pages use, so the page finds it in the cache instead of asking again.

const PAGES = [
  { path: /^\/$/, code: () => import("@/pages/Home"), data: [homeDashboardQuery] },
  { path: /^\/guest\/?$/, code: () => import("@/pages/GuestHub"), data: [discoverFeedQuery], infinite: [friendSuggestionsQuery()] },
  { path: /^\/friends\/?$/, code: () => import("@/pages/Friends"), data: [discoverFeedQuery], infinite: [friendSuggestionsQuery()] },
  { path: /^\/profile\/?$/, code: () => import("@/pages/Profile"), data: [] },
  { path: /^\/event\/[^/]+\/?$/, code: () => import("@/pages/EventDetails"), data: [] },
];

const ignore = () => {};

// Called once, when the app opens with a saved session. Every step is a head
// start only: a failure here is ignored, and the page loads as it always did.
export function startPageWork(pathname = window.location.pathname) {
  try {
    const page = PAGES.find((p) => p.path.test(pathname));
    page?.code().catch(ignore);
    // The bottom nav shows the notification badges on every page.
    queryClientInstance.prefetchQuery(notificationsQuery).catch(ignore);
    for (const q of page?.data ?? []) queryClientInstance.prefetchQuery(q).catch(ignore);
    for (const q of page?.infinite ?? []) queryClientInstance.prefetchInfiniteQuery(q).catch(ignore);
  } catch { /* a head start only */ }
}

// The bottom-nav tabs and the event page are where people go next. Fetch
// their code once the first page has settled, so a tap doesn't wait on it.
// Not with data saver on: it's a nice-to-have.
export function warmMainPages() {
  // navigator.connection is Chrome-only and not in the DOM types.
  const connection = /** @type {any} */ (globalThis.navigator)?.connection;
  if (connection?.saveData) return;
  for (const page of PAGES) page.code().catch(ignore);
}
