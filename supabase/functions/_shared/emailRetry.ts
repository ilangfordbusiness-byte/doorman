// Pure rules for email sends: who gets a bulk email, and when a failed Resend
// request is tried again. No imports, so the unit tests can load this file
// under Node (tests/unit/emailRetry.test.mjs).

// Resend allows 10 requests a second for the whole team (every function
// shares it). A 429, a 5xx or a dropped connection is tried again; the caller
// sends the same Idempotency-Key on each try, so a request that Resend did
// accept is not sent a second time.
export const MAX_SEND_ATTEMPTS = 6;

// Wait before the next try (`attempt` 0 is the first failure): the Retry-After
// header when Resend gives one, else 1s, 2s, 4s, 8s, 16s. Never above capMs.
export function retryDelayMs(attempt: number, retryAfter?: string | null, capMs = 20_000): number {
  const seconds = Number(retryAfter);
  if (retryAfter != null && String(retryAfter).trim() !== '' && Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.ceil(seconds * 1000), capMs);
  }
  return Math.min(1000 * 2 ** Math.max(0, attempt), capMs);
}

// 429: over the rate limit, nothing was sent. 5xx: Resend failed; the
// idempotency key makes a second try safe. 409 concurrent_idempotent_requests:
// our earlier try is still in progress. Any other 4xx (bad payload, bad key)
// fails the same way each time, so it is not tried again.
export function isRetryableStatus(status: number, errorName?: string | null): boolean {
  if (status === 429 || status >= 500) return true;
  return status === 409 && errorName === 'concurrent_idempotent_requests';
}

// One row per address (trimmed, lower case; the first one wins); rows with no
// usable address are dropped. Keeps the input order.
export function uniqueRecipients<T extends { email?: unknown }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const email = typeof row.email === 'string' ? row.email.trim().toLowerCase() : '';
    if (!email.includes('@') || seen.has(email)) continue;
    seen.add(email);
    out.push(row);
  }
  return out;
}
