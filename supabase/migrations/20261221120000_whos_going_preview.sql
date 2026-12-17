-- ===========================================================================
-- Who's going for people without a ticket.
--
-- get_event_attendees(p_event_id, p_offset, p_limit) keeps its signature and
-- everything it did for ticket holders and staff. What changes is the answer
-- to a signed-in viewer who holds no ticket (no entry, or one that is only
-- requested or waitlisted) on an event whose host shows names:
--
--   going_count  the same number everyone gets
--   attendees    still empty: the full list stays for ticket holders
--   preview      up to 3 people going, the ones most relevant to the viewer:
--                  friend   an accepted friend of the viewer
--                  mutual   friends in common (`mutual` = how many, `via` =
--                           the names of up to two of them)
--                  night    both were checked in at the same past night whose
--                           list the viewer could see (they held a ticket and
--                           the host showed names: the rule of
--                           get_friend_suggestions), `night` = its title
--                  null     nobody the viewer knows: people with a photo first
--   locked       true
--
-- Only accounts are previewed (an entry with no account has no profile), and
-- only real, named, live ones (social_listable). Never the viewer, never
-- anyone in a block with the viewer (either way). count_only and none are
-- unchanged.
-- ===========================================================================

create or replace function public.get_event_attendees(
  p_event_id uuid, p_offset int default 0, p_limit int default 50)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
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
      regexp_replace(coalesce(g.guest_name, g.guest_email), '\s*\(\d+ of \d+\)$', '') as name,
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
end $$;
