-- ===========================================================================
-- Platform fee: a default in the database and an optional override per event.
--
-- Until now the fee was a constant in the code (2.4% + 45p / 45c / 45¢ /
-- 2.00 AED per paid ticket). This migration moves the default into
-- public.app_config and lets an admin give one event its own fee.
--
--   app_config.fee_percent              default percent part, for every event
--   app_config.fee_fixed_<cur>_minor    default fixed part, per currency
--   events.fee_percent                  override of the percent part, or null
--   events.fee_fixed_minor              override of the fixed part, or null
--
-- Units, the same everywhere (database, edge functions, web app):
--   * percent is a PERCENTAGE NUMBER with at most 2 decimals: 2.4 means 2.4%.
--   * the fixed part is integer minor units of the event's currency.
-- A null override means "use the default". The two overrides are independent.
-- 0% and 0 fixed are both allowed (a free deal).
--
-- The seeded default equals the old constants, so nothing changes for buyers
-- or hosts when this migration is applied.
--
-- Who can write: nobody through the client API. The adminEvents edge function
-- (service role, admin check, audit log) is the only writer. Reads are open to
-- everyone who can read the row: buyers need the fee to see the booking fee.
--
-- An order keeps the fee it was created with (ticket_orders.platform_fee_minor);
-- a later change of these values never touches an existing order.
-- ===========================================================================

-- Adding a column takes a short exclusive lock on the table. If a long query
-- holds events, give up after 5 seconds instead of making every reader queue
-- behind this migration; it can simply be run again.
set lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- The default.
-- ---------------------------------------------------------------------------
alter table public.app_config
  add column if not exists fee_percent         numeric(4,2) not null default 2.4,
  add column if not exists fee_fixed_gbp_minor integer      not null default 45,
  add column if not exists fee_fixed_eur_minor integer      not null default 45,
  add column if not exists fee_fixed_usd_minor integer      not null default 45,
  add column if not exists fee_fixed_aed_minor integer      not null default 200,
  add column if not exists fee_updated_by      uuid references public.profiles (id) on delete set null,
  add column if not exists fee_updated_at      timestamptz;

alter table public.app_config
  drop constraint if exists app_config_fee_percent_range,
  drop constraint if exists app_config_fee_fixed_gbp_range,
  drop constraint if exists app_config_fee_fixed_eur_range,
  drop constraint if exists app_config_fee_fixed_usd_range,
  drop constraint if exists app_config_fee_fixed_aed_range;
alter table public.app_config
  add constraint app_config_fee_percent_range   check (fee_percent between 0 and 20),
  add constraint app_config_fee_fixed_gbp_range check (fee_fixed_gbp_minor between 0 and 500),
  add constraint app_config_fee_fixed_eur_range check (fee_fixed_eur_minor between 0 and 500),
  add constraint app_config_fee_fixed_usd_range check (fee_fixed_usd_minor between 0 and 500),
  add constraint app_config_fee_fixed_aed_range check (fee_fixed_aed_minor between 0 and 2000);

-- app_config already has: select for anon and authenticated, no write grant,
-- and no insert/update/delete policy. The new columns inherit all of that.

-- ---------------------------------------------------------------------------
-- The per-event override.
-- ---------------------------------------------------------------------------
alter table public.events
  add column if not exists fee_percent     numeric(4,2),
  add column if not exists fee_fixed_minor integer,
  add column if not exists fee_updated_by  uuid references public.profiles (id) on delete set null,
  add column if not exists fee_updated_at  timestamptz;

alter table public.events
  drop constraint if exists events_fee_percent_range,
  drop constraint if exists events_fee_fixed_minor_range;
alter table public.events
  add constraint events_fee_percent_range check (
    fee_percent is null or fee_percent between 0 and 20
  ),
  -- The fixed part is in the event's own currency: up to 5.00, or 20.00 AED.
  add constraint events_fee_fixed_minor_range check (
    fee_fixed_minor is null
    or fee_fixed_minor between 0 and (case when lower(currency) = 'aed' then 2000 else 500 end)
  );

-- Readable by everyone who can read the event row (same pattern as fee_mode).
-- There is NO insert or update grant: the host's events_update policy lets a
-- host change their own row, so the missing column grant is what stops a host
-- from setting their own fee through the REST API.
grant select (fee_percent, fee_fixed_minor) on public.events to authenticated, anon;

-- Second lock on the same door. If a later migration or a platform default
-- ever gives clients a table-level write grant on events, this trigger still
-- keeps the fee columns as they were for every client role. Only the service
-- role (the admin edge function) and the database owner can change them.
create or replace function public.events_guard_fee() returns trigger
language plpgsql as $$
begin
  if current_user in ('service_role', 'postgres', 'supabase_admin') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.fee_percent     := null;
    new.fee_fixed_minor := null;
    new.fee_updated_by  := null;
    new.fee_updated_at  := null;
  else
    new.fee_percent     := old.fee_percent;
    new.fee_fixed_minor := old.fee_fixed_minor;
    new.fee_updated_by  := old.fee_updated_by;
    new.fee_updated_at  := old.fee_updated_at;
  end if;
  return new;
end;
$$;

drop trigger if exists events_guard_fee on public.events;
create trigger events_guard_fee
  before insert or update on public.events
  for each row execute function public.events_guard_fee();

-- Helps the admin page list the few events that have a special deal.
create index if not exists events_custom_fee_idx
  on public.events (fee_updated_at desc)
  where fee_percent is not null or fee_fixed_minor is not null;
