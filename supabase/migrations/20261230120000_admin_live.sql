-- ===========================================================================
-- Admin > Live: one read for the live panel of an event night.
--
-- admin_live_event(p_event_id) returns, for one event, what the door and the
-- admins watch on the night (the panel polls it every few seconds through the
-- adminLive edge function):
--   event      title, date, times, timezone, currency, and the night's start
--              and end as timestamps (an end time at or before the start time
--              is the next morning)
--   door       on the list (approved, invited, checked in), checked in, still
--              to arrive, check-ins in the last 5 and 15 minutes, the last
--              check-in, check-ins per 5 minutes for the last 3 hours, and
--              who is scanning (each account or scanner link: total, last 15
--              minutes, last scan)
--   names      the last 100 people checked in, newest first
--   sales      paid tickets and money taken, tickets paid in the last hour,
--              and the last paid order (buyer's name, tier, amount)
--   health     database connections and their limit, queries running over a
--              second, failed background calls (pg_net) and failed cron runs
--              in the last 15 minutes
-- It returns null for an unknown event.
--
-- A hot aggregation read (docs/STANDARDS.md): one round trip, where an edge
-- function would need a dozen queries every few seconds. It reads guest names
-- and pg_stat_activity, so it is service-role only: the adminLive edge function
-- checks that the caller is an admin, then calls it. No client role can run it.
-- It changes nothing.
-- ===========================================================================

create or replace function public.admin_live_event(p_event_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_e public.events%rowtype;
  v_tz text;
  v_start timestamptz;
  v_end timestamptz;
  v_door jsonb;
  v_timeline jsonb;
  v_scanners jsonb;
  v_names jsonb;
  v_sales jsonb;
  v_last_buyer jsonb;
  v_health jsonb;
  v_bg_errors int;
  v_cron_failed int;
begin
  select * into v_e from public.events where id = p_event_id;
  if not found then
    return null;
  end if;

  v_tz := coalesce(nullif(v_e.timezone, ''), 'Europe/London');
  v_start := (v_e.date + v_e.start_time) at time zone v_tz;
  -- An end time at or before the start time is the next morning; no end time
  -- counts as six hours after the start.
  v_end := case
    when v_e.end_time is null then v_start + interval '6 hours'
    when v_e.end_time <= v_e.start_time then ((v_e.date + 1) + v_e.end_time) at time zone v_tz
    else (v_e.date + v_e.end_time) at time zone v_tz
  end;

  select jsonb_build_object(
           'on_list', count(*) filter (where g.status in ('approved', 'invited', 'checked_in')),
           'checked_in', count(*) filter (where g.status = 'checked_in'),
           'checkins_5m', count(*) filter (where g.status = 'checked_in' and g.checked_in_at > now() - interval '5 minutes'),
           'checkins_15m', count(*) filter (where g.status = 'checked_in' and g.checked_in_at > now() - interval '15 minutes'),
           'last_checkin_at', max(g.checked_in_at) filter (where g.status = 'checked_in'),
           'requested', count(*) filter (where g.status in ('requested', 'waitlist'))
         )
    into v_door
    from public.guestlist_entries g
   where g.event_id = p_event_id;

  -- Check-ins per 5 minutes, the last 36 buckets (3 hours), zeros included.
  select coalesce(jsonb_agg(jsonb_build_object('t', b.t, 'n', coalesce(c.n, 0)) order by b.t), '[]'::jsonb)
    into v_timeline
    from generate_series(
           date_bin('5 minutes', now(), timestamptz '2000-01-01') - interval '175 minutes',
           date_bin('5 minutes', now(), timestamptz '2000-01-01'),
           interval '5 minutes') as b(t)
    left join (
      select date_bin('5 minutes', g.checked_in_at, timestamptz '2000-01-01') as t, count(*)::int as n
        from public.guestlist_entries g
       where g.event_id = p_event_id and g.status = 'checked_in'
         and g.checked_in_at > now() - interval '3 hours'
       group by 1
    ) c on c.t = b.t;

  -- Who is scanning: one row per account and per scanner link.
  select coalesce(jsonb_agg(x.j order by x.last_at desc), '[]'::jsonb)
    into v_scanners
    from (
      select jsonb_build_object(
               'who', case
                 when g.checked_in_via_link is not null then 'Link: ' || coalesce(l.label, 'scanner link')
                 else coalesce(nullif(btrim(p.full_name), ''), 'Staff')
               end,
               'via_link', g.checked_in_via_link is not null,
               'total', count(*),
               'last_15m', count(*) filter (where g.checked_in_at > now() - interval '15 minutes'),
               'last_at', max(g.checked_in_at)
             ) as j,
             max(g.checked_in_at) as last_at
        from public.guestlist_entries g
        left join public.profiles p on p.id = g.checked_in_by
        left join public.event_door_links l on l.id = g.checked_in_via_link
       where g.event_id = p_event_id and g.status = 'checked_in'
       group by g.checked_in_by, g.checked_in_via_link, p.full_name, l.label
    ) x;

  select coalesce(jsonb_agg(x.j order by x.at desc), '[]'::jsonb)
    into v_names
    from (
      select jsonb_build_object(
               'name', coalesce(nullif(btrim(g.guest_name), ''), 'Guest'),
               'plus_one_name', case when g.plus_one and v_e.plus_one_allowed then g.plus_one_name end,
               'at', g.checked_in_at
             ) as j,
             g.checked_in_at as at
        from public.guestlist_entries g
       where g.event_id = p_event_id and g.status = 'checked_in'
       order by g.checked_in_at desc nulls last
       limit 100
    ) x;

  select jsonb_build_object(
           'tickets', coalesce(sum(o.quantity) filter (where o.status = 'paid'), 0),
           'gross_minor', coalesce(sum(o.paid_minor) filter (where o.status = 'paid'), 0),
           'tickets_1h', coalesce(sum(o.quantity) filter (where o.status = 'paid' and o.created_at > now() - interval '1 hour'), 0),
           'currency', v_e.currency
         )
    into v_sales
    from public.ticket_orders o
   where o.event_id = p_event_id;

  select jsonb_build_object(
           'name', coalesce(nullif(btrim(o.guest_name), ''), 'Guest'),
           'tier', t.name,
           'quantity', o.quantity,
           'paid_minor', o.paid_minor,
           'currency', o.currency,
           'at', o.created_at
         )
    into v_last_buyer
    from public.ticket_orders o
    left join public.ticket_tiers t on t.id = o.tier_id
   where o.event_id = p_event_id and o.status = 'paid'
   -- created_at, not updated_at: a later change to an old order (a refund
   -- note, a transfer) must not make it the latest buyer.
   order by o.created_at desc
   limit 1;

  -- pg_net and pg_cron are on every Supabase project; the reads are guarded
  -- so a stack without them still answers (with nulls).
  begin
    select count(*)::int into v_bg_errors
      from net._http_response
     where created > now() - interval '15 minutes'
       and (status_code >= 400 or error_msg is not null);
  exception when others then
    v_bg_errors := null;
  end;
  begin
    select count(*)::int into v_cron_failed
      from cron.job_run_details
     where start_time > now() - interval '15 minutes' and status = 'failed';
  exception when others then
    v_cron_failed := null;
  end;

  select jsonb_build_object(
           'connections', count(*) filter (where a.backend_type = 'client backend'),
           'max_connections', current_setting('max_connections')::int,
           'slow_queries', count(*) filter (
             where a.state = 'active' and a.backend_type = 'client backend'
               and a.pid <> pg_backend_pid()
               and a.usename is distinct from 'supabase_admin'
               and now() - a.query_start > interval '1 second'),
           'bg_errors_15m', v_bg_errors,
           'cron_failed_15m', v_cron_failed
         )
    into v_health
    from pg_stat_activity a;

  return jsonb_build_object(
    'event', jsonb_build_object(
      'id', v_e.id, 'title', v_e.title, 'date', v_e.date, 'start_time', v_e.start_time,
      'end_time', v_e.end_time, 'timezone', v_tz, 'currency', v_e.currency, 'status', v_e.status,
      'starts_at', v_start, 'ends_at', v_end),
    'door', v_door,
    'timeline', v_timeline,
    'scanners', v_scanners,
    'names', v_names,
    'sales', v_sales,
    'last_buyer', v_last_buyer,
    'health', v_health,
    'now', now()
  );
end $$;

revoke all on function public.admin_live_event(uuid) from public, anon, authenticated;
grant execute on function public.admin_live_event(uuid) to service_role;
