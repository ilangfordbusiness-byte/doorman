-- ===========================================================================
-- Home "Picked for you": the going count follows the event's Who's going
-- setting.
--
-- get_home_dashboard sent the suggested event's attendee count whatever the
-- host chose, so Home showed "N going" for events set to Names or Hidden. A
-- person with no ticket sees a count on the event page only when the event is
-- set to Count only (Names shows the count to ticket holders and staff only;
-- Hidden shows nothing). The suggestion is always for someone with no plan
-- for that event, so its attendeeCount is now null unless visibility is
-- 'count_only'. friendsGoing is unchanged.
-- ===========================================================================

create or replace function public.get_home_dashboard()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_me profiles%rowtype;
  v_event events%rowtype;
  v_sug events%rowtype;
  v_is_hosting boolean := false;
  v_friends_going jsonb := '[]'::jsonb;
  v_attendee_count int := 0;
  v_suggested jsonb := null;
  v_sug_friends jsonb := '[]'::jsonb;
  v_sug_count int := 0;
  v_sug_price int;
begin
  select * into v_me from profiles where id = auth.uid();
  if not found then
    raise exception 'Unauthorized';
  end if;

  -- Next upcoming: earliest non-cancelled event that is today-or-later on its
  -- own calendar, that I run (host, co-host, business team) or attend with a
  -- live entry.
  select e.* into v_event
  from events e
  where e.date >= (now() at time zone e.timezone)::date
    and e.status <> 'cancelled'
    and (
      public.home_runs_event(v_me.id, v_me.email, e.id, e.host_id, e.business_id)
      or exists (
        select 1 from guestlist_entries g
        where g.event_id = e.id
          and (g.guest_user_id = v_me.id or g.guest_email = v_me.email)
          and g.status in ('approved', 'invited', 'checked_in')
      )
    )
  order by e.date, e.start_time
  limit 1;

  if found then
    v_is_hosting := public.home_runs_event(v_me.id, v_me.email, v_event.id, v_event.host_id, v_event.business_id);

    select count(distinct g.guest_email) into v_attendee_count
    from guestlist_entries g
    where g.event_id = v_event.id
      and g.status in ('approved', 'invited', 'checked_in');

    v_friends_going := public.home_friends_going(v_me.id, v_event.id);
  else
    -- Nothing planned: suggest the soonest event on Discover.
    select e.* into v_sug
    from events e
    where e.date >= (now() at time zone e.timezone)::date
      and e.status = 'published'
      and (e.is_public or e.discoverable)
      and not public.home_runs_event(v_me.id, v_me.email, e.id, e.host_id, e.business_id)
      and not exists (
        select 1 from user_blocks b
        where b.blocker_id = v_me.id and b.blocked_id = e.host_id
      )
      and not exists (
        select 1 from guestlist_entries g
        where g.event_id = e.id
          and (g.guest_user_id = v_me.id or g.guest_email = v_me.email)
          and g.status in ('denied', 'revoked')
      )
    order by e.date, e.start_time nulls last, e.created_at
    limit 1;

    if found then
      -- Only a Count only event shows its count to people without a ticket.
      if v_sug.visibility = 'count_only' then
        select count(distinct g.guest_email) into v_sug_count
        from guestlist_entries g
        where g.event_id = v_sug.id
          and g.status in ('approved', 'invited', 'checked_in');
      else
        v_sug_count := null;
      end if;

      select min(t.price_minor) into v_sug_price
      from ticket_tiers t
      where t.event_id = v_sug.id
        and t.sales_status = 'open'
        and not t.door_only;

      v_sug_friends := public.home_friends_going(v_me.id, v_sug.id);

      v_suggested := jsonb_build_object(
        'event', public.event_public_json(v_sug),
        'friendsGoing', v_sug_friends,
        'attendeeCount', v_sug_count,
        'fromPriceMinor', v_sug_price
      );
    end if;
  end if;

  return jsonb_build_object(
    'user', jsonb_build_object(
      'email', v_me.email, 'phone', v_me.phone, 'full_name', v_me.full_name,
      'instagram', v_me.instagram, 'profile_picture', v_me.avatar_url),
    'event', case when v_event.id is null then null
                  else public.event_public_json(v_event) end,
    'isHosting', v_is_hosting,
    'friendsGoing', v_friends_going,
    'attendeeCount', v_attendee_count,
    'suggested', v_suggested
  );
end $$;
