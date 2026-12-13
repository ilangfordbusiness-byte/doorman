// Door scanner link: https://<site>/scan#<token>. The token is the permission
// to scan one event's tickets, so it is in the URL fragment (a fragment is
// never sent to a server, and so never in a server log or a Referer header).
//
// This module is the first import of main.jsx and imports nothing itself. On
// load it moves the token from the address bar to localStorage, before
// analytics, auth or the router can read the URL. A reload, or the tab coming
// back after the phone slept, then still has the token.

const KEY = "doorman.doorLink";
// Same shape the server makes and checks (_shared/doorLink.ts): 32 random
// bytes as base64url.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

// Copy for a browser that blocks storage: the link then works until a reload.
let memoryToken = null;

function store(token) {
  memoryToken = token;
  try {
    if (token) window.localStorage.setItem(KEY, token);
    else window.localStorage.removeItem(KEY);
  } catch { /* storage blocked */ }
}

// The token in a URL fragment ("#<token>"), or null. Text that a chat app or a
// sentence put after the link is ignored when it cannot be part of a token:
// "#<token>." and "#<token>?utm_source=x" give the token. A fragment that is
// too short, or too long with token characters, gives null: the server would
// refuse it, and the page says that the link is incomplete.
export function tokenFromFragment(hash) {
  const m = /^#?([A-Za-z0-9_-]{43})(?:[^A-Za-z0-9_-].*)?$/s.exec(typeof hash === "string" ? hash : "");
  return m ? m[1] : null;
}

// True when the URL had a fragment to take.
export function captureDoorLinkFromUrl() {
  if (typeof window === "undefined") return false;
  const { pathname, search, hash } = window.location;
  if (!/^\/scan\/?$/.test(pathname) || !hash || hash === "#") return false;
  // A new link replaces the old one. A fragment that is not a token clears it:
  // a link that lost characters when it was copied must say so, and not open
  // the scanner of an earlier link without a word.
  store(tokenFromFragment(hash));
  try {
    window.history.replaceState(window.history.state, "", pathname + search);
  } catch { /* the token is stored; the address bar keeps it until a reload */ }
  return true;
}

export function getDoorLinkToken() {
  if (memoryToken) return memoryToken;
  try {
    const token = window.localStorage.getItem(KEY);
    return token && TOKEN_RE.test(token) ? token : null;
  } catch {
    return null;
  }
}

captureDoorLinkFromUrl();

// Another link opened in a tab that already shows /scan changes only the
// fragment, and the page does not load again by itself. Take the new token the
// same way, then load the page again so the scanner starts with it.
if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    if (captureDoorLinkFromUrl()) window.location.reload();
  });
}
