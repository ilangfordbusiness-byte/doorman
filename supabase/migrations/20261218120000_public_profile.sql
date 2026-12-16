-- Shareable profile (/u/<id>): the profile page's share button sends this link.
--
-- get_public_profile returns what anyone with the link may see: the same
-- things a friend sees when they open the person's profile in the app (name,
-- photo, Instagram, Snapchat, location) and three counts. Never the email,
-- the phone or anything else on the row. The link also works with no session
-- (the page and its preview card in chat apps), so the function is granted to
-- anon.
--
-- It returns null (the page says "not found") when:
--   * there is no such profile, or it has no name yet (an email sign-up holds
--     its name until the address is confirmed),
--   * the account was deleted (email tombstone) or is banned,
--   * the signed-in caller and the person are in a block either way round.
--
-- The counts are the same as on the person's own profile page:
--   nights_out  guest-list entries they were checked in on,
--   friends     accepted friend requests with an account that still exists,
--   hosted      their own published or finished events (not a business's).

create or replace function public.get_public_profile(p_id uuid)
returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
           'id', p.id,
           'name', btrim(p.full_name),
           'avatar_url', p.avatar_url,
           'instagram', nullif(btrim(p.instagram), ''),
           'snapchat', nullif(btrim(p.snapchat), ''),
           'location', nullif(btrim(p.location), ''),
           'joined', p.created_at,
           'nights_out', (
             select count(*) from guestlist_entries g
             where (g.guest_user_id = p.id or g.guest_email = p.email)
               and (g.status = 'checked_in' or g.checked_in_at is not null)),
           'friends', (
             select count(*) from friend_requests f
             join profiles o on o.id = case when f.sender_id = p.id then f.receiver_id else f.sender_id end
             where f.status = 'accepted'
               and (f.sender_id = p.id or f.receiver_id = p.id)
               and o.email not like '%@deleted.doorman'),
           'hosted', (
             select count(*) from events e
             where e.host_id = p.id
               and e.business_id is null
               and e.status in ('published', 'completed')))
  from profiles p
  where p.id = p_id
    and nullif(btrim(p.full_name), '') is not null
    and p.banned_at is null
    and p.email not like '%@deleted.doorman'
    and (auth.uid() is null or not public.is_blocked_pair(auth.uid(), p.id));
$$;

revoke all on function public.get_public_profile(uuid) from public;
grant execute on function public.get_public_profile(uuid) to anon, authenticated, service_role;
