-- ===========================================================================
-- New-event push: one push to every device when an event goes live.
--
-- "Goes live" is the first moment an event is on the Discover feed:
--   status = 'published', and is_public or discoverable, and its date is today
--   or later on the event's own clock, and its host is not banned.
-- That moment can be the insert (created as published and public), a draft
-- being published, or a published private event being made public or listed.
--
-- Parts:
--   event_live_pushes        one row per event that has had its decision. The
--                            primary key is the "exactly once": an edit, a
--                            retry or a second call finds the row and stops.
--   claim_event_live_push()  the atomic check-then-write (STANDARDS rule 3):
--                            live rule, the once-per-event claim and the
--                            per-host cap, under a lock. Only the
--                            notifyEventLive edge function calls it.
--   push_users_without_entry() the audience: users with a device and no
--                            guest-list entry for the event. One set-based
--                            query; reused by later pushes about one event.
--   events_live_push_*       triggers that call notifyEventLive through
--                            pg_net (after commit, never in the host's way).
--
-- The cap: at most 2 new-event pushes per host, and per business account, in
-- any 24 hours. An event over the cap gets the row with outcome 'capped' and
-- never pushes, also not later.
-- ===========================================================================

create table if not exists public.event_live_pushes (
  event_id    uuid primary key references public.events(id) on delete cascade,
  host_id     uuid not null references public.profiles(id) on delete cascade,
  business_id uuid references public.business_accounts(id) on delete set null,
  -- send:     the push was claimed for sending
  -- capped:   the host or business was over the cap; nothing sent, ever
  -- backfill: the event was live before this feature; nothing sent, ever
  outcome     text not null check (outcome in ('send', 'capped', 'backfill')),
  created_at  timestamptz not null default now()
);
create index if not exists event_live_pushes_host_idx
  on public.event_live_pushes (host_id, created_at desc) where outcome = 'send';
create index if not exists event_live_pushes_business_idx
  on public.event_live_pushes (business_id, created_at desc) where outcome = 'send';

-- Service-role only: no client reads or writes it, so no policies.
alter table public.event_live_pushes enable row level security;
revoke all on public.event_live_pushes from anon, authenticated;
grant all on public.event_live_pushes to service_role;

-- Events that the public can see today were announced by other means (or are
-- old). Without these rows the next edit of one of them would push it as new.
insert into public.event_live_pushes (event_id, host_id, business_id, outcome)
select e.id, e.host_id, e.business_id, 'backfill'
  from public.events e
 where e.status in ('published', 'completed', 'cancelled')
   and (e.is_public or e.discoverable)
on conflict (event_id) do nothing;

-- ---------------------------------------------------------------------------
-- The live rule, in one place. Same rule as the Discover tab and the weekly
-- digest, plus "host is not banned".
-- ---------------------------------------------------------------------------
create or replace function public.event_is_live(e public.events) returns boolean
language sql stable security definer set search_path = public as $$
  select e.status = 'published'
     and (e.is_public or e.discoverable)
     and e.date >= (now() at time zone e.timezone)::date
     and not exists (select 1 from profiles p where p.id = e.host_id and p.banned_at is not null);
$$;
revoke execute on function public.event_is_live(public.events) from public, anon, authenticated;
grant execute on function public.event_is_live(public.events) to service_role;

-- ---------------------------------------------------------------------------
-- Claim the one push of an event. Answers:
--   send       claimed now: the caller sends the push
--   already    this event has had its decision (sent, capped or backfill)
--   capped     claimed now as over the cap: the caller sends nothing
--   not_live   the public cannot see the event now; no row, so it can still
--              push when it goes live
--   not_found  no such event
-- ---------------------------------------------------------------------------
create or replace function public.claim_event_live_push(
  p_event_id uuid, p_cap integer default 2, p_window interval default interval '24 hours')
returns text
language plpgsql security definer set search_path = public as $$
declare
  e public.events;
  v_recent integer;
  v_outcome text;
begin
  select * into e from events where id = p_event_id for update;
  if not found then return 'not_found'; end if;
  if exists (select 1 from event_live_pushes where event_id = e.id) then return 'already'; end if;
  if not event_is_live(e) then return 'not_live'; end if;

  -- One claim at a time for a host, and for a business, so two events that go
  -- live at the same instant cannot both read "one sent so far". Host first,
  -- then business: always the same order.
  perform pg_advisory_xact_lock(hashtextextended('event_live_push:host:' || e.host_id, 0));
  if e.business_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('event_live_push:business:' || e.business_id, 0));
  end if;

  select greatest(
    (select count(*) from event_live_pushes
      where outcome = 'send' and host_id = e.host_id and created_at > now() - p_window),
    (select count(*) from event_live_pushes
      where outcome = 'send' and e.business_id is not null and business_id = e.business_id
        and created_at > now() - p_window))
    into v_recent;
  v_outcome := case when v_recent >= p_cap then 'capped' else 'send' end;

  insert into event_live_pushes (event_id, host_id, business_id, outcome)
  values (e.id, e.host_id, e.business_id, v_outcome)
  on conflict (event_id) do nothing;
  if not found then return 'already'; end if;
  return v_outcome;
end $$;
revoke execute on function public.claim_event_live_push(uuid, integer, interval) from public, anon, authenticated;
grant execute on function public.claim_event_live_push(uuid, integer, interval) to service_role;

-- ---------------------------------------------------------------------------
-- Audience for a push about one event: users who have a device and do not
-- have a guest-list entry for the event in one of p_statuses. Every ticket is
-- a guest-list entry (bought, comp, added by the host, transferred in).
--
-- An entry belongs to a user by guest_user_id, or by email (citext, so case
-- is ignored) when the entry has no user id yet. Never by phone: a profile's
-- phone is not verified (same rule as _shared/owner.ts).
--
-- Also left out: banned accounts, the ids in p_exclude, and anyone in a block
-- with the event's host (in either direction).
--
-- Returns one array, not rows: PostgREST cuts a row set at 1000 with no error.
-- ---------------------------------------------------------------------------
create or replace function public.push_users_without_entry(
  p_event_id uuid,
  p_statuses text[] default array['invited', 'approved', 'checked_in'],
  p_exclude uuid[] default '{}')
returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(u.id order by u.id), '{}')
    from (
      select p.id
        from profiles p
        join events e on e.id = p_event_id
       where p.banned_at is null
         and exists (select 1 from push_devices d where d.user_id = p.id)
         and p.id <> all (coalesce(p_exclude, '{}'))
         and not exists (
           select 1 from guestlist_entries g
            where g.event_id = e.id
              and g.status = any (p_statuses)
              and (g.guest_user_id = p.id
                   or (g.guest_user_id is null and g.guest_email = p.email)))
         and not exists (
           select 1 from user_blocks b
            where (b.blocker_id = p.id and b.blocked_id = e.host_id)
               or (b.blocker_id = e.host_id and b.blocked_id = p.id))
    ) u;
$$;
revoke execute on function public.push_users_without_entry(uuid, text[], uuid[]) from public, anon, authenticated;
grant execute on function public.push_users_without_entry(uuid, text[], uuid[]) to service_role;

-- ---------------------------------------------------------------------------
-- Triggers: tell notifyEventLive that an event may have gone live. The
-- function does the real check (claim_event_live_push); the trigger only
-- keeps the calls few. pg_net sends after commit and does not wait for the
-- answer, and an error here is swallowed, so the host's insert or update
-- never fails and never waits because of a push.
-- ---------------------------------------------------------------------------
create or replace function public.trg_event_live_push() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from event_live_pushes where event_id = new.id) then
    return new;
  end if;
  begin
    perform invoke_edge_function('notifyEventLive', jsonb_build_object('event_id', new.id));
  exception when others then
    raise warning 'trg_event_live_push: % (event %)', sqlerrm, new.id;
  end;
  return new;
end $$;
revoke execute on function public.trg_event_live_push() from public, anon, authenticated;

drop trigger if exists events_live_push_insert on public.events;
create trigger events_live_push_insert
  after insert on public.events
  for each row
  when (new.status = 'published' and (new.is_public or new.discoverable))
  execute function public.trg_event_live_push();

-- No column list: a column list looks at the SET clause, and the app sends
-- the whole form on each save. The WHEN clause compares the values.
drop trigger if exists events_live_push_update on public.events;
create trigger events_live_push_update
  after update on public.events
  for each row
  when (new.status = 'published' and (new.is_public or new.discoverable)
        and (old.status, old.is_public, old.discoverable, old.date)
            is distinct from (new.status, new.is_public, new.discoverable, new.date))
  execute function public.trg_event_live_push();
