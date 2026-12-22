-- Who's going showed some guests by their email address. A guest who joins
-- with a brand-new account can join before the account has a name; the
-- entry's copy of the name (guestlist_entries.guest_name) was then '' and
-- stayed '', and the list fell back to the email. Three fixes:
--   1. get_event_attendees never returns an email as a name: the entry's
--      name, else the account's name, else "Guest".
--   2. An entry written with no name takes the account's name.
--   3. When an account gets a name, its entries with no name take it.
-- A name that is already there is never changed: the host may have set it.
-- Then the entries that have no name today take their account's name.
set lock_timeout = '5s';

create or replace function public.get_event_attendees(p_event_id uuid, p_offset integer DEFAULT 0, p_limit integer DEFAULT 50)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_event events%rowtype;
  v_uid uuid := auth.uid();
  v_email text := current_email()::text;
  v_entitled boolean;
  v_count int;
  v_offset int := greatest(0, coalesce(p_offset, 0));
  v_limit int := least(100, greatest(1, coalesce(p_limit, 50)));
  v_attendees jsonb;
  v_preview jsonb;
begin
  select * into v_event from events where id = p_event_id;
  if not found then
    raise exception 'Event not found';
  end if;

  select count(*) into v_count from (
    select distinct lower(guest_email) e
    from guestlist_entries
    where event_id = p_event_id
      and status in ('approved', 'checked_in', 'invited')
      and lower(guest_email) <> lower(coalesce(v_email, ''))
  ) c;

  v_entitled := is_event_staff(p_event_id) or exists (
    select 1 from guestlist_entries
    where event_id = p_event_id
      and status in ('approved', 'checked_in', 'invited')
      and (guest_user_id = v_uid or lower(guest_email) = lower(coalesce(v_email, '')))
  );

  if v_event.visibility = 'none' or v_event.visibility = 'count_only' then
    return jsonb_build_object(
      'visibility', v_event.visibility,
      'going_count', v_count,
      'attendees', '[]'::jsonb);
  end if;

  if not v_entitled then
    if v_uid is null then
      return jsonb_build_object(
        'visibility', 'show_names', 'going_count', v_count,
        'attendees', '[]'::jsonb, 'preview', '[]'::jsonb, 'locked', true);
    end if;

    with blocked as (select id from public.social_blocked_ids(v_uid)),
    my_friends as (
      select case when sender_id = v_uid then receiver_id else sender_id end as other, updated_at
      from friend_requests
      where v_uid in (sender_id, receiver_id) and status = 'accepted'
    ),
    goers as (
      select distinct g.guest_user_id as uid
      from guestlist_entries g
      where g.event_id = p_event_id
        and g.guest_user_id is not null and g.guest_user_id <> v_uid
        and lower(g.guest_email) <> lower(coalesce(v_email, ''))
        and g.status in ('approved', 'checked_in', 'invited')
    ),
    cand as (
      select p.*
      from goers go
      join profiles p on p.id = go.uid
      where public.social_listable(p)
        and p.id not in (select id from blocked)
    ),
    mutual_rows as (
      select case when fr.sender_id = mf.other then fr.receiver_id else fr.sender_id end as cand_id,
             mf.other as via_id, mf.updated_at as since
      from friend_requests fr
      join my_friends mf on fr.status = 'accepted' and mf.other in (fr.sender_id, fr.receiver_id)
    ),
    mutuals as (
      select m.cand_id, count(*)::int as n,
             to_jsonb((array_agg(vp.full_name order by m.since desc)
                       filter (where public.social_listable(vp)))[1:2]) as via
      from mutual_rows m
      join cand c on c.id = m.cand_id
      join profiles vp on vp.id = m.via_id
      group by m.cand_id
    ),
    -- Past nights whose list I could see and that I was checked in at.
    my_nights as (
      select e.id as event_id, e.title, e.date
      from guestlist_entries g
      join events e on e.id = g.event_id
      where (g.guest_user_id = v_uid or lower(g.guest_email) = lower(coalesce(v_email, '')))
        and g.status in ('approved', 'invited', 'checked_in')
        and (g.status = 'checked_in' or g.checked_in_at is not null)
        and e.visibility = 'show_names'
        and e.status in ('published', 'completed')
        and e.id <> p_event_id
        and e.date < (now() at time zone e.timezone)::date
      group by e.id, e.title, e.date
    ),
    nights as (
      select distinct on (g.guest_user_id) g.guest_user_id as cand_id, n.title
      from guestlist_entries g
      join my_nights n on n.event_id = g.event_id
      join cand c on c.id = g.guest_user_id
      where g.status in ('approved', 'invited', 'checked_in')
        and (g.status = 'checked_in' or g.checked_in_at is not null)
      order by g.guest_user_id, n.date desc, n.event_id
    ),
    scored as (
      select c.id, c.email::text as email, c.full_name, c.avatar_url, c.instagram, c.snapchat,
             (c.id in (select other from my_friends)) as is_friend,
             coalesce(m.n, 0) as mutual, coalesce(m.via, '[]'::jsonb) as via,
             ni.title as night
      from cand c
      left join mutuals m on m.cand_id = c.id
      left join nights ni on ni.cand_id = c.id
    ),
    ranked as (
      select s.*,
             case when s.is_friend then 'friend'
                  when s.mutual > 0 then 'mutual'
                  when s.night is not null then 'night'
             end as reason,
             row_number() over (order by
               (case when s.is_friend then 100 else 0 end
                 + least(s.mutual, 10) * 4
                 + case when s.night is not null then 3 else 0 end) desc,
               (s.avatar_url is not null and s.avatar_url <> '') desc,
               md5(s.id::text || v_uid::text || current_date::text)) as rn
      from scored s
    )
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', r.id, 'email', r.email, 'name', r.full_name,
             'avatar_url', r.avatar_url, 'instagram', r.instagram, 'snapchat', r.snapchat,
             'status', 'approved', 'reason', r.reason,
             'mutual', r.mutual, 'via', r.via, 'night', r.night) order by r.rn), '[]'::jsonb)
    into v_preview
    from ranked r
    where r.rn <= 3;

    return jsonb_build_object(
      'visibility', 'show_names',
      'going_count', v_count,
      'attendees', '[]'::jsonb,
      'preview', v_preview,
      'locked', true);
  end if;

  with distinct_att as (
    select distinct on (lower(g.guest_email))
      g.guest_email as email,
      -- Never the email: the entry's name, else the account's name, else "Guest".
      coalesce(nullif(btrim(regexp_replace(coalesce(g.guest_name, ''), '\s*\(\d+ of \d+\)$', '')), ''),
               nullif(btrim(p.full_name), ''), 'Guest') as name,
      p.avatar_url, p.instagram, p.snapchat, g.status
    from guestlist_entries g
    left join profiles p on p.id = g.guest_user_id
    where g.event_id = p_event_id
      and g.status in ('approved', 'checked_in', 'invited')
      and lower(g.guest_email) <> lower(coalesce(v_email, ''))
    order by lower(g.guest_email), g.created_at
  ),
  page as (
    select * from distinct_att order by name offset v_offset limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'email', email, 'name', name, 'avatar_url', avatar_url,
    'instagram', instagram, 'snapchat', snapchat, 'status', status) order by name), '[]'::jsonb)
  into v_attendees from page;

  return jsonb_build_object(
    'visibility', 'show_names',
    'going_count', v_count,
    'attendees', v_attendees);
end $function$;

-- 2. An entry with no name takes the account's name.
create or replace function public.guestlist_entry_default_name() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
begin
  if nullif(btrim(coalesce(new.guest_name, '')), '') is null and new.guest_user_id is not null then
    select nullif(btrim(p.full_name), '') into v_name
      from profiles p where p.id = new.guest_user_id;
    if v_name is not null then
      new.guest_name := v_name;
    end if;
  end if;
  return new;
end $$;
revoke execute on function public.guestlist_entry_default_name() from public, anon, authenticated;

drop trigger if exists guestlist_entries_default_name on public.guestlist_entries;
create trigger guestlist_entries_default_name
  before insert or update of guest_name, guest_user_id on public.guestlist_entries
  for each row execute function public.guestlist_entry_default_name();

-- 3. An account that gets a name fills its entries that have none.
create or replace function public.fill_guestlist_entry_names() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update guestlist_entries
     set guest_name = btrim(new.full_name)
   where guest_user_id = new.id
     and nullif(btrim(coalesce(guest_name, '')), '') is null;
  return new;
end $$;
revoke execute on function public.fill_guestlist_entry_names() from public, anon, authenticated;

drop trigger if exists on_profile_name_set on public.profiles;
create trigger on_profile_name_set
  after update of full_name on public.profiles
  for each row
  when (nullif(btrim(coalesce(new.full_name, '')), '') is not null
        and new.full_name is distinct from old.full_name)
  execute function public.fill_guestlist_entry_names();

-- Entries with no name today.
update public.guestlist_entries g
   set guest_name = btrim(p.full_name)
  from public.profiles p
 where p.id = g.guest_user_id
   and nullif(btrim(coalesce(g.guest_name, '')), '') is null
   and nullif(btrim(p.full_name), '') is not null;

reset lock_timeout;
