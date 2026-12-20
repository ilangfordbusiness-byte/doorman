-- A guestlist request keeps a copy of the guest's phone and Instagram, so the
-- host knows who it is. Guests who asked before those were required (their
-- account had none) add them later, to open their pass (GuestPass,
-- GuestlistRequest). This fills the gaps in the copy then. A value that is
-- already there is never changed: it is what the host decided on.
set lock_timeout = '5s';

create or replace function public.fill_guestlist_request_details() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update guestlist_entries g
     set guest_phone = coalesce(nullif(g.guest_phone, ''), public.normalize_phone(new.phone)),
         guest_instagram = coalesce(g.guest_instagram, substring(new.instagram from '^@?([A-Za-z0-9._]{1,30})$'))
   where g.guest_user_id = new.id and g.guest_link_id is not null
     and (nullif(g.guest_phone, '') is null or g.guest_instagram is null);
  return new;
end $$;
revoke execute on function public.fill_guestlist_request_details() from public, anon, authenticated;

drop trigger if exists on_profile_details_set on public.profiles;
create trigger on_profile_details_set
  after update of phone, instagram on public.profiles
  for each row
  when (new.phone is distinct from old.phone or new.instagram is distinct from old.instagram)
  execute function public.fill_guestlist_request_details();

-- Guests who have added them since they asked.
update public.guestlist_entries g
   set guest_phone = coalesce(nullif(g.guest_phone, ''), public.normalize_phone(p.phone)),
       guest_instagram = coalesce(g.guest_instagram, substring(p.instagram from '^@?([A-Za-z0-9._]{1,30})$'))
  from public.profiles p
 where p.id = g.guest_user_id and g.guest_link_id is not null
   and ((nullif(g.guest_phone, '') is null and nullif(p.phone, '') is not null)
     or (g.guest_instagram is null and p.instagram ~ '^@?[A-Za-z0-9._]{1,30}$'));

reset lock_timeout;
