-- A promoter with no email must have zero commission.
--
-- A promoter's email is how commission reaches them (payPromoterCommissions
-- finds the Stripe account by linked user or email). A host may now add a
-- promoter with a name only, for click and sales tracking, as long as the
-- commission is 0. Setting a commission needs an email first.
--
-- This is a trigger and not a CHECK constraint on purpose. Rows created
-- before this rule may have no email and a commission (the event set-up form
-- allowed it). A CHECK, even NOT VALID, is applied to every later update of
-- such a row, and that includes the sale counters (record_promoter_sale, in
-- the payment webhook) and the click counter (resolve_promoter_ref). It
-- would make a paid order fail to record. See the same note in
-- 20261106120000_promoter_commission_non_negative.sql.
--
-- The trigger runs on insert, and on an update that names the email or a
-- commission column. On update it only refuses a change: a row that already
-- breaks the rule can still have its other columns, or the same values,
-- written. A blank email is stored as NULL.
--
-- No table lock beyond the brief one CREATE TRIGGER takes; no column, no
-- constraint, no scan of existing rows.
set lock_timeout = '5s';

create or replace function public.promoters_email_for_commission()
returns trigger
language plpgsql as $$
declare
  v_has_commission boolean;
begin
  if new.email is not null and btrim(new.email::text) = '' then
    new.email := null;
  end if;

  v_has_commission :=
    (new.commission_type = 'percent' and coalesce(new.commission_percent, 0) <> 0)
    or (new.commission_type = 'flat' and coalesce(new.commission_flat_minor, 0) <> 0);

  if new.email is null and v_has_commission then
    if tg_op = 'UPDATE'
       and new.email is not distinct from (case when btrim(old.email::text) = '' then null else old.email end)
       and new.commission_type is not distinct from old.commission_type
       and new.commission_percent is not distinct from old.commission_percent
       and new.commission_flat_minor is not distinct from old.commission_flat_minor then
      return new;  -- an older row, written back unchanged
    end if;
    raise exception 'Add this promoter''s email before setting a commission.'
      using errcode = '23514', constraint = 'promoters_email_for_commission';
  end if;
  return new;
end $$;

drop trigger if exists promoters_email_for_commission on public.promoters;
create trigger promoters_email_for_commission
  before insert or update of email, commission_type, commission_percent, commission_flat_minor
  on public.promoters
  for each row execute function public.promoters_email_for_commission();

reset lock_timeout;
