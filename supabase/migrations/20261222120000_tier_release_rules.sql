-- ===========================================================================
-- Tier release rules: a host decides when each tier goes on sale and what
-- happens then, and the database does it at the right moment with nobody
-- watching.
--
-- New on ticket_tiers:
--   opens_after_tier_id  The tier goes on sale the moment this tier (same
--                        event) sells out. Until then its sales_status is the
--                        new value 'waiting': visible ("Up next") or hidden,
--                        never buyable.
--   release_at           (existing) On its own: on sale from this time. With
--                        opens_after_tier_id: the fallback, so the tier opens
--                        at this time if the other tier has not sold out yet
--                        (whichever comes first).
--   end_tier_ids         Tiers of the same event that stop selling (become
--                        'closed') when this tier goes on sale.
--   sales_end_at         The tier stops selling at this time.
--   hide_until_open      Guests do not see the tier before it goes on sale
--                        (row-level security, so the price is not readable
--                        either). Managers always see every tier.
--   opened_at            When the tier went on sale. Its rules run once, when
--                        this is set (open_ticket_tier); null = not yet.
--
-- How a tier opens:
--   * The sell-out trigger (ticket_tiers_open_next): when a tier sells out,
--     the tiers waiting on it open in the same transaction as the last sale.
--     The sold-out tier is then closed, so adding tickets to it later does
--     not put it back on sale next to the release that replaced it (the host
--     can still reopen it by hand).
--   * The sweep (open_due_ticket_tiers, pg_cron every minute): waiting tiers
--     whose fallback time has passed or whose tier is already sold out, open
--     tiers whose release time has passed (their end rules run), and tiers
--     whose sales_end_at has passed (closed).
--   * manageTicketCatalog calls open_ticket_tier for a tier that should be on
--     sale as soon as it is created or changed.
--
-- Buying checks the same rules: reserve_tier_seats and tier_is_on_sale refuse
-- a tier past its sales_end_at; 'waiting' is not 'open', so it is refused
-- everywhere that already checks sales_status.
-- ===========================================================================

alter table public.ticket_tiers
  add column if not exists opens_after_tier_id uuid references public.ticket_tiers(id) on delete set null,
  add column if not exists end_tier_ids uuid[] not null default '{}',
  add column if not exists sales_end_at timestamptz,
  add column if not exists hide_until_open boolean not null default false,
  add column if not exists opened_at timestamptz;

alter table public.ticket_tiers drop constraint if exists ticket_tiers_sales_status_check;
alter table public.ticket_tiers add constraint ticket_tiers_sales_status_check
  check (sales_status in ('open', 'sold_out', 'closed', 'waiting'));
alter table public.ticket_tiers drop constraint if exists ticket_tiers_not_after_self;
alter table public.ticket_tiers add constraint ticket_tiers_not_after_self
  check (opens_after_tier_id is null or opens_after_tier_id <> id);

create index if not exists ticket_tiers_opens_after_idx
  on public.ticket_tiers (opens_after_tier_id) where opens_after_tier_id is not null;
-- The sweep reads only tiers that have not opened yet, and tiers with an end time.
create index if not exists ticket_tiers_not_opened_idx
  on public.ticket_tiers (release_at) where opened_at is null;
create index if not exists ticket_tiers_sales_end_idx
  on public.ticket_tiers (sales_end_at) where sales_end_at is not null and sales_status in ('open', 'waiting');

-- Every tier that exists today has already gone on sale, or will at its
-- release time with no rules to run: mark the ones whose moment has passed.
update public.ticket_tiers
   set opened_at = coalesce(release_at, created_at)
 where opened_at is null
   and (release_at is null or release_at <= now());

-- ---------------------------------------------------------------------------
-- Opening a tier: exactly once, with its rules.
-- ---------------------------------------------------------------------------
create or replace function public.open_ticket_tier(p_tier uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_event uuid;
  v_ends uuid[];
  v_after uuid;
begin
  update ticket_tiers
     set sales_status = case when sales_status = 'waiting' then 'open' else sales_status end,
         opened_at = now()
   where id = p_tier
     and opened_at is null
     and sales_status in ('open', 'waiting')
     and (sales_end_at is null or sales_end_at > now())
  returning event_id, end_tier_ids, opens_after_tier_id into v_event, v_ends, v_after;
  if not found then
    return false;
  end if;

  if coalesce(array_length(v_ends, 1), 0) > 0 then
    update ticket_tiers
       set sales_status = 'closed'
     where event_id = v_event
       and id = any(v_ends)
       and id <> p_tier
       and sales_status in ('open', 'waiting', 'sold_out');
  end if;

  -- The release this tier replaces does not come back if tickets are added to it.
  if v_after is not null then
    update ticket_tiers
       set sales_status = 'closed'
     where id = v_after and event_id = v_event and sales_status = 'sold_out';
  end if;
  return true;
end $$;
revoke all on function public.open_ticket_tier(uuid) from public, anon, authenticated;
grant execute on function public.open_ticket_tier(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- The sell-out trigger.
-- ---------------------------------------------------------------------------
create or replace function public.ticket_tiers_open_next()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  if new.quantity > 0
     and (new.sales_status = 'sold_out' or new.sold >= new.quantity)
     and not (old.sales_status = 'sold_out' or (old.quantity > 0 and old.sold >= old.quantity)) then
    for v_id in
      select id from ticket_tiers
       where opens_after_tier_id = new.id
         and sales_status = 'waiting'
         and opened_at is null
       order by sort_order, created_at
    loop
      perform public.open_ticket_tier(v_id);
    end loop;
  end if;
  return null;
end $$;
revoke all on function public.ticket_tiers_open_next() from public, anon, authenticated;

drop trigger if exists ticket_tiers_open_next on public.ticket_tiers;
create trigger ticket_tiers_open_next
  after update of sold, quantity, sales_status on public.ticket_tiers
  for each row execute function public.ticket_tiers_open_next();

-- ---------------------------------------------------------------------------
-- The sweep, every minute.
-- ---------------------------------------------------------------------------
create or replace function public.open_due_ticket_tiers()
returns int
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_n int := 0;
begin
  -- Stop selling first, so a tier past its end time is never opened below.
  update ticket_tiers
     set sales_status = 'closed'
   where sales_end_at is not null
     and sales_end_at <= now()
     and sales_status in ('open', 'waiting');

  for v_id in
    select t.id
      from ticket_tiers t
      left join ticket_tiers a on a.id = t.opens_after_tier_id
     where t.opened_at is null
       and (
         -- Waiting: the fallback time has passed, or the tier it waits for is
         -- already sold out (the rule was set after the sell-out).
         (t.sales_status = 'waiting'
          and ((t.release_at is not null and t.release_at <= now())
               or (a.id is not null and (a.sales_status = 'sold_out'
                                         or (a.quantity > 0 and a.sold >= a.quantity)))))
         -- Scheduled: the release time has passed; its end rules run now.
         or (t.sales_status = 'open' and (t.release_at is null or t.release_at <= now()))
       )
     order by t.release_at nulls first, t.sort_order, t.created_at
  loop
    if public.open_ticket_tier(v_id) then
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end $$;
revoke all on function public.open_due_ticket_tiers() from public, anon, authenticated;
grant execute on function public.open_due_ticket_tiers() to service_role;

do $$ begin
  perform cron.unschedule('open-due-ticket-tiers');
exception when others then null;
end $$;
select cron.schedule('open-due-ticket-tiers', '* * * * *',
  $$select public.open_due_ticket_tiers()$$);

-- ---------------------------------------------------------------------------
-- Buying respects the end time (latest reserve_tier_seats = 20260927160000).
-- ---------------------------------------------------------------------------
create or replace function public.reserve_tier_seats(p_tier uuid, p_qty int)
returns boolean
language plpgsql as $$
begin
  if p_qty is null or p_qty < 1 then
    return false;
  end if;
  update ticket_tiers
     set reserved = reserved + p_qty
   where id = p_tier
     and sales_status = 'open'
     and (release_at is null or release_at <= now())
     and (sales_end_at is null or sales_end_at > now())
     and sold + reserved + p_qty <= quantity;
  return found;
end $$;
revoke execute on function public.reserve_tier_seats(uuid, int) from public, anon, authenticated;

-- latest tier_is_on_sale = 20261214120000
create or replace function public.tier_is_on_sale(t public.ticket_tiers) returns boolean
language sql stable set search_path = public as $$
  select t.sales_status = 'open'
     and (t.release_at is null or t.release_at <= now())
     and (t.sales_end_at is null or t.sales_end_at > now())
     and t.sold + t.reserved < t.quantity;
$$;
revoke execute on function public.tier_is_on_sale(public.ticket_tiers) from public, anon, authenticated;
grant execute on function public.tier_is_on_sale(public.ticket_tiers) to service_role;

-- ---------------------------------------------------------------------------
-- Hidden until it opens (latest tier policies = 20261013120000).
-- ---------------------------------------------------------------------------
drop policy if exists tiers_select_auth on public.ticket_tiers;
create policy tiers_select_auth on public.ticket_tiers
  for select to authenticated
  using (
    public.is_event_manager(event_id)
    or (door_only = false
        and not (hide_until_open
                 and (sales_status = 'waiting' or (release_at is not null and release_at > now()))))
  );

drop policy if exists tiers_select_anon on public.ticket_tiers;
create policy tiers_select_anon on public.ticket_tiers
  for select to anon
  using (
    door_only = false
    and not (hide_until_open
             and (sales_status = 'waiting' or (release_at is not null and release_at > now())))
    and exists (select 1 from public.events e
                where e.id = event_id and e.status = 'published')
  );
