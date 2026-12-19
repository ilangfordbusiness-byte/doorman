-- ===========================================================================
-- Which status changes a guest can make on their own guestlist entry.
--
-- The host decides who is on the list. A guest may accept an invite
-- (invited -> approved), and may join an event that anyone can join: free,
-- public, published and open to requests. Everything else (a request, a
-- waitlist place, a removed or revoked entry) is the host's decision.
--
--  - guard_guestlist_checkin (20260918130000) gains that rule. Managers, door
--    staff, SECURITY DEFINER functions and the service role are not affected.
--  - join_public_event is for free events only; a paid event is joined through
--    checkout or by the host.
-- ===========================================================================
set lock_timeout = '5s';

create or replace function public.guard_guestlist_checkin()
returns trigger
language plpgsql as $$
begin
  -- Trusted callers: service-role edge functions (validateQR check-in),
  -- postgres in migrations/cron. Only 'authenticated' is an untrusted client;
  -- 'anon' cannot pass the update policy at all.
  if current_user <> 'authenticated' then
    return new;
  end if;
  -- Staff, host and co-hosts run the door and the guestlist.
  if public.is_event_staff(new.event_id) then
    return new;
  end if;

  -- From here the caller is a guest editing their own entry.
  -- Check-in is a door action: a guest can neither grant nor revoke it.
  if new.status is distinct from old.status
     and 'checked_in' in (new.status, old.status) then
    raise exception 'Only door staff can check a ticket in or out'
      using errcode = 'check_violation';
  end if;
  -- ...and can never write the check-in stamp themselves.
  if new.checked_in_at is distinct from old.checked_in_at
     or new.checked_in_by is distinct from old.checked_in_by then
    raise exception 'check-in fields are set at the door, not by the guest'
      using errcode = 'check_violation';
  end if;
  -- The host decides who is on the list.
  if new.status is distinct from old.status
     and not (new.status = 'approved' and (
       old.status = 'invited'
       or exists (
         select 1 from public.events e
          where e.id = new.event_id and e.status = 'published'
            and e.is_public and e.requests_open and not e.is_paid)
     )) then
    raise exception 'Only the host can change this'
      using errcode = 'check_violation';
  end if;
  -- A plus-one is the host's call (set on the guestlist, and only when the
  -- event allows it). No guest-facing screen writes these; letting a guest set
  -- them would just show door staff a "+1" the guest granted themselves.
  if new.plus_one is distinct from old.plus_one
     or new.plus_one_name is distinct from old.plus_one_name then
    raise exception 'A plus-one is set by the host, not the guest'
      using errcode = 'check_violation';
  end if;

  return new;
end $$;

create or replace function public.join_public_event(p_event_id uuid)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_email citext := public.current_email();
  v_entry_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in to join this event';
  end if;
  if not exists (
    select 1 from events
    where id = p_event_id and status = 'published' and is_public and requests_open
      and not is_paid
  ) then
    raise exception 'This event is not open to join';
  end if;
  select id into v_entry_id from guestlist_entries
    where event_id = p_event_id
      and (guest_user_id = auth.uid() or guest_email = v_email)
    order by created_at desc limit 1;
  if v_entry_id is not null then
    update guestlist_entries set status = 'approved', guest_user_id = auth.uid()
      where id = v_entry_id and status in ('denied', 'requested', 'revoked', 'invited');
    return v_entry_id;
  end if;
  insert into guestlist_entries
      (event_id, guest_user_id, guest_email, guest_name, guest_phone, status, source, created_by)
  select p_event_id, auth.uid(), v_email, p.full_name, public.normalize_phone(p.phone),
         'approved', 'invite_link', auth.uid()
    from profiles p where p.id = auth.uid()
  returning id into v_entry_id;
  return v_entry_id;
end $$;

reset lock_timeout;
