-- ===========================================================================
-- Discover keeps a night on until 05:00 the next morning.
--
-- get_discover_feed listed events dated today or later on the event's own
-- clock, so a night starting at 23:00 left Discover at midnight while it was
-- still on and still selling tickets. A night now stays until 05:00 on the
-- day after its date (event's own clock): the date is compared with the
-- event's local time minus 5 hours. Nothing else in the function changes; the
-- body is copied from 20261219120000_discover_activity_social.sql.
-- ===========================================================================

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
      -- Until 05:00 the morning after, on the event's own clock.
      and e.date >= ((now() at time zone e.timezone) - interval '5 hours')::date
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
