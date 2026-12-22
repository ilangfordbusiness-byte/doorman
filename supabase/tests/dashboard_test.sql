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

-- ===========================================================================
-- Discover and Activity: friend suggestions with reasons, hidden suggestions,
-- and the Discover feed (friends / people you may know going, prices).
-- Personas (all fictional): uma is the viewer. vic is her friend. wes is vic's
-- friend (one mutual). xan holds a ticket for uma's next night. yas was
-- checked in at a past night with her. zed lives in her city. ban (banned),
-- nameless, blk (blocks uma), dis (hidden by uma) are vic's friends and must
-- never show. pen has a pending request from uma. hid is only on a Count only
-- night. hoa hosts.
-- ===========================================================================
do $social$
declare
  uma uuid := 'cccccccc-0000-4000-8000-000000000001';
  vic uuid := 'cccccccc-0000-4000-8000-000000000002';
  wes uuid := 'cccccccc-0000-4000-8000-000000000003';
  xan uuid := 'cccccccc-0000-4000-8000-000000000004';
  yas uuid := 'cccccccc-0000-4000-8000-000000000005';
  zed uuid := 'cccccccc-0000-4000-8000-000000000006';
  ban uuid := 'cccccccc-0000-4000-8000-000000000007';
  non uuid := 'cccccccc-0000-4000-8000-000000000008';
  blk uuid := 'cccccccc-0000-4000-8000-000000000009';
  dis uuid := 'cccccccc-0000-4000-8000-00000000000a';
  pen uuid := 'cccccccc-0000-4000-8000-00000000000b';
  hoa uuid := 'cccccccc-0000-4000-8000-00000000000c';
  hid uuid := 'cccccccc-0000-4000-8000-00000000000d';
  v_today date := (now() at time zone 'Europe/London')::date;
  ev_up uuid; ev_hidden uuid; ev_other uuid; ev_past uuid;
  ev_priv uuid; ev_priv2 uuid; ev_sold uuid; ev_blk uuid;
  r jsonb;
  it jsonb;
  n int;
begin
  -- ---- seed ----
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated',
         u.mail, '', now(), '{}', json_build_object('full_name', u.nm)::jsonb, now(), now()
  from (values (uma, 'uma@social.dev', 'Uma Social'), (vic, 'vic@social.dev', 'Vic Social'),
               (wes, 'wes@social.dev', 'Wes Social'), (xan, 'xan@social.dev', 'Xan Social'),
               (yas, 'yas@social.dev', 'Yas Social'), (zed, 'zed@social.dev', 'Zed Social'),
               (ban, 'ban@social.dev', 'Ban Social'), (non, 'non@social.dev', ''),
               (blk, 'blk@social.dev', 'Blk Social'), (dis, 'dis@social.dev', 'Dis Social'),
               (pen, 'pen@social.dev', 'Pen Social'), (hoa, 'hoa@social.dev', 'Hoa Host'),
               (hid, 'hid@social.dev', 'Hid Social')) as u(id, mail, nm);

  update public.profiles set location = 'Bristol' where id = uma;
  update public.profiles set location = ' bristol ' where id = zed;
  update public.profiles set banned_at = now() where id = ban;

  insert into public.friend_requests (sender_id, receiver_id, status) values
    (uma, vic, 'accepted'), (vic, wes, 'accepted'), (vic, ban, 'accepted'),
    (vic, non, 'accepted'), (vic, blk, 'accepted'), (vic, dis, 'accepted'),
    (uma, pen, 'pending');
  insert into public.user_blocks (blocker_id, blocked_id) values (blk, uma);

  insert into public.events (host_id, title, date, start_time, status, is_public, is_paid)
    values (hoa, 'Social Up', v_today + 3, '22:00', 'published', true, true) returning id into ev_up;
  insert into public.events (host_id, title, date, start_time, status, is_public, visibility)
    values (hoa, 'Social Hidden', v_today + 2, '22:00', 'published', true, 'count_only') returning id into ev_hidden;
  insert into public.events (host_id, title, date, start_time, status, is_public)
    values (hoa, 'Social Other', v_today + 4, '22:00', 'published', true) returning id into ev_other;
  insert into public.events (host_id, title, date, start_time, status, is_public)
    values (hoa, 'Social Past', v_today - 5, '22:00', 'published', true) returning id into ev_past;
  insert into public.events (host_id, title, date, start_time, status, is_public, discoverable)
    values (hoa, 'Social Private', v_today + 5, '22:00', 'published', false, false) returning id into ev_priv;
  insert into public.events (host_id, title, date, start_time, status, is_public, discoverable)
    values (hoa, 'Social Private Two', v_today + 5, '22:00', 'published', false, false) returning id into ev_priv2;
  insert into public.events (host_id, title, date, start_time, status, is_public, is_paid)
    values (hoa, 'Social Sold', v_today + 6, '22:00', 'published', true, true) returning id into ev_sold;
  insert into public.events (host_id, title, date, start_time, status, is_public)
    values (blk, 'Social Blocked Host', v_today + 3, '22:00', 'published', true) returning id into ev_blk;

  insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (ev_up, 'GA', 1200, 100);
  insert into public.ticket_tiers (event_id, name, price_minor, quantity, door_only) values (ev_up, 'Door', 500, 100, true);
  insert into public.ticket_tiers (event_id, name, price_minor, quantity, sales_status) values
    (ev_up, 'Gone', 800, 100, 'sold_out'), (ev_sold, 'GA', 1000, 10, 'sold_out');

  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source, created_by)
  select e, u, m, s, 'manual', hoa
  from (values
    (ev_up, uma, 'uma@social.dev', 'approved'), (ev_up, vic, 'vic@social.dev', 'approved'),
    (ev_up, xan, 'xan@social.dev', 'approved'), (ev_up, ban, 'ban@social.dev', 'approved'),
    (ev_up, dis, 'dis@social.dev', 'approved'), (ev_up, pen, 'pen@social.dev', 'approved'),
    (ev_hidden, uma, 'uma@social.dev', 'approved'), (ev_hidden, vic, 'vic@social.dev', 'approved'),
    (ev_hidden, hid, 'hid@social.dev', 'approved'),
    (ev_other, vic, 'vic@social.dev', 'approved'), (ev_other, xan, 'xan@social.dev', 'approved'),
    (ev_priv, uma, 'uma@social.dev', 'invited')) as v(e, u, m, s);
  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source, created_by, checked_in_at)
    values (ev_past, uma, 'uma@social.dev', 'checked_in', 'manual', hoa, now() - interval '5 days'),
           (ev_past, yas, 'yas@social.dev', 'checked_in', 'manual', hoa, now() - interval '5 days');

  -- ---- hidden suggestions: owner-only ----
  perform pg_temp.impersonate(uma, 'uma@social.dev');
  insert into public.friend_suggestion_dismissals (dismissed_id) values (dis);
  select count(*) into n from public.friend_suggestion_dismissals;
  if n <> 1 then raise exception 'FAIL: uma sees % hidden rows, want 1', n; end if;
  perform pg_temp.impersonate(vic, 'vic@social.dev');
  select count(*) into n from public.friend_suggestion_dismissals;
  if n <> 0 then raise exception 'FAIL: vic reads uma''s hidden suggestions'; end if;
  begin
    insert into public.friend_suggestion_dismissals (user_id, dismissed_id) values (uma, wes);
    raise exception 'FAIL: vic hid a suggestion for uma' using errcode = 'assert_failure';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';
  if has_table_privilege('anon', 'public.friend_suggestion_dismissals', 'select')
     or has_table_privilege('anon', 'public.friend_suggestion_dismissals', 'insert') then
    raise exception 'FAIL: anon can use friend_suggestion_dismissals';
  end if;
  if has_function_privilege('anon', 'public.get_discover_feed()', 'execute')
     or has_function_privilege('anon', 'public.get_friend_suggestions(int, int, text)', 'execute') then
    raise exception 'FAIL: anon can call the social RPCs';
  end if;
  perform pg_temp.ok('hidden suggestions: owner-only rows; anon has no access');

  -- ---- suggestions with reasons ----
  perform pg_temp.impersonate(uma, 'uma@social.dev');
  r := public.get_friend_suggestions(0, 100);

  it := jsonb_path_query_first(r -> 'items', '$[*] ? (@.email == "wes@social.dev")');
  if it is null or it ->> 'reason' <> 'mutual' or (it ->> 'mutual')::int <> 1
     or it -> 'via' ->> 0 <> 'Vic Social' or it ->> 'id' <> wes::text then
    raise exception 'FAIL: wes should be a mutual suggestion via Vic: %', it;
  end if;
  perform pg_temp.ok('suggestions: mutual friend with the friend''s name');

  it := jsonb_path_query_first(r -> 'items', '$[*] ? (@.email == "xan@social.dev")');
  if it is null or it ->> 'reason' <> 'going' or it -> 'event' ->> 'id' <> ev_up::text then
    raise exception 'FAIL: xan should be "going to Social Up": %', it;
  end if;
  it := jsonb_path_query_first(r -> 'items', '$[*] ? (@.email == "hid@social.dev")');
  if it is null or it ->> 'reason' is not null then
    raise exception 'FAIL: a Count only night must not give a reason: %', it;
  end if;
  perform pg_temp.ok('suggestions: same upcoming night only when the list shows names');

  it := jsonb_path_query_first(r -> 'items', '$[*] ? (@.email == "yas@social.dev")');
  if it is null or it ->> 'reason' <> 'night' or it -> 'event' ->> 'id' <> ev_past::text then
    raise exception 'FAIL: yas should be "also at Social Past": %', it;
  end if;
  perform pg_temp.ok('suggestions: checked in at the same past night');

  it := jsonb_path_query_first(r -> 'items', '$[*] ? (@.email == "zed@social.dev")');
  if it is null or it ->> 'reason' <> 'city' or it ->> 'city' <> 'bristol' then
    raise exception 'FAIL: zed should be "also in bristol": %', it;
  end if;
  perform pg_temp.ok('suggestions: same city, ignoring case and spaces');

  if jsonb_path_exists(r -> 'items', '$[*] ? (@.email == "vic@social.dev" || @.email == "ban@social.dev"
       || @.email == "non@social.dev" || @.email == "blk@social.dev" || @.email == "dis@social.dev"
       || @.email == "pen@social.dev" || @.email == "uma@social.dev")') then
    raise exception 'FAIL: friend, banned, nameless, blocked, hidden, pending or self suggested: %', r -> 'items';
  end if;
  perform pg_temp.ok('suggestions: no friends, pending, banned, nameless, blocked, hidden or self');

  -- The strongest first: wes (mutual 1 = 4) and xan (going = 6) above zed (city = 1).
  if (select min(o) from jsonb_array_elements(r -> 'items') with ordinality a(v, o)
        where v ->> 'email' = 'xan@social.dev')
     > (select min(o) from jsonb_array_elements(r -> 'items') with ordinality a(v, o)
        where v ->> 'email' = 'zed@social.dev') then
    raise exception 'FAIL: suggestion order wrong: %', r -> 'items';
  end if;
  perform pg_temp.ok('suggestions: ranked by signal strength');

  r := public.get_friend_suggestions(0, 100, 'night');
  if not jsonb_path_exists(r -> 'items', '$[*] ? (@.email == "yas@social.dev")')
     or jsonb_path_exists(r -> 'items', '$[*] ? (@.email == "wes@social.dev" || @.email == "zed@social.dev")')
     or (r -> 'counts' ->> 'night')::int < 1 or (r -> 'counts' ->> 'city')::int < 1
     or (r ->> 'total')::int <> jsonb_array_length(r -> 'items') then
    raise exception 'FAIL: reason filter wrong: %', r;
  end if;
  r := public.get_friend_suggestions(0, 1);
  if jsonb_array_length(r -> 'items') <> 1 or not (r ->> 'hasMore')::boolean then
    raise exception 'FAIL: suggestion paging wrong: %', r;
  end if;
  begin
    perform public.get_friend_suggestions(0, 10, 'astrology');
    raise exception 'FAIL: unknown reason accepted' using errcode = 'assert_failure';
  exception when raise_exception then null;
  end;
  perform pg_temp.ok('suggestions: reason filter, counts and paging');

  -- ---- Discover feed ----
  r := public.get_discover_feed();

  it := jsonb_path_query_first(r -> 'events', '$[*] ? (@.event.id == $id)', jsonb_build_object('id', ev_up));
  if it is null or not (it ->> 'onDiscover')::boolean or it ->> 'myStatus' <> 'approved'
     or (it ->> 'fromPriceMinor')::int <> 1200 or (it ->> 'soldOut')::boolean
     or not jsonb_path_exists(it -> 'friends', '$[*] ? (@.email == "vic@social.dev")')
     or not jsonb_path_exists(it -> 'mayKnow', '$[*] ? (@.email == "xan@social.dev")') then
    raise exception 'FAIL: Social Up wrong: %', it;
  end if;
  if jsonb_path_exists(it -> 'mayKnow', '$[*] ? (@.email == "ban@social.dev" || @.email == "dis@social.dev"
       || @.email == "pen@social.dev" || @.email == "vic@social.dev" || @.email == "uma@social.dev")') then
    raise exception 'FAIL: may-know list leaks: %', it -> 'mayKnow';
  end if;
  perform pg_temp.ok('discover: my night with friends, people I may know and the cheapest ticket on sale');

  it := jsonb_path_query_first(r -> 'events', '$[*] ? (@.event.id == $id)', jsonb_build_object('id', ev_hidden));
  if it is null or jsonb_array_length(it -> 'friends') <> 0 or jsonb_array_length(it -> 'mayKnow') <> 0 then
    raise exception 'FAIL: a Count only night shows names: %', it;
  end if;
  it := jsonb_path_query_first(r -> 'events', '$[*] ? (@.event.id == $id)', jsonb_build_object('id', ev_other));
  if it is null or not jsonb_path_exists(it -> 'friends', '$[*] ? (@.email == "vic@social.dev")')
     or jsonb_array_length(it -> 'mayKnow') <> 0 or it ->> 'myStatus' is not null then
    raise exception 'FAIL: a night without my ticket must show friends only: %', it;
  end if;
  perform pg_temp.ok('discover: names follow Who''s going; non-friends only where I hold a ticket');

  it := jsonb_path_query_first(r -> 'events', '$[*] ? (@.event.id == $id)', jsonb_build_object('id', ev_priv));
  if it is null or (it ->> 'onDiscover')::boolean or it ->> 'myStatus' <> 'invited' then
    raise exception 'FAIL: my private invite missing or listed on Discover: %', it;
  end if;
  if jsonb_path_exists(r -> 'events', '$[*] ? (@.event.id == $a || @.event.id == $b || @.event.id == $c)',
       jsonb_build_object('a', ev_priv2, 'b', ev_past, 'c', ev_blk)) then
    raise exception 'FAIL: private, past or blocked-host night listed: %', r;
  end if;
  it := jsonb_path_query_first(r -> 'events', '$[*] ? (@.event.id == $id)', jsonb_build_object('id', ev_sold));
  if it is null or not (it ->> 'soldOut')::boolean or it ->> 'fromPriceMinor' is not null then
    raise exception 'FAIL: sold out night wrong: %', it;
  end if;
  perform pg_temp.ok('discover: private invites included, others, past and blocked hosts left out, sold out flagged');

  -- ---- Who's going without a ticket (20261221120000_whos_going_preview.sql) ----
  -- wes holds no ticket for Social Up. vic is his friend; uma and dis are
  -- friends of vic (one in common each); xan and pen are strangers; ban is banned.
  perform pg_temp.impersonate(wes, 'wes@social.dev');
  r := public.get_event_attendees(ev_up, 0, 10);
  if not (r ->> 'locked')::boolean or jsonb_array_length(r -> 'attendees') <> 0
     or (r ->> 'going_count')::int <> 6 or jsonb_array_length(r -> 'preview') <> 3 then
    raise exception 'FAIL: no-ticket answer wrong: %', r;
  end if;
  if r -> 'preview' -> 0 ->> 'email' <> 'vic@social.dev' or r -> 'preview' -> 0 ->> 'reason' <> 'friend'
     or r -> 'preview' -> 1 ->> 'reason' <> 'mutual' or r -> 'preview' -> 2 ->> 'reason' <> 'mutual'
     or (r -> 'preview' -> 1 ->> 'mutual')::int <> 1 or r -> 'preview' -> 1 -> 'via' ->> 0 <> 'Vic Social'
     or not jsonb_path_exists(r -> 'preview', '$[*] ? (@.email == "uma@social.dev")')
     or not jsonb_path_exists(r -> 'preview', '$[*] ? (@.email == "dis@social.dev")') then
    raise exception 'FAIL: no-ticket preview order or reasons wrong: %', r -> 'preview';
  end if;
  -- hid knows nobody going: still three people, with no reason.
  perform pg_temp.impersonate(hid, 'hid@social.dev');
  r := public.get_event_attendees(ev_up, 0, 10);
  if jsonb_array_length(r -> 'preview') <> 3
     or jsonb_path_exists(r -> 'preview', '$[*] ? (@.reason != null)')
     or jsonb_path_exists(r -> 'preview', '$[*] ? (@.email == "ban@social.dev")') then
    raise exception 'FAIL: knows-nobody preview wrong: %', r -> 'preview';
  end if;
  perform pg_temp.ok('who''s going, no ticket: count, then a friend, a friend in common, then anyone; rest locked');

  -- blk blocked uma: she is never in blk's preview.
  perform pg_temp.impersonate(blk, 'blk@social.dev');
  r := public.get_event_attendees(ev_up, 0, 10);
  if jsonb_path_exists(r -> 'preview', '$[*] ? (@.email == "uma@social.dev" || @.email == "ban@social.dev")')
     or r -> 'preview' -> 0 ->> 'email' <> 'vic@social.dev' then
    raise exception 'FAIL: blocked or banned person previewed: %', r -> 'preview';
  end if;
  -- yas was checked in at Social Past with uma.
  perform pg_temp.impersonate(yas, 'yas@social.dev');
  r := public.get_event_attendees(ev_up, 0, 10);
  if r -> 'preview' -> 0 ->> 'email' <> 'uma@social.dev' or r -> 'preview' -> 0 ->> 'reason' <> 'night'
     or r -> 'preview' -> 0 ->> 'night' <> 'Social Past' then
    raise exception 'FAIL: past night together not ranked first: %', r -> 'preview';
  end if;
  perform pg_temp.ok('who''s going, no ticket: blocks and banned left out; a past night together counts');

  -- Count only gives the number and no names; a ticket holder still gets the list.
  perform pg_temp.impersonate(wes, 'wes@social.dev');
  r := public.get_event_attendees(ev_hidden, 0, 10);
  if r ? 'preview' or jsonb_array_length(r -> 'attendees') <> 0 or (r ->> 'going_count')::int <> 3 then
    raise exception 'FAIL: count only leaks names: %', r;
  end if;
  perform pg_temp.impersonate(uma, 'uma@social.dev');
  r := public.get_event_attendees(ev_up, 0, 10);
  if r ? 'locked' or jsonb_array_length(r -> 'attendees') < 4 then
    raise exception 'FAIL: ticket holder lost the full list: %', r;
  end if;
  perform pg_temp.ok('who''s going: count only unchanged; ticket holders keep the full list');

  execute 'reset role';
  raise notice 'SOCIAL CHECKS PASSED';
end $social$;

-- ---------------------------------------------------------------------------
-- Invites badge (20261220120000_upcoming_invite_count.sql): counts.eventInvites
-- counts only 'invited' entries for published nights on today or later in the
-- event's own zone. Past, cancelled and draft nights, and held tickets that
-- are not 'invited', are left out. Then the activity feed
-- (20261220130000_fix_activity_feed.sql).
-- ---------------------------------------------------------------------------
do $badge$
declare
  gst uuid := 'cccccccc-0000-4000-8000-0000000000b1';
  hst uuid := 'cccccccc-0000-4000-8000-0000000000b2';
  v_today date := (now() at time zone 'Europe/London')::date;
  ev_up uuid; ev_far uuid; ev_past uuid; ev_cxl uuid; ev_draft uuid; ev_held uuid;
  r jsonb;
begin
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated',
         u.mail, '', now(), '{}', json_build_object('full_name', u.nm)::jsonb, now(), now()
  from (values (gst, 'gst@badge.dev', 'Badge Guest'), (hst, 'hst@badge.dev', 'Badge Host')) as u(id, mail, nm);

  insert into public.events (host_id, title, date, start_time, status)
    values (hst, 'Badge Upcoming', v_today + 2, '22:00', 'published') returning id into ev_up;
  -- Today on a clock 12 hours behind UTC: still upcoming there even when the
  -- date has already moved on in London.
  insert into public.events (host_id, title, date, start_time, timezone, status)
    values (hst, 'Badge Late Zone', (now() at time zone 'Etc/GMT+12')::date, '22:00', 'Etc/GMT+12', 'published')
    returning id into ev_far;
  insert into public.events (host_id, title, date, start_time, status)
    values (hst, 'Badge Past', v_today - 9, '22:00', 'published') returning id into ev_past;
  insert into public.events (host_id, title, date, start_time, status)
    values (hst, 'Badge Cancelled', v_today + 3, '22:00', 'cancelled') returning id into ev_cxl;
  insert into public.events (host_id, title, date, start_time, status)
    values (hst, 'Badge Draft', v_today + 4, '22:00', 'draft') returning id into ev_draft;
  insert into public.events (host_id, title, date, start_time, status)
    values (hst, 'Badge Held', v_today + 5, '22:00', 'published') returning id into ev_held;

  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source, created_by)
  select e, gst, 'gst@badge.dev', s, 'manual', hst
  from (values (ev_up, 'invited'), (ev_far, 'invited'), (ev_past, 'invited'),
               (ev_cxl, 'invited'), (ev_draft, 'invited'), (ev_held, 'approved')) as v(e, s);

  perform pg_temp.impersonate(gst, 'gst@badge.dev');
  r := public.get_notifications();
  if (r -> 'counts' ->> 'eventInvites')::int <> 2 then
    raise exception 'FAIL: invites badge should count only upcoming published invites (2), got %', r -> 'counts';
  end if;
  perform pg_temp.ok('notifications: invites badge leaves out past, cancelled and draft nights');

  -- Activity feed (20261220130000_fix_activity_feed.sql): it failed for every
  -- signed-in caller before. Friends now, and the host has a public night
  -- coming up: the feed has the new friendship and the hosted night, and
  -- pages.
  execute 'reset role';
  insert into public.friend_requests (sender_id, receiver_id, status) values (gst, hst, 'accepted');
  update public.events set is_public = true where id = ev_up;

  perform pg_temp.impersonate(gst, 'gst@badge.dev');
  r := public.get_activity_feed(0, 20);
  if (r ->> 'total')::int <> 2
     or not exists (select 1 from jsonb_array_elements(r -> 'items') i
                    where i ->> 'type' = 'friend_hosting' and i -> 'event' ->> 'id' = ev_up::text
                      and i -> 'actors' -> 0 ->> 'name' = 'Badge Host')
     or not exists (select 1 from jsonb_array_elements(r -> 'items') i
                    where i ->> 'type' = 'friend_added' and i -> 'actors' -> 0 ->> 'email' = 'hst@badge.dev') then
    raise exception 'FAIL: activity feed wrong: %', r;
  end if;
  r := public.get_activity_feed(0, 1);
  if jsonb_array_length(r -> 'items') <> 1 or not (r ->> 'hasMore')::boolean or (r ->> 'total')::int <> 2 then
    raise exception 'FAIL: activity feed paging wrong: %', r;
  end if;
  r := public.get_activity_feed(1, 1);
  if jsonb_array_length(r -> 'items') <> 1 or (r ->> 'hasMore')::boolean then
    raise exception 'FAIL: activity feed second page wrong: %', r;
  end if;
  perform pg_temp.ok('activity feed: friend hosting and new friendship, with paging');

  execute 'reset role';
end $badge$;

-- ---------------------------------------------------------------------------
-- Who's going never shows an email (20261231140000_whos_going_names_not_emails.sql):
-- an entry written with no name takes the account's name, a name the account
-- gets later fills entries that have none, a name already there is kept, and
-- get_event_attendees falls back to "Guest", never the email.
-- ---------------------------------------------------------------------------
do $t$
declare
  h uuid := gen_random_uuid(); a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); c uuid := gen_random_uuid();
  ev uuid; r jsonb; n text;
begin
  insert into auth.users (id, email, aud, role, email_confirmed_at) values
    (h, 'nt-host@test.dev', 'authenticated', 'authenticated', now()),
    (a, 'nt-a@test.dev', 'authenticated', 'authenticated', now()),
    (b, 'nt-b@test.dev', 'authenticated', 'authenticated', now()),
    (c, 'nt-c@test.dev', 'authenticated', 'authenticated', now());
  update profiles set full_name = 'Host Person' where id = h;
  update profiles set full_name = 'Alice Named' where id = a;
  update profiles set full_name = '' where id in (b, c);
  insert into events (host_id, title, date, start_time, status, is_public, currency)
    values (h, 'Names test', current_date + 3, '20:00', 'published', false, 'gbp') returning id into ev;

  -- a joins with an empty name: the trigger takes the account's name.
  insert into guestlist_entries (event_id, guest_user_id, guest_email, guest_name, status, source)
    values (ev, a, 'nt-a@test.dev', '', 'approved', 'invite_link');
  select guest_name into n from guestlist_entries where event_id = ev and guest_user_id = a;
  if n <> 'Alice Named' then raise exception 'FAIL insert default: %', n; end if;

  -- b joins before the account has a name, then sets one.
  insert into guestlist_entries (event_id, guest_user_id, guest_email, guest_name, status, source)
    values (ev, b, 'nt-b@test.dev', '', 'approved', 'invite_link');
  select guest_name into n from guestlist_entries where event_id = ev and guest_user_id = b;
  if n <> '' then raise exception 'FAIL nameless account changed the entry: %', n; end if;
  update profiles set full_name = 'Bob Later' where id = b;
  select guest_name into n from guestlist_entries where event_id = ev and guest_user_id = b;
  if n <> 'Bob Later' then raise exception 'FAIL later name not filled: %', n; end if;

  -- A name already there is never changed.
  update profiles set full_name = 'Bob Renamed' where id = b;
  select guest_name into n from guestlist_entries where event_id = ev and guest_user_id = b;
  if n <> 'Bob Later' then raise exception 'FAIL existing name overwritten: %', n; end if;

  -- c has no name anywhere: Who's going says "Guest", never the email.
  insert into guestlist_entries (event_id, guest_user_id, guest_email, guest_name, status, source)
    values (ev, c, 'nt-c@test.dev', '', 'approved', 'invite_link');

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'email', 'nt-a@test.dev', 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', a::text, true);
  execute 'set local role authenticated';
  r := public.get_event_attendees(ev, 0, 10);
  execute 'reset role';
  if jsonb_path_exists(r -> 'attendees', '$[*] ? (@.name like_regex "@")') then
    raise exception 'FAIL an email shown as a name: %', r;
  end if;
  if not jsonb_path_exists(r -> 'attendees', '$[*] ? (@.name == "Guest")')
     or not jsonb_path_exists(r -> 'attendees', '$[*] ? (@.name == "Bob Later")') then
    raise exception 'FAIL names wrong: %', r -> 'attendees';
  end if;

  -- A guest updating their own profile name still works (guard trigger).
  perform set_config('request.jwt.claims', json_build_object('sub', c, 'email', 'nt-c@test.dev', 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', c::text, true);
  execute 'set local role authenticated';
  update profiles set full_name = 'Cara Self' where id = c;
  execute 'reset role';
  select guest_name into n from guestlist_entries where event_id = ev and guest_user_id = c;
  if n <> 'Cara Self' then raise exception 'FAIL own profile save did not fill the entry: %', n; end if;

  raise notice 'WHOS GOING NAMES PASSED';
end $t$;
