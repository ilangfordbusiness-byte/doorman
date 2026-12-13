-- Signed-out visitors (the `anon` role) get no table privilege on promoters,
-- payouts and admin_audit_log.
--
-- The baseline migration gives `anon` nothing on these tables, and no RLS
-- policy lets `anon` read a row. But the Supabase platform also gives `anon`
-- default privileges on each new table in `public`, and those differ between
-- versions: with one CLI version `anon` has no table-level SELECT on
-- promoters, with another it has, and then RLS is the only barrier. This
-- migration removes that dependence for three tables that a signed-out
-- visitor must never read: promoter emails and commissions, payout amounts,
-- and the admin audit log.
--
-- Nothing reads these tables as `anon`. Signed-out promoter attribution uses
-- resolve_promoter_ref and resolve_short_link. They are SECURITY DEFINER, so
-- they read promoters as their owner and are not affected. Edge functions use
-- the service role. Signed-in users (`authenticated`) keep their grants.
--
-- REVOKE ALL on a table also removes column-level privileges. It is safe to
-- run when `anon` has no privilege to remove.
revoke all on public.promoters from anon;
revoke all on public.payouts from anon;
revoke all on public.admin_audit_log from anon;
