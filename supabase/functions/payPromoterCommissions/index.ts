// Weekly promoter commission payouts. Triggered by pg_cron every Monday;
// guarded by AUTOMATION_SECRET. verify_jwt=false — the secret header is the
// authentication.
//
// Pays each promoter their accrued commissions from events that have ENDED
// (guest refunds close at event start, so these amounts are final), batched
// into one Stripe transfer per person and currency, with a £10 minimum —
// smaller balances roll over. The platform absorbs the transfer fees.
// Promoters without a payout-ready Stripe account simply keep accruing.
import { chunk, hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import { eventEnded } from '../_shared/eventTime.ts';

// Smallest commission total worth a transfer, in the row's currency:
// £10 / €10 / $10, and 50 AED (about the same value).
const THRESHOLD_MINOR: Record<string, number> = { aed: 5000 };
const THRESHOLD_FALLBACK_MINOR = 1000;

// Longest wait for Stripe on one call.
const STRIPE_TIMEOUT_MS = 20_000;
// A pending payout younger than this may still be in flight in another run.
const SETTLE_AFTER_MS = 10 * 60 * 1000;

// Pending promoter payouts from earlier runs: ask Stripe whether the transfer
// exists (each one is tagged with transfer_group = payout id). Found: the
// payout is paid. Not found: it never happened, and its commission is given
// back to be paid again. No answer: left for the next run.
// deno-lint-ignore no-explicit-any
async function reconcilePending(svc: any, stripeKey: string) {
  const out = { paid: 0, released: 0, left: 0 };
  const before = new Date(Date.now() - SETTLE_AFTER_MS).toISOString();
  const { data: pending, error } = await svc.from('payouts')
    .select('id, promoter_shares')
    .eq('role', 'promoter').eq('status', 'pending').lt('created_at', before)
    .limit(200);
  if (error) throw new Error(`pending payouts read failed: ${error.message}`);
  for (const p of pending ?? []) {
    // Payouts made before reservations existed hold no shares: giving them
    // back would give nothing back, so they are left for a person to check.
    if (!p.promoter_shares) { out.left++; continue; }
    try {
      const res = await fetch(`https://api.stripe.com/v1/transfers?transfer_group=${encodeURIComponent(p.id)}&limit=1`, {
        headers: { Authorization: `Bearer ${stripeKey}` },
        signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
      });
      if (!res.ok) { out.left++; continue; }
      const list = await res.json();
      const found = Array.isArray(list?.data) ? list.data[0] : null;
      if (found?.id) {
        await svc.rpc('complete_promoter_payout', { p_payout: p.id, p_transfer: found.id });
        out.paid++;
      } else {
        await svc.rpc('release_promoter_payout', { p_payout: p.id });
        out.released++;
      }
    } catch (e) {
      console.log(`payPromoterCommissions: could not check payout ${p.id}:`, e instanceof Error ? e.message : String(e));
      out.left++;
    }
  }
  return out;
}

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const svc = serviceClient();
    const stripeKey = Deno.env.get('STRIPE_TEST_SECRET_KEY') || Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeKey) return json({ error: 'Stripe is not configured' }, 500);

    // First settle payouts an earlier run left unfinished (it died, or Stripe
    // did not answer in time). Their commission is counted as paid already,
    // so they must be settled before working out what is due.
    const reconciled = await reconcilePending(svc, stripeKey);

    // Read in pages: commission_owed_minor is never reset, so this list grows
    // with every promoter who ever earned, and one request stops at 1000 rows.
    // deno-lint-ignore no-explicit-any
    const rows = await selectAll<any>((from, to) => svc.from('promoters')
      .select('id, user_id, email, commission_owed_minor, commission_paid_minor,' +
        ' events!inner(id, date, start_time, end_time, timezone, currency)')
      .gt('commission_owed_minor', 0)
      .order('id').range(from, to));
    const now = new Date();
    // deno-lint-ignore no-explicit-any
    const due = rows.filter((r: any) =>
      Number(r.commission_owed_minor) > Number(r.commission_paid_minor) &&
      eventEnded(r.events, now)
    );
    if (!due.length) return json({ ok: true, paid: 0, skipped: 'nothing due', reconciled });

    // Resolve each promoter row to a profile (linked user first, email second).
    const emails = [...new Set(due.map((r) => r.email).filter(Boolean))];
    const ids = [...new Set(due.map((r) => r.user_id).filter(Boolean))];
    // The ids and emails go in the URL, so look profiles up 100 at a time.
    type Payee = { id: string; email: string; stripe_account_id: string | null; stripe_onboarding_status: string };
    const profiles: Payee[] = [];
    const lookups = [
      ...chunk(ids, 100).map((part) => `id.in.(${part.join(',')})`),
      ...chunk(emails, 100).map((part) => `email.in.(${part.map((e) => `"${e}"`).join(',')})`),
    ];
    for (const filter of lookups) {
      const { data, error } = await svc.from('profiles')
        .select('id, email, stripe_account_id, stripe_onboarding_status')
        .or(filter);
      if (error) throw new Error(`profile lookup failed: ${error.message}`);
      profiles.push(...(data ?? []) as Payee[]);
    }
    const byId = new Map(profiles.map((p) => [p.id, p]));
    const byEmail = new Map(profiles.map((p) => [String(p.email).toLowerCase(), p]));

    // Group unpaid amounts by (profile, currency).
    type Group = { profile: { id: string; stripe_account_id: string | null; stripe_onboarding_status: string };
      currency: string; amount: number; rows: { id: string; share: number }[] };
    const groups = new Map<string, Group>();
    let skippedNoStripe = 0;
    for (const r of due) {
      const profile = (r.user_id && byId.get(r.user_id)) ||
        (r.email && byEmail.get(String(r.email).toLowerCase())) || null;
      if (!profile || !profile.stripe_account_id || profile.stripe_onboarding_status !== 'active') {
        skippedNoStripe++;
        continue;
      }
      const currency = String(r.events?.currency || 'gbp').toLowerCase();
      const share = Number(r.commission_owed_minor) - Number(r.commission_paid_minor);
      const key = `${profile.id}:${currency}`;
      const g: Group = groups.get(key) ?? { profile, currency, amount: 0, rows: [] };
      g.amount += share;
      g.rows.push({ id: r.id, share });
      groups.set(key, g);
    }

    let paid = 0, failed = 0, unsure = 0, belowThreshold = 0;
    for (const g of groups.values()) {
      if (g.amount < (THRESHOLD_MINOR[String(g.currency || 'gbp').toLowerCase()] ?? THRESHOLD_FALLBACK_MINOR)) { belowThreshold++; continue; }

      // Reserve first: the payout row and the commission counted as paid, in
      // one transaction. Then the transfer, keyed on the payout, so Stripe
      // sends it once however often this is retried. A run that dies after
      // Stripe paid can no longer pay the same commission again.
      const { data: payoutId, error: reserveErr } = await svc.rpc('reserve_promoter_payout', {
        p_user: g.profile.id, p_currency: g.currency, p_shares: g.rows,
      });
      if (reserveErr || !payoutId) {
        console.log('payPromoterCommissions reserve error', reserveErr?.message);
        failed++;
        continue;
      }

      const params = new URLSearchParams();
      params.append('amount', String(g.amount));
      params.append('currency', g.currency);
      params.append('destination', String(g.profile.stripe_account_id));
      params.append('description', 'DoorMan promoter commissions');
      params.append('transfer_group', String(payoutId));
      params.append('metadata[payout_id]', String(payoutId));
      // deno-lint-ignore no-explicit-any
      let res: Response, transfer: any;
      try {
        res = await fetch('https://api.stripe.com/v1/transfers', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${stripeKey}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Idempotency-Key': `promoter-payout-${payoutId}`,
          },
          body: params,
          signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
        });
        transfer = await res.json().catch(() => ({}));
      } catch (e) {
        // No answer: the transfer may or may not exist. Leave the payout
        // pending; the next run asks Stripe and settles it.
        console.log(`payPromoterCommissions: no answer for payout ${payoutId}, left pending:`,
          e instanceof Error ? e.message : String(e));
        unsure++;
        continue;
      }
      if (res.ok && transfer?.id) {
        await svc.rpc('complete_promoter_payout', { p_payout: payoutId, p_transfer: transfer.id });
        paid++;
        continue;
      }
      console.log('payPromoterCommissions transfer error', res.status, JSON.stringify(transfer?.error ?? transfer));
      // Only a clear refusal (a 4xx other than 429, with Stripe's error in the
      // body) means nothing was sent. Anything else, including a 2xx whose body
      // could not be read, may be a transfer that exists: leave it pending for
      // the next run to look up, never give the commission back on a guess.
      const refused = res.status >= 400 && res.status < 500 && res.status !== 429 && !!transfer?.error;
      if (!refused) {
        unsure++;
        continue;
      }
      // Stripe refused the transfer: nothing was sent. Give the commission
      // back so a later run pays it.
      await svc.rpc('release_promoter_payout', { p_payout: payoutId });
      failed++;
    }

    return json({ ok: true, paid, failed, unsure, below_threshold: belowThreshold,
      no_stripe: skippedNoStripe, reconciled });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log('payPromoterCommissions error', msg);
    return json({ error: msg }, 500);
  }
});
