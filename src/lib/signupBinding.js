// Ties an email sign-up to the browser (or app) that started it.
//
// At sign-up we make a random secret, keep it here, and send only its SHA-256
// hash with the sign-up request. When the confirmation link is opened, the
// page shows the secret to the server together with the email token. Only then
// does the password typed at sign-up stay on the account. A link opened
// anywhere else (another device, or by an owner of the address who never
// signed up) confirms the address but removes that password, and the app asks
// for a new one. The server side is in
// supabase/migrations/20261211120000_signup_email_ownership.sql.
//
// No imports, so the unit tests (tests/unit/signupBinding.test.mjs) load it as
// is. `storage` is localStorage on the web and Preferences in the iOS app; its
// methods may be async.

export const BINDING_KEY = "dm_signup_binding";
// The metadata field the hash travels in (read by handle_new_user()).
export const BINDING_FIELD = "signup_binding";
// Unconfirmed accounts are deleted after 7 days, so an older secret is dead.
export const BINDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// 32 random bytes as hex, or null when the platform has no secure random.
export function newSecret(cryptoObj = globalThis.crypto) {
  if (!cryptoObj?.getRandomValues) return null;
  return hex(cryptoObj.getRandomValues(new Uint8Array(32)));
}

// SHA-256 of the secret as lower-case hex (what Postgres computes with
// encode(sha256(convert_to(secret, 'UTF8')), 'hex')), or null without WebCrypto.
export async function hashSecret(secret, cryptoObj = globalThis.crypto) {
  if (!secret || !cryptoObj?.subtle) return null;
  const digest = await cryptoObj.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return hex(new Uint8Array(digest));
}

export function packBinding(email, secret, now = Date.now()) {
  return JSON.stringify({ email: String(email).trim().toLowerCase(), secret, at: now });
}

// The stored record as { email, secret }, or null when missing, broken or old.
export function parseBinding(raw, now = Date.now()) {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (typeof v?.secret !== "string" || !/^[0-9a-f]{64}$/.test(v.secret)) return null;
    if (typeof v.at !== "number" || now - v.at > BINDING_MAX_AGE_MS || v.at > now + 60_000) return null;
    return { email: typeof v.email === "string" ? v.email : "", secret: v.secret };
  } catch {
    return null;
  }
}

// Makes and stores a new secret for this sign-up and returns its hash, or
// null when that is not possible (the sign-up still works; the confirmation
// then asks for a password). A new sign-up always replaces the old secret:
// the password that stays is the one typed together with the secret we hold.
export async function createBinding(storage, email, { cryptoObj = globalThis.crypto, now = Date.now() } = {}) {
  try {
    const secret = newSecret(cryptoObj);
    const hash = await hashSecret(secret, cryptoObj);
    if (!secret || !hash) return null;
    await storage.setItem(BINDING_KEY, packBinding(email, secret, now));
    return hash;
  } catch {
    return null;
  }
}

export async function loadBinding(storage, now = Date.now()) {
  try {
    return parseBinding(await storage.getItem(BINDING_KEY), now);
  } catch {
    return null;
  }
}

export async function clearBinding(storage) {
  try { await storage.removeItem(BINDING_KEY); } catch { /* storage unavailable */ }
}
