-- ===========================================================================
-- Discover and Activity redesign: who's going, and better friend suggestions.
--
-- 1. friend_suggestion_dismissals: the people a user hid from "People you may
--    know" (the x on a row). Owner-only rows.
--
-- 2. get_friend_suggestions(p_offset, p_limit, p_reason): the same list as
--    before (everyone you could add), now ranked by four signals and sent with
--    the reason for each person:
--      mutual  friends in common (with the names of up to two of them)
--      going   you both hold a ticket for the same upcoming night
--      night   you were both checked in at the same past night
--      city    the same city on both profiles
--    The two night signals only use events whose guest list you could already
--    see: you hold a ticket (approved, invited or checked in) and the host set
--    Who's going to Names (visibility 'show_names'). That is the rule of
--    get_event_attendees, so a reason never tells you anything the event page
--    would not. Banned, nameless and deleted accounts, people in a block with
--    you (either way) and people you hid are left out. p_reason keeps only the
--    people with that signal; `counts` says how many have each one.
--    The old (int, int) signature is replaced: old clients call it with two
--    named arguments and get the same fields as before, plus new ones.
--
-- 3. get_discover_feed(): one read for the Discover and Activity pages. The
--    upcoming nights on Discover (published, public or discoverable, today or
--    later on the event's own clock) and every upcoming night you hold a ticket
--    for, each with:
--      friends   your friends going (only when the host shows names)
--      mayKnow   other people going that you could add (only on nights you
--                hold a ticket for and the host shows names: the event page
--                already shows you that list)
--      fromPriceMinor / soldOut   the cheapest ticket on sale, as on Home
--    Events whose host is in a block with you, or banned, are left out of the
--    Discover list.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Hidden suggestions
-- ---------------------------------------------------------------------------
create table if not exists public.friend_suggestion_dismissals (
  user_id      uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  dismissed_id uuid not null references public.profiles(id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (user_id, dismissed_id),
  check (user_id <> dismissed_id)
);

revoke all on public.friend_suggestion_dismissals from anon, authenticated;
alter table public.friend_suggestion_dismissals enable row level security;
grant select, insert, delete on public.friend_suggestion_dismissals to authenticated;
grant all on public.friend_suggestion_dismissals to service_role;

drop policy if exists friend_suggestion_dismissals_select on public.friend_suggestion_dismissals;
create policy friend_suggestion_dismissals_select on public.friend_suggestion_dismissals
  for select to authenticated using (user_id = auth.uid());
drop policy if exists friend_suggestion_dismissals_insert on public.friend_suggestion_dismissals;
create policy friend_suggestion_dismissals_insert on public.friend_suggestion_dismissals
  for insert to authenticated with check (user_id = auth.uid());
drop policy if exists friend_suggestion_dismissals_delete on public.friend_suggestion_dismissals;
create policy friend_suggestion_dismissals_delete on public.friend_suggestion_dismissals
  for delete to authenticated using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Shared helpers (service role only; the RPCs below are security definer)
-- ---------------------------------------------------------------------------

-- Everyone I must never be shown: people in a block with me (either way).
create or replace function public.social_blocked_ids(p_me uuid)
returns table (id uuid)
language sql stable security definer set search_path = public as $$
  select blocked_id from user_blocks where blocker_id = p_me
  union
  select blocker_id from user_blocks where blocked_id = p_me
$$;
revoke all on function public.social_blocked_ids(uuid) from public, anon, authenticated;
grant execute on function public.social_blocked_ids(uuid) to service_role;

-- A person who can be shown as a suggestion or as "may know": a real, named,
-- live account.
create or replace function public.social_listable(p public.profiles)
returns boolean
language sql stable set search_path = public as $$
  select nullif(btrim(p.full_name), '') is not null
     and p.banned_at is null
     and p.email not like '%@deleted.doorman'
     and p.email <> 'akshay.irudayaraj+dm-host@gmail.com'  -- Smoke host seed account
$$;
revoke all on function public.social_listable(public.profiles) from public, anon, authenticated;
grant execute on function public.social_listable(public.profiles) to service_role;

-- ---------------------------------------------------------------------------
-- 2. Friend suggestions with reasons
-- ---------------------------------------------------------------------------
drop function if exists public.get_friend_suggestions(int, int);

create or replace function public.get_friend_suggestions(
  p_offset int default 0, p_limit int default 20, p_reason text default null)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_me profiles%rowtype;
  v_offset int := greatest(0, coalesce(p_offset, 0));
  v_limit int := least(100, greatest(1, coalesce(p_limit, 20)));
  v_city text;
  v_out jsonb;
begin
  if v_uid is null then
    raise exception 'Unauthorized';
  end if;
  select * into v_me from profiles where id = v_uid;
  if not found then
    raise exception 'Unauthorized';
  end if;
  if p_reason is not null and p_reason not in ('mutual', 'going', 'night', 'city') then
    raise exception 'Unknown reason';
  end if;
  v_city := nullif(lower(btrim(v_me.location)), '');

  with my_edges as (
    select case when sender_id = v_uid then receiver_id else sender_id end as other, status, updated_at
    from friend_requests
    where v_uid in (sender_id, receiver_id) and status in ('accepted', 'pending')
  ),
  my_friends as (select other, updated_at from my_edges where status = 'accepted'),
  cand as (
    select p.*
    from profiles p
    where p.id <> v_uid
      and public.social_listable(p)
      and p.id not in (select other from my_edges)
      and p.id not in (select id from public.social_blocked_ids(v_uid))
      and p.id not in (select dismissed_id from friend_suggestion_dismissals where user_id = v_uid)
  ),
  -- Friends of my friends. `via` is the friend we share, most recent first.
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
    join profiles vp on vp.id = m.via_id
    group by m.cand_id
  ),
  -- Nights whose list I can see: I hold a ticket and the host shows names.
  my_nights as (
    select e.id as event_id, e.title, e.date,
           e.date >= (now() at time zone e.timezone)::date as upcoming,
           bool_or(g.status = 'checked_in' or g.checked_in_at is not null) as attended
    from guestlist_entries g
    join events e on e.id = g.event_id
    where (g.guest_user_id = v_uid or g.guest_email = v_me.email)
      and g.status in ('approved', 'invited', 'checked_in')
      and e.visibility = 'show_names'
      and e.status in ('published', 'completed')
    group by e.id, e.title, e.date, e.timezone
  ),
  their_nights as (
    select g.guest_user_id as cand_id, n.event_id, n.title, n.date, n.upcoming, n.attended as i_attended,
           bool_or(g.status = 'checked_in' or g.checked_in_at is not null) as they_attended
    from guestlist_entries g
    join my_nights n on n.event_id = g.event_id
    where g.guest_user_id is not null and g.guest_user_id <> v_uid
      and g.status in ('approved', 'invited', 'checked_in')
    group by g.guest_user_id, n.event_id, n.title, n.date, n.upcoming, n.attended
  ),
  going as (
    select distinct on (cand_id) cand_id, event_id, title
    from their_nights where upcoming
    order by cand_id, date, event_id
  ),
  night as (
    select distinct on (cand_id) cand_id, event_id, title
    from their_nights where not upcoming and i_attended and they_attended
    order by cand_id, date desc, event_id
  ),
  scored as (
    select c.id, c.email::text as email, c.full_name, c.avatar_url, c.instagram, c.snapchat,
           coalesce(m.n, 0) as mutual, coalesce(m.via, '[]'::jsonb) as via,
           go.event_id as going_id, go.title as going_title,
           ni.event_id as night_id, ni.title as night_title,
           (v_city is not null and lower(btrim(c.location)) = v_city) as same_city,
           nullif(btrim(c.location), '') as location
    from cand c
    left join mutuals m on m.cand_id = c.id
    left join going go on go.cand_id = c.id
    left join night ni on ni.cand_id = c.id
  ),
  filtered as (
    select f.*,
           -- The label on the row: two or more mutual friends say the most,
           -- then the same next night, one mutual friend, a past night, the city.
           case when f.mutual >= 2 then 'mutual'
                when f.going_id is not null then 'going'
                when f.mutual = 1 then 'mutual'
                when f.night_id is not null then 'night'
                when f.same_city then 'city'
           end as reason,
           row_number() over (order by
             least(f.mutual, 10) * 4
               + case when f.going_id is not null then 6 else 0 end
               + case when f.night_id is not null then 3 else 0 end
               + case when f.same_city then 1 else 0 end desc,
             (f.avatar_url is not null and f.avatar_url <> '') desc,
             md5(f.id::text || v_uid::text || current_date::text)) as rn
    from scored f
    where p_reason is null
       or (p_reason = 'mutual' and f.mutual > 0)
       or (p_reason = 'going' and f.going_id is not null)
       or (p_reason = 'night' and f.night_id is not null)
       or (p_reason = 'city' and f.same_city)
  )
  select jsonb_build_object(
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', x.id, 'email', x.email, 'full_name', x.full_name,
               'profile_picture', x.avatar_url, 'instagram', x.instagram,
               'snapchat', x.snapchat, 'mutual', x.mutual, 'via', x.via,
               'reason', x.reason,
               'event', case x.reason
                          when 'going' then jsonb_build_object('id', x.going_id, 'title', x.going_title)
                          when 'night' then jsonb_build_object('id', x.night_id, 'title', x.night_title)
                        end,
               'city', case when x.same_city then x.location end) order by x.rn)
      from filtered x
      where x.rn > v_offset and x.rn <= v_offset + v_limit), '[]'::jsonb),
    'total', (select count(*) from filtered),
    'counts', (select jsonb_build_object(
                 'mutual', count(*) filter (where mutual > 0),
                 'going', count(*) filter (where going_id is not null),
                 'night', count(*) filter (where night_id is not null),
                 'city', count(*) filter (where same_city))
               from scored))
  into v_out;

  return v_out || jsonb_build_object(
    'hasMore', v_offset + v_limit < (v_out ->> 'total')::int,
    'offset', v_offset);
end $$;

revoke all on function public.get_friend_suggestions(int, int, text) from public, anon;
grant execute on function public.get_friend_suggestions(int, int, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Discover feed
-- ---------------------------------------------------------------------------
create or replace function public.get_discover_feed()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_me profiles%rowtype;
  v_events jsonb;
begin
  if v_uid is null then
    raise exception 'Unauthorized';
  end if;
  select * into v_me from profiles where id = v_uid;
  if not found then
    raise exception 'Unauthorized';
  end if;

  with my_edges as (
    select case when sender_id = v_uid then receiver_id else sender_id end as other, status
    from friend_requests
    where v_uid in (sender_id, receiver_id) and status in ('accepted', 'pending')
  ),
  my_friends as (select other from my_edges where status = 'accepted'),
  blocked as (select id from public.social_blocked_ids(v_uid)),
  -- My entry per event: one that holds a ticket wins over any other.
  mine as (
    select distinct on (g.event_id) g.event_id, g.status
    from guestlist_entries g
    where g.guest_user_id = v_uid or g.guest_email = v_me.email
    order by g.event_id, (g.status in ('approved', 'invited', 'checked_in')) desc, g.created_at desc
  ),
  evs as (
    select e.*, mi.status as my_status,
           coalesce(mi.status in ('approved', 'invited', 'checked_in'), false) as holds,
           (e.is_public or e.discoverable)
             and not exists (select 1 from profiles hp where hp.id = e.host_id and hp.banned_at is not null) as on_discover
    from events e
    left join mine mi on mi.event_id = e.id
    where e.status = 'published'
      and e.date >= (now() at time zone e.timezone)::date
      and e.host_id not in (select id from blocked)
  ),
  shown as (
    select * from evs
    where on_discover or holds
    order by date, start_time nulls last, created_at
    limit 60
  ),
  -- Everyone holding a ticket for a shown night (accounts only).
  goers as (
    select distinct g.event_id, g.guest_user_id as uid
    from guestlist_entries g
    join shown s on s.id = g.event_id
    where g.guest_user_id is not null and g.guest_user_id <> v_uid
      and g.status in ('approved', 'invited', 'checked_in')
      and s.visibility = 'show_names'
  ),
  mutual_counts as (
    select case when fr.sender_id = mf.other then fr.receiver_id else fr.sender_id end as uid, count(*)::int as n
    from friend_requests fr
    join my_friends mf on fr.status = 'accepted' and mf.other in (fr.sender_id, fr.receiver_id)
    group by 1
  ),
  people as (
    select go.event_id, p.id, p.email, p.full_name, p.avatar_url,
           (p.id in (select other from my_friends)) as is_friend,
           coalesce(mc.n, 0) as mutual
    from goers go
    join profiles p on p.id = go.uid
    left join mutual_counts mc on mc.uid = p.id
    where public.social_listable(p)
      and p.id not in (select id from blocked)
  ),
  per_event as (
    select s.id,
           jsonb_build_object(
             'event', public.event_public_json(ev),
             'myStatus', s.my_status,
             'holdsTicket', s.holds,
             'onDiscover', s.on_discover,
             'fromPriceMinor', (
               select min(t.price_minor) from ticket_tiers t
               where t.event_id = s.id and public.tier_is_on_sale(t) and not t.door_only and t.price_minor > 0),
             'soldOut', s.is_paid
               and exists (select 1 from ticket_tiers t where t.event_id = s.id and not t.door_only)
               and not exists (
                 select 1 from ticket_tiers t
                 where t.event_id = s.id and not t.door_only and t.sales_status = 'open'
                   and (public.tier_is_on_sale(t) or t.release_at > now())),
             'friends', coalesce((
               select jsonb_agg(jsonb_build_object('email', pp.email, 'name', pp.full_name, 'picture', pp.avatar_url)
                                order by pp.full_name)
               from people pp where pp.event_id = s.id and pp.is_friend), '[]'::jsonb),
             -- Not friends yet and nothing pending: only where I can see the list.
             'mayKnow', case when s.holds then coalesce((
               select jsonb_agg(x.j order by x.mutual desc, x.name)
               from (
                 select jsonb_build_object('email', pp.email, 'name', pp.full_name, 'picture', pp.avatar_url,
                                           'mutual', pp.mutual) as j, pp.mutual, pp.full_name as name
                 from people pp
                 where pp.event_id = s.id and not pp.is_friend
                   and pp.id not in (select other from my_edges)
                   and pp.id not in (select dismissed_id from friend_suggestion_dismissals where user_id = v_uid)
                 order by pp.mutual desc, pp.full_name
                 limit 20
               ) x), '[]'::jsonb) else '[]'::jsonb end
           ) as j,
           s.date, s.start_time, s.created_at
    from shown s
    join events ev on ev.id = s.id
  )
  select coalesce(jsonb_agg(j order by date, start_time nulls last, created_at), '[]'::jsonb)
  into v_events
  from per_event;

  return jsonb_build_object('events', v_events);
end $$;

revoke all on function public.get_discover_feed() from public, anon;
grant execute on function public.get_discover_feed() to authenticated;
