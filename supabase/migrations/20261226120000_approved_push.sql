-- ===========================================================================
-- "You're on the list" push: one push to a guest when the host approves them.
--
-- Approved by the host means: an entry goes from requested, waitlist, denied or
-- revoked to approved, it is not a bought ticket (no order), and the person
-- who made the change is not the guest (a guest who accepts an invite or joins
-- a free event knows it already).
--
-- Parts:
--   guestlist_approval_pushes     one row per entry that has had its push. The
--                                 primary key is the "exactly once": approve,
--                                 remove, approve again sends nothing more.
--   guestlist_entries_approved_push  statement trigger, so "Approve all" is one
--                                 call to notifyGuestApproved and not one per
--                                 guest. Through pg_net, after commit: it can
--                                 never fail or slow the host's approval.
--   take_guest_approval_push()    gives a batch out one time, with the users
--                                 who are still approved at that moment.
--
-- The claim comes before the send, so a failed send is not tried again: a
-- missed push is better than a double one. No backfill is needed: only a
-- change of status makes a row.
-- ===========================================================================
set lock_timeout = '5s';

create table if not exists public.guestlist_approval_pushes (
  entry_id   uuid primary key references public.guestlist_entries(id) on delete cascade,
  event_id   uuid not null references public.events(id) on delete cascade,
  batch_id   uuid not null,
  created_at timestamptz not null default now(),
  taken_at   timestamptz
);
create index if not exists guestlist_approval_pushes_batch_idx
  on public.guestlist_approval_pushes (batch_id);
create index if not exists guestlist_approval_pushes_event_idx
  on public.guestlist_approval_pushes (event_id);

-- Service-role only: no client reads or writes it, so no policies.
alter table public.guestlist_approval_pushes enable row level security;
revoke all on public.guestlist_approval_pushes from anon, authenticated;
grant all on public.guestlist_approval_pushes to service_role;

-- ---------------------------------------------------------------------------
-- The trigger. A trigger with transition tables cannot have a column list or
-- look at rows in WHEN, so it runs on each update statement and returns at
-- once when nothing was approved.
-- ---------------------------------------------------------------------------
create or replace function public.trg_guest_approved_push() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_event_id uuid;
  v_batch    uuid;
  v_rows     integer;
begin
  for v_event_id in
    select distinct n.event_id
      from new_rows n join old_rows o on o.id = n.id
     where n.status = 'approved'
       and o.status in ('requested', 'waitlist', 'denied', 'revoked')
  loop
    v_batch := gen_random_uuid();
    insert into guestlist_approval_pushes (entry_id, event_id, batch_id)
    select n.id, n.event_id, v_batch
      from new_rows n join old_rows o on o.id = n.id
     where n.event_id = v_event_id
       and n.status = 'approved'
       and o.status in ('requested', 'waitlist', 'denied', 'revoked')
       and n.order_id is null
       and (auth.uid() is null
            or (n.guest_user_id is distinct from auth.uid()
                and n.guest_email is distinct from current_email()))
    on conflict (entry_id) do nothing;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then
      perform invoke_edge_function('notifyGuestApproved', jsonb_build_object('batch_id', v_batch));
    end if;
  end loop;
  return null;
exception when others then
  raise warning 'trg_guest_approved_push: %', sqlerrm;
  return null;
end $$;
revoke execute on function public.trg_guest_approved_push() from public, anon, authenticated;

drop trigger if exists guestlist_entries_approved_push on public.guestlist_entries;
create trigger guestlist_entries_approved_push
  after update on public.guestlist_entries
  referencing old table as old_rows new table as new_rows
  for each statement
  execute function public.trg_guest_approved_push();

-- ---------------------------------------------------------------------------
-- Give a batch to the sender, one time. Answers { outcome, event_id, user_ids }:
--   send       taken now: the caller sends the push to these users
--   already    the batch was taken before (a retry, a second call)
--   expired    the batch is older than p_max_age: taken, nothing is sent
--   over       the event is not published, or is over: taken, nothing sent
--   not_found  no such batch
--
-- An event runs past midnight, so it counts as over from noon of the day after
-- its date, on its own clock: a guest approved at the door at 1am is told.
--
-- A user is the entry's account, or the account with the entry's email when
-- the entry has no account. Never by phone (a profile's phone is not verified).
-- Left out: entries that are not approved any more, banned accounts, and
-- anyone in a block with the host.
-- ---------------------------------------------------------------------------
create or replace function public.take_guest_approval_push(
  p_batch_id uuid, p_max_age interval default interval '30 minutes')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_event_id uuid;
  v_created  timestamptz;
  v_entries  uuid[];
  v_users    uuid[];
  e          public.events;
begin
  with taken as (
    update guestlist_approval_pushes set taken_at = now()
     where batch_id = p_batch_id and taken_at is null
    returning entry_id, event_id, created_at
  )
  select (array_agg(event_id))[1], min(created_at), array_agg(entry_id)
    into v_event_id, v_created, v_entries from taken;

  if v_entries is null then
    return jsonb_build_object('outcome',
      case when exists (select 1 from guestlist_approval_pushes where batch_id = p_batch_id)
           then 'already' else 'not_found' end);
  end if;
  if v_created < now() - p_max_age then
    return jsonb_build_object('outcome', 'expired', 'event_id', v_event_id);
  end if;
  select * into e from events where id = v_event_id;
  if not found or e.status <> 'published'
     or e.date < ((now() at time zone e.timezone) - interval '12 hours')::date then
    return jsonb_build_object('outcome', 'over', 'event_id', v_event_id);
  end if;

  select coalesce(array_agg(distinct p.id), '{}') into v_users
    from guestlist_entries g
    join profiles p on p.id = g.guest_user_id
                    or (g.guest_user_id is null and p.email = g.guest_email)
   where g.id = any (v_entries)
     and g.status = 'approved'
     and p.id <> e.host_id
     and p.banned_at is null
     and not exists (
       select 1 from user_blocks b
        where (b.blocker_id = p.id and b.blocked_id = e.host_id)
           or (b.blocker_id = e.host_id and b.blocked_id = p.id));
  return jsonb_build_object('outcome', 'send', 'event_id', v_event_id, 'user_ids', to_jsonb(v_users));
end $$;
revoke execute on function public.take_guest_approval_push(uuid, interval) from public, anon, authenticated;
grant execute on function public.take_guest_approval_push(uuid, interval) to service_role;

reset lock_timeout;
