-- Accounts are never deleted automatically.
--
-- 20261211120000_signup_email_ownership.sql added a daily job that deleted
-- accounts that never confirmed their email. The owner does not want that:
-- deleting a person's account is a bad experience, and it is not needed for
-- safety (an unconfirmed account cannot sign in, and a confirmation keeps only
-- the password of the party that confirmed).
--
-- The job was removed from production by hand before its first run. This
-- migration makes every database match: no job, and no function to run.

set lock_timeout = '5s';

do $$
begin
  perform cron.unschedule('purge-unconfirmed-accounts');
exception when others then null;  -- the job is not there: nothing to do
end $$;

drop function if exists public.purge_unconfirmed_accounts(interval, integer);

reset lock_timeout;
