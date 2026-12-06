// The APNs token this device registered under the current user. Kept in
// localStorage (not sessionStorage) so a logout right after a cold start can
// still find it before the OS has re-issued one; every launch re-registers
// anyway, which also refreshes push_devices.last_seen_at.
const KEY = "dm_push_token";
let memo = null;

export function getStoredPushToken() {
  if (memo) return memo;
  try { memo = localStorage.getItem(KEY); } catch { /* storage unavailable */ }
  return memo;
}

export function setStoredPushToken(token) {
  memo = token || null;
  try {
    if (token) localStorage.setItem(KEY, token);
    else localStorage.removeItem(KEY);
  } catch { /* storage unavailable */ }
}

export function clearStoredPushToken() {
  setStoredPushToken(null);
  // The row is gone (sign-out), so the last "registered" status is no longer true.
  setPushStatus(null);
}

// The last step of push registration on this phone ({ state, detail, token,
// at, appVersion }, see src/lib/pushRegistrar.js). Only for the status line on
// the Profile page: it shows why a phone has no push_devices row.
const STATUS_KEY = "dm_push_status";

export function setPushStatus(status) {
  try {
    if (status) localStorage.setItem(STATUS_KEY, JSON.stringify(status));
    else localStorage.removeItem(STATUS_KEY);
  } catch { /* storage unavailable */ }
}

export function getPushStatus() {
  try {
    const raw = localStorage.getItem(STATUS_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
