-- The initials avatar: a person with no profile photo is shown as two letters
-- in a DoorMan colourway and style. Without a choice the web app picks a look
-- from their name (src/lib/avatarLook.js); this column holds the one they pick
-- on their profile page, as '<colourway>:<style>'. Null = no choice.
--
-- The allowed values are checked here so a client cannot store anything else;
-- keep the lists in step with COLOURWAYS and STYLES in src/lib/avatarLook.js.

alter table public.profiles add column if not exists avatar_look text;

alter table public.profiles drop constraint if exists profiles_avatar_look_check;
alter table public.profiles add constraint profiles_avatar_look_check check (
  avatar_look is null or avatar_look ~ '^(doorman|afterparty|sunset|laser|ultraviolet|flamingo|ice|gold):(gradient|neon|glass|spotlight)$'
);

-- Readable by signed-in users like the photo (avatars in every list), and each
-- person edits their own (profiles_update_own limits the row).
grant select (avatar_look) on public.profiles to authenticated;
grant update (avatar_look) on public.profiles to authenticated;

-- get_public_profile (latest = 20261218120000): also return the look, so the
-- shared profile page (/u/<id>) shows the same avatar. Unchanged otherwise.
create or replace function public.get_public_profile(p_id uuid)
returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
           'id', p.id,
           'name', btrim(p.full_name),
           'avatar_url', p.avatar_url,
           'avatar_look', p.avatar_look,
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
