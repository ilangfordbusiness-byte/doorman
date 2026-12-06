// Rules for URLs that iOS hands the native app (src/hooks/useDeepLinks.js).
// No imports, so the unit tests (tests/unit/deepLinks.test.mjs) load it as is.

// On a cold start the same URL arrives two times at almost the same moment:
// once from getLaunchUrl() and once as an appUrlOpen event. Only that pair is
// a repeat. The same link tapped again later (a promoter link opened, the user
// went Home, then tapped it again) must open again.
export const DEEP_LINK_REPEAT_MS = 3000;

// True when `url` must not be handled again.
//   fromLaunch       the URL came from getLaunchUrl(), which keeps returning
//                    the last URL for the whole life of the app process
//   last             { url, at } of the last handled URL, or null
//   storedLaunchUrl  the last handled URL kept across page reloads
//   now              ms
export function isRepeatDeepLink(url, { fromLaunch = false, last = null, storedLaunchUrl = null, now = Date.now() } = {}) {
  if (!url) return true;
  if (fromLaunch) {
    // A launch URL is handled one time only: a reload (sign-out,
    // /auth/confirm) must not replay a one-time link.
    return url === last?.url || url === storedLaunchUrl;
  }
  return url === last?.url && now - (last?.at ?? 0) < DEEP_LINK_REPEAT_MS;
}

// Reduce a URL to an in-app path (pathname + search + hash) when its origin is
// one of `ours`, otherwise null. `base` resolves relative paths.
export function appPathOf(urlLike, base, ours) {
  if (!urlLike) return null;
  try {
    const url = new URL(String(urlLike), base);
    if (!ours.filter(Boolean).includes(url.origin)) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}
