-- A phone number never grants door-staff access.
--
-- profiles.phone is not verified: a signed-in user can type any number in
-- Profile. Until now the database used that number as proof of identity for
-- door staff. A trigger linked an unclaimed event_staff row to the account
-- that set the same number, and the staff checks matched a staff row's phone
-- against the caller's phone. Door staff read the full guestlist and run the
-- scanner, and a phone number is not a secret, so this was not safe.
--
-- From here a door-staff row belongs to an account only by user id or by the
-- email the account signed in with (the JWT email, which Supabase Auth has
-- confirmed). event_staff.phone is a contact number only.
--
-- What this migration does:
--   A. One time, links unclaimed STAFF rows to the account that has the same
--      CONFIRMED email, as the sign-up trigger does. No row is linked by
--      phone, no claimed row is changed, no guest row is changed.
--   B. Makes link_rows_by_phone() again without the event_staff update.
--   C. Makes is_event_staff, my_staff_event_ids and the staff_select policy
--      again from their latest definitions, with only the phone condition
--      removed.
--
-- KNOWN AND ACCEPTED FOR NOW: guest entries are not changed. An unclaimed
-- guestlist entry that a host added by phone is still linked to the account
-- that sets the same (unverified) number, and get_guest_dashboard still lists
-- invites by phone. Hosts add guests by phone and the owner wants that to
-- keep working. The proper fix is verified phone numbers, which is deferred.
-- So link_rows_by_phone(), its trigger on_profile_phone_set, current_phone(),
-- get_guest_dashboard and the guestlist policies are as they were.
--
-- Not changed here: staff rows that were linked by phone before today keep
-- their link. The database cannot tell a correct link from an incorrect one.
--
-- Locks: CREATE OR REPLACE FUNCTION takes no table lock. DROP/CREATE POLICY
-- takes a brief ACCESS EXCLUSIVE lock on event_staff only. The lock timeout
-- makes the migration fail (and change nothing) if the lock is not free in
-- 5 seconds. Safe to run again: each statement replaces or drops-if-exists,
-- and the update in A matches no row the second time.
set lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- A. One-time link of staff rows by confirmed email. Same rule as
--    handle_new_user(), for rows that it could not link (the row was written
--    without a user id after the account existed, or with the email in a
--    different case). The email must be confirmed in auth.users and the
--    profile must show the same email: profiles.email by itself is a copy and
--    is not proof. profiles.email is unique, so a row matches one account.
--    Rows with only a phone number stay unclaimed on purpose.
-- ---------------------------------------------------------------------------
update public.event_staff s set user_id = p.id
  from public.profiles p
  join auth.users u on u.id = p.id
  where s.user_id is null
    and s.email is not null and s.email <> ''
    and s.email = p.email
    and u.email_confirmed_at is not null
    and u.email::citext = p.email;

-- ---------------------------------------------------------------------------
-- B. A profile's phone no longer links door-staff rows. It still links
--    unclaimed guest entries (see "known and accepted" above). The trigger
--    on_profile_phone_set is not changed.
--    Latest definition: 20260827120000_phone_normalization.sql.
-- ---------------------------------------------------------------------------
create or replace function public.link_rows_by_phone() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.phone is not null and new.phone is distinct from old.phone then
    update public.guestlist_entries set guest_user_id = new.id
      where guest_user_id is null and guest_phone = new.phone;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- C. The same definitions as before, without the phone condition.
-- ---------------------------------------------------------------------------

-- Latest definition: 20260827120000_phone_normalization.sql.
create or replace function public.is_event_staff(eid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_event_manager(eid)
  or exists (
    select 1 from event_staff s
    where s.event_id = eid
      and (s.user_id = auth.uid()
           or s.email = public.current_email())
  )
$$;

-- Latest definition: 20261202120000_guestlist_view_staff_check_once.sql.
-- It must return the same events for which is_event_staff(id) is true; the
-- RLS test suite compares the two. guestlist_entries_view reads it one time
-- for each query and is not changed.
create or replace function public.my_staff_event_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  -- host
  select e.id from events e where e.host_id = auth.uid()
  union
  -- accepted co-host
  select c.event_id from event_co_hosts c
  where c.status = 'accepted'
    and (c.user_id = auth.uid() or c.email = public.current_email())
  union
  -- owner or accepted member of the business that owns the event
  select e.id from events e
  where e.business_id in (
    select b.id from business_accounts b where b.owner_id = auth.uid()
    union
    select m.business_id from business_members m
    where m.status = 'accepted'
      and (m.user_id = auth.uid() or m.email = public.current_email())
  )
  union
  -- door staff
  select s.event_id from event_staff s
  where s.user_id = auth.uid()
     or s.email = public.current_email()
  union
  -- admin: every event
  select e.id from events e where public.is_admin()
$$;

revoke all on function public.my_staff_event_ids() from public, anon;
grant execute on function public.my_staff_event_ids() to authenticated, service_role;

-- Latest definition: 20260827120000_phone_normalization.sql.
drop policy if exists staff_select on public.event_staff;
create policy staff_select on public.event_staff
  for select to authenticated
  using (public.is_event_manager(event_id)
         or user_id = auth.uid()
         or email = public.current_email());

reset lock_timeout;
