// Unit tests for the sign-up binding (src/lib/signupBinding.js): the secret a
// browser keeps between sign-up and the confirmation link, and the hash it
// sends to the server.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  BINDING_KEY, BINDING_MAX_AGE_MS, newSecret, hashSecret, packBinding, parseBinding,
  createBinding, loadBinding, clearBinding,
} from "../../src/lib/signupBinding.js";

function memoryStorage() {
  const m = new Map();
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

// Preferences in the iOS app is async; the helpers must not care.
function asyncStorage() {
  const s = memoryStorage();
  return {
    m: s.m,
    getItem: async (k) => s.getItem(k),
    setItem: async (k, v) => s.setItem(k, v),
    removeItem: async (k) => s.removeItem(k),
  };
}

test("a secret is 32 random bytes as hex and differs each time", () => {
  const a = newSecret();
  const b = newSecret();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

test("no secure random means no secret, not a weak one", () => {
  assert.equal(newSecret({}), null);
  assert.equal(newSecret(null), null);
});

test("the hash is SHA-256 of the secret text as lower-case hex", async () => {
  const secret = "ab".repeat(32);
  const expected = createHash("sha256").update(secret, "utf8").digest("hex");
  assert.equal(await hashSecret(secret), expected);
});

test("no WebCrypto means no hash", async () => {
  assert.equal(await hashSecret("ab".repeat(32), {}), null);
  assert.equal(await hashSecret("", globalThis.crypto), null);
});

test("createBinding stores the secret and returns only its hash", async () => {
  const s = memoryStorage();
  const hash = await createBinding(s, "  Ann@Example.com ", { now: 1000 });
  const stored = JSON.parse(s.m.get(BINDING_KEY));
  assert.equal(stored.email, "ann@example.com");
  assert.equal(stored.at, 1000);
  assert.equal(hash, await hashSecret(stored.secret));
  assert.notEqual(hash, stored.secret);
});

test("a new sign-up replaces the secret of the one before", async () => {
  const s = memoryStorage();
  const h1 = await createBinding(s, "ann@example.com");
  const h2 = await createBinding(s, "ann@example.com");
  assert.notEqual(h1, h2);
  assert.equal(await hashSecret((await loadBinding(s)).secret), h2);
});

test("works with async storage (the iOS app)", async () => {
  const s = asyncStorage();
  const hash = await createBinding(s, "ann@example.com");
  const b = await loadBinding(s);
  assert.equal(b.email, "ann@example.com");
  assert.equal(await hashSecret(b.secret), hash);
  await clearBinding(s);
  assert.equal(await loadBinding(s), null);
});

test("storage that throws gives no binding and no error", async () => {
  const broken = {
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("denied"); },
    removeItem() { throw new Error("denied"); },
  };
  assert.equal(await createBinding(broken, "ann@example.com"), null);
  assert.equal(await loadBinding(broken), null);
  await clearBinding(broken);
});

test("a stored record that is missing, broken, old or from the future is ignored", () => {
  const secret = "cd".repeat(32);
  const now = 10 * BINDING_MAX_AGE_MS;
  assert.deepEqual(parseBinding(packBinding("a@b.c", secret, now - 5), now), { email: "a@b.c", secret });
  assert.equal(parseBinding(null, now), null);
  assert.equal(parseBinding("not json", now), null);
  assert.equal(parseBinding(JSON.stringify({ email: "a@b.c", secret: "short", at: now }), now), null);
  assert.equal(parseBinding(JSON.stringify({ email: "a@b.c", secret }), now), null);
  assert.equal(parseBinding(packBinding("a@b.c", secret, now - BINDING_MAX_AGE_MS - 1), now), null);
  assert.equal(parseBinding(packBinding("a@b.c", secret, now + 3_600_000), now), null);
});
