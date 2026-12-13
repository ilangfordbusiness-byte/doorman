-- Dashboard RPC test suite. Run against a FRESH db (supabase db reset) —
-- suggestion totals assume no other users exist.
-- Personas: alice hosts; bob approved guest; carol invited guest + pending
-- co-host; dave = bob's friend, not attending.
\set ON_ERROR_STOP on

create temp sequence t_pass;

create function pg_temp.impersonate(uid uuid, mail text) returns void
language plpgsql as $$
begin
  execute 'reset role';
  perform set_config('request.jwt.claims',
    json_build_object('sub', uid, 'email', mail, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
end $$;

create function pg_temp.go_anon() returns void
language plpgsql as $$
begin
  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);
  execute 'set local role anon';
end $$;

create function pg_temp.ok(msg text) returns void
language plpgsql security definer as $$
begin
  raise notice 'PASS %: %', lpad(nextval('pg_temp.t_pass')::text, 2, '0'), msg;
end $$;

do $test$
declare
  alice uuid := 'aaaaaaaa-1111-1111-1111-111111111111';
  bob   uuid := 'aaaaaaaa-2222-2222-2222-222222222222';
  carol uuid := 'aaaaaaaa-3333-3333-3333-333333333333';
  dave  uuid := 'aaaaaaaa-4444-4444-4444-444444444444';
  v_event uuid;
  v_bob_entry uuid;
  v_promoter uuid;
  v_tomorrow date := (now() at time zone 'Europe/London')::date + 1;
  v_far uuid;
  v_sug uuid;
  v_sug2 uuid;
  v_sug_entry uuid;
  v_dave_denied uuid;
  v_biz uuid := 'b12b12b1-0000-4000-8000-00000000b12b';
  r jsonb;
  v_count int;
begin
  -- ---- seed ----
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated',
         u.mail, '', now(), '{}', json_build_object('full_name', u.nm)::jsonb, now(), now()
  from (values (alice, 'alice@dash.dev', 'Alice Host'),
               (bob,   'bob@dash.dev',   'Bob Guest'),
               (carol, 'carol@dash.dev', 'Carol Invited'),
               (dave,  'dave@dash.dev',  'Dave Friend')) as u(id, mail, nm);

  insert into public.events (host_id, title, date, start_time, status, host_notes)
    values (alice, 'Rooftop Social', v_tomorrow, '20:00', 'published', 'secret note')
    returning id into v_event;

  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source, created_by)
    values (v_event, bob, 'bob@dash.dev', 'approved', 'manual', alice)
    returning id into v_bob_entry;
  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source, created_by)
    values (v_event, carol, 'carol@dash.dev', 'invited', 'manual', alice);

  -- friendships: bob-carol, bob-dave, alice-carol accepted; dave->alice pending
  insert into public.friend_requests (sender_id, receiver_id, status) values
    (bob, carol, 'accepted'), (bob, dave, 'accepted'),
    (alice, carol, 'accepted'), (dave, alice, 'pending');

  -- pending co-host invite for carol
  insert into public.event_co_hosts (event_id, email, user_id, status)
    values (v_event, 'carol@dash.dev', carol, 'pending');

  -- promoter with a known tracking code
  insert into public.promoters (event_id, name, email, commission_type, commission_percent, tracking_code,
                                discount_type, discount_percent, created_by)
    values (v_event, 'Promo Pete', 'pete@promoter.test', 'percent', 10, 'pete123', 'percent', 15, alice)
    returning id into v_promoter;

  -- pending transfer: bob -> dave
  insert into public.ticket_transfers (guestlist_entry_id, event_id, sender_id, recipient_email, recipient_id)
    values (v_bob_entry, v_event, bob, 'dave@dash.dev', dave);

  -- ---- home dashboard ----
  perform pg_temp.impersonate(bob, 'bob@dash.dev');
  r := public.get_home_dashboard();
  if r -> 'event' ->> 'id' <> v_event::text then raise exception 'FAIL: bob home event wrong: %', r; end if;
  if (r ->> 'isHosting')::boolean then raise exception 'FAIL: bob is not hosting'; end if;
  if (r ->> 'attendeeCount')::int <> 2 then raise exception 'FAIL: attendeeCount %, want 2', r ->> 'attendeeCount'; end if;
  perform pg_temp.ok('home: guest sees next event with attendee count');

  if jsonb_array_length(r -> 'friendsGoing') <> 1
     or r -> 'friendsGoing' -> 0 ->> 'email' <> 'carol@dash.dev' then
    raise exception 'FAIL: friendsGoing wrong: %', r -> 'friendsGoing';
  end if;
  perform pg_temp.ok('home: friendsGoing lists attending friends only');

  if (r -> 'event') ? 'staff_code' or (r -> 'event') ? 'host_notes' or (r -> 'event') ? 'invite_code' then
    raise exception 'FAIL: protected event fields leaked: %', r -> 'event';
  end if;
  perform pg_temp.ok('home: protected event fields not in payload');

  perform pg_temp.impersonate(alice, 'alice@dash.dev');
  r := public.get_home_dashboard();
  if not (r ->> 'isHosting')::boolean then raise exception 'FAIL: alice should be hosting'; end if;
  perform pg_temp.ok('home: host sees isHosting=true');
  if r -> 'suggested' is distinct from 'null'::jsonb then raise exception 'FAIL: host with a plan got a suggestion: %', r; end if;
  perform pg_temp.ok('home: no suggestion when you already have a plan');

  -- ---- home suggestion (no plans) ----
  -- carol hosts two public events; the soonest is suggested to dave (no plans),
  -- with his friend bob going, the cheapest open non-door tier as the price.
  execute 'reset role';
  insert into public.events (host_id, title, date, start_time, status, is_public, is_paid)
    values (carol, 'Soon Party', v_tomorrow, '21:00', 'published', true, true)
    returning id into v_sug;
  insert into public.events (host_id, title, date, start_time, status, is_public)
    values (carol, 'Later Rave', v_tomorrow + 3, '21:00', 'published', true)
    returning id into v_sug2;
  insert into public.events (host_id, title, date, start_time, status, is_public)
    values (carol, 'Draft Thing', v_tomorrow, '18:00', 'draft', true);
  insert into public.events (host_id, title, date, start_time, status, is_public, discoverable)
    values (carol, 'Private Unlisted', v_tomorrow, '18:00', 'published', false, false);
  insert into public.ticket_tiers (event_id, name, price_minor, quantity) values
    (v_sug, 'Early', 1500, 50), (v_sug, 'Standard', 2000, 50);
  insert into public.ticket_tiers (event_id, name, price_minor, quantity, sales_status) values
    (v_sug, 'Gone', 1000, 50, 'sold_out');
  insert into public.ticket_tiers (event_id, name, price_minor, quantity, door_only) values
    (v_sug, 'Door', 500, 50, true);
  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source, created_by)
    values (v_sug, bob, 'bob@dash.dev', 'approved', 'manual', carol)
    returning id into v_sug_entry;

  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  if r -> 'event' is distinct from 'null'::jsonb then raise exception 'FAIL: dave should have no plan: %', r; end if;
  if r -> 'suggested' -> 'event' ->> 'id' is distinct from v_sug::text then
    raise exception 'FAIL: dave suggestion should be the soonest listed event: %', r -> 'suggested';
  end if;
  perform pg_temp.ok('home: no plans -> soonest published Discover event suggested');
  if (r -> 'suggested' ->> 'fromPriceMinor')::int is distinct from 1500 then
    raise exception 'FAIL: fromPriceMinor %, want 1500 (open, non-door)', r -> 'suggested' ->> 'fromPriceMinor';
  end if;
  perform pg_temp.ok('home: suggestion price ignores sold-out and door tiers');
  -- Who's going = Names (the default): no count for someone without a ticket.
  if r -> 'suggested' -> 'attendeeCount' is distinct from 'null'::jsonb
     or jsonb_array_length(r -> 'suggested' -> 'friendsGoing') is distinct from 1
     or r -> 'suggested' -> 'friendsGoing' -> 0 ->> 'email' is distinct from 'bob@dash.dev' then
    raise exception 'FAIL: suggestion social wrong: %', r -> 'suggested';
  end if;
  perform pg_temp.ok('home: suggestion carries friends going, and no count when the event shows names');
  execute 'reset role';
  update public.events set visibility = 'count_only' where id = v_sug;
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  if (r -> 'suggested' ->> 'attendeeCount')::int is distinct from 1 then
    raise exception 'FAIL: count_only suggestion should carry the count: %', r -> 'suggested';
  end if;
  execute 'reset role';
  update public.events set visibility = 'none' where id = v_sug;
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  if r -> 'suggested' -> 'attendeeCount' is distinct from 'null'::jsonb then
    raise exception 'FAIL: hidden suggestion leaked the count: %', r -> 'suggested';
  end if;
  execute 'reset role';
  update public.events set visibility = 'show_names' where id = v_sug;
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  perform pg_temp.ok('home: suggestion count only when the event is set to Count only');
  if (r -> 'suggested' -> 'event') ? 'invite_code' or (r -> 'suggested' -> 'event') ? 'host_notes' then
    raise exception 'FAIL: protected fields in suggestion: %', r -> 'suggested';
  end if;
  perform pg_temp.ok('home: suggestion has no protected event fields');

  -- Turned away from the soonest one: the next is suggested instead.
  execute 'reset role';
  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source, created_by)
    values (v_sug, dave, 'dave@dash.dev', 'denied', 'manual', carol)
    returning id into v_dave_denied;
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  if r -> 'suggested' -> 'event' ->> 'id' is distinct from v_sug2::text
     or r -> 'suggested' -> 'fromPriceMinor' is distinct from 'null'::jsonb then
    raise exception 'FAIL: denied event should be skipped: %', r -> 'suggested';
  end if;
  perform pg_temp.ok('home: events you were turned away from are not suggested');

  -- Accepted co-host of the next one: it's dave's plan (hosting), not a suggestion.
  execute 'reset role';
  insert into public.event_co_hosts (event_id, email, user_id, status)
    values (v_sug2, 'dave@dash.dev', dave, 'accepted');
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  if r -> 'event' ->> 'id' is distinct from v_sug2::text
     or (r ->> 'isHosting')::boolean is distinct from true
     or r -> 'suggested' is distinct from 'null'::jsonb then
    raise exception 'FAIL: co-host should be hosting, not suggested: %', r;
  end if;
  perform pg_temp.ok('home: an accepted co-host is hosting, never suggested their own event');
  execute 'reset role';
  delete from public.event_co_hosts where event_id = v_sug2 and email = 'dave@dash.dev';

  -- Business team member: the business's event is their plan (hosting).
  insert into public.business_accounts (id, owner_id, business_email, business_name)
    values (v_biz, carol, 'carol@dash.dev', 'Carol Co');
  insert into public.business_members (business_id, email, user_id, status)
    values (v_biz, 'dave@dash.dev', dave, 'accepted');
  update public.events set business_id = v_biz where id = v_sug2;
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  if r -> 'event' ->> 'id' is distinct from v_sug2::text
     or (r ->> 'isHosting')::boolean is distinct from true then
    raise exception 'FAIL: business team member should be hosting: %', r;
  end if;
  perform pg_temp.ok('home: a business team member is hosting the business''s event');
  execute 'reset role';
  update public.events set business_id = null where id = v_sug2;
  delete from public.business_members where business_id = v_biz;
  delete from public.business_accounts where id = v_biz;
  perform pg_temp.impersonate(dave, 'dave@dash.dev');

  -- Blocked host: nothing of theirs is suggested.
  execute 'reset role';
  insert into public.user_blocks (blocker_id, blocked_id) values (dave, carol);
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_home_dashboard();
  if r -> 'suggested' is distinct from 'null'::jsonb then raise exception 'FAIL: blocked host suggested: %', r -> 'suggested'; end if;
  perform pg_temp.ok('home: events from hosts you blocked are not suggested');

  -- Tidy up so the later checks see the original fixtures.
  execute 'reset role';
  delete from public.user_blocks where blocker_id = dave and blocked_id = carol;
  delete from public.events where host_id = carol;
  perform pg_temp.impersonate(alice, 'alice@dash.dev');

  -- ---- per-event time zone ----
  -- An event dated "today" in a zone 12h behind UTC is upcoming on its own
  -- calendar even once London has moved to the next day; it must be alice's
  -- next event (its date is never later than Rooftop Social's tomorrow).
  insert into public.events (host_id, title, date, start_time, timezone, status)
    values (alice, 'Late Zone', (now() at time zone 'Etc/GMT+12')::date, '20:00', 'Etc/GMT+12', 'published')
    returning id into v_far;
  r := public.get_home_dashboard();
  if r -> 'event' ->> 'id' <> v_far::text or r -> 'event' ->> 'timezone' <> 'Etc/GMT+12' then
    raise exception 'FAIL: zone-aware upcoming wrong: %', r -> 'event';
  end if;
  perform pg_temp.ok('home: upcoming is judged in the event''s own time zone');

  begin
    insert into public.events (host_id, title, date, start_time, timezone, status)
      values (alice, 'Bad Zone', v_tomorrow, '20:00', 'Mars/Olympus_Mons', 'draft');
    raise exception 'FAIL: invalid time zone accepted' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('events.timezone must be a real IANA zone');
  end;

  -- ---- guest dashboard ----
  perform pg_temp.impersonate(bob, 'bob@dash.dev');
  r := public.get_guest_dashboard();
  if jsonb_array_length(r -> 'inviteEvents') <> 1
     or r -> 'inviteEvents' -> 0 ->> 'guestStatus' <> 'approved'
     or r -> 'inviteEvents' -> 0 ->> 'entryId' <> v_bob_entry::text then
    raise exception 'FAIL: bob inviteEvents wrong: %', r -> 'inviteEvents';
  end if;
  if jsonb_array_length(r -> 'transfers' -> 'outgoing') <> 1
     or r -> 'transfers' -> 'outgoing' -> 0 ->> 'event_title' <> 'Rooftop Social' then
    raise exception 'FAIL: bob outgoing transfers wrong: %', r -> 'transfers';
  end if;
  perform pg_temp.ok('guest hub: invites + outgoing transfers resolved');

  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_guest_dashboard();
  if jsonb_array_length(r -> 'transfers' -> 'incoming') <> 1
     or r -> 'transfers' -> 'incoming' -> 0 ->> 'sender_name' <> 'Bob Guest' then
    raise exception 'FAIL: dave incoming transfers wrong: %', r -> 'transfers';
  end if;
  perform pg_temp.ok('guest hub: incoming transfer with sender profile join');

  -- ---- notifications ----
  perform pg_temp.impersonate(carol, 'carol@dash.dev');
  r := public.get_notifications();
  if (r -> 'counts' ->> 'coHost')::int <> 1
     or (r -> 'counts' ->> 'eventInvites')::int <> 1
     or r -> 'coHostInvites' -> 0 ->> 'title' <> 'Rooftop Social'
     or r -> 'coHostInvites' -> 0 ->> 'host_name' <> 'Alice Host' then
    raise exception 'FAIL: carol notifications wrong: %', r;
  end if;
  perform pg_temp.ok('notifications: co-host invite + event invite counts');

  perform pg_temp.impersonate(alice, 'alice@dash.dev');
  r := public.get_notifications();
  if (r -> 'counts' ->> 'friendRequests')::int <> 1 then
    raise exception 'FAIL: alice friendRequests wrong: %', r;
  end if;
  perform pg_temp.ok('notifications: pending friend request count');

  -- ---- friend suggestions ----
  perform pg_temp.impersonate(bob, 'bob@dash.dev');
  r := public.get_friend_suggestions(0, 50);
  -- alice must rank first (mutual=1 via shared friend carol); bob's friends
  -- (carol, dave) must be excluded. Other suites' users may also appear, so
  -- assertions are membership-based, not totals.
  if r -> 'items' -> 0 ->> 'email' <> 'alice@dash.dev'
     or (r -> 'items' -> 0 ->> 'mutual')::int <> 1 then
    raise exception 'FAIL: bob suggestions wrong: %', r;
  end if;
  if jsonb_path_exists(r -> 'items', '$[*] ? (@.email == "carol@dash.dev" || @.email == "dave@dash.dev")') then
    raise exception 'FAIL: friends leaked into suggestions: %', r;
  end if;
  perform pg_temp.ok('suggestions: excludes friends/pending, ranks by mutuals (carol shared)');

  -- ---- promoter link resolution (anonymous) ----
  perform pg_temp.go_anon();
  r := public.resolve_promoter_ref(v_event, 'pete123', true);
  if not (r ->> 'valid')::boolean
     or r -> 'promoter' ->> 'name' <> 'Promo Pete'
     or (r -> 'promoter' ->> 'discount_percent')::numeric <> 15 then
    raise exception 'FAIL: promoter resolve wrong: %', r;
  end if;
  r := public.resolve_promoter_ref(v_event, 'nope', false);
  if (r ->> 'valid')::boolean then raise exception 'FAIL: bad code resolved'; end if;
  perform pg_temp.ok('promoter link: anon resolve + bad code rejected');

  execute 'reset role';
  select clicks into v_count from public.promoters where id = v_promoter;
  if v_count <> 1 then raise exception 'FAIL: click count %, want 1', v_count; end if;
  perform pg_temp.ok('promoter link: click counted once');

  -- ---- phone normalization + phone-matched invites ----
  if public.normalize_phone('07700 900123') <> '+447700900123'
     or public.normalize_phone('+44 7700 900-123') <> '+447700900123'
     or public.normalize_phone('00447700900123') <> '+447700900123'
     or public.normalize_phone('7700900123') <> '+447700900123'
     or public.normalize_phone('12025550123') <> '+12025550123'
     or public.normalize_phone('not a phone') <> 'not a phone'
     or public.normalize_phone('2079460000') <> '2079460000' then
    raise exception 'FAIL: normalize_phone rules wrong';
  end if;
  perform pg_temp.ok('normalize_phone: E.164 canonicalization rules');

  update public.profiles set phone = public.normalize_phone('07700 900123') where id = dave;
  if (select phone from public.profiles where id = dave) <> '+447700900123' then
    raise exception 'FAIL: dave phone stored un-normalized: %',
      (select phone from public.profiles where id = dave);
  end if;
  -- phone-only entry: no user_id, email that is nobody's — only the phone
  -- arm of get_guest_dashboard can match it
  insert into public.guestlist_entries (event_id, guest_email, guest_phone, guest_name, status, source, created_by)
    values (v_event, 'nobody@dash.dev', '+447700900123', 'Dave ByPhone', 'invited', 'manual', alice);
  perform pg_temp.impersonate(dave, 'dave@dash.dev');
  r := public.get_guest_dashboard();
  if not jsonb_path_exists(r -> 'inviteEvents', '$[*] ? (@.guestStatus == "invited")') then
    raise exception 'FAIL: phone-matched invite missing: %', r -> 'inviteEvents';
  end if;
  perform pg_temp.ok('guest hub: invite matched via normalized phone');

  execute 'reset role';
  raise notice '';
  raise notice 'ALL % CHECKS PASSED', currval('pg_temp.t_pass');
end $test$;
