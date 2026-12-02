-- guestlist_entries_view called is_event_staff(event_id) one time for each row
-- it examined. For a guest who is not staff, that is one call (five lookups)
-- for each guest at the event: about 3 seconds at 1,300 guests, for a result
-- of one row. The view now reads the caller's staff events one time for each
-- query and compares event ids against that set.
--
-- my_staff_event_ids() must return the same events for which
-- is_event_staff(id) is true. The RLS test suite compares the two.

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
     or (s.phone is not null and s.phone = public.current_phone())
  union
  -- admin: every event
  select e.id from events e where public.is_admin()
$$;

revoke all on function public.my_staff_event_ids() from public, anon;
grant execute on function public.my_staff_event_ids() to authenticated, service_role;

create or replace view public.guestlist_entries_view
with (security_barrier) as
  select g.id, g.event_id, g.guest_user_id, g.guest_email, g.guest_name,
         g.guest_phone, g.status, g.source, g.plus_one, g.plus_one_name,
         g.can_chat, g.checked_in_at, g.checked_in_by, g.checked_out_at,
         case when g.event_id in (select public.my_staff_event_ids())
              then g.notes end as notes,
         g.created_by, g.created_at, g.updated_at,
         g.order_id
  from public.guestlist_entries g
  where g.guest_user_id = auth.uid()
     or g.guest_email = public.current_email()
     or g.event_id in (select public.my_staff_event_ids());
