-- ===========================================================================
-- New-tier push: one push to people with no ticket when new tickets of a live
-- event go on sale to the public. Builds on the new-event push
-- (20261213120000): event_is_live, event_live_pushes, push_users_without_entry.
--
-- A tier "opens" the first time the public can buy it. There are many ways to
-- get there and no single statement marks the moment:
--   * the host adds a tier to a live event (manageTicketCatalog create_tier)
--   * the host reopens a closed tier, or gives a sold-out tier more tickets
--     (update_tier: sales_status, quantity)
--   * release_at passes (nothing is written; the clock does it)
--   * the host clears or moves release_at to the past
--   * the host makes a door tier a normal tier (door_only true -> false)
--   * seats held by a checkout come back (cancel, expiry)
-- So there are no tier triggers. One sweep, each minute (pg_cron), finds the
-- tiers that are on sale to the public now and have no row in
-- tier_open_pushes, and gives each its one decision. It covers every path
-- with the same code. Worst case from "opens" to push: one minute plus the
-- function call.
--
-- Parts:
--   tier_is_on_sale()        "can a buyer hold a seat in this tier now": the
--                            rule of reserve_tier_seats, createTicketCheckout
--                            and src/lib/tiers.js, in one SQL function.
--   tier_is_public_sale()    on sale, paid, and not a door tier.
--   tier_open_pushes         one row per tier that has had its decision. The
--                            primary key is the "exactly once": an edit, a
--                            flip off and on, a retry find the row and stop.
--   sweep_tier_open_pushes() the atomic check-then-write (STANDARDS rule 3):
--                            live rule, launch rule, the claim and the caps,
--                            under a lock per event. All the tiers of one
--                            event that it finds together get one batch: one
--                            push. It then calls notifyTierOpen (pg_net).
--   take_tier_open_push()    gives a batch to notifyTierOpen one time only.
--
-- Launch rule: the tiers an event launches with are covered by the new-event
-- push. An event's launch is the time of its row in event_live_pushes. A tier
-- found on sale before that time + 10 minutes gets outcome 'launch' and never
-- pushes. (CreateEvent adds the tiers after the event, and a host often adds
-- more in the first minutes.) An event that is live with no row there has not
-- had its launch decision; its tiers wait, with no row, until it has.
--
-- Caps, per event: at most 1 tier push in any 6 hours and at most 3 in the
-- event's whole life. A tier over a cap gets outcome 'capped' and never
-- pushes, also not later.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- The on-sale rule, in one place.
-- ---------------------------------------------------------------------------
create or replace function public.tier_is_on_sale(t public.ticket_tiers) returns boolean
language sql stable set search_path = public as $$
  select t.sales_status = 'open'
     and (t.release_at is null or t.release_at <= now())
     and t.sold + t.reserved < t.quantity;
$$;
revoke execute on function public.tier_is_on_sale(public.ticket_tiers) from public, anon, authenticated;
grant execute on function public.tier_is_on_sale(public.ticket_tiers) to service_role;

-- On sale to the public, for money. A door tier is sold only through the
-- scanner's QR and is hidden from the event page. A free tier cannot go
-- through checkout (manageTicketCatalog refuses the price; old rows can exist).
create or replace function public.tier_is_public_sale(t public.ticket_tiers) returns boolean
language sql stable set search_path = public as $$
  select public.tier_is_on_sale(t) and not t.door_only and t.price_minor > 0;
$$;
revoke execute on function public.tier_is_public_sale(public.ticket_tiers) from public, anon, authenticated;
grant execute on function public.tier_is_public_sale(public.ticket_tiers) to service_role;

-- ---------------------------------------------------------------------------
-- One row per tier that has had its decision.
-- ---------------------------------------------------------------------------
create table if not exists public.tier_open_pushes (
  tier_id    uuid primary key references public.ticket_tiers(id) on delete cascade,
  event_id   uuid not null references public.events(id) on delete cascade,
  -- send:     claimed for a push (see batch_id)
  -- capped:   the event was over a cap; nothing sent, ever
  -- launch:   on sale when the event went live (or in the 10 minutes after);
  --           the new-event push covers it; nothing sent, ever
  -- backfill: the tier was there before this feature; nothing sent, ever
  outcome    text not null check (outcome in ('send', 'capped', 'launch', 'backfill')),
  -- The tiers of one push share a batch. Only 'send' rows have one.
  batch_id   uuid,
  -- When notifyTierOpen took the batch. A batch is taken one time.
  taken_at   timestamptz,
  created_at timestamptz not null default now(),
  check ((outcome = 'send') = (batch_id is not null))
);
create index if not exists tier_open_pushes_event_idx
  on public.tier_open_pushes (event_id, created_at desc) where outcome = 'send';
create index if not exists tier_open_pushes_batch_idx
  on public.tier_open_pushes (batch_id) where batch_id is not null;

-- Service-role only: no client reads or writes it, so no policies.
alter table public.tier_open_pushes enable row level security;
revoke all on public.tier_open_pushes from anon, authenticated;
grant all on public.tier_open_pushes to service_role;

-- Every tier that exists now is old news, whatever its state: on sale, sold
-- out, closed, or scheduled for later (a release that was planned before this
-- feature does not push either).
insert into public.tier_open_pushes (tier_id, event_id, outcome)
select t.id, t.event_id, 'backfill' from public.ticket_tiers t
on conflict (tier_id) do nothing;

-- ---------------------------------------------------------------------------
-- The sweep. For each event that has a tier on public sale with no decision:
--   not live, or no launch decision yet   -> nothing written; looked at again
--   inside the launch window              -> its tiers get 'launch'
--   over a cap                            -> its tiers get 'capped'
--   else                                  -> its tiers get 'send' with one
--                                            batch id, and notifyTierOpen is
--                                            called with that batch
-- Returns the number of pushes it asked for.
--
-- The claim is here, not in the edge function: a tier gets its decision at
-- the minute it opens also when the function is down or not deployed. That
-- push is then lost, never late and never double.
-- ---------------------------------------------------------------------------
create or replace function public.sweep_tier_open_pushes(
  p_gap    interval default interval '6 hours',
  p_max    integer  default 3,
  p_launch interval default interval '10 minutes')
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_event_id uuid;
  e          public.events;
  v_live_at  timestamptz;
  v_sent     integer;
  v_last     timestamptz;
  v_outcome  text;
  v_batch    uuid;
  v_rows     integer;
  v_asked    integer := 0;
begin
  for v_event_id in
    select distinct t.event_id
      from ticket_tiers t
     where tier_is_public_sale(t)
       and not exists (select 1 from tier_open_pushes p where p.tier_id = t.id)
  loop
    -- One decision at a time for an event, so two sweeps at the same instant
    -- (the cron and a call by hand) cannot both read "no push so far".
    perform pg_advisory_xact_lock(hashtextextended('tier_open_push:event:' || v_event_id, 0));

    select * into e from events where id = v_event_id;
    continue when not found or not event_is_live(e);
    select created_at into v_live_at from event_live_pushes where event_id = e.id;
    continue when v_live_at is null;

    if now() < v_live_at + p_launch then
      v_outcome := 'launch';
    else
      select count(distinct batch_id), max(created_at) into v_sent, v_last
        from tier_open_pushes where event_id = e.id and outcome = 'send';
      v_outcome := case
        when v_sent >= p_max then 'capped'
        when v_last is not null and v_last > now() - p_gap then 'capped'
        else 'send' end;
    end if;
    v_batch := case when v_outcome = 'send' then gen_random_uuid() end;

    insert into tier_open_pushes (tier_id, event_id, outcome, batch_id)
    select t.id, e.id, v_outcome, v_batch
      from ticket_tiers t
     where t.event_id = e.id
       and tier_is_public_sale(t)
    on conflict (tier_id) do nothing;
    get diagnostics v_rows = row_count;

    if v_outcome = 'send' and v_rows > 0 then
      v_asked := v_asked + 1;
      -- pg_net sends after commit and does not wait. An error here must not
      -- undo the claims of the other events.
      begin
        perform invoke_edge_function('notifyTierOpen', jsonb_build_object('batch_id', v_batch));
      exception when others then
        raise warning 'sweep_tier_open_pushes: % (event %)', sqlerrm, e.id;
      end;
    end if;
  end loop;
  return v_asked;
end $$;
revoke execute on function public.sweep_tier_open_pushes(interval, integer, interval) from public, anon, authenticated;
grant execute on function public.sweep_tier_open_pushes(interval, integer, interval) to service_role;

-- ---------------------------------------------------------------------------
-- Give a batch to the sender, one time. Answers { outcome, event_id, tier_ids }:
--   send       taken now: the caller sends the push for these tiers
--   already    the batch was taken before (a retry, a second call)
--   expired    the batch is older than p_max_age: taken, but nothing is sent
--              (a push about tickets that opened long ago is not news)
--   not_live   the public cannot see the event any more: taken, nothing sent
--   not_found  no such batch
-- ---------------------------------------------------------------------------
create or replace function public.take_tier_open_push(
  p_batch_id uuid, p_max_age interval default interval '30 minutes')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_event_id uuid;
  v_created  timestamptz;
  v_tiers    uuid[];
  e          public.events;
begin
  -- Two calls at the same instant: the second waits for the first, then sees
  -- taken_at set and gets no rows.
  with taken as (
    update tier_open_pushes set taken_at = now()
     where batch_id = p_batch_id and outcome = 'send' and taken_at is null
    returning tier_id, event_id, created_at
  )
  select (array_agg(event_id))[1], min(created_at), array_agg(tier_id order by tier_id)
    into v_event_id, v_created, v_tiers from taken;

  if v_tiers is null then
    return jsonb_build_object('outcome',
      case when exists (select 1 from tier_open_pushes where batch_id = p_batch_id)
           then 'already' else 'not_found' end);
  end if;
  if v_created < now() - p_max_age then
    return jsonb_build_object('outcome', 'expired', 'event_id', v_event_id);
  end if;
  select * into e from events where id = v_event_id;
  if not found or not event_is_live(e) then
    return jsonb_build_object('outcome', 'not_live', 'event_id', v_event_id);
  end if;
  return jsonb_build_object('outcome', 'send', 'event_id', v_event_id, 'tier_ids', to_jsonb(v_tiers));
end $$;
revoke execute on function public.take_tier_open_push(uuid, interval) from public, anon, authenticated;
grant execute on function public.take_tier_open_push(uuid, interval) to service_role;

-- ---------------------------------------------------------------------------
-- Each minute. Idempotent: unschedule first if re-applied.
-- ---------------------------------------------------------------------------
do $$
begin
  perform cron.unschedule('sweep-tier-open-pushes');
exception when others then null;
end $$;
select cron.schedule('sweep-tier-open-pushes', '* * * * *',
  $$select public.sweep_tier_open_pushes()$$);
