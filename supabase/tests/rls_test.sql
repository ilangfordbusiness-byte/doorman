-- RLS test suite for DoorMan. Seeds four users, impersonates each via
-- role + JWT claims, and asserts every security boundary.
-- Personas: alice = host, bob = invited guest, carol = doorman, dave = stranger.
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
  alice uuid := '11111111-1111-1111-1111-111111111111';
  bob   uuid := '22222222-2222-2222-2222-222222222222';
  carol uuid := '33333333-3333-3333-3333-333333333333';
  dave  uuid := '44444444-4444-4444-4444-444444444444';
  v_event uuid;
  v_draft uuid;
  v_entry uuid;
  v_invite_code text;
  v_staff_code text;
  v_notes text;
  v_id uuid;
  v_text text;
  v_count int;
  v_ts timestamptz;
  v_biz uuid;
  v_member uuid;
  v_biz_event uuid;
  v_json jsonb;
  v_ts_order uuid;
begin
  -- ---- seed users (as postgres; trigger creates profiles) ----
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated',
         u.mail, '', now(), '{}', json_build_object('full_name', u.nm)::jsonb, now(), now()
  from (values (alice, 'alice@test.dev', 'Alice Host'),
               (bob,   'bob@test.dev',   'Bob Guest'),
               (carol, 'carol@test.dev', 'Carol Door'),
               (dave,  'dave@test.dev',  'Dave Stranger')) as u(id, mail, nm);

  if (select count(*) from public.profiles where email like '%@test.dev') <> 4 then
    raise exception 'signup trigger did not create 4 profiles';
  end if;
  perform pg_temp.ok('signup trigger creates profiles');

  -- signup metadata (phone + instagram) is copied into the profile by the trigger
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  values ('00000000-0000-0000-0000-000000000000',
          '66666666-6666-6666-6666-666666666666', 'authenticated', 'authenticated',
          'meta@signup.dev', '', now(), '{}',
          json_build_object('full_name', 'Meta User', 'phone', '+447700900123', 'instagram', 'metahandle')::jsonb,
          now(), now());
  if (select phone from public.profiles where email = 'meta@signup.dev') is distinct from '+447700900123'
     or (select instagram from public.profiles where email = 'meta@signup.dev') is distinct from 'metahandle' then
    raise exception 'FAIL: signup trigger did not copy phone/instagram from metadata';
  end if;
  perform pg_temp.ok('signup trigger copies phone + instagram from metadata');

  -- ---- alice creates events ----
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  insert into public.events (host_id, title, date, start_time, status, requests_open, host_notes)
    values (alice, 'Warehouse Rave', '2026-09-01', '22:00', 'published', true, 'VIPs at side door')
    returning id into v_event;
  insert into public.events (host_id, title, date, start_time, status)
    values (alice, 'Secret Afters', '2026-09-02', '02:00', 'draft')
    returning id into v_draft;
  perform pg_temp.ok('host can create events');

  -- ---- published_at (weekly new-events digest) ----
  begin
    execute format('select published_at from public.events where id = %L', v_event);
    raise exception 'FAIL: published_at readable by client' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('published_at hidden from clients (column grant)');
  end;

  execute 'reset role';
  if (select published_at from public.events where id = v_event) is null then
    raise exception 'FAIL: inserting a published event did not stamp published_at';
  end if;
  if (select published_at from public.events where id = v_draft) is not null then
    raise exception 'FAIL: draft event has published_at';
  end if;
  perform pg_temp.ok('published_at stamped on publish, null for drafts');

  perform pg_temp.impersonate(alice, 'alice@test.dev');
  insert into public.events (host_id, title, date, start_time, status)
    values (alice, 'Digest Probe', '2026-09-03', '20:00', 'draft')
    returning id into v_id;
  update public.events set status = 'published' where id = v_id;
  execute 'reset role';
  select published_at into v_ts from public.events where id = v_id;
  if v_ts is null then
    raise exception 'FAIL: publishing a draft did not stamp published_at';
  end if;
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  update public.events set status = 'draft' where id = v_id;
  update public.events set status = 'published' where id = v_id;
  execute 'reset role';
  if (select published_at from public.events where id = v_id) is distinct from v_ts then
    raise exception 'FAIL: republishing changed published_at (event would be "new" twice)';
  end if;
  delete from public.events where id = v_id;
  perform pg_temp.ok('published_at set once on first publish, kept on republish');

  if not exists (select 1 from cron.job where jobname = 'send-new-events-digest'
                   and schedule = '0 16 * * 4') then
    raise exception 'FAIL: send-new-events-digest cron job not scheduled for Thursdays';
  end if;
  perform pg_temp.ok('weekly new-events digest scheduled (Thursday 16:00 UTC / 5pm BST)');
  perform pg_temp.impersonate(alice, 'alice@test.dev');

  begin
    execute format('select invite_code from public.events where id = %L', v_event);
    raise exception 'FAIL: invite_code readable by client' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('invite_code / staff_code hidden from clients (column grant)');
  end;

  select p.host_notes, p.staff_code, p.invite_code
    into v_notes, v_staff_code, v_invite_code
    from public.get_event_private(v_event) p;
  if v_notes is distinct from 'VIPs at side door' or v_invite_code is null then
    raise exception 'FAIL: get_event_private wrong for manager';
  end if;
  perform pg_temp.ok('manager reads protected fields via get_event_private');

  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, guest_name, status, source, created_by)
    values (v_event, bob, 'bob@test.dev', 'Bob Guest', 'invited', 'manual', alice)
    returning id into v_entry;
  perform pg_temp.ok('manager can add guests');

  -- invite_emailed_at: written by the server only; managers read it, guests don't
  execute 'reset role';
  if has_column_privilege('authenticated', 'public.guestlist_entries', 'invite_emailed_at', 'insert, update, select')
     or has_column_privilege('anon', 'public.guestlist_entries', 'invite_emailed_at', 'insert, update, select') then
    raise exception 'FAIL: a client role can touch invite_emailed_at';
  end if;
  update public.guestlist_entries set invite_emailed_at = now() where id = v_entry;
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  select invite_emailed_at into v_ts from public.guestlist_entries_view where id = v_entry;
  if v_ts is null then raise exception 'FAIL: the host cannot see that an invite was emailed'; end if;
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  select count(*) into v_count from public.guestlist_entries_view where id = v_entry and invite_emailed_at is null;
  if v_count <> 1 then raise exception 'FAIL: a guest sees the invite email stamp, or lost their entry'; end if;
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  perform pg_temp.ok('invite_emailed_at: server writes it, managers read it, guests get null');

  -- ---- dave the stranger ----
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  select count(*) into v_count from public.events where host_id = alice;
  if v_count <> 2 then raise exception 'FAIL: authed users should see all events, saw %', v_count; end if;
  select count(*) into v_count from public.guestlist_entries;
  if v_count <> 0 then raise exception 'FAIL: stranger sees % guestlist rows', v_count; end if;
  perform pg_temp.ok('stranger sees events but no guestlist rows');

  begin
    perform 1 from public.get_event_private(v_event);
    raise exception 'FAIL: stranger read protected event fields' using errcode = 'assert_failure';
  exception when raise_exception then
    perform pg_temp.ok('stranger blocked from get_event_private');
  end;

  begin
    insert into public.guestlist_entries (event_id, guest_email, status, source)
      values (v_event, 'dave@test.dev', 'approved', 'request');
    raise exception 'FAIL: stranger self-approved onto guestlist' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('stranger cannot self-approve onto guestlist');
  end;

  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source)
    values (v_event, dave, 'dave@test.dev', 'requested', 'request');
  perform pg_temp.ok('stranger can file a join request on an open published event');

  begin
    perform public.join_event_via_invite('wrong-code');
    raise exception 'FAIL: bad invite code accepted' using errcode = 'assert_failure';
  exception when raise_exception then
    perform pg_temp.ok('bad invite code rejected');
  end;

  select count(*) into v_count from public.promo_codes;
  if v_count <> 0 then raise exception 'FAIL: stranger sees promo codes'; end if;

  -- ---- bob the guest ----
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  select count(*) into v_count from public.guestlist_entries;
  if v_count <> 1 then raise exception 'FAIL: bob should see exactly his row, saw %', v_count; end if;
  perform pg_temp.ok('guest sees only his own entry');

  begin
    execute format('select qr_secret from public.guestlist_entries where id = %L', v_entry);
    raise exception 'FAIL: qr_secret readable by client' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('qr_secret hidden from clients');
  end;

  select public.my_qr_payload(v_entry) into v_text;
  if (convert_from(decode(v_text, 'base64'), 'utf8')::json ->> 'gid') <> v_entry::text
     or v_text like '%' || E'\n' || '%' then
    raise exception 'FAIL: my_qr_payload malformed: %', v_text;
  end if;
  perform pg_temp.ok('my_qr_payload returns clean btoa-compatible payload');

  update public.guestlist_entries set status = 'approved' where id = v_entry;
  perform pg_temp.ok('guest can accept his invite (invited -> approved)');

  begin
    update public.guestlist_entries
      set status = 'checked_in', checked_in_at = now() where id = v_entry;
    raise exception 'FAIL: guest self-checked-in' using errcode = 'assert_failure';
  exception when insufficient_privilege or check_violation then
    perform pg_temp.ok('guest cannot set his own status to checked_in');
  end;

  begin
    insert into public.event_messages (event_id, sender_id, text)
      values (v_event, bob, 'first!');
    raise exception 'FAIL: guest posted in chat' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('guest cannot post in chat');
  end;

  insert into public.friend_requests (sender_id, receiver_id, status)
    values (bob, dave, 'pending');
  begin
    insert into public.friend_requests (sender_id, receiver_id, status)
      values (bob, alice, 'accepted');
    raise exception 'FAIL: created pre-accepted friend request' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('friend requests can only be created pending');
  end;

  begin
    update public.profiles set role = 'admin' where id = bob;
    raise exception 'FAIL: user set own role to admin' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('privilege escalation via profiles.role blocked');
  end;

  update public.profiles set instagram = 'bob.goes.out' where id = bob;
  perform pg_temp.ok('user can edit own profile safe columns');

  update public.profiles set avatar_prompt_dismissed_at = now() where id = bob;
  perform pg_temp.ok('user can dismiss own avatar prompt');

  update public.profiles set location = 'London, UK' where id = bob;
  perform pg_temp.ok('user can set own profile location');

  begin
    update public.profiles set location = repeat('x', 101) where id = bob;
    raise exception 'FAIL: user set a 101-char location' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('profile location is capped at 100 chars (check constraint)');
  end;

  -- stripe_account_country / stripe_default_currency are facts copied from
  -- Stripe by the service role; a client must never be able to set them.
  begin
    update public.profiles set stripe_account_country = 'US' where id = bob;
    raise exception 'FAIL: user set own stripe_account_country' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('stripe account facts are server-only (column grant)');
  end;

  -- ---- dave accepts bob's friend request; joins via invite link ----
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  update public.friend_requests set status = 'accepted'
    where sender_id = bob and receiver_id = dave;
  perform pg_temp.ok('receiver can accept a friend request');

  select public.join_event_via_invite(v_invite_code) into v_id;
  select count(*) into v_count from public.guestlist_entries
    where guest_user_id = dave and event_id = v_event;
  if v_count <> 2 then raise exception 'FAIL: expected request+invite rows for dave, saw %', v_count; end if;
  perform pg_temp.ok('invite link join works; duplicate entries per email allowed');

  -- ---- carol registers as doorman ----
  perform pg_temp.impersonate(carol, 'carol@test.dev');
  begin
    perform public.register_staff_via_code(v_event, '!!!!');
    raise exception 'FAIL: wrong staff code accepted' using errcode = 'assert_failure';
  exception when raise_exception then
    perform pg_temp.ok('wrong staff code rejected');
  end;
  perform public.register_staff_via_code(v_event, v_staff_code);
  select count(*) into v_count from public.guestlist_entries where event_id = v_event;
  if v_count < 3 then raise exception 'FAIL: doorman cannot see guestlist'; end if;
  perform pg_temp.ok('doorman self-registers with staff code and sees the guestlist');

  update public.guestlist_entries
    set status = 'checked_in', checked_in_at = now(), checked_in_by = carol
    where id = v_entry;
  perform pg_temp.ok('staff can check a guest in');

  -- ---- single-use: bob cannot resurrect or forge his own check-in ----
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  begin
    update public.guestlist_entries
      set status = 'approved', checked_in_at = null, checked_in_by = null
      where id = v_entry;
    raise exception 'FAIL: guest reset his own check-in (QR reuse)' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('guest cannot reset a checked-in ticket back to approved');
  end;
  begin
    update public.guestlist_entries set checked_in_by = bob where id = v_entry;
    raise exception 'FAIL: guest forged the check-in stamp' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('guest cannot forge checked_in_by/at on his own ticket');
  end;
  begin
    update public.guestlist_entries set plus_one = true, plus_one_name = 'Gatecrasher' where id = v_entry;
    raise exception 'FAIL: guest granted himself a plus-one' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('guest cannot grant himself a plus-one');
  end;
  -- The geofence auto-checkout still works: owner writes checked_out_at while
  -- the ticket stays checked_in.
  update public.guestlist_entries set checked_out_at = now() where id = v_entry;
  select status into v_text from public.guestlist_entries where id = v_entry;
  if v_text <> 'checked_in' then raise exception 'FAIL: geofence checkout altered status'; end if;
  perform pg_temp.ok('guest can still set checked_out_at on a checked-in ticket (geofence)');

  -- Staff can still correct a check-in (e.g. accidental scan).
  perform pg_temp.impersonate(carol, 'carol@test.dev');
  update public.guestlist_entries
    set status = 'approved', checked_in_at = null, checked_in_by = null, checked_out_at = null
    where id = v_entry;
  update public.guestlist_entries
    set status = 'checked_in', checked_in_at = now(), checked_in_by = carol
    where id = v_entry;
  perform pg_temp.ok('staff can still reset and re-check-in a ticket');
  update public.guestlist_entries set plus_one = true, plus_one_name = 'Plus One' where id = v_entry;
  perform pg_temp.ok('staff can grant a plus-one');

  -- ---- alice: host chat + client-side money writes blocked ----
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  update public.guestlist_entries set can_chat = true where id = v_entry;  -- legacy flag, grants nothing
  begin
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_event, 'GA', 2000, 100);
    raise exception 'FAIL: client wrote a ticket tier directly' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('ticket tier writes are service-role only');
  end;
  insert into public.event_messages (event_id, sender_id, text)
    values (v_event, alice, 'Doors 10pm - bring ID');
  perform pg_temp.ok('host can post in chat');

  -- ---- chat is host-only: can_chat no longer lets bob post; dave reads ----
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  begin
    insert into public.event_messages (event_id, sender_id, text) values (v_event, bob, 'see you there');
    raise exception 'FAIL: guest posted in chat via can_chat' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('can_chat no longer lets a guest post (chat is host-only)');
  end;

  perform pg_temp.impersonate(dave, 'dave@test.dev');
  select count(*) into v_count from public.event_messages where event_id = v_event;
  if v_count <> 1 then raise exception 'FAIL: attendee should see 1 message, saw %', v_count; end if;
  perform pg_temp.ok('attendee can read event chat');

  -- ---- anon sees only published events ----
  perform pg_temp.go_anon();
  select count(*) into v_count from public.events where id in (v_event, v_draft);
  if v_count <> 1 then raise exception 'FAIL: anon should see 1 published event, saw %', v_count; end if;
  begin
    select count(*) into v_count from public.guestlist_entries;
    raise exception 'FAIL: anon can query the guestlist' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    null;  -- anon has no grant on the table at all — stricter than empty-result
  end;
  perform pg_temp.ok('anon sees only published events, nothing else');

  -- ---- logged-out event preview (get_event_people / get_event_by_invite) ----
  execute 'reset role';
  insert into public.events (host_id, title, date, start_time, status, is_public)
    values (alice, 'Public Preview', '2026-09-10', '21:00', 'published', true)
    returning id into v_id;
  perform pg_temp.go_anon();
  if public.get_event_people(v_id) is null then
    raise exception 'FAIL: anon cannot preview a public published event' using errcode = 'assert_failure';
  end if;
  if (public.get_event_people(v_id) ->> 'host_name') is distinct from 'Alice Host' then
    raise exception 'FAIL: get_event_people host_name wrong: %', public.get_event_people(v_id) ->> 'host_name';
  end if;
  perform pg_temp.ok('anon can preview a public event''s host / DJ / co-hosts');

  -- draft and private events are NOT previewable by id (public links only)
  if public.get_event_people(v_draft) is not null then
    raise exception 'FAIL: get_event_people returned a draft event' using errcode = 'assert_failure';
  end if;
  execute 'reset role';
  update public.events set is_public = false where id = v_id;
  perform pg_temp.go_anon();
  if public.get_event_people(v_id) is not null then
    raise exception 'FAIL: get_event_people returned a private event by id' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('draft / private events are not previewable by id');

  -- private events still preview through their invite code, host name included
  execute 'reset role';
  select invite_code into v_text from public.events where id = v_id;
  perform pg_temp.go_anon();
  if (public.get_event_by_invite(v_text) ->> 'host_name') is distinct from 'Alice Host' then
    raise exception 'FAIL: get_event_by_invite is missing the host display' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('invite-code preview carries the host display');
  execute 'reset role';
  delete from public.events where id = v_id;

  -- ---- a phone number never grants door-staff access (20261210120000) ----
  -- profiles.phone is not verified. An account that sets a doorman's number
  -- must get nothing: no link, no staff access, no roster, no guestlist.
  declare
    v_num text := '+447700900999';
    v_ph_staff uuid;     -- door-staff row with only a phone, no account
    v_ph_guest uuid;     -- guest entry with only a phone, no account
    v_ph_claimed uuid;   -- guest entry bob owns, which also has that phone
    v_new_staff uuid := '99999999-0000-4000-8000-000000000001';
    v_new_guest uuid := '99999999-0000-4000-8000-000000000002';
    v_em_guest uuid;
    v_rows int;
    v_qr text;
  begin
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    insert into public.event_staff (event_id, phone, name, role, created_by)
      values (v_event, public.normalize_phone('07700 900999'), 'Phone Doorman A', 'doorman', alice)
      returning id into v_ph_staff;
    insert into public.guestlist_entries (event_id, guest_email, guest_phone, guest_name, status, source, created_by)
      values (v_event, '', v_num, 'Phone Guest', 'invited', 'manual', alice)
      returning id into v_ph_guest;
    execute 'reset role';
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, guest_phone, guest_name, status, source, created_by)
      values (v_event, bob, 'bob@test.dev', v_num, 'Bob Claimed', 'approved', 'manual', alice)
      returning id into v_ph_claimed;

    -- dave writes that number on his own profile, through RLS, as the app does
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    update public.profiles set phone = public.normalize_phone('07700900999') where id = dave;
    get diagnostics v_rows = row_count;
    if v_rows <> 1 then
      raise exception 'FAIL: test setup: dave could not set his own phone (rows %)', v_rows;
    end if;

    execute 'reset role';
    if (select user_id from public.event_staff where id = v_ph_staff) is not null then
      raise exception 'FAIL: a profile phone linked an unclaimed door-staff row';
    end if;
    perform pg_temp.ok('setting a phone on a profile links no door-staff row');

    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if public.is_event_staff(v_event) then
      raise exception 'FAIL: phone match made dave event staff';
    end if;
    if v_event in (select public.my_staff_event_ids()) then
      raise exception 'FAIL: phone match put the event in dave''s staff set';
    end if;
    select count(*) into v_rows from public.event_staff where event_id = v_event;
    if v_rows <> 0 then raise exception 'FAIL: dave reads % door-staff rows by phone', v_rows; end if;
    -- he reads his own entries (by account or email) and nobody else's
    select count(*) into v_rows from public.guestlist_entries
      where event_id = v_event and guest_user_id is distinct from dave and guest_email <> 'dave@test.dev';
    if v_rows <> 0 then raise exception 'FAIL: dave reads % other guests in the table', v_rows; end if;
    select count(*) into v_rows from public.guestlist_entries_view
      where event_id = v_event and guest_user_id is distinct from dave and guest_email <> 'dave@test.dev';
    if v_rows <> 0 then raise exception 'FAIL: dave reads % other guests in the view', v_rows; end if;
    perform pg_temp.ok('same phone as a door-staff row: not staff, no roster, no guestlist');

    -- no staff check or staff policy reads the caller's phone, and the
    -- linking function does not write event_staff
    if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'event_staff'
               and (qual ilike '%phone%' or with_check ilike '%phone%'))
       or exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public'
                    and ((p.proname in ('is_event_staff', 'my_staff_event_ids', 'is_event_manager')
                          and p.prosrc ilike '%phone%')
                         or (p.proname = 'link_rows_by_phone' and p.prosrc ilike '%event_staff%'))) then
      raise exception 'FAIL: a staff check, staff policy or the phone link still uses a phone for staff';
    end if;
    perform pg_temp.ok('no staff check or staff policy uses a phone; the phone link does not write staff rows');

    -- KNOWN AND ACCEPTED FOR NOW (owner decision, 2026-12): guest entries
    -- are still linked by an UNVERIFIED phone. Hosts add guests by phone, so
    -- an unclaimed entry goes to the account that sets the same number. This
    -- test documents that behaviour on purpose. When phone numbers are
    -- verified, change it to assert that an unverified number links nothing.
    execute 'reset role';
    if (select guest_user_id from public.guestlist_entries where id = v_ph_guest) is distinct from dave then
      raise exception 'FAIL: unclaimed phone-only guest entry was not linked by phone (behaviour changed: see the note above)';
    end if;
    if (select guest_user_id from public.guestlist_entries where id = v_ph_claimed) is distinct from bob then
      raise exception 'FAIL: a profile phone changed the owner of a claimed guest entry';
    end if;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    -- (the guest hub listing by phone is asserted in dashboard_test.sql)
    if public.my_qr_payload(v_ph_guest) is null then
      raise exception 'FAIL: guest linked by phone has no pass';
    end if;
    -- a claimed entry is never taken over by phone
    v_qr := null;
    begin
      v_qr := public.my_qr_payload(v_ph_claimed);
    exception when others then v_qr := null;
    end;
    if v_qr is not null then raise exception 'FAIL: dave got the QR payload of a claimed entry by phone'; end if;
    update public.guestlist_entries set guest_user_id = dave where id = v_ph_claimed;
    get diagnostics v_rows = row_count;
    execute 'reset role';
    if v_rows <> 0 or (select guest_user_id from public.guestlist_entries where id = v_ph_claimed) is distinct from bob then
      raise exception 'FAIL: dave took a claimed guest entry by phone';
    end if;
    perform pg_temp.ok('KNOWN, ACCEPTED FOR NOW: guest phone linking is still unverified (an unclaimed guest entry goes to the account that sets its number); a claimed entry is not taken');

    -- email is what links staff: rows added by email before the account
    -- exists are linked at sign-up, and work
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    insert into public.event_staff (event_id, email, phone, name, role, created_by)
      values (v_event, 'newdoor@test.dev', '+447700900555', 'New Door', 'doorman', alice);
    insert into public.guestlist_entries (event_id, guest_email, guest_phone, guest_name, status, source, created_by)
      values (v_event, 'newguest@test.dev', '+447700900556', 'New Guest', 'invited', 'manual', alice)
      returning id into v_em_guest;
    execute 'reset role';
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                            email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                            created_at, updated_at)
    values ('00000000-0000-0000-0000-000000000000', v_new_staff, 'authenticated', 'authenticated',
            'newdoor@test.dev', '', now(), '{}', '{"full_name":"New Door"}', now(), now()),
           ('00000000-0000-0000-0000-000000000000', v_new_guest, 'authenticated', 'authenticated',
            'newguest@test.dev', '', now(), '{}', '{"full_name":"New Guest"}', now(), now());
    if (select user_id from public.event_staff where event_id = v_event and email = 'newdoor@test.dev')
         is distinct from v_new_staff
       or (select guest_user_id from public.guestlist_entries where id = v_em_guest)
         is distinct from v_new_guest then
      raise exception 'FAIL: sign-up did not link the staff row and guest entry by email';
    end if;
    perform pg_temp.impersonate(v_new_staff, 'newdoor@test.dev');
    select count(*) into v_rows from public.guestlist_entries_view where event_id = v_event;
    if not public.is_event_staff(v_event)
       or v_event not in (select public.my_staff_event_ids())
       or v_rows <> (select count(*) from public.guestlist_entries where event_id = v_event)
       or v_rows < 3 then
      raise exception 'FAIL: staff linked by email cannot run the door (view rows %)', v_rows;
    end if;
    perform pg_temp.impersonate(v_new_guest, 'newguest@test.dev');
    if public.my_qr_payload(v_em_guest) is null
       or not jsonb_path_exists(public.get_guest_dashboard() -> 'inviteEvents',
            '$[*] ? (@.entryId == $a)', jsonb_build_object('a', v_em_guest)) then
      raise exception 'FAIL: guest linked by email has no pass or no invite';
    end if;
    if public.is_event_staff(v_event) then raise exception 'FAIL: a guest became staff'; end if;
    perform pg_temp.ok('sign-up links staff and guest rows by email, and both work');

    -- staff by email with no linked account yet (JWT email match) still works
    execute 'reset role';
    update public.event_staff set user_id = null where event_id = v_event and email = 'newdoor@test.dev';
    perform pg_temp.impersonate(v_new_staff, 'newdoor@test.dev');
    if not public.is_event_staff(v_event) or v_event not in (select public.my_staff_event_ids()) then
      raise exception 'FAIL: staff matched by email only lost access';
    end if;
    select count(*) into v_rows from public.event_staff where event_id = v_event and email = 'newdoor@test.dev';
    if v_rows <> 1 then raise exception 'FAIL: email staff cannot read their own roster row'; end if;

    -- a staff row that is already linked to an account keeps working, with or
    -- without an email on it (rows linked before this change)
    execute 'reset role';
    update public.event_staff set user_id = dave where id = v_ph_staff;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    select count(*) into v_rows from public.guestlist_entries_view where event_id = v_event;
    if not public.is_event_staff(v_event)
       or v_event not in (select public.my_staff_event_ids())
       or v_rows <> (select count(*) from public.guestlist_entries where event_id = v_event)
       or v_rows < 3 then
      raise exception 'FAIL: linked door staff lost access (view rows %)', v_rows;
    end if;
    select count(*) into v_rows from public.event_staff where event_id = v_event;
    if v_rows <> 1 then raise exception 'FAIL: linked staff should read only their own roster row, saw %', v_rows; end if;
    -- the host still reads all of it
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    select count(*) into v_rows from public.event_staff where event_id = v_event;
    if v_rows < 2 then raise exception 'FAIL: host lost the staff roster, saw %', v_rows; end if;
    perform pg_temp.ok('email-matched and already-linked door staff keep access; host keeps the roster');
  end;

  -- ---- admin ----
  execute 'reset role';

  -- the signup trigger promotes the one bootstrap email to admin
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  values ('00000000-0000-0000-0000-000000000000',
          '55555555-5555-5555-5555-555555555555', 'authenticated', 'authenticated',
          'ilangfordbusiness@gmail.com', '', now(), '{}',
          json_build_object('full_name', 'Owner')::jsonb, now(), now());
  if (select role from public.profiles where email = 'ilangfordbusiness@gmail.com') <> 'admin' then
    raise exception 'FAIL: bootstrap email was not promoted to admin';
  end if;
  -- ...and the second bootstrap email (20260910120000_second_super_admin.sql)
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  values ('00000000-0000-0000-0000-000000000000',
          '77777777-7777-7777-7777-777777777777', 'authenticated', 'authenticated',
          'akshay.irudayaraj@gmail.com', '', now(), '{}',
          json_build_object('full_name', 'Second Admin')::jsonb, now(), now());
  if (select role from public.profiles where email = 'akshay.irudayaraj@gmail.com') <> 'admin' then
    raise exception 'FAIL: second bootstrap email was not promoted to admin';
  end if;
  perform pg_temp.ok('signup trigger promotes both bootstrap emails to admin');

  -- a normal user can never self-grant the role or banned_at columns
  -- (this is what keeps the in-app PIN unlock inert)
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  begin
    update public.profiles set role = 'admin' where id = dave;
    raise exception 'FAIL: authenticated could update role' using errcode = 'assert_failure';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.profiles set banned_at = now() where id = dave;
    raise exception 'FAIL: authenticated could update banned_at' using errcode = 'assert_failure';
  exception when insufficient_privilege then null;
  end;
  perform pg_temp.ok('authenticated cannot self-grant role or banned_at');

  -- seed an audit row as postgres, then confirm a non-admin sees none of it
  execute 'reset role';
  insert into public.admin_audit_log (admin_id, admin_email, action, target_type, target_id)
    values (alice, 'alice@test.dev', 'test', 'profile', dave::text);

  perform pg_temp.impersonate(dave, 'dave@test.dev');
  select count(*) into v_count from public.admin_audit_log;
  if v_count <> 0 then raise exception 'FAIL: non-admin saw % audit rows', v_count; end if;
  begin
    perform public.admin_dashboard_metrics();
    raise exception 'FAIL: non-admin ran admin_dashboard_metrics' using errcode = 'assert_failure';
  exception when insufficient_privilege then null;
  end;
  perform pg_temp.ok('non-admin cannot read the audit log or run admin metrics');

  -- an admin can read the audit log and run the metrics aggregate
  execute 'reset role';
  update public.profiles set role = 'admin' where id = alice;
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  if not public.is_admin() then raise exception 'FAIL: alice should be admin'; end if;
  select count(*) into v_count from public.admin_audit_log;
  if v_count < 1 then raise exception 'FAIL: admin cannot read the audit log'; end if;
  perform public.admin_dashboard_metrics();
  perform pg_temp.ok('admin can read the audit log and run metrics');
  if jsonb_typeof(public.admin_dashboard_metrics() -> 'by_currency') <> 'array' then
    raise exception 'FAIL: metrics lack per-currency totals' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('admin metrics report money per currency');

  -- ---- platform fees per event (admin only; paid orders only) ----
  execute 'reset role';
  insert into public.ticket_tiers (event_id, name, price_minor, quantity)
    values (v_event, 'Fee probe', 1000, 50) returning id into v_id;
  insert into public.ticket_orders (event_id, tier_id, guest_email, quantity, unit_price_minor, paid_minor,
                                    platform_fee_minor, status, currency)
    values (v_event, v_id, 'feeprobe1@test.dev', 2, 1000, 2000, 170, 'paid', 'gbp'),
           (v_event, v_id, 'feeprobe2@test.dev', 1, 1000, 1000, 85, 'refunded', 'gbp'),
           (v_event, v_id, 'feeprobe3@test.dev', 1, 1000, 1000, 85, 'pending', 'gbp'),
           (v_event, v_id, 'feeprobe4@test.dev', 1, 1000, 1000, 85, 'paid', 'gbp');
  -- Stripe's fee is known for one paid order and not yet for the other.
  insert into public.ticket_order_stripe_fees (order_id, fee_minor, balance_fee_minor, balance_currency)
    select id, 50, 50, 'gbp' from public.ticket_orders where guest_email = 'feeprobe1@test.dev';
  if has_table_privilege('authenticated', 'public.ticket_order_stripe_fees', 'select')
     or has_table_privilege('anon', 'public.ticket_order_stripe_fees', 'select') then
    raise exception 'FAIL: clients can read ticket_order_stripe_fees' using errcode = 'assert_failure';
  end if;
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  begin
    perform public.admin_event_fees(array[v_event]);
    raise exception 'FAIL: non-admin ran admin_event_fees' using errcode = 'assert_failure';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';
  -- Stripe fee per order: real when known, else 1.5% + the fixed part, 0 when
  -- nothing was charged. Then the expected Stripe total of the event.
  if public.order_stripe_fee_minor(1000, null, 'gbp') <> 35
     or public.order_stripe_fee_minor(1000, null, 'eur') <> 40
     or public.order_stripe_fee_minor(0, null, 'gbp') <> 0
     or public.order_stripe_fee_minor(1000, 61, 'gbp') <> 61 then
    raise exception 'FAIL: Stripe fee estimate (1.5%% + 20p) is wrong' using errcode = 'assert_failure';
  end if;
  select coalesce(sum(public.order_stripe_fee_minor(o.paid_minor, f.fee_minor, o.currency)), 0) into v_count
    from public.ticket_orders o left join public.ticket_order_stripe_fees f on f.order_id = o.id
   where o.event_id = v_event and o.status = 'paid' and lower(o.currency) = 'gbp';
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  if (select (r ->> 'fees_minor')::bigint from jsonb_array_elements(public.admin_event_fees(array[v_event])) r
       where r ->> 'currency' = 'gbp')
     is distinct from
     (select sum(platform_fee_minor) from public.ticket_orders
       where event_id = v_event and status = 'paid' and lower(currency) = 'gbp') then
    raise exception 'FAIL: admin_event_fees does not match the paid orders of the event' using errcode = 'assert_failure';
  end if;
  -- What we keep = platform fees - Stripe fees; the order without a Stripe
  -- figure yet is counted as pending and its fee estimated, not taken as 0.
  if (select (r ->> 'kept_minor')::bigint = (r ->> 'fees_minor')::bigint - (r ->> 'stripe_fee_minor')::bigint
             and (r ->> 'stripe_fee_minor')::bigint >= 50 and (r ->> 'stripe_pending')::int >= 1
        from jsonb_array_elements(public.admin_event_fees(array[v_event])) r where r ->> 'currency' = 'gbp')
     is not true then
    raise exception 'FAIL: admin_event_fees kept / Stripe figures are wrong' using errcode = 'assert_failure';
  end if;
  -- The order without a Stripe figure is estimated at 1.5% + 20p; v_count
  -- holds the expected Stripe total, worked out as postgres above.
  if (select (r ->> 'stripe_fee_minor')::bigint = v_count and (r ->> 'stripe_estimated')::int >= 1
        from jsonb_array_elements(public.admin_event_fees(array[v_event])) r where r ->> 'currency' = 'gbp')
     is not true then
    raise exception 'FAIL: admin_event_fees does not estimate a missing Stripe fee' using errcode = 'assert_failure';
  end if;
  -- Every event's fees add up to the Dashboard's platform fees tile.
  if (select coalesce(sum((r ->> 'fees_minor')::bigint), 0)
        from jsonb_array_elements(public.admin_event_fees(null, 500)) r where r ->> 'currency' = 'gbp')
     is distinct from
     (select (c ->> 'fees_minor')::bigint
        from jsonb_array_elements(public.admin_dashboard_metrics() -> 'by_currency') c where c ->> 'currency' = 'gbp') then
    raise exception 'FAIL: per-event fees do not add up to the dashboard total' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('admin_event_fees: admins only, paid orders only, net of Stripe, adds up to the dashboard');
  execute 'reset role';
  delete from public.ticket_orders where guest_email::text like 'feeprobe%@test.dev';
  delete from public.ticket_tiers where id = v_id;

  -- ---- ticket reservations (service-role RPCs, run as postgres) ----
  execute 'reset role';
  insert into public.ticket_tiers (event_id, name, price_minor, quantity)
    values (v_event, 'Scarce', 500, 2) returning id into v_id;

  begin
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    perform public.reserve_tier_seats(v_id, 1);
    raise exception 'FAIL: client called reserve_tier_seats' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    execute 'reset role';
    perform pg_temp.ok('reserve_tier_seats is service-role only');
  end;

  if not public.reserve_tier_seats(v_id, 1) then raise exception 'FAIL: first reservation refused'; end if;
  if not public.reserve_tier_seats(v_id, 1) then raise exception 'FAIL: second reservation refused'; end if;
  if public.reserve_tier_seats(v_id, 1) then raise exception 'FAIL: reserved past capacity'; end if;
  if (select reserved from public.ticket_tiers where id = v_id) <> 2 then
    raise exception 'FAIL: reserved counter wrong';
  end if;
  perform pg_temp.ok('reservations stop exactly at capacity');

  -- one hold turns into a sale, the other is released: 1 sold, 1 free
  perform public.record_tier_sale(v_id, 1);
  perform public.release_tier_seats(v_id, 1);
  if (select sold from public.ticket_tiers where id = v_id) <> 1
     or (select reserved from public.ticket_tiers where id = v_id) <> 0 then
    raise exception 'FAIL: sale/release did not update counters';
  end if;
  if not public.reserve_tier_seats(v_id, 1) then raise exception 'FAIL: freed seat not reservable'; end if;
  perform pg_temp.ok('a sale consumes its hold and a release frees the seat');

  -- the sweep cancels a pending order past its deadline and frees its seat
  insert into public.ticket_orders (event_id, tier_id, guest_user_id, guest_email, quantity,
                                    unit_price_minor, paid_minor, status, expires_at)
    values (v_event, v_id, bob, 'bob@test.dev', 1, 500, 500, 'pending', now() - interval '10 minutes');
  if public.expire_stale_ticket_orders() <> 1 then raise exception 'FAIL: sweep did not cancel the stale order'; end if;
  if (select count(*) from public.ticket_orders where tier_id = v_id and status = 'cancelled') <> 1
     or (select reserved from public.ticket_tiers where id = v_id) <> 0 then
    raise exception 'FAIL: sweep did not release the seat';
  end if;
  if public.expire_stale_ticket_orders() <> 0 then raise exception 'FAIL: sweep is not idempotent'; end if;
  perform pg_temp.ok('stale pending orders are cancelled once and their seats freed');

  begin
    update public.ticket_tiers set sold = 3 where id = v_id;
    raise exception 'FAIL: sold + reserved exceeded quantity' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('sold + reserved <= quantity is enforced by the database');
  end;

  -- ---- optional tier description ----
  begin
    update public.ticket_tiers set description = repeat('x', 281) where id = v_id;
    raise exception 'FAIL: over-long tier description accepted' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('tier descriptions are capped at 280 characters by the database');
  end;
  update public.ticket_tiers set description = 'Includes a welcome drink' where id = v_id;
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if (select description from public.ticket_tiers where id = v_id) is distinct from 'Includes a welcome drink' then
    raise exception 'FAIL: guest cannot read the tier description' using errcode = 'assert_failure';
  end if;
  execute 'reset role';
  perform pg_temp.ok('guests can read tier descriptions');

  -- ---- the pass shows the ticket type: guestlist_entries_view.tier_name/_description ----
  -- One paid order of two seats for bob. Seat 2 was transferred to a new
  -- guest with no role on the event (dave and carol are door staff on it by
  -- now, and staff see every seat), who cannot read bob's order under RLS but
  -- must still see their ticket type.
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  values ('00000000-0000-0000-0000-000000000000',
          'eeeeeeee-0000-0000-0000-000000000001', 'authenticated', 'authenticated',
          'seat2@test.dev', '', now(), '{}',
          json_build_object('full_name', 'Seat Two')::jsonb, now(), now());
  update public.ticket_tiers set description = 'Entrance 11:45-12:30' where id = v_id;
  insert into public.ticket_orders (event_id, tier_id, guest_user_id, guest_email, quantity,
                                    unit_price_minor, paid_minor, status)
    values (v_event, v_id, bob, 'bob@test.dev', 2, 500, 1000, 'paid') returning id into v_ts_order;
  insert into public.guestlist_entries (event_id, guest_user_id, guest_email, guest_name, status, order_id)
    values (v_event, bob, 'bob@test.dev', 'TT seat 1', 'approved', v_ts_order),
           (v_event, 'eeeeeeee-0000-0000-0000-000000000001', 'seat2@test.dev', 'TT seat 2', 'approved', v_ts_order);
  select name into v_text from public.ticket_tiers where id = v_id;
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if (select tier_name from public.guestlist_entries_view where guest_name = 'TT seat 1') is distinct from v_text
     or (select tier_description from public.guestlist_entries_view where guest_name = 'TT seat 1')
        is distinct from 'Entrance 11:45-12:30' then
    raise exception 'FAIL: the buyer''s pass has no ticket type' using errcode = 'assert_failure';
  end if;
  if exists (select 1 from public.guestlist_entries_view
             where order_id is null and (tier_name is not null or tier_description is not null)) then
    raise exception 'FAIL: an entry with no order shows a ticket type' using errcode = 'assert_failure';
  end if;
  perform pg_temp.impersonate('eeeeeeee-0000-0000-0000-000000000001', 'seat2@test.dev');
  if exists (select 1 from public.ticket_orders where id = v_ts_order) then
    raise exception 'FAIL: test premise: the seat 2 guest can read bob''s order' using errcode = 'assert_failure';
  end if;
  if (select tier_description from public.guestlist_entries_view where guest_name = 'TT seat 2')
     is distinct from 'Entrance 11:45-12:30' then
    raise exception 'FAIL: a transferred seat''s pass has no ticket type' using errcode = 'assert_failure';
  end if;
  if exists (select 1 from public.guestlist_entries_view where guest_name = 'TT seat 1') then
    raise exception 'FAIL: the seat 2 guest sees bob''s seat through the view' using errcode = 'assert_failure';
  end if;
  execute 'reset role';
  delete from public.guestlist_entries where order_id = v_ts_order;
  delete from public.ticket_orders where id = v_ts_order;
  delete from auth.users where id = 'eeeeeeee-0000-0000-0000-000000000001';
  perform pg_temp.ok('the pass view shows the ticket type and description, also on a transferred seat');

  -- ---- scheduled tier releases: no seat can be held before release_at ----
  insert into public.ticket_tiers (event_id, name, price_minor, quantity, release_at)
    values (v_event, 'Second release', 700, 5, now() + interval '1 hour') returning id into v_id;
  if public.reserve_tier_seats(v_id, 1) then
    raise exception 'FAIL: reserved a seat on a tier before its release' using errcode = 'assert_failure';
  end if;
  if (select reserved from public.ticket_tiers where id = v_id) <> 0 then
    raise exception 'FAIL: scheduled tier reservation counter moved';
  end if;
  perform pg_temp.ok('a scheduled tier cannot be reserved before release_at');

  update public.ticket_tiers set release_at = now() - interval '1 minute' where id = v_id;
  if not public.reserve_tier_seats(v_id, 1) then
    raise exception 'FAIL: released tier refused a reservation' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('a tier goes on sale once release_at has passed');

  -- guests read the release time (tiers are world-readable) so the event page
  -- can say "On sale from ..."
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if (select release_at from public.ticket_tiers where id = v_id) is null then
    raise exception 'FAIL: guest cannot read release_at' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('guests can read a tier release time');

  -- ---- door tiers: hidden from the public, revealed only by the event token ----
  execute 'reset role';
  insert into public.ticket_tiers (event_id, name, price_minor, quantity, door_only)
    values (v_event, 'On the door', 2500, 50, true) returning id into v_id;
  select door_sale_token into v_text from public.events where id = v_event;
  if v_text is null then raise exception 'FAIL: event has no door_sale_token'; end if;

  -- a non-manager guest cannot see a door tier at all (RLS)
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if (select count(*) from public.ticket_tiers where id = v_id) <> 0 then
    raise exception 'FAIL: a guest can read a door tier directly' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('door tiers are hidden from guests');

  -- anon cannot see it either
  perform pg_temp.go_anon();
  if (select count(*) from public.ticket_tiers where id = v_id) <> 0 then
    raise exception 'FAIL: anon can read a door tier directly' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('door tiers are hidden from anonymous visitors');

  -- the event's own manager still sees their door tier (so the editor works)
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  if (select count(*) from public.ticket_tiers where id = v_id and door_only) <> 1 then
    raise exception 'FAIL: the host cannot see their own door tier' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('a manager sees their own door tier');

  -- get_door_tiers reveals it only with the correct event token
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if (select count(*) from public.get_door_tiers(v_event, 'not-the-token')) <> 0 then
    raise exception 'FAIL: get_door_tiers returned rows for a wrong token' using errcode = 'assert_failure';
  end if;
  if (select count(*) from public.get_door_tiers(v_event, null)) <> 0 then
    raise exception 'FAIL: get_door_tiers returned rows for a null token' using errcode = 'assert_failure';
  end if;
  if (select count(*) from public.get_door_tiers(v_event, v_text)) <> 1 then
    raise exception 'FAIL: get_door_tiers did not return the door tier for the right token' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('get_door_tiers reveals door tiers only for the event token');

  -- get_door_sale_token: door operators get it, strangers are refused
  perform pg_temp.impersonate(carol, 'carol@test.dev');
  if public.get_door_sale_token(v_event) is distinct from v_text then
    raise exception 'FAIL: door staff did not receive the door token' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('door staff can fetch the door sale token');

  -- bob, not dave: dave became door staff on this event (phone staff, above).
  -- bob is only an invited guest, so he is a non-operator.
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  begin
    perform public.get_door_sale_token(v_event);
    raise exception 'FAIL: a non-operator fetched the door sale token' using errcode = 'assert_failure';
  exception when raise_exception then
    perform pg_temp.ok('get_door_sale_token refuses non-operators');
  end;

  -- it returns null for an authorized operator when the event has no door tier
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  if public.get_door_sale_token(v_draft) is not null then
    raise exception 'FAIL: door token returned for an event with no door tier' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('no door token until the event has a door tier');
  execute 'reset role';

  -- ---- Meta ads tracking: pixel public, token write-only ----
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  insert into public.business_accounts (owner_id, business_email, business_name)
    values (alice, 'biz@test.dev', 'Alice Events Ltd') returning id into v_id;
  update public.business_accounts
    set meta_pixel_id = '123456789012345', meta_capi_token = 'EAAB-secret-token',
        meta_test_event_code = 'TEST123'
    where id = v_id;
  if (select meta_capi_token_set from public.business_accounts where id = v_id) is not true then
    raise exception 'FAIL: meta_capi_token_set flag not readable/true after saving a token';
  end if;
  perform pg_temp.ok('business manager can save Meta pixel + token');

  begin
    execute format('select meta_capi_token from public.business_accounts where id = %L', v_id);
    raise exception 'FAIL: meta_capi_token readable by client' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('meta_capi_token hidden from clients (column grant)');
  end;

  begin
    update public.business_accounts set meta_pixel_id = 'not-a-pixel' where id = v_id;
    raise exception 'FAIL: malformed pixel id accepted' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('pixel id must be numeric');
  end;

  perform pg_temp.impersonate(dave, 'dave@test.dev');
  update public.business_accounts set meta_capi_token = 'hijack' where id = v_id;
  execute 'reset role';
  if (select meta_capi_token from public.business_accounts where id = v_id) <> 'EAAB-secret-token' then
    raise exception 'FAIL: stranger overwrote the Meta token';
  end if;
  perform pg_temp.ok('stranger cannot change another business''s Meta settings');

  perform pg_temp.go_anon();
  if (select meta_pixel_id from public.business_public where id = v_id) <> '123456789012345' then
    raise exception 'FAIL: pixel id not visible via business_public';
  end if;
  perform pg_temp.ok('pixel id is readable by anon via business_public');

  perform pg_temp.impersonate(alice, 'alice@test.dev');
  begin
    perform * from public.ticket_order_tracking;
    raise exception 'FAIL: ticket_order_tracking readable by client' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('ticket_order_tracking (browser match keys) is service-role only');
  end;

  -- -------------------------------------------------------------------------
  -- Push devices (iOS APNs tokens): writes only via register_push_device,
  -- which re-homes a token to whoever is signed in; reads/deletes own rows.
  -- -------------------------------------------------------------------------
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  perform public.register_push_device(repeat('ab', 32), 'ios', '1.0 (1)');
  if (select count(*) from public.push_devices) <> 1 then
    raise exception 'FAIL: bob cannot read back his own device';
  end if;
  perform pg_temp.ok('user registers a push device and reads it back');

  begin
    insert into public.push_devices (token, user_id) values (repeat('cd', 32), bob);
    raise exception 'FAIL: direct insert into push_devices allowed' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('push_devices writes only via register_push_device');
  end;

  begin
    perform public.register_push_device('not-a-token!', 'ios', null);
    raise exception 'FAIL: malformed push token accepted' using errcode = 'assert_failure';
  exception when raise_exception then
    perform pg_temp.ok('malformed push token rejected');
  end;

  perform pg_temp.impersonate(dave, 'dave@test.dev');
  if (select count(*) from public.push_devices) <> 0 then
    raise exception 'FAIL: stranger can see another user''s devices';
  end if;
  delete from public.push_devices where token = repeat('ab', 32);
  execute 'reset role';
  if (select user_id from public.push_devices where token = repeat('ab', 32)) <> bob then
    raise exception 'FAIL: stranger deleted another user''s device';
  end if;
  perform pg_temp.ok('stranger cannot read or delete another user''s push device');

  -- Same phone, new sign-in: the token moves to dave (and is lower-cased).
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  perform public.register_push_device(repeat('AB', 32), 'ios', '1.0 (2)');
  execute 'reset role';
  if (select count(*) from public.push_devices where token = repeat('ab', 32)) <> 1
     or (select user_id from public.push_devices where token = repeat('ab', 32)) <> dave
     or (select app_version from public.push_devices where token = repeat('ab', 32)) <> '1.0 (2)' then
    raise exception 'FAIL: re-registering did not re-home the token';
  end if;
  perform pg_temp.ok('re-registering a token re-homes it to the signed-in user');

  perform pg_temp.impersonate(dave, 'dave@test.dev');
  delete from public.push_devices where token = repeat('ab', 32);
  execute 'reset role';
  if (select count(*) from public.push_devices) <> 0 then
    raise exception 'FAIL: owner could not remove own device';
  end if;
  perform pg_temp.ok('owner removes own push device (logout)');

  perform pg_temp.go_anon();
  begin
    perform public.register_push_device(repeat('ef', 32), 'ios', null);
    raise exception 'FAIL: anon registered a push device' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('anon cannot register a push device');
  end;

  -- Service path (deleteAccount, dead-token cleanup) manages rows directly.
  execute 'reset role';
  insert into public.push_devices (token, user_id) values (repeat('ef', 32), bob);
  delete from public.push_devices where user_id = bob;
  if (select count(*) from public.push_devices) <> 0 then
    raise exception 'FAIL: service path could not delete devices by user';
  end if;
  perform pg_temp.ok('service role manages push devices (deleteAccount cleanup)');

  -- ---- email_unsubscribes: service-only opt-out list ----
  execute 'reset role';
  insert into public.email_unsubscribes (email, source) values ('Opt.Out@Test.dev', 'page');
  begin
    insert into public.email_unsubscribes (email) values ('opt.out@test.dev');
    raise exception 'FAIL: case-variant duplicate accepted' using errcode = 'assert_failure';
  exception when unique_violation then
    perform pg_temp.ok('email_unsubscribes key is case-insensitive');
  end;
  begin
    insert into public.email_unsubscribes (email, source) values ('x@test.dev', 'sms');
    raise exception 'FAIL: unknown source accepted' using errcode = 'assert_failure';
  exception when check_violation then
    perform pg_temp.ok('email_unsubscribes rejects unknown sources');
  end;

  perform pg_temp.impersonate(dave, 'dave@test.dev');
  begin
    perform count(*) from public.email_unsubscribes;
    raise exception 'FAIL: authenticated can read the opt-out list' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('authenticated cannot read email_unsubscribes');
  end;
  begin
    insert into public.email_unsubscribes (email) values ('bob@test.dev');
    raise exception 'FAIL: authenticated can opt someone out' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('authenticated cannot write email_unsubscribes');
  end;
  begin
    delete from public.email_unsubscribes where email = 'opt.out@test.dev';
    raise exception 'FAIL: authenticated can lift an opt-out' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('authenticated cannot delete from email_unsubscribes');
  end;

  perform pg_temp.go_anon();
  begin
    perform count(*) from public.email_unsubscribes;
    raise exception 'FAIL: anon can read the opt-out list' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('anon cannot read email_unsubscribes');
  end;

  -- Service path (unsubscribeEmail resubscribe) lifts the opt-out.
  execute 'reset role';
  if (select count(*) from public.email_unsubscribes where email = 'OPT.OUT@test.dev') <> 1 then
    raise exception 'FAIL: service role cannot look up an opt-out case-insensitively';
  end if;
  delete from public.email_unsubscribes where email = 'opt.out@test.dev';
  if (select count(*) from public.email_unsubscribes) <> 0 then
    raise exception 'FAIL: service role could not lift the opt-out';
  end if;
  perform pg_temp.ok('service role records and lifts opt-outs (unsubscribeEmail)');

  -- ---- business members: owner-only management, member access, invites ----
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  insert into public.business_accounts (owner_id, business_email, business_name)
    values (alice, 'team@test.dev', 'Team Events Ltd') returning id into v_biz;

  -- owner invites bob (existing user) and a stranger with no account yet
  insert into public.business_members (business_id, email, user_id, status)
    values (v_biz, 'bob@test.dev', bob, 'pending') returning id into v_member;
  insert into public.business_members (business_id, email, status)
    values (v_biz, 'newbie@test.dev', 'pending');
  perform pg_temp.ok('owner can invite business members');

  -- pending invitee sees the invite (own row + notifications) but not the business
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  select count(*) into v_count from public.business_members where business_id = v_biz;
  if v_count <> 1 then
    raise exception 'FAIL: pending invitee sees % member rows, expected only their own', v_count;
  end if;
  v_json := public.get_notifications();
  if (v_json -> 'counts' ->> 'businessInvite')::int <> 1
     or (v_json -> 'businessInvites' -> 0 ->> 'business_id')::uuid <> v_biz then
    raise exception 'FAIL: pending business invite missing from get_notifications';
  end if;
  select count(*) into v_count from public.business_accounts where id = v_biz;
  if v_count <> 0 then
    raise exception 'FAIL: pending invitee can read the business account';
  end if;
  perform pg_temp.ok('pending invitee sees their invite but not the business');

  begin
    insert into public.events (host_id, business_id, title, date, start_time, status)
      values (bob, v_biz, 'Not Mine', '2026-10-01', '20:00', 'draft');
    raise exception 'FAIL: non-member created an event under a business' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('non-member cannot create events under a business');
  end;

  -- invite + accept: the inviteBusinessMember / acceptBusinessMember edge
  -- functions do this with the service role, which bypasses RLS but still
  -- needs the table grant (missing until 20260927170000).
  execute 'reset role';
  execute 'set role service_role';
  insert into public.business_members (business_id, email, status)
    values (v_biz, 'ghost@test.dev', 'pending');
  update public.business_members set status = 'accepted' where id = v_member;
  delete from public.business_members where business_id = v_biz and email = 'ghost@test.dev';
  execute 'reset role';
  perform pg_temp.ok('service role can invite and accept business members (edge functions)');

  perform pg_temp.impersonate(bob, 'bob@test.dev');
  select count(*) into v_count from public.business_accounts where id = v_biz;
  if v_count <> 1 then
    raise exception 'FAIL: accepted member cannot read the business account';
  end if;
  update public.business_accounts set description = 'Run by the team' where id = v_biz;
  execute 'reset role';
  if (select description from public.business_accounts where id = v_biz) <> 'Run by the team' then
    raise exception 'FAIL: accepted member could not edit the business';
  end if;
  perform pg_temp.ok('accepted member can read + edit the business account');

  perform pg_temp.impersonate(bob, 'bob@test.dev');
  insert into public.events (host_id, business_id, title, date, start_time, status)
    values (bob, v_biz, 'Team Night', '2026-10-02', '21:00', 'published')
    returning id into v_biz_event;
  select count(*) into v_count from public.business_members where business_id = v_biz;
  if v_count <> 2 then
    raise exception 'FAIL: accepted member sees % team rows, expected 2', v_count;
  end if;
  perform pg_temp.ok('accepted member can create business events and see the team');

  -- the owner manages any event under the business, even one a member created
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  update public.events set title = 'Team Night (renamed)' where id = v_biz_event;
  execute 'reset role';
  if (select title from public.events where id = v_biz_event) <> 'Team Night (renamed)' then
    raise exception 'FAIL: owner could not edit a member-created business event';
  end if;
  perform pg_temp.ok('owner manages events created by team members');

  -- members cannot manage the team
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  begin
    insert into public.business_members (business_id, email, user_id, status)
      values (v_biz, 'dave@test.dev', dave, 'pending');
    raise exception 'FAIL: member invited another member' using errcode = 'assert_failure';
  exception when insufficient_privilege then
    perform pg_temp.ok('member cannot invite other members (owner only)');
  end;
  delete from public.business_members where business_id = v_biz and email = 'newbie@test.dev';
  update public.business_members set status = 'declined' where business_id = v_biz and email = 'newbie@test.dev';
  execute 'reset role';
  if (select status from public.business_members where business_id = v_biz and email = 'newbie@test.dev') is distinct from 'pending' then
    raise exception 'FAIL: member changed or removed another member''s row';
  end if;
  perform pg_temp.ok('member cannot remove or edit other members (owner only)');

  -- strangers see nothing
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  select count(*) into v_count from public.business_members where business_id = v_biz;
  if v_count <> 0 then
    raise exception 'FAIL: stranger can see business members';
  end if;
  delete from public.business_members where id = v_member;
  execute 'reset role';
  if not exists (select 1 from public.business_members where id = v_member) then
    raise exception 'FAIL: stranger removed a business member';
  end if;
  perform pg_temp.ok('stranger cannot see or remove business members');

  -- signing up with the invited email links the pending row
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  values ('00000000-0000-0000-0000-000000000000',
          '88888888-8888-8888-8888-888888888888', 'authenticated', 'authenticated',
          'newbie@test.dev', '', now(), '{}',
          json_build_object('full_name', 'New Member')::jsonb, now(), now());
  if (select user_id from public.business_members where business_id = v_biz and email = 'newbie@test.dev')
     is distinct from '88888888-8888-8888-8888-888888888888'::uuid then
    raise exception 'FAIL: signup trigger did not link the pending business invite';
  end if;
  perform pg_temp.ok('signup trigger links pending business invites by email');

  -- owner removes a member; their access ends
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  delete from public.business_members where id = v_member;
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  select count(*) into v_count from public.business_accounts where id = v_biz;
  if v_count <> 0 then
    raise exception 'FAIL: removed member can still read the business account';
  end if;
  perform pg_temp.ok('owner can remove members and their access ends');

  -- ---- hide_location_until_approved -------------------------------------
  -- Turn on location hiding for the (published, non-paid) event and give it a
  -- real venue/address, then check who get_events_location reveals it to.
  execute 'reset role';
  update public.events
    set hide_location_until_approved = true, is_paid = false, status = 'published',
        venue_name = 'Hidden Club', address = '10 Secret St', venue_lat = 51.5, venue_lng = -0.1
    where id = v_event;
  update public.guestlist_entries set status = 'requested'
    where event_id = v_event and guest_user_id = bob;

  perform pg_temp.impersonate(bob, 'bob@test.dev');
  select address into v_text from public.get_events_location(array[v_event]);
  if v_text is not null then
    raise exception 'FAIL: hidden location leaked to an unapproved guest: %', v_text;
  end if;
  perform pg_temp.ok('hidden location is NULL for an unapproved guest');

  -- The underlying column grant is revoked, so a direct read can't reach it.
  begin
    perform 1 from (select address from public.events where id = v_event) s;
    raise exception 'FAIL: address column is still directly selectable';
  exception when insufficient_privilege then
    perform pg_temp.ok('location column grant revoked (direct select blocked)');
  end;

  execute 'reset role';
  update public.guestlist_entries set status = 'approved'
    where event_id = v_event and guest_user_id = bob;
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  select address into v_text from public.get_events_location(array[v_event]);
  if v_text is distinct from '10 Secret St' then
    raise exception 'FAIL: approved guest cannot see the location: %', v_text;
  end if;
  perform pg_temp.ok('approved guest can see the hidden location');

  perform pg_temp.impersonate(alice, 'alice@test.dev');
  select address into v_text from public.get_events_location(array[v_event]);
  if v_text is distinct from '10 Secret St' then
    raise exception 'FAIL: host cannot see the location of their own hidden event';
  end if;
  perform pg_temp.ok('host can see the hidden location');

  perform pg_temp.go_anon();
  select address into v_text from public.get_events_location(array[v_event]);
  if v_text is not null then
    raise exception 'FAIL: hidden location leaked to anon: %', v_text;
  end if;
  perform pg_temp.ok('hidden location is NULL for anon');

  -- ---- DJ link previews (20261119120000_dj_link_preview.sql) ----
  -- Anon (link crawlers) gets a DJ's public card only when they're billed on
  -- a public, published event; anyone else is null.
  if public.get_dj_link_preview(alice) is not null then
    raise exception 'FAIL: DJ link preview returned a user with no billed sets';
  end if;
  execute 'reset role';
  insert into public.event_dj_lineup (event_id, dj_user_id, dj_name) values (v_event, alice, 'Alice');
  perform pg_temp.go_anon();
  v_json := public.get_dj_link_preview(alice);
  if exists (select 1 from public.events where id = v_event and status = 'published' and is_public) then
    if v_json ->> 'name' is null or v_json ? 'email' then
      raise exception 'FAIL: billed DJ link preview wrong: %', v_json;
    end if;
  elsif v_json is not null then
    raise exception 'FAIL: DJ preview exposed a DJ billed only on a private/draft event';
  end if;
  execute 'reset role';
  delete from public.event_dj_lineup where event_id = v_event and dj_user_id = alice;
  perform pg_temp.ok('DJ link preview is anon-readable only for publicly billed DJs');

  -- ---- shareable profiles (20261218120000_public_profile.sql) ----
  -- Anyone with the link (anon too) gets the name, photo, socials and the
  -- counts; never the email or phone. Nothing for an unknown, nameless,
  -- banned or blocked profile.
  execute 'reset role';
  select count(*) into v_count from public.events
    where host_id = alice and business_id is null and status in ('published', 'completed');
  perform pg_temp.go_anon();
  v_json := public.get_public_profile(alice);
  if v_json is null or v_json ->> 'name' is distinct from 'Alice Host' then
    raise exception 'FAIL: public profile missing for anon: %', v_json;
  end if;
  if v_json ? 'email' or v_json ? 'phone' or v_json::text ilike '%alice@test.dev%' then
    raise exception 'FAIL: public profile leaks contact details: %', v_json;
  end if;
  if (v_json ->> 'hosted')::int <> v_count then
    raise exception 'FAIL: public profile hosted count % <> %', v_json ->> 'hosted', v_count;
  end if;
  if not (v_json ? 'nights_out' and v_json ? 'friends') then
    raise exception 'FAIL: public profile is missing its counts: %', v_json;
  end if;
  if public.get_public_profile('99999999-9999-9999-9999-999999999999') is not null then
    raise exception 'FAIL: public profile returned a row for an unknown id';
  end if;
  perform pg_temp.ok('public profile: anon gets name and counts, never email or phone');

  -- a block either way round hides the profile from the other person only
  execute 'reset role';
  insert into public.user_blocks (blocker_id, blocked_id) values (alice, bob);
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if public.get_public_profile(alice) is not null then
    raise exception 'FAIL: blocked user can open the blocker''s public profile';
  end if;
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  if public.get_public_profile(bob) is not null then
    raise exception 'FAIL: blocker can open the blocked user''s public profile';
  end if;
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  if public.get_public_profile(alice) is null then
    raise exception 'FAIL: a block between two others hid the public profile';
  end if;
  execute 'reset role';
  delete from public.user_blocks where blocker_id = alice and blocked_id = bob;
  perform pg_temp.ok('public profile: hidden between a blocked pair only');

  -- banned and nameless profiles are not shareable
  update public.profiles set banned_at = now() where id = carol;
  perform pg_temp.go_anon();
  if public.get_public_profile(carol) is not null then
    raise exception 'FAIL: public profile of a banned account';
  end if;
  execute 'reset role';
  update public.profiles set banned_at = null, full_name = '  ' where id = carol;
  perform pg_temp.go_anon();
  if public.get_public_profile(carol) is not null then
    raise exception 'FAIL: public profile of an account with no name';
  end if;
  execute 'reset role';
  update public.profiles set full_name = 'Carol Door' where id = carol;
  perform pg_temp.ok('public profile: none for banned or nameless accounts');

  -- ---- initials avatar look (20261231150000_profile_avatar_look.sql) ----
  -- A person sets their own look; only the offered values are accepted;
  -- nobody else can change it; signed-in users and the public profile read it.
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  update public.profiles set avatar_look = 'sunset:neon' where id = bob;
  begin
    update public.profiles set avatar_look = 'sunset:sparkle' where id = bob;
    raise exception 'FAIL: an unknown avatar look was saved';
  exception when check_violation then null;
  end;
  update public.profiles set avatar_look = 'ice:glass' where id = alice;  -- not bob's row: no effect
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  if (select avatar_look from public.profiles where id = bob) is distinct from 'sunset:neon' then
    raise exception 'FAIL: a signed-in user cannot read another person''s avatar look';
  end if;
  execute 'reset role';
  if (select avatar_look from public.profiles where id = alice) is not null then
    raise exception 'FAIL: a user changed someone else''s avatar look';
  end if;
  perform pg_temp.go_anon();
  if public.get_public_profile(bob) ->> 'avatar_look' is distinct from 'sunset:neon' then
    raise exception 'FAIL: public profile is missing the avatar look';
  end if;
  execute 'reset role';
  if has_column_privilege('anon', 'public.profiles', 'avatar_look', 'select')
     or has_column_privilege('anon', 'public.profiles', 'avatar_look', 'update') then
    raise exception 'FAIL: anon has a privilege on profiles.avatar_look';
  end if;
  update public.profiles set avatar_look = null where id = bob;
  perform pg_temp.ok('avatar look: own row only, offered values only, readable by signed-in users and the public profile');

  -- ---- admins can read analytics data for events they don't manage ----
  -- (20261103120000_admin_read_analytics.sql widened these SELECT policies.)
  -- Seed one manager-only row in each analytics table on alice's event, keyed
  -- to a probe email that belongs to nobody in the suite.
  execute 'reset role';
  insert into public.promoters (event_id, name, email, commission_percent)
    values (v_event, 'Analytics Promoter', 'analytics@promoter.test', 10);
  insert into public.promo_codes (event_id, code) values (v_event, 'ADMIN10');
  insert into public.guestlist_entries (event_id, guest_email, status, source)
    values (v_event, 'analyticsprobe@test.dev', 'requested', 'request');
  insert into public.ticket_tiers (event_id, name, price_minor, quantity)
    values (v_event, 'Analytics Tier', 1000, 10) returning id into v_id;
  insert into public.ticket_orders (event_id, tier_id, guest_email, unit_price_minor, paid_minor, status)
    values (v_event, v_id, 'analyticsprobe@test.dev', 1000, 1000, 'paid');

  -- bob, not dave: dave is door staff on this event, and staff can read its
  -- guestlist. bob is only a guest, so he sees none of this manager-only data
  -- (and not the probe guest row, which isn't his).
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if (select count(*) from public.guestlist_entries where event_id = v_event and guest_email = 'analyticsprobe@test.dev') <> 0
     or (select count(*) from public.promoters where event_id = v_event) <> 0
     or (select count(*) from public.promo_codes where event_id = v_event) <> 0
     or (select count(*) from public.ticket_orders where event_id = v_event and guest_email = 'analyticsprobe@test.dev') <> 0 then
    raise exception 'FAIL: non-manager read another event''s analytics data' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('non-manager cannot read another event''s analytics data');

  -- promote bob to admin: the widened SELECT policies now let them read it all.
  execute 'reset role';
  update public.profiles set role = 'admin' where id = bob;
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  if (select count(*) from public.guestlist_entries where event_id = v_event and guest_email = 'analyticsprobe@test.dev') < 1
     or (select count(*) from public.promoters where event_id = v_event) < 1
     or (select count(*) from public.promo_codes where event_id = v_event) < 1
     or (select count(*) from public.ticket_orders where event_id = v_event and guest_email = 'analyticsprobe@test.dev') < 1 then
    raise exception 'FAIL: admin cannot read analytics data for an unmanaged event' using errcode = 'assert_failure';
  end if;
  perform pg_temp.ok('admin can read analytics data for events they do not manage');

  -- revert so the final state leaves bob a plain user again
  execute 'reset role';
  update public.profiles set role = 'user' where id = bob;

  -- ---- door lists (20261111120000_door_lists.sql) ----
  -- The allow-listed account owns lists; people it invites can read, add and
  -- check in; everyone else sees nothing.
  execute 'reset role';
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                          email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                          created_at, updated_at)
  values ('00000000-0000-0000-0000-000000000000',
          'c0ffee00-0000-4000-8000-00000000d00e', 'authenticated', 'authenticated',
          'soooomuchcoffee@gmail.com', '', now(), '{}',
          json_build_object('full_name', 'Door Owner')::jsonb, now(), now());

  perform pg_temp.impersonate('c0ffee00-0000-4000-8000-00000000d00e'::uuid, 'soooomuchcoffee@gmail.com');
  insert into public.door_lists (name) values ('Test Door List') returning id into v_id;
  insert into public.door_list_guests (list_id, name, status, plus_ones)
    values (v_id, 'Jo Guest', 'Going', 1) returning id into v_entry;
  insert into public.door_list_guests (list_id, name, status, plus_one_of)
    values (v_id, 'Jo Guest +1', 'Going', v_entry);
  v_json := public.door_list_set_checkin(v_entry, true);
  if (v_json ->> 'already')::boolean or v_json ->> 'checked_in_at' is null then
    raise exception 'FAIL: door list check-in did not record';
  end if;
  v_json := public.door_list_set_checkin(v_entry, true);
  if not (v_json ->> 'already')::boolean then
    raise exception 'FAIL: repeat door list check-in not reported as already in';
  end if;
  perform pg_temp.ok('allow-listed owner builds a door list and checks a guest in once');

  -- dave isn't invited: sees nothing, can't create lists or touch check-ins
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  if (select count(*) from public.door_lists) <> 0
     or (select count(*) from public.door_list_guests) <> 0 then
    raise exception 'FAIL: uninvited user read a door list';
  end if;
  begin
    insert into public.door_lists (name) values ('Nope');
    raise exception 'FAIL: non-allow-listed account created a door list' using errcode = 'assert_failure';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.door_list_set_checkin(v_entry, false);
    raise exception 'FAIL: uninvited user changed a door list check-in' using errcode = 'assert_failure';
  exception when no_data_found then null;
  end;
  perform pg_temp.ok('door lists are invisible to people who were not invited');

  -- the owner invites dave by email: he can read, add and check in, but not
  -- delete the list or invite anyone himself
  perform pg_temp.impersonate('c0ffee00-0000-4000-8000-00000000d00e'::uuid, 'soooomuchcoffee@gmail.com');
  insert into public.door_list_members (list_id, email) values (v_id, 'dave@test.dev');

  perform pg_temp.impersonate(dave, 'dave@test.dev');
  if (select count(*) from public.door_list_guests where list_id = v_id) <> 2 then
    raise exception 'FAIL: invited member cannot read the door list';
  end if;
  insert into public.door_list_guests (list_id, name, status) values (v_id, 'Walk In', 'Walk-in');
  perform public.door_list_set_checkin(v_entry, false);
  delete from public.door_lists where id = v_id;
  begin
    insert into public.door_list_members (list_id, email) values (v_id, 'carol@test.dev');
    raise exception 'FAIL: member invited someone else' using errcode = 'assert_failure';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';
  if (select count(*) from public.door_lists where id = v_id) <> 1 then
    raise exception 'FAIL: member deleted the door list';
  end if;
  if (select checked_in_at from public.door_list_guests where id = v_entry) is not null then
    raise exception 'FAIL: member could not undo a check-in';
  end if;
  if (select count(*) from public.door_list_guests where list_id = v_id) <> 3 then
    raise exception 'FAIL: member could not add a guest';
  end if;
  perform pg_temp.ok('invited member reads, adds and checks in but cannot delete or invite');

  -- the shared list shows in dave's notifications until he opens it
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  v_json := public.get_notifications();
  if (v_json -> 'counts' ->> 'doorListInvite')::int <> 1
     or v_json -> 'doorListInvites' -> 0 ->> 'list_id' <> v_id::text then
    raise exception 'FAIL: door list invite missing from notifications: %', v_json -> 'doorListInvites';
  end if;
  perform public.door_list_mark_opened(v_id);
  if (public.get_notifications() -> 'counts' ->> 'doorListInvite')::int <> 0 then
    raise exception 'FAIL: opening the door list did not clear the notification';
  end if;
  perform pg_temp.ok('door list invite shows in notifications until opened');

  -- a member can remove people; a host's plus-ones go with them
  delete from public.door_list_guests where list_id = v_id and name = 'Jo Guest';
  if (select count(*) from public.door_list_guests where list_id = v_id) <> 1 then
    raise exception 'FAIL: removing a guest did not take their plus-one with them';
  end if;
  perform pg_temp.ok('member removes a guest and their plus-ones');

  perform pg_temp.impersonate(carol, 'carol@test.dev');
  if (select count(*) from public.door_list_guests) <> 0 then
    raise exception 'FAIL: a non-member saw a shared door list';
  end if;
  perform pg_temp.ok('a shared door list stays hidden from everyone else');
  execute 'reset role';

  raise notice '';
  raise notice 'ALL % CHECKS PASSED', currval('pg_temp.t_pass');
end $test$;

-- ---- business creation by a brand-new user ------------------------------
-- Regression for 20261011120000_business_select_owner.sql. A user who owns no
-- business yet could not create one: the INSERT passed, but the RETURNING
-- check of business_select failed. The DO block above only creates businesses
-- as alice, who already owns one, so this runs as a new user.
insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                        email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                        created_at, updated_at)
values ('00000000-0000-0000-0000-000000000000',
        '99999999-9999-9999-9999-999999999999', 'authenticated', 'authenticated',
        'first.biz@test.dev', '', now(), '{}',
        json_build_object('full_name', 'First Business')::jsonb, now(), now());
begin;
select set_config('request.jwt.claims',
  json_build_object('sub', '99999999-9999-9999-9999-999999999999',
                    'email', 'first.biz@test.dev', 'role', 'authenticated')::text, true);
set local role authenticated;
insert into public.business_accounts (owner_id, business_email, business_name)
  values ('99999999-9999-9999-9999-999999999999', 'first.biz@test.dev', 'First Events Ltd')
  returning business_name;
rollback;
do $$ begin raise notice 'PASS: a new user can create their first business (INSERT ... RETURNING)'; end $$;

-- ---- content reports and user blocks (20261022120000_ugc_safety.sql) ----
do $test$
declare
  alice uuid := '11111111-1111-1111-1111-111111111111';
  bob   uuid := '22222222-2222-2222-2222-222222222222';
  dave  uuid := '44444444-4444-4444-4444-444444444444';
  v_count int;
  v_report uuid;
begin
  -- a user blocks and lists only their own blocks
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  insert into public.user_blocks (blocker_id, blocked_id) values (bob, dave);
  begin
    insert into public.user_blocks (blocker_id, blocked_id) values (alice, dave);
    raise exception 'FAIL: user created a block on behalf of someone else';
  exception when insufficient_privilege then null;
  end;
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  select count(*) into v_count from public.user_blocks;
  if v_count <> 0 then
    raise exception 'FAIL: blocked user can see who blocked them';
  end if;
  perform pg_temp.ok('users manage only their own blocks, and the blocked user cannot see them');

  -- a blocked pair cannot open a friend request in either direction
  begin
    insert into public.friend_requests (sender_id, receiver_id, status) values (dave, bob, 'pending');
    raise exception 'FAIL: blocked user sent a friend request to the blocker';
  exception when insufficient_privilege then null;
  end;
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  begin
    insert into public.friend_requests (sender_id, receiver_id, status) values (bob, dave, 'pending');
    raise exception 'FAIL: blocker sent a friend request to the blocked user';
  exception when insufficient_privilege then null;
  end;
  perform pg_temp.ok('a blocked pair cannot send friend requests either way');

  -- unblocking lifts the restriction
  delete from public.user_blocks where blocker_id = bob and blocked_id = dave;
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  insert into public.friend_requests (sender_id, receiver_id, status) values (dave, bob, 'pending');
  delete from public.friend_requests where sender_id = dave and receiver_id = bob;
  perform pg_temp.ok('unblocking allows friend requests again');

  -- reports: clients cannot insert or read; admins read and resolve
  begin
    insert into public.content_reports (reporter_id, target_type, reason) values (dave, 'user', 'spam');
    raise exception 'FAIL: client inserted a content report directly';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';
  insert into public.content_reports (reporter_id, target_type, reported_user_id, reason)
    values (dave, 'user', bob, 'harassment') returning id into v_report;
  perform pg_temp.impersonate(dave, 'dave@test.dev');
  select count(*) into v_count from public.content_reports;
  if v_count <> 0 then
    raise exception 'FAIL: non-admin can read content reports';
  end if;
  update public.content_reports set status = 'dismissed' where id = v_report;
  execute 'reset role';
  if (select status from public.content_reports where id = v_report) <> 'open' then
    raise exception 'FAIL: non-admin changed a report status';
  end if;
  update public.profiles set role = 'admin' where id = alice;
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  update public.content_reports set status = 'resolved', resolved_at = now(), resolved_by = alice
    where id = v_report;
  select count(*) into v_count from public.content_reports where id = v_report and status = 'resolved';
  if v_count <> 1 then
    raise exception 'FAIL: admin could not read or resolve a report';
  end if;
  execute 'reset role';
  update public.profiles set role = 'user' where id = alice;
  perform pg_temp.ok('content reports are admin-only: clients cannot insert, read or resolve them');

  -- app_config: anyone can read the minimum version (the check runs before
  -- sign-in); no client can change it.
  execute 'reset role';
  execute 'set local role anon';
  select count(*) into v_count from public.app_config where ios_min_version is not null;
  if v_count <> 1 then
    raise exception 'FAIL: anon cannot read app_config';
  end if;
  begin
    update public.app_config set ios_min_version = '9.9';
    raise exception 'FAIL: anon changed app_config';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';
  perform pg_temp.impersonate(alice, 'alice@test.dev');
  begin
    update public.app_config set ios_min_version = '9.9';
    raise exception 'FAIL: signed-in user changed app_config';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';
  perform pg_temp.ok('app_config is readable by everyone and writable by no client');

  -- ---- platform fee: a default in app_config, an override per event ----
  -- Only the service role (the adminEvents edge function) may write either.
  -- Every check below looks at what is stored afterwards, never at which
  -- error a refused write raised.
  execute 'reset role';
  declare
    v_fee_ev uuid;
    v_fee_aed uuid;
    v_fee_biz uuid;
    v_fee_biz_ev uuid;
    v_fee_new uuid;
    carol uuid := '33333333-3333-3333-3333-333333333333';
    v_pct numeric;
    v_fixed int;
    r record;
  begin
    -- The default is 4% + 45/45/45/200 (20261223120000).
    select * into r from public.app_config;
    if r.fee_percent <> 4 or r.fee_fixed_gbp_minor <> 45 or r.fee_fixed_eur_minor <> 45
       or r.fee_fixed_usd_minor <> 45 or r.fee_fixed_aed_minor <> 200 then
      raise exception 'FAIL: default fee is not 4%% + 45/45/45/200: %', row_to_json(r);
    end if;
    if r.fee_updated_by is not null then
      raise exception 'FAIL: default fee claims an editor';
    end if;
    perform pg_temp.ok('default fee is 4% + 45/45/45/200');

    insert into public.events (host_id, title, date, start_time, status, is_paid, currency)
      values (alice, 'Fee test GBP', '2099-02-01', '20:00', 'published', true, 'gbp') returning id into v_fee_ev;
    insert into public.events (host_id, title, date, start_time, status, is_paid, currency)
      values (alice, 'Fee test AED', '2099-02-02', '20:00', 'published', true, 'aed') returning id into v_fee_aed;
    insert into public.event_co_hosts (event_id, email, user_id, status)
      values (v_fee_ev, 'bob@test.dev', bob, 'accepted');
    insert into public.business_accounts (owner_id, business_email, business_name)
      values (alice, 'fees@test.dev', 'Fee Test Ltd') returning id into v_fee_biz;
    insert into public.business_members (business_id, email, user_id, status)
      values (v_fee_biz, 'carol@test.dev', carol, 'accepted');
    insert into public.events (host_id, business_id, title, date, start_time, status, is_paid, currency)
      values (alice, v_fee_biz, 'Fee test business', '2099-02-03', '20:00', 'published', true, 'gbp')
      returning id into v_fee_biz_ev;
    if exists (select 1 from public.events where id in (v_fee_ev, v_fee_aed, v_fee_biz_ev)
                 and (fee_percent is not null or fee_fixed_minor is not null)) then
      raise exception 'FAIL: a new event does not start on the default fee';
    end if;
    perform pg_temp.ok('a new event has no fee override');

    -- Everyone who can read the event can read its fee and the default.
    perform pg_temp.go_anon();
    select count(*) into v_count from public.events
      where id = v_fee_ev and fee_percent is null and fee_fixed_minor is null;
    if v_count <> 1 then raise exception 'FAIL: anon cannot read an event''s fee columns'; end if;
    select count(*) into v_count from public.app_config where fee_percent = 4 and fee_fixed_aed_minor = 200;
    if v_count <> 1 then raise exception 'FAIL: anon cannot read the default fee'; end if;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    select count(*) into v_count from public.events where id = v_fee_ev and fee_percent is null;
    if v_count <> 1 then raise exception 'FAIL: a guest cannot read an event''s fee columns'; end if;
    select count(*) into v_count from public.app_config where fee_fixed_gbp_minor = 45;
    if v_count <> 1 then raise exception 'FAIL: a signed-in user cannot read the default fee'; end if;
    execute 'reset role';
    perform pg_temp.ok('event fee and default fee are readable by guests and signed-out visitors');

    -- Host: cannot set the override, alone or hidden in an allowed update.
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    begin update public.events set fee_percent = 0 where id = v_fee_ev; exception when others then null; end;
    begin update public.events set fee_fixed_minor = 0 where id = v_fee_ev; exception when others then null; end;
    begin update public.events set fee_percent = 0, fee_fixed_minor = 0 where id = v_fee_ev; exception when others then null; end;
    begin
      update public.events set title = 'Fee test GBP renamed', fee_percent = 0 where id = v_fee_ev;
    exception when others then null;
    end;
    begin
      update public.events set fee_updated_by = alice, fee_updated_at = now() where id = v_fee_ev;
    exception when others then null;
    end;
    -- ...nor create an event that starts with one.
    begin
      insert into public.events (host_id, title, date, start_time, status, fee_percent, fee_fixed_minor)
        values (alice, 'Fee test smuggled', '2099-02-04', '20:00', 'draft', 0, 0);
    exception when others then null;
    end;
    execute 'reset role';
    if exists (select 1 from public.events where host_id = alice and title like 'Fee test%'
                 and (fee_percent is not null or fee_fixed_minor is not null
                      or fee_updated_by is not null or fee_updated_at is not null)) then
      raise exception 'FAIL: a host set a fee override on their own event';
    end if;
    delete from public.events where title = 'Fee test smuggled';
    perform pg_temp.ok('host cannot set a fee override (update or insert)');

    -- Accepted co-host and accepted business member: the same.
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    begin update public.events set fee_percent = 0 where id = v_fee_ev; exception when others then null; end;
    begin update public.events set fee_fixed_minor = 1 where id = v_fee_ev; exception when others then null; end;
    perform pg_temp.impersonate(carol, 'carol@test.dev');
    begin update public.events set fee_percent = 0 where id = v_fee_biz_ev; exception when others then null; end;
    begin update public.events set fee_fixed_minor = 1 where id = v_fee_biz_ev; exception when others then null; end;
    -- A stranger, and a signed-out visitor.
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    begin update public.events set fee_percent = 0 where id = v_fee_ev; exception when others then null; end;
    perform pg_temp.go_anon();
    begin update public.events set fee_percent = 0 where id = v_fee_ev; exception when others then null; end;
    execute 'reset role';
    if exists (select 1 from public.events where id in (v_fee_ev, v_fee_aed, v_fee_biz_ev)
                 and (fee_percent is not null or fee_fixed_minor is not null)) then
      raise exception 'FAIL: a co-host, business member, stranger or anon set a fee override';
    end if;
    perform pg_temp.ok('co-host, business member, stranger and anon cannot set a fee override');

    -- An admin signed in to the app has no direct write either: the only
    -- writer is the adminEvents edge function (service role).
    update public.profiles set role = 'admin' where id = dave;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    begin update public.events set fee_percent = 0 where id = v_fee_ev; exception when others then null; end;
    begin update public.app_config set fee_percent = 0; exception when others then null; end;
    execute 'reset role';
    update public.profiles set role = 'user' where id = dave;
    if (select fee_percent from public.events where id = v_fee_ev) is not null
       or (select fee_percent from public.app_config) <> 4 then
      raise exception 'FAIL: an admin wrote a fee through the client API';
    end if;
    perform pg_temp.ok('an admin has no direct client write on fees (edge function only)');

    -- The trigger is a second lock: even if a client role is one day given
    -- UPDATE on these columns, a host's write keeps the fee as it was.
    execute 'set local role service_role';
    update public.events set fee_percent = 1.5, fee_fixed_minor = 30 where id = v_fee_ev;
    execute 'reset role';
    grant update (fee_percent, fee_fixed_minor, fee_updated_by, fee_updated_at) on public.events to authenticated;
    grant insert (fee_percent, fee_fixed_minor) on public.events to authenticated;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.events set fee_percent = 0, fee_fixed_minor = 0, fee_updated_by = alice where id = v_fee_ev;
    update public.events set fee_percent = 0 where id = v_fee_aed;
    insert into public.events (host_id, title, date, start_time, status, fee_percent, fee_fixed_minor)
      values (alice, 'Fee test smuggled', '2099-02-04', '20:00', 'draft', 0, 0) returning id into v_fee_new;
    execute 'reset role';
    revoke update (fee_percent, fee_fixed_minor, fee_updated_by, fee_updated_at) on public.events from authenticated;
    revoke insert (fee_percent, fee_fixed_minor) on public.events from authenticated;
    select fee_percent, fee_fixed_minor into v_pct, v_fixed from public.events where id = v_fee_ev;
    if v_pct is distinct from 1.5 or v_fixed is distinct from 30
       or (select fee_updated_by from public.events where id = v_fee_ev) is not null then
      raise exception 'FAIL: with a column grant, a host changed the fee (% / %)', v_pct, v_fixed;
    end if;
    if (select fee_percent from public.events where id = v_fee_aed) is not null
       or exists (select 1 from public.events where id = v_fee_new
                    and (fee_percent is not null or fee_fixed_minor is not null)) then
      raise exception 'FAIL: with a column grant, a host set a fee on an event';
    end if;
    delete from public.events where id = v_fee_new;
    perform pg_temp.ok('events_guard_fee keeps the fee for client roles even with a column grant');

    -- The service role (what adminEvents uses) can set, change and clear it.
    execute 'set local role service_role';
    update public.events set fee_percent = 0, fee_fixed_minor = 0, fee_updated_by = dave, fee_updated_at = now()
      where id = v_fee_ev;
    update public.events set fee_percent = null, fee_fixed_minor = 150 where id = v_fee_aed;
    execute 'reset role';
    select fee_percent, fee_fixed_minor into v_pct, v_fixed from public.events where id = v_fee_ev;
    if v_pct is distinct from 0 or v_fixed is distinct from 0
       or (select fee_updated_by from public.events where id = v_fee_ev) is distinct from dave then
      raise exception 'FAIL: service role could not set a zero fee';
    end if;
    select fee_percent, fee_fixed_minor into v_pct, v_fixed from public.events where id = v_fee_aed;
    if v_pct is not null or v_fixed is distinct from 150 then
      raise exception 'FAIL: the two overrides are not independent';
    end if;
    -- A host's ordinary edit afterwards leaves the override alone.
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.events set title = 'Fee test GBP edited', fee_mode = 'pass_on' where id = v_fee_ev;
    execute 'reset role';
    select fee_percent, fee_fixed_minor into v_pct, v_fixed from public.events where id = v_fee_ev;
    if v_pct is distinct from 0 or v_fixed is distinct from 0
       or (select title from public.events where id = v_fee_ev) <> 'Fee test GBP edited' then
      raise exception 'FAIL: a host edit changed or was blocked by the fee override';
    end if;
    execute 'set local role service_role';
    update public.events set fee_percent = null, fee_fixed_minor = null where id = v_fee_ev;
    execute 'reset role';
    if exists (select 1 from public.events where id = v_fee_ev
                 and (fee_percent is not null or fee_fixed_minor is not null)) then
      raise exception 'FAIL: service role could not reset the fee to the default';
    end if;
    perform pg_temp.ok('service role sets, changes and resets an event fee; host edits keep it');

    -- Limits on the override: percent 0..20, fixed 0..500 (0..2000 for AED).
    execute 'set local role service_role';
    begin update public.events set fee_percent = 20.01 where id = v_fee_ev; exception when check_violation then null; end;
    begin update public.events set fee_percent = -0.01 where id = v_fee_ev; exception when check_violation then null; end;
    begin update public.events set fee_fixed_minor = 501 where id = v_fee_ev; exception when check_violation then null; end;
    begin update public.events set fee_fixed_minor = -1 where id = v_fee_ev; exception when check_violation then null; end;
    begin update public.events set fee_fixed_minor = 2001 where id = v_fee_aed; exception when check_violation then null; end;
    execute 'reset role';
    if exists (select 1 from public.events where id = v_fee_ev
                 and (fee_percent is not null or fee_fixed_minor is not null))
       or (select fee_fixed_minor from public.events where id = v_fee_aed) is distinct from 150 then
      raise exception 'FAIL: an out-of-range fee override was stored';
    end if;
    execute 'set local role service_role';
    update public.events set fee_percent = 20, fee_fixed_minor = 500 where id = v_fee_ev;
    update public.events set fee_percent = 0, fee_fixed_minor = 2000 where id = v_fee_aed;
    execute 'reset role';
    if (select fee_percent from public.events where id = v_fee_ev) <> 20
       or (select fee_fixed_minor from public.events where id = v_fee_ev) <> 500
       or (select fee_fixed_minor from public.events where id = v_fee_aed) <> 2000 then
      raise exception 'FAIL: the top of the fee range was refused';
    end if;
    -- 20.00 AED fixed is not valid in another currency: the row cannot move
    -- to GBP while it holds that override.
    begin update public.events set currency = 'gbp' where id = v_fee_aed; exception when check_violation then null; end;
    if (select currency from public.events where id = v_fee_aed) <> 'aed' then
      raise exception 'FAIL: an AED-sized fixed fee was carried into a GBP event';
    end if;
    perform pg_temp.ok('fee override limits: percent 0-20, fixed 0-500 (0-2000 for AED)');

    -- The default: no client can change it; the service role can, inside limits.
    perform pg_temp.go_anon();
    begin update public.app_config set fee_percent = 0; exception when others then null; end;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    begin update public.app_config set fee_percent = 0, fee_fixed_gbp_minor = 0; exception when others then null; end;
    begin update public.app_config set fee_fixed_aed_minor = 0; exception when others then null; end;
    begin insert into public.app_config (id, fee_percent) values (false, 0); exception when others then null; end;
    begin delete from public.app_config; exception when others then null; end;
    execute 'reset role';
    select * into r from public.app_config;
    if (select count(*) from public.app_config) <> 1 or r.fee_percent <> 4 or r.fee_fixed_gbp_minor <> 45
       or r.fee_fixed_aed_minor <> 200 then
      raise exception 'FAIL: a client changed the default fee: %', row_to_json(r);
    end if;
    perform pg_temp.ok('no client can change the default fee');

    execute 'set local role service_role';
    begin update public.app_config set fee_percent = 20.01; exception when check_violation then null; end;
    begin update public.app_config set fee_percent = -1; exception when check_violation then null; end;
    begin update public.app_config set fee_fixed_gbp_minor = 501; exception when check_violation then null; end;
    begin update public.app_config set fee_fixed_eur_minor = 501; exception when check_violation then null; end;
    begin update public.app_config set fee_fixed_usd_minor = -1; exception when check_violation then null; end;
    begin update public.app_config set fee_fixed_aed_minor = 2001; exception when check_violation then null; end;
    execute 'reset role';
    select * into r from public.app_config;
    if r.fee_percent <> 4 or r.fee_fixed_gbp_minor <> 45 or r.fee_fixed_eur_minor <> 45
       or r.fee_fixed_usd_minor <> 45 or r.fee_fixed_aed_minor <> 200 then
      raise exception 'FAIL: an out-of-range default fee was stored: %', row_to_json(r);
    end if;
    execute 'set local role service_role';
    update public.app_config set fee_percent = 0, fee_fixed_gbp_minor = 500, fee_fixed_eur_minor = 0,
      fee_fixed_usd_minor = 500, fee_fixed_aed_minor = 2000, fee_updated_by = dave, fee_updated_at = now();
    execute 'reset role';
    select * into r from public.app_config;
    if r.fee_percent <> 0 or r.fee_fixed_gbp_minor <> 500 or r.fee_fixed_eur_minor <> 0
       or r.fee_fixed_usd_minor <> 500 or r.fee_fixed_aed_minor <> 2000 or r.fee_updated_by is distinct from dave then
      raise exception 'FAIL: service role could not change the default fee: %', row_to_json(r);
    end if;
    -- Back to the seeded default for everything that runs after this.
    update public.app_config set fee_percent = 4, fee_fixed_gbp_minor = 45, fee_fixed_eur_minor = 45,
      fee_fixed_usd_minor = 45, fee_fixed_aed_minor = 200, fee_updated_by = null, fee_updated_at = null;
    perform pg_temp.ok('service role changes the default fee inside its limits (0-20%, 0-500, AED 0-2000)');

    -- These public events must not reach the later suites.
    delete from public.events where id in (v_fee_ev, v_fee_aed, v_fee_biz_ev);
    delete from public.business_accounts where id = v_fee_biz;
  end;

  -- record_promoter_sale: a negative commission (an order priced below the
  -- platform fee) must not reduce what the promoter is owed; the rest of the
  -- sale still counts. Clients can't call it.
  execute 'reset role';
  declare
    v_event uuid;
    v_promoter uuid;
    v_owed bigint;
    v_sold int;
    v_uses int;
  begin
    insert into public.events (host_id, title, date, start_time, status)
      values (alice, 'Commission test', '2099-01-01', '20:00', 'published') returning id into v_event;
    insert into public.promoters (event_id, name, email, commission_percent, commission_owed_minor)
      values (v_event, 'Commission Promoter', 'commission@promoter.test', 10, 100) returning id into v_promoter;
    perform public.record_promoter_sale(v_promoter, 1, 40, -7, 0);
    select commission_owed_minor, tickets_sold, discount_used_count
      into v_owed, v_sold, v_uses from public.promoters where id = v_promoter;
    if v_owed <> 100 or v_sold <> 1 or v_uses <> 0 then
      raise exception 'FAIL: negative commission changed owed to % (sold %, uses %)', v_owed, v_sold, v_uses;
    end if;
    perform public.record_promoter_sale(v_promoter, 1, 1000, 50, 25);
    select commission_owed_minor, discount_used_count
      into v_owed, v_uses from public.promoters where id = v_promoter;
    if v_owed <> 150 or v_uses <> 1 then
      raise exception 'FAIL: normal commission gave owed %, uses %', v_owed, v_uses;
    end if;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    begin
      perform public.record_promoter_sale(v_promoter, 1, 0, 1000000, 0);
      raise exception 'FAIL: a client called record_promoter_sale';
    exception when insufficient_privilege then null;
    end;
    execute 'reset role';
  end;
  perform pg_temp.ok('record_promoter_sale ignores negative commission and stays service-role only');

  -- guestlist_entries_view: the staff check runs one time for each query
  -- (my_staff_event_ids), and must agree with is_event_staff for every event.
  declare
    v_host_ev uuid; v_co_ev uuid; v_staff_ev uuid; v_biz_ev uuid; v_gv_biz uuid;
    v_ids uuid[]; v_bad int; v_rows int; v_notes int;
    carol uuid := '33333333-3333-3333-3333-333333333333';
    v_p record;
  begin
    execute 'reset role';
    insert into public.events (host_id, title, date, start_time, status)
      values (dave, 'GV Host', '2026-12-01', '20:00', 'published') returning id into v_host_ev;
    insert into public.events (host_id, title, date, start_time, status)
      values (dave, 'GV Co-host', '2026-12-02', '20:00', 'published') returning id into v_co_ev;
    insert into public.event_co_hosts (event_id, email, user_id, status)
      values (v_co_ev, 'bob@test.dev', bob, 'accepted');
    insert into public.events (host_id, title, date, start_time, status)
      values (dave, 'GV Staff', '2026-12-03', '20:00', 'published') returning id into v_staff_ev;
    insert into public.event_staff (event_id, user_id, name, role, created_by)
      values (v_staff_ev, carol, 'Carol', 'doorman', dave);
    insert into public.business_accounts (owner_id, business_email, business_name)
      values (dave, 'gv@test.dev', 'GV Ltd') returning id into v_gv_biz;
    insert into public.business_members (business_id, email, user_id, status)
      values (v_gv_biz, 'carol@test.dev', carol, 'accepted');
    insert into public.events (host_id, business_id, title, date, start_time, status)
      values (dave, v_gv_biz, 'GV Business', '2026-12-04', '20:00', 'published') returning id into v_biz_ev;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, guest_name, status, source, notes)
      values (v_host_ev, carol, 'carol@test.dev', 'Carol', 'approved', 'manual', 'note one'),
             (v_host_ev, null, 'someone@test.dev', 'Someone', 'approved', 'manual', 'note two');
    select array_agg(id) into v_ids from public.events;

    for v_p in select * from (values (alice, 'alice@test.dev'), (bob, 'bob@test.dev'),
                                     (carol, 'carol@test.dev'), (dave, 'dave@test.dev')) as t(uid, mail) loop
      perform pg_temp.impersonate(v_p.uid, v_p.mail);
      select count(*) into v_bad from unnest(v_ids) as e(id)
        where public.is_event_staff(e.id)
              is distinct from (e.id in (select public.my_staff_event_ids()));
      if v_bad <> 0 then
        raise exception 'FAIL: my_staff_event_ids differs from is_event_staff on % events for %', v_bad, v_p.mail;
      end if;
    end loop;

    -- each way to be staff is in the set
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if v_host_ev not in (select public.my_staff_event_ids()) then raise exception 'FAIL: host not in staff set'; end if;
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    if v_co_ev not in (select public.my_staff_event_ids()) then raise exception 'FAIL: co-host not in staff set'; end if;
    if v_host_ev in (select public.my_staff_event_ids()) and not public.is_admin() then
      raise exception 'FAIL: bob in staff set of an event that is not his';
    end if;
    perform pg_temp.impersonate(carol, 'carol@test.dev');
    if v_staff_ev not in (select public.my_staff_event_ids()) then raise exception 'FAIL: door staff not in staff set'; end if;
    if v_biz_ev not in (select public.my_staff_event_ids()) then raise exception 'FAIL: business member not in staff set'; end if;

    -- a guest sees only their own row, without notes
    if not public.is_admin() then
      select count(*), count(notes) into v_rows, v_notes
        from public.guestlist_entries_view where event_id = v_host_ev;
      if v_rows <> 1 or v_notes <> 0 then
        raise exception 'FAIL: guest saw % rows and % notes in the view', v_rows, v_notes;
      end if;
    end if;
    -- the host sees every row, with notes
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    select count(*), count(notes) into v_rows, v_notes
      from public.guestlist_entries_view where event_id = v_host_ev;
    if v_rows <> 2 or v_notes <> 2 then
      raise exception 'FAIL: host saw % rows and % notes in the view', v_rows, v_notes;
    end if;
    -- anon cannot call the function
    perform pg_temp.go_anon();
    begin
      perform public.my_staff_event_ids();
      raise exception 'FAIL: anon called my_staff_event_ids';
    exception when insufficient_privilege then null;
    end;
    execute 'reset role';
  end;
  perform pg_temp.ok('guestlist view staff set matches is_event_staff; guests see only their own row');

  -- ---- short links: events.slug, promoters.link_name, resolve_short_link ----
  declare
    v_sl_ev uuid;      -- alice's published event, slug 'white-party'
    v_sl_other uuid;   -- alice's second published event
    v_sl_draft uuid;   -- alice's draft event, slug 'secret-draft'
    v_sl_p uuid;       -- active promoter, link name 'reframe'
    v_sl_p2 uuid;      -- second promoter of the same event
    v_sl_code text;
    v_sl_row record;
    v_sl_bad text;
  begin
    execute 'reset role';
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (alice, 'White Party', current_date + 30, '21:00', 'published', true)
      returning id into v_sl_ev;
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (alice, 'Other Party', current_date + 31, '21:00', 'published', true)
      returning id into v_sl_other;
    insert into public.events (host_id, title, date, start_time, status)
      values (alice, 'Secret Draft', current_date + 32, '21:00', 'draft')
      returning id into v_sl_draft;

    -- the manager sets the slug and the promoter link name through RLS
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.events set slug = 'white-party' where id = v_sl_ev;
    update public.events set slug = 'secret-draft' where id = v_sl_draft;
    if (select slug from public.events where id = v_sl_ev) is distinct from 'white-party' then
      raise exception 'FAIL: manager could not set or read back events.slug';
    end if;
    insert into public.promoters (event_id, name, commission_percent, link_name)
      values (v_sl_ev, 'Reframe', 0, 'reframe') returning id, tracking_code into v_sl_p, v_sl_code;
    insert into public.promoters (event_id, name, commission_percent)
      values (v_sl_ev, 'Second', 0) returning id into v_sl_p2;
    update public.promoters set link_name = 'second' where id = v_sl_p2;
    if (select link_name from public.promoters where id = v_sl_p2) is distinct from 'second' then
      raise exception 'FAIL: manager could not update promoters.link_name';
    end if;
    perform pg_temp.ok('short links: a manager sets the event slug and promoter link names');

    -- format: bad slugs and link names are refused by the check constraints
    foreach v_sl_bad in array array['ab', 'White-Party', 'white party', '-white', 'white-',
                                    'white--party', 'white_party', 'wh!te', repeat('a', 41), '']
    loop
      begin
        update public.events set slug = v_sl_bad where id = v_sl_other;
        raise exception 'FAIL: bad event slug "%" was accepted', v_sl_bad;
      exception when check_violation then null;
      end;
    end loop;
    foreach v_sl_bad in array array['a', 'ReFrame', 're frame', '-re', 're-', 're--frame',
                                    're_frame', repeat('a', 31), '']
    loop
      begin
        update public.promoters set link_name = v_sl_bad where id = v_sl_p2;
        raise exception 'FAIL: bad promoter link name "%" was accepted', v_sl_bad;
      exception when check_violation then null;
      end;
    end loop;
    -- the limits themselves are allowed
    update public.events set slug = repeat('a', 40) where id = v_sl_other;
    update public.events set slug = 'abc' where id = v_sl_other;
    update public.promoters set link_name = repeat('a', 30) where id = v_sl_p2;
    update public.promoters set link_name = 'ab' where id = v_sl_p2;
    update public.promoters set link_name = 'second' where id = v_sl_p2;
    perform pg_temp.ok('short links: format checks refuse bad names and accept the limits');

    -- uniqueness: a slug is unique across events, a link name inside one event
    begin
      update public.events set slug = 'white-party' where id = v_sl_other;
      raise exception 'FAIL: duplicate event slug was accepted';
    exception when unique_violation then null;
    end;
    begin
      update public.promoters set link_name = 'reframe' where id = v_sl_p2;
      raise exception 'FAIL: duplicate promoter link name in one event was accepted';
    exception when unique_violation then null;
    end;
    begin
      insert into public.promoters (event_id, name, commission_percent, link_name)
        values (v_sl_ev, 'Copy', 0, 'reframe');
      raise exception 'FAIL: duplicate promoter link name on insert was accepted';
    exception when unique_violation then null;
    end;
    -- the same link name on a different event is fine
    insert into public.promoters (event_id, name, commission_percent, link_name)
      values (v_sl_other, 'Reframe', 0, 'reframe');
    -- a name can be cleared, and many rows may have none
    update public.promoters set link_name = null where id = v_sl_p2;
    update public.events set slug = null where id = v_sl_other;
    perform pg_temp.ok('short links: slug unique across events, link name unique per event');

    -- a non-manager cannot set either field (RLS: no row matches)
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    if public.is_event_manager(v_sl_ev) then
      raise exception 'FAIL: test setup, bob must not manage the short-link event';
    end if;
    update public.events set slug = 'stolen' where id = v_sl_ev;
    update public.events set slug = 'bobs-slug' where id = v_sl_other;
    update public.promoters set link_name = 'stolen' where id = v_sl_p;
    begin
      insert into public.promoters (event_id, name, commission_percent, link_name)
        values (v_sl_ev, 'Bob', 0, 'bob');
      raise exception 'FAIL: non-manager inserted a promoter with a link name';
    exception when insufficient_privilege then null;
    end;
    execute 'reset role';
    if (select slug from public.events where id = v_sl_ev) <> 'white-party'
       or (select slug from public.events where id = v_sl_other) is not null
       or (select link_name from public.promoters where id = v_sl_p) <> 'reframe' then
      raise exception 'FAIL: non-manager changed a slug or a link name';
    end if;
    -- anon cannot write either name. Whether the attempt is refused outright
    -- (no table privilege) or matches no row (RLS) depends on the platform's
    -- default privileges, so the assertion is on the result: nothing changed.
    perform pg_temp.go_anon();
    begin
      update public.events set slug = 'anon-slug' where id = v_sl_ev;
    exception when insufficient_privilege then null;
    end;
    begin
      update public.promoters set link_name = 'anon' where id = v_sl_p;
    exception when insufficient_privilege then null;
    end;
    begin
      insert into public.promoters (event_id, name, commission_percent, link_name)
        values (v_sl_ev, 'Anon', 0, 'anon');
      raise exception 'FAIL: anon inserted a promoter';
    exception when insufficient_privilege then null;
    end;
    execute 'reset role';
    if (select slug from public.events where id = v_sl_ev) <> 'white-party'
       or (select link_name from public.promoters where id = v_sl_p) <> 'reframe'
       or exists (select 1 from public.promoters where event_id = v_sl_ev and name = 'Anon') then
      raise exception 'FAIL: anon changed a slug or a link name';
    end if;
    perform pg_temp.go_anon();
    perform pg_temp.ok('short links: non-managers and anon cannot set a slug or link name');

    -- anon resolves: event + active promoter gives the tracking code
    select * into v_sl_row from public.resolve_short_link('white-party', 'reframe');
    if v_sl_row.event_id is distinct from v_sl_ev or v_sl_row.tracking_code is distinct from v_sl_code then
      raise exception 'FAIL: anon resolve_short_link(slug, name) gave % / %', v_sl_row.event_id, v_sl_row.tracking_code;
    end if;
    -- case and surrounding spaces do not matter
    select * into v_sl_row from public.resolve_short_link(' White-Party ', ' REFRAME ');
    if v_sl_row.event_id is distinct from v_sl_ev or v_sl_row.tracking_code is distinct from v_sl_code then
      raise exception 'FAIL: resolve_short_link is not case-insensitive';
    end if;
    -- event only
    select * into v_sl_row from public.resolve_short_link('white-party');
    if v_sl_row.event_id is distinct from v_sl_ev or v_sl_row.tracking_code is not null then
      raise exception 'FAIL: resolve_short_link(slug) should give the event and no code';
    end if;
    -- unknown promoter name: the event, no code
    select * into v_sl_row from public.resolve_short_link('white-party', 'nobody');
    if v_sl_row.event_id is distinct from v_sl_ev or v_sl_row.tracking_code is not null then
      raise exception 'FAIL: unknown promoter name should give the event and no code';
    end if;
    -- unknown slug, empty and null: no row
    if exists (select 1 from public.resolve_short_link('no-such-party', 'reframe'))
       or exists (select 1 from public.resolve_short_link('', 'reframe'))
       or exists (select 1 from public.resolve_short_link(null, null)) then
      raise exception 'FAIL: unknown/empty slug resolved to a row';
    end if;
    -- a draft event does not resolve for the public
    if exists (select 1 from public.resolve_short_link('secret-draft')) then
      raise exception 'FAIL: anon resolved a draft event by slug';
    end if;
    -- anon can read the slug of a published event (it is public), not promoters
    if (select slug from public.events where id = v_sl_ev) <> 'white-party' then
      raise exception 'FAIL: anon cannot read a published event slug';
    end if;
    -- anon sees no promoter row: either the read is refused (no table
    -- privilege) or RLS returns nothing. Both keep the rows hidden.
    begin
      if exists (select 1 from public.promoters where event_id = v_sl_ev) then
        raise exception 'FAIL: anon read promoters';
      end if;
    exception when insufficient_privilege then null;
    end;
    perform pg_temp.ok('short links: anon resolves slug and slug + name; unknown or draft gives no row');

    -- a signed-in stranger: same public result, and no draft
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    select * into v_sl_row from public.resolve_short_link('white-party', 'reframe');
    if v_sl_row.tracking_code is distinct from v_sl_code then
      raise exception 'FAIL: signed-in guest could not resolve the short link';
    end if;
    if exists (select 1 from public.resolve_short_link('secret-draft')) then
      raise exception 'FAIL: a non-manager resolved a draft event by slug';
    end if;
    -- the manager can open their own draft by its short link
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    if (select event_id from public.resolve_short_link('secret-draft')) is distinct from v_sl_draft then
      raise exception 'FAIL: the manager could not resolve their own draft';
    end if;

    -- a disabled promoter: the event still resolves, without a code
    update public.promoters set status = 'disabled' where id = v_sl_p;
    perform pg_temp.go_anon();
    select * into v_sl_row from public.resolve_short_link('white-party', 'reframe');
    if v_sl_row.event_id is distinct from v_sl_ev or v_sl_row.tracking_code is not null then
      raise exception 'FAIL: disabled promoter should resolve the event with no code';
    end if;
    -- a cancelled event stops resolving for the public
    execute 'reset role';
    update public.promoters set status = 'active' where id = v_sl_p;
    update public.events set status = 'cancelled' where id = v_sl_ev;
    perform pg_temp.go_anon();
    if exists (select 1 from public.resolve_short_link('white-party', 'reframe')) then
      raise exception 'FAIL: anon resolved a cancelled event by slug';
    end if;
    execute 'reset role';
    update public.events set status = 'published' where id = v_sl_ev;
    perform pg_temp.ok('short links: disabled promoter gives the event with no code; cancelled event gives no row');

    -- the resolver never counts a click, and the long-link resolver still works
    if (select clicks from public.promoters where id = v_sl_p) <> 0 then
      raise exception 'FAIL: resolve_short_link changed the click count';
    end if;
    perform pg_temp.go_anon();
    if (public.resolve_promoter_ref(v_sl_ev, v_sl_code, true) ->> 'valid')::boolean is not true then
      raise exception 'FAIL: resolve_promoter_ref no longer accepts the tracking code';
    end if;
    execute 'reset role';
    if (select clicks from public.promoters where id = v_sl_p) <> 1 then
      raise exception 'FAIL: long-link click was not counted once';
    end if;
    perform pg_temp.ok('short links: resolver counts no click; the long-link resolver is unchanged');

    -- ---- a promoter with no email must have zero commission ----
    declare
      v_np uuid;      -- no email, zero commission
      v_blank uuid;
      v_old uuid;     -- a row from before the rule: no email, 10% commission
      v_old_code text;
      v_msg text;
    begin
      perform pg_temp.impersonate(alice, 'alice@test.dev');
      -- no email + zero commission is fine, for both commission types
      insert into public.promoters (event_id, name, commission_type, commission_percent)
        values (v_sl_ev, 'Name Only', 'percent', 0) returning id into v_np;
      insert into public.promoters (event_id, name, commission_type, commission_flat_minor)
        values (v_sl_ev, 'Name Only Flat', 'flat', 0);
      if (select email from public.promoters where id = v_np) is not null then
        raise exception 'FAIL: a promoter added with no email should store NULL';
      end if;
      -- a blank email counts as no email and is stored as NULL
      insert into public.promoters (event_id, name, email, commission_percent)
        values (v_sl_ev, 'Blank Email', '   ', 0) returning id into v_blank;
      if (select email from public.promoters where id = v_blank) is not null then
        raise exception 'FAIL: a blank email was not stored as NULL';
      end if;
      perform pg_temp.ok('promoter email: no email with zero commission is allowed; blank is stored as NULL');

      -- no email + a commission is refused on insert (percent, flat, blank email)
      begin
        insert into public.promoters (event_id, name, commission_type, commission_percent)
          values (v_sl_ev, 'Paid No Email', 'percent', 10);
        raise exception 'FAIL: no email + percent commission was accepted';
      exception when check_violation then
        get stacked diagnostics v_msg = message_text;
        if v_msg <> 'Add this promoter''s email before setting a commission.' then
          raise exception 'FAIL: unexpected message: %', v_msg;
        end if;
      end;
      begin
        insert into public.promoters (event_id, name, commission_type, commission_flat_minor)
          values (v_sl_ev, 'Paid No Email', 'flat', 200);
        raise exception 'FAIL: no email + flat commission was accepted';
      exception when check_violation then null;
      end;
      begin
        insert into public.promoters (event_id, name, email, commission_percent)
          values (v_sl_ev, 'Paid Blank Email', '  ', 10);
        raise exception 'FAIL: blank email + commission was accepted';
      exception when check_violation then null;
      end;
      -- raising the commission later is refused while there is no email
      begin
        update public.promoters set commission_percent = 5 where id = v_np;
        raise exception 'FAIL: commission raised on a promoter with no email';
      exception when check_violation then null;
      end;
      begin
        update public.promoters set commission_type = 'flat', commission_flat_minor = 100 where id = v_np;
        raise exception 'FAIL: flat commission set on a promoter with no email';
      exception when check_violation then null;
      end;
      perform pg_temp.ok('promoter email: a commission with no email is refused on insert and on update');

      -- with an email the commission can be set; the email cannot then be removed
      update public.promoters set email = 'nameonly@promoter.test' where id = v_np;
      update public.promoters set commission_percent = 5 where id = v_np;
      begin
        update public.promoters set email = null where id = v_np;
        raise exception 'FAIL: email removed from a promoter with a commission';
      exception when check_violation then null;
      end;
      begin
        update public.promoters set email = '' where id = v_np;
        raise exception 'FAIL: email blanked on a promoter with a commission';
      exception when check_violation then null;
      end;
      -- email and commission can be cleared together
      update public.promoters set email = null, commission_percent = 0 where id = v_np;
      perform pg_temp.ok('promoter email: commission needs the email first, and the email cannot be removed under it');

      -- a row from before the rule keeps working: counters, clicks, status, link name
      execute 'reset role';
      alter table public.promoters disable trigger promoters_email_for_commission;
      insert into public.promoters (event_id, name, commission_percent)
        values (v_sl_ev, 'Before The Rule', 10) returning id, tracking_code into v_old, v_old_code;
      alter table public.promoters enable trigger promoters_email_for_commission;
      perform public.record_promoter_sale(v_old, 1, 2000, 200, 0);
      perform pg_temp.go_anon();
      if (public.resolve_promoter_ref(v_sl_ev, v_old_code, true) ->> 'valid')::boolean is not true then
        raise exception 'FAIL: an older no-email promoter no longer resolves';
      end if;
      perform pg_temp.impersonate(alice, 'alice@test.dev');
      update public.promoters set status = 'disabled' where id = v_old;
      update public.promoters set status = 'active', link_name = 'before-the-rule',
                                  discount_type = 'percent', discount_percent = 5 where id = v_old;
      -- the same values written back are not a change
      update public.promoters set email = null, commission_percent = 10 where id = v_old;
      execute 'reset role';
      if (select (tickets_sold, commission_owed_minor, clicks)::text from public.promoters where id = v_old)
         <> '(1,200,1)' then
        raise exception 'FAIL: counters of an older no-email promoter did not update';
      end if;
      -- but its commission cannot be changed until it has an email
      perform pg_temp.impersonate(alice, 'alice@test.dev');
      begin
        update public.promoters set commission_percent = 20 where id = v_old;
        raise exception 'FAIL: commission changed on an older promoter with no email';
      exception when check_violation then null;
      end;
      update public.promoters set email = 'before@promoter.test' where id = v_old;
      update public.promoters set commission_percent = 20 where id = v_old;
      perform pg_temp.ok('promoter email: rows from before the rule keep their counters, clicks and edits');

      -- a NULL email never matches a user: the promoter row stays hidden from
      -- everyone but the event's managers, and a new signup is not linked to it
      perform pg_temp.impersonate(bob, 'bob@test.dev');
      if exists (select 1 from public.promoters where event_id = v_sl_ev) and not public.is_admin() then
        raise exception 'FAIL: a non-manager can read promoters of an event (NULL email matched?)';
      end if;
      execute 'reset role';
      insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                              email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                              created_at, updated_at)
      values ('00000000-0000-0000-0000-000000000000',
              'a7a7a7a7-a7a7-47a7-a7a7-a7a7a7a7a7a7', 'authenticated', 'authenticated',
              'late.signup@promoter.test', '', now(), '{}',
              json_build_object('full_name', 'Late Signup')::jsonb, now(), now());
      if exists (select 1 from public.promoters
                  where event_id = v_sl_ev and email is null and user_id is not null) then
        raise exception 'FAIL: a signup was linked to a promoter that has no email';
      end if;
      perform pg_temp.ok('promoter email: a NULL email matches no user');
    end;

    -- ---- anon has no privilege on promoters, payouts, admin_audit_log ----
    -- The assertions are on results (what anon holds, what anon gets back),
    -- so they are the same for every platform default.
    declare
      v_tbl text;
      v_priv text;
      v_seen bigint;
      v_payout uuid;
      v_ref jsonb;
    begin
      execute 'reset role';
      insert into public.payouts (user_id, role, amount_minor)
        values (alice, 'host', 1000) returning id into v_payout;
      foreach v_tbl in array array['promoters', 'payouts', 'admin_audit_log']
      loop
        execute 'reset role';
        execute format('select count(*) from public.%I', v_tbl) into v_seen;
        if v_seen = 0 then
          raise exception 'FAIL: test setup, public.% must have a row', v_tbl;
        end if;
        foreach v_priv in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE',
                                      'TRUNCATE', 'REFERENCES', 'TRIGGER']
        loop
          if has_table_privilege('anon', 'public.' || v_tbl, v_priv) then
            raise exception 'FAIL: anon holds % on public.%', v_priv, v_tbl;
          end if;
        end loop;
        if has_any_column_privilege('anon', 'public.' || v_tbl, 'SELECT, INSERT, UPDATE, REFERENCES') then
          raise exception 'FAIL: anon holds a column privilege on public.%', v_tbl;
        end if;
        -- what anon gets back: no row
        perform pg_temp.go_anon();
        begin
          execute format('select count(*) from public.%I', v_tbl) into v_seen;
        exception when insufficient_privilege then
          v_seen := 0;
        end;
        if v_seen <> 0 then
          raise exception 'FAIL: anon saw % row(s) of public.%', v_seen, v_tbl;
        end if;
      end loop;
      perform pg_temp.ok('anon holds no privilege on promoters, payouts, admin_audit_log and sees no row');

      -- signed-out promoter attribution still works: both resolvers read
      -- promoters as their owner, not as anon
      perform pg_temp.go_anon();
      if (select tracking_code from public.resolve_short_link('white-party', 'reframe'))
         is distinct from v_sl_code then
        raise exception 'FAIL: anon resolve_short_link no longer gives the tracking code';
      end if;
      v_ref := public.resolve_promoter_ref(v_sl_ev, v_sl_code, false);
      if (v_ref ->> 'valid')::boolean is not true
         or v_ref -> 'promoter' ->> 'tracking_code' is distinct from v_sl_code then
        raise exception 'FAIL: anon resolve_promoter_ref no longer gives the promoter: %', v_ref;
      end if;
      execute 'reset role';
      if (select clicks from public.promoters where id = v_sl_p) <> 1 then
        raise exception 'FAIL: a resolve without count_click changed the click count';
      end if;
      -- a click from a signed-out visitor is still counted
      perform pg_temp.go_anon();
      perform public.resolve_promoter_ref(v_sl_ev, v_sl_code, true);
      execute 'reset role';
      if (select clicks from public.promoters where id = v_sl_p) <> 2 then
        raise exception 'FAIL: an anon click was not counted';
      end if;
      delete from public.payouts where id = v_payout;
      perform pg_temp.ok('anon still resolves promoter links and clicks are counted');
    end;

    -- These public events must not reach the later suites (the dashboard suite
    -- checks which event Home suggests). Deleting them also frees the names.
    delete from public.events where id in (v_sl_ev, v_sl_other, v_sl_draft);
    if exists (select 1 from public.resolve_short_link('white-party')) then
      raise exception 'FAIL: a deleted event still resolves by slug';
    end if;
  end;
  -- event_door_links: service role only. The host of the event, a guest and
  -- anon can neither read nor write it; the link stamp on a guestlist entry is
  -- not readable or writable by clients and is cleared when a check-in is undone.
  declare
    v_dl_ev uuid; v_dl_link uuid; v_dl_entry uuid; v_dl_stamp uuid; v_dl_n int;
    v_dl_token text := 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    v_p record;
  begin
    execute 'reset role';
    insert into public.events (host_id, title, date, start_time, status)
      values (dave, 'Door Links', '2026-12-05', '20:00', 'published') returning id into v_dl_ev;
    insert into public.event_door_links (event_id, label, token, created_by)
      values (v_dl_ev, 'Front door', v_dl_token, dave) returning id into v_dl_link;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, guest_name, status, source)
      values (v_dl_ev, bob, 'bob@test.dev', 'Bob', 'approved', 'manual') returning id into v_dl_entry;

    -- dave is the host, bob a guest: neither reads, inserts, updates or deletes
    for v_p in select * from (values (dave, 'dave@test.dev'), (bob, 'bob@test.dev')) as t(uid, mail) loop
      perform pg_temp.impersonate(v_p.uid, v_p.mail);
      begin
        select count(*) into v_dl_n from public.event_door_links;
        raise exception 'FAIL: % read event_door_links (% rows)', v_p.mail, v_dl_n;
      exception when insufficient_privilege then null;
      end;
      begin
        insert into public.event_door_links (event_id, label, token)
          values (v_dl_ev, 'Mine', 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
        raise exception 'FAIL: % inserted into event_door_links', v_p.mail;
      exception when insufficient_privilege then null;
      end;
      begin
        update public.event_door_links set revoked_at = null, label = 'x';
        raise exception 'FAIL: % updated event_door_links', v_p.mail;
      exception when insufficient_privilege then null;
      end;
      begin
        delete from public.event_door_links;
        raise exception 'FAIL: % deleted from event_door_links', v_p.mail;
      exception when insufficient_privilege then null;
      end;
      -- the link stamp on the guestlist is not in the client column grants
      begin
        select count(checked_in_via_link) into v_dl_n from public.guestlist_entries where id = v_dl_entry;
        raise exception 'FAIL: % read checked_in_via_link', v_p.mail;
      exception when insufficient_privilege then null;
      end;
      begin
        update public.guestlist_entries set checked_in_via_link = v_dl_link where id = v_dl_entry;
        raise exception 'FAIL: % wrote checked_in_via_link', v_p.mail;
      exception when insufficient_privilege then null;
      end;
    end loop;

    perform pg_temp.go_anon();
    begin
      select count(*) into v_dl_n from public.event_door_links;
      raise exception 'FAIL: anon read event_door_links';
    exception when insufficient_privilege then null;
    end;
    begin
      insert into public.event_door_links (event_id, label, token)
        values (v_dl_ev, 'Anon', 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');
      raise exception 'FAIL: anon inserted into event_door_links';
    exception when insufficient_privilege then null;
    end;
    begin
      update public.event_door_links set revoked_at = null;
      raise exception 'FAIL: anon updated event_door_links';
    exception when insufficient_privilege then null;
    end;
    begin
      delete from public.event_door_links;
      raise exception 'FAIL: anon deleted from event_door_links';
    exception when insufficient_privilege then null;
    end;

    -- the view the app reads the guestlist through does not carry the stamp
    execute 'reset role';
    select count(*) into v_dl_n from information_schema.columns
      where table_schema = 'public' and table_name = 'guestlist_entries_view'
        and column_name = 'checked_in_via_link';
    if v_dl_n <> 0 then raise exception 'FAIL: guestlist_entries_view exposes checked_in_via_link'; end if;

    -- a short or odd token is refused by the table itself
    begin
      insert into public.event_door_links (event_id, label, token) values (v_dl_ev, 'Short', '1234');
      raise exception 'FAIL: a 4-character token was stored';
    exception when check_violation then null;
    end;

    -- link check-in (as the service role does it), then the host undoes it from
    -- the guestlist: the stamp is cleared with the status
    update public.guestlist_entries
      set status = 'checked_in', checked_in_at = now(), checked_in_by = null, checked_in_via_link = v_dl_link
      where id = v_dl_entry;
    select checked_in_via_link into v_dl_stamp from public.guestlist_entries where id = v_dl_entry;
    if v_dl_stamp is distinct from v_dl_link then raise exception 'FAIL: link stamp not stored on check-in'; end if;
    -- an update that keeps the check-in keeps the stamp
    update public.guestlist_entries set notes = 'vip' where id = v_dl_entry;
    select checked_in_via_link into v_dl_stamp from public.guestlist_entries where id = v_dl_entry;
    if v_dl_stamp is distinct from v_dl_link then raise exception 'FAIL: link stamp lost on an unrelated update'; end if;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    update public.guestlist_entries set status = 'approved', checked_in_at = null where id = v_dl_entry;
    execute 'reset role';
    select checked_in_via_link into v_dl_stamp from public.guestlist_entries where id = v_dl_entry;
    if v_dl_stamp is not null then raise exception 'FAIL: link stamp kept after the check-in was undone'; end if;

    -- ---- rate limit for scanner links: door_link_rate_gate ----
    declare
      v_rl_link2 uuid;
      v_rl_token2 text := 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
      v_rl_unknown text := 'EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
      v_rl_ans text;
      v_rl_bucket bigint;
      i int;
    begin
      execute 'reset role';
      insert into public.event_door_links (event_id, label, token, created_by)
        values (v_dl_ev, 'Side door', v_rl_token2, dave) returning id into v_rl_link2;
      delete from public.door_rate_counters;

      -- clients cannot count, read or clear. Whether the call is refused or
      -- runs into RLS, the result is the same: no counter row from a client.
      for v_p in select * from (values (dave, 'dave@test.dev'), (bob, 'bob@test.dev')) as t(uid, mail) loop
        perform pg_temp.impersonate(v_p.uid, v_p.mail);
        begin
          perform public.door_link_rate_gate(v_dl_token, '203.0.113.1', 100, 100);
          raise exception 'FAIL: % called door_link_rate_gate', v_p.mail;
        exception when insufficient_privilege then null;
        end;
        begin
          select count(*) into v_dl_n from public.door_rate_counters;
          if v_dl_n <> 0 then raise exception 'FAIL: % read door_rate_counters', v_p.mail; end if;
        exception when insufficient_privilege then null;
        end;
        begin
          insert into public.door_rate_counters (bucket, key, hits) values (1, 'x', 1);
          raise exception 'FAIL: % inserted into door_rate_counters', v_p.mail;
        exception when insufficient_privilege then null;
        end;
      end loop;
      perform pg_temp.go_anon();
      begin
        perform public.door_link_rate_gate(v_dl_token, '203.0.113.1', 100, 100);
        raise exception 'FAIL: anon called door_link_rate_gate';
      exception when insufficient_privilege then null;
      end;
      begin
        insert into public.door_rate_counters (bucket, key, hits) values (1, 'x', 1);
        raise exception 'FAIL: anon inserted into door_rate_counters';
      exception when insufficient_privilege then null;
      end;
      execute 'reset role';
      select count(*) into v_dl_n from public.door_rate_counters;
      if v_dl_n <> 0 then raise exception 'FAIL: a client left % rate counter rows', v_dl_n; end if;
      perform pg_temp.ok('door rate limit: clients cannot call the gate or touch the counters');

      -- the counts are for one minute: do not start in the last seconds of one
      if extract(second from clock_timestamp()) > 50 then perform pg_sleep(11); end if;
      v_rl_bucket := floor(extract(epoch from clock_timestamp()) / 60);

      -- a known token: 'ok' up to the limit, then 'limited'
      for i in 1..3 loop
        v_rl_ans := public.door_link_rate_gate(v_dl_token, '203.0.113.1', 3, 2);
        if v_rl_ans <> 'ok' then raise exception 'FAIL: known token, request % of 3 gave %', i, v_rl_ans; end if;
      end loop;
      v_rl_ans := public.door_link_rate_gate(v_dl_token, '203.0.113.1', 3, 2);
      if v_rl_ans <> 'limited' then raise exception 'FAIL: known token over its limit gave %', v_rl_ans; end if;
      -- from another address the same link is still limited: the count is the link's
      v_rl_ans := public.door_link_rate_gate(v_dl_token, '203.0.113.99', 3, 2);
      if v_rl_ans <> 'limited' then raise exception 'FAIL: the link limit was reset by a new address (%)', v_rl_ans; end if;
      -- another link has its own count
      v_rl_ans := public.door_link_rate_gate(v_rl_token2, '203.0.113.1', 3, 2);
      if v_rl_ans <> 'ok' then raise exception 'FAIL: a second link was limited by the first (%)', v_rl_ans; end if;

      -- an unknown token: 'unknown' up to the address limit, then 'limited'
      for i in 1..2 loop
        v_rl_ans := public.door_link_rate_gate(v_rl_unknown, '203.0.113.7', 3, 2);
        if v_rl_ans <> 'unknown' then raise exception 'FAIL: unknown token, request % of 2 gave %', i, v_rl_ans; end if;
      end loop;
      v_rl_ans := public.door_link_rate_gate(v_rl_unknown, '203.0.113.7', 3, 2);
      if v_rl_ans <> 'limited' then raise exception 'FAIL: unknown token over the address limit gave %', v_rl_ans; end if;
      -- no token at all (a malformed one) counts the same way
      v_rl_ans := public.door_link_rate_gate(null, '203.0.113.7', 3, 2);
      if v_rl_ans <> 'limited' then raise exception 'FAIL: a null token was not counted with the address (%)', v_rl_ans; end if;
      -- another address has its own count
      v_rl_ans := public.door_link_rate_gate(v_rl_unknown, '203.0.113.8', 3, 2);
      if v_rl_ans <> 'unknown' then raise exception 'FAIL: a second address was limited by the first (%)', v_rl_ans; end if;
      -- a limited address does not block a working link from that address
      v_rl_ans := public.door_link_rate_gate(v_rl_token2, '203.0.113.7', 3, 2);
      if v_rl_ans <> 'ok' then raise exception 'FAIL: wrong tokens from an address blocked a good link (%)', v_rl_ans; end if;

      -- one row for each key, in this minute; the address is not stored as written
      select count(*) into v_dl_n from public.door_rate_counters where bucket = v_rl_bucket;
      if v_dl_n <> 4 then raise exception 'FAIL: expected 4 counter rows in this minute, found %', v_dl_n; end if;
      if (select hits from public.door_rate_counters where key = 'l:' || v_dl_link::text) <> 5 then
        raise exception 'FAIL: the link counter should be at 5';
      end if;
      if exists (select 1 from public.door_rate_counters where key like '%203.0.113%') then
        raise exception 'FAIL: an address is stored as written';
      end if;

      -- the next minute starts from zero (the rows move back one minute here)
      update public.door_rate_counters set bucket = bucket - 1;
      v_rl_ans := public.door_link_rate_gate(v_dl_token, '203.0.113.1', 3, 2);
      if v_rl_ans <> 'ok' then raise exception 'FAIL: the link was still limited in the next minute (%)', v_rl_ans; end if;
      v_rl_ans := public.door_link_rate_gate(v_rl_unknown, '203.0.113.7', 3, 2);
      if v_rl_ans <> 'unknown' then raise exception 'FAIL: the address was still limited in the next minute (%)', v_rl_ans; end if;
      delete from public.door_rate_counters;
      perform pg_temp.ok('door rate limit: counts for each link and for each address with a wrong token, one minute at a time');
    end;

    -- deleting the event removes its links
    delete from public.events where id = v_dl_ev;
    select count(*) into v_dl_n from public.event_door_links where id = v_dl_link;
    if v_dl_n <> 0 then raise exception 'FAIL: door link outlived its event'; end if;
  end;
  perform pg_temp.ok('event_door_links is service-role only; the link stamp is hidden and cleared on undo');

  -- ==========================================================================
  -- Email sign-up ownership (20261211120000_signup_email_ownership.sql).
  -- A password sign-up owns nothing until its address is confirmed, and the
  -- password survives the confirmation only for the party that set it.
  -- This whole suite is one transaction, and a confirmation in the creating
  -- transaction is treated as the server's own, so each case sets
  -- created_txid = 0 to stand for "confirmed later, through a link".
  -- ==========================================================================
  declare
    v_so_ev uuid;
    v_staff uuid;
    v_guest uuid;
    v_u1 uuid := 'b1b1b1b1-b1b1-41b1-b1b1-b1b1b1b1b1b1';  -- same browser
    v_u2 uuid := 'b2b2b2b2-b2b2-42b2-b2b2-b2b2b2b2b2b2';  -- confirmed elsewhere
    v_u3 uuid := 'b3b3b3b3-b3b3-43b3-b3b3-b3b3b3b3b3b3';  -- sign-in provider
    v_u4 uuid := 'b4b4b4b4-b4b4-44b4-b4b4-b4b4b4b4b4b4';  -- old, never confirmed
    v_u5 uuid := 'b5b5b5b5-b5b5-45b5-b5b5-b5b5b5b5b5b5';  -- old, but in use elsewhere
    v_u6 uuid := 'b6b6b6b6-b6b6-46b6-b6b6-b6b6b6b6b6b6';  -- server-made, same transaction
    v_secret text := repeat('5e', 32);
    v_hash text := encode(sha256(convert_to(repeat('5e', 32), 'UTF8')), 'hex');
    v_bool boolean;
    v_n int;
  begin
    execute 'reset role';
    insert into public.events (host_id, title, date, start_time, status)
    values (alice, 'Sign-up ownership', current_date + 30, '20:00', 'draft')
    returning id into v_so_ev;
    -- the host typed these addresses with capitals
    insert into public.event_staff (event_id, email, name)
    values (v_so_ev, 'Same.Browser@signup.test', 'S') returning id into v_staff;
    insert into public.guestlist_entries (event_id, guest_email, guest_name, status)
    values (v_so_ev, 'Other.Device@signup.test', 'G', 'invited') returning id into v_guest;

    -- ---- a pending sign-up owns nothing ----
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                            confirmation_token, raw_app_meta_data, raw_user_meta_data,
                            created_at, updated_at)
    values
      ('00000000-0000-0000-0000-000000000000', v_u1, 'authenticated', 'authenticated',
       'same.browser@signup.test', 'hash-one', 'token-one', '{}',
       jsonb_build_object('full_name', 'Same Browser', 'phone', '+447000111001',
                          'instagram', 'same', 'signup_binding', v_hash), now(), now()),
      ('00000000-0000-0000-0000-000000000000', v_u2, 'authenticated', 'authenticated',
       'other.device@signup.test', 'hash-two', 'token-two', '{}',
       jsonb_build_object('full_name', 'Not Proven', 'phone', '+447000111002',
                          'instagram', 'notproven', 'signup_binding', v_hash), now(), now());
    update public.signup_claims set created_txid = 0 where user_id in (v_u1, v_u2);

    if (select full_name <> '' or phone is not null or instagram is not null
          from public.profiles where id = v_u1) then
      raise exception 'FAIL: an unconfirmed sign-up has profile details';
    end if;
    if (select user_id from public.event_staff where id = v_staff) is not null
       or (select guest_user_id from public.guestlist_entries where id = v_guest) is not null then
      raise exception 'FAIL: rows were linked to an unconfirmed sign-up';
    end if;
    if (select binding_hash from public.signup_claims where user_id = v_u1) is distinct from v_hash then
      raise exception 'FAIL: the sign-up binding was not stored';
    end if;
    perform pg_temp.ok('sign-up ownership: a pending sign-up has an empty profile and no rows');

    -- ---- no client role can read or change the claims ----
    -- (results only: whether a role is refused or simply sees nothing differs
    -- between Supabase CLI versions)
    perform pg_temp.go_anon();
    begin
      select count(*) into v_n from public.signup_claims;
    exception when others then v_n := 0;
    end;
    if v_n <> 0 then raise exception 'FAIL: anon can read signup_claims'; end if;
    begin
      update public.signup_claims set armed_token = 'token-one';
    exception when others then null;
    end;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    begin
      select count(*) into v_n from public.signup_claims;
    exception when others then v_n := 0;
    end;
    if v_n <> 0 then raise exception 'FAIL: a signed-in user can read signup_claims'; end if;
    begin
      update public.signup_claims set armed_token = 'token-one', password_required = false;
    exception when others then null;
    end;
    execute 'reset role';
    if exists (select 1 from public.signup_claims where armed_token is not null) then
      raise exception 'FAIL: a client role changed signup_claims';
    end if;
    perform pg_temp.ok('sign-up ownership: claims are not readable or writable by clients');

    -- ---- arming needs both the token and the secret ----
    perform pg_temp.go_anon();
    perform public.arm_signup_confirmation('token-one', repeat('00', 32));  -- wrong secret
    perform public.arm_signup_confirmation('token-two', '');                -- no secret
    perform public.arm_signup_confirmation('', v_secret);                   -- no token
    perform public.arm_signup_confirmation('no-such-token', v_secret);
    execute 'reset role';
    if exists (select 1 from public.signup_claims where armed_token is not null) then
      raise exception 'FAIL: armed without the token and the secret together';
    end if;
    perform pg_temp.go_anon();
    perform public.arm_signup_confirmation('token-one', v_secret);
    execute 'reset role';
    if (select armed_token from public.signup_claims where user_id = v_u1) is distinct from 'token-one'
       or (select armed_token from public.signup_claims where user_id = v_u2) is not null then
      raise exception 'FAIL: token + secret did not arm exactly one sign-up';
    end if;
    perform pg_temp.ok('sign-up ownership: only token + secret together arm a confirmation');

    -- ---- confirmed where it started: password kept, details and rows applied ----
    update auth.users set email_confirmed_at = now(), confirmation_token = '' where id = v_u1;
    set constraints all immediate;
    set constraints all deferred;
    if (select encrypted_password from auth.users where id = v_u1) is distinct from 'hash-one' then
      raise exception 'FAIL: the password of a confirmation from the same browser was removed';
    end if;
    if (select full_name || '|' || phone || '|' || instagram from public.profiles where id = v_u1)
         is distinct from 'Same Browser|+447000111001|same' then
      raise exception 'FAIL: profile details were not applied at confirmation';
    end if;
    if (select user_id from public.event_staff where id = v_staff) is distinct from v_u1 then
      raise exception 'FAIL: a staff row with a capitalised email was not linked at confirmation';
    end if;
    if exists (select 1 from public.signup_claims where user_id = v_u1)
       or (select raw_user_meta_data ? 'signup_binding' from auth.users where id = v_u1) then
      raise exception 'FAIL: binding state was left behind after a trusted confirmation';
    end if;
    perform pg_temp.impersonate(v_u1, 'same.browser@signup.test');
    if public.signup_password_required() then
      raise exception 'FAIL: password asked after a confirmation from the same browser';
    end if;
    execute 'reset role';
    perform pg_temp.ok('sign-up ownership: same-browser confirmation keeps the password and links rows');

    -- ---- confirmed anywhere else: password and details removed ----
    update auth.users set email_confirmed_at = now(), confirmation_token = '' where id = v_u2;
    set constraints all immediate;
    set constraints all deferred;
    if coalesce((select encrypted_password from auth.users where id = v_u2), '') <> '' then
      raise exception 'FAIL: a password set before confirmation survived an unbound confirmation';
    end if;
    if (select full_name <> '' or phone is not null or instagram is not null
          from public.profiles where id = v_u2) then
      raise exception 'FAIL: details from the unproven party reached the profile';
    end if;
    if (select raw_user_meta_data ?| array['full_name', 'phone', 'instagram', 'signup_binding']
          from auth.users where id = v_u2) then
      raise exception 'FAIL: details from the unproven party stayed in the user metadata';
    end if;
    if (select guest_user_id from public.guestlist_entries where id = v_guest) is distinct from v_u2 then
      raise exception 'FAIL: the guest entry was not linked to the confirmed account';
    end if;
    perform pg_temp.impersonate(v_u2, 'other.device@signup.test');
    if not public.signup_password_required() then
      raise exception 'FAIL: no password is asked after an unbound confirmation';
    end if;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if public.signup_password_required() then
      raise exception 'FAIL: password asked of an unrelated account';
    end if;
    perform pg_temp.go_anon();
    begin
      v_bool := public.signup_password_required();
    exception when others then v_bool := false;
    end;
    if v_bool then raise exception 'FAIL: signup_password_required is true for anon'; end if;
    execute 'reset role';
    -- the owner chooses a password
    update auth.users set encrypted_password = 'hash-owner' where id = v_u2;
    perform pg_temp.impersonate(v_u2, 'other.device@signup.test');
    if public.signup_password_required() then
      raise exception 'FAIL: password still asked after the owner set one';
    end if;
    execute 'reset role';
    perform pg_temp.ok('sign-up ownership: an unbound confirmation removes the password until the owner sets one');

    -- ---- sign-in provider (no password): works as before, nothing asked ----
    insert into public.event_staff (event_id, email, name)
    values (v_so_ev, 'provider@signup.test', 'P');
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                            raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    values ('00000000-0000-0000-0000-000000000000', v_u3, 'authenticated', 'authenticated',
            'provider@signup.test', '', '{}', jsonb_build_object('full_name', 'Provider Pat'), now(), now());
    if exists (select 1 from public.event_staff where email = 'provider@signup.test' and user_id is not null) then
      raise exception 'FAIL: rows linked before the provider account was confirmed';
    end if;
    update auth.users set email_confirmed_at = now() where id = v_u3;
    if (select full_name from public.profiles where id = v_u3) is distinct from 'Provider Pat'
       or not exists (select 1 from public.event_staff where email = 'provider@signup.test' and user_id = v_u3)
       or exists (select 1 from public.signup_claims where user_id = v_u3) then
      raise exception 'FAIL: a provider sign-in did not get its name and rows, or was asked for a password';
    end if;
    perform pg_temp.ok('sign-up ownership: provider accounts get their rows at confirmation, no password asked');

    -- ---- made and confirmed by the server in one transaction: password kept ----
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                            raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    values ('00000000-0000-0000-0000-000000000000', v_u6, 'authenticated', 'authenticated',
            'server.made@signup.test', 'hash-server', '{}', '{}', now(), now());
    update auth.users set email_confirmed_at = now() where id = v_u6;
    if (select encrypted_password from auth.users where id = v_u6) is distinct from 'hash-server'
       or exists (select 1 from public.signup_claims where user_id = v_u6) then
      raise exception 'FAIL: an account made and confirmed by the server lost its password';
    end if;
    perform pg_temp.ok('sign-up ownership: server-made accounts keep their password');

    -- ---- unconfirmed accounts are never deleted automatically ----
    -- (20261215120000_no_account_purge.sql): no job and no function to do it.
    if exists (select 1 from cron.job
                where jobname = 'purge-unconfirmed-accounts'
                   or command ilike '%purge_unconfirmed%') then
      raise exception 'FAIL: a job that deletes unconfirmed accounts is scheduled';
    end if;
    if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and p.proname = 'purge_unconfirmed_accounts') then
      raise exception 'FAIL: the function that deletes unconfirmed accounts still exists';
    end if;
    perform pg_temp.ok('sign-up ownership: unconfirmed accounts are never deleted automatically');

    -- ---- an email-change link belongs to the account that asked for it ----
    update auth.users set email_change = 'new@signup.test',
                          email_change_token_new = 'change-new', email_change_token_current = 'change-cur'
     where id = v_u1;
    perform pg_temp.impersonate(v_u1, 'same.browser@signup.test');
    if not public.email_change_is_mine('change-new') or not public.email_change_is_mine('change-cur') then
      raise exception 'FAIL: the account that asked for an email change is not recognised';
    end if;
    if public.email_change_is_mine('') or public.email_change_is_mine('something-else') then
      raise exception 'FAIL: an empty or unknown token counts as an email change of this account';
    end if;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if public.email_change_is_mine('change-new') then
      raise exception 'FAIL: another account can claim an email-change link';
    end if;
    perform pg_temp.go_anon();
    begin
      v_bool := public.email_change_is_mine('change-new');
    exception when others then v_bool := false;
    end;
    if v_bool then raise exception 'FAIL: anon can claim an email-change link'; end if;
    execute 'reset role';
    perform pg_temp.ok('sign-up ownership: an email-change link is accepted only for the account that asked');

    delete from public.friend_requests where receiver_id = v_u5;
    delete from auth.users where id in (v_u1, v_u2, v_u3, v_u4, v_u5, v_u6);
    delete from public.events where id = v_so_ev;
  end;

  -- The two views are read models: no client role may write through them
  -- (a write through a view is not checked by the base table's RLS).
  execute 'reset role';
  if exists (
    select 1
      from unnest(array['anon', 'authenticated']) r(role),
           unnest(array['public.business_public', 'public.guestlist_entries_view']) v(rel),
           unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p(priv)
     where has_table_privilege(r.role, v.rel, p.priv)
  ) then
    raise exception 'FAIL: a client role can write through a view';
  end if;
  if not has_table_privilege('anon', 'public.business_public', 'SELECT')
     or not has_table_privilege('authenticated', 'public.guestlist_entries_view', 'SELECT') then
    raise exception 'FAIL: a view lost its read access';
  end if;
  perform pg_temp.ok('views are read-only for anon and authenticated');

  -- ---- signed-out visitors (anon): no table privilege they do not need ----
  -- (20261212120000_revoke_anon_remaining). Every assertion is on a result:
  -- what anon holds, what anon gets back, what is in the table afterwards.
  -- None depends on a statement being refused or not refused, so the block
  -- passes whatever default privileges the platform gives.
  declare
    u1 uuid := 'b1b1b1b1-b1b1-41b1-b1b1-b1b1b1b1b1b1';
    u2 uuid := 'b2b2b2b2-b2b2-42b2-b2b2-b2b2b2b2b2b2';
    v_ra_ev uuid; v_ra_draft uuid; v_ra_biz uuid; v_ra_tier uuid; v_ra_entry uuid;
    v_ra_invite text; v_ra_code text;
    v_tbl text; v_priv text;
    v_n bigint; v_n0 bigint; v_seen bigint; v_moved bigint;
    v_row jsonb; v_json jsonb; v_name text;
    v_none text[] := array['profiles', 'business_accounts', 'business_members',
      'event_co_hosts', 'event_staff', 'event_dj_lineup', 'event_messages',
      'friend_requests', 'guestlist_entries', 'promo_codes', 'ticket_orders',
      'ticket_transfers'];
    v_read text[] := array['events', 'ticket_tiers', 'app_config', 'business_public'];
    v_all_privs text[] := array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
    v_write_privs text[] := array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  begin
    execute 'reset role';
    if current_setting('server_version_num')::int >= 170000 then
      v_all_privs := v_all_privs || 'MAINTAIN'::text;
      v_write_privs := v_write_privs || 'MAINTAIN'::text;
    end if;

    -- fixtures: two users, a business, a public published event with a tier, a
    -- draft, and one row in every table that anon must not read
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                            email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                            created_at, updated_at)
    select '00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated',
           u.mail, '', now(), '{}', json_build_object('full_name', u.nm)::jsonb, now(), now()
    from (values (u1, 'anon.host@revoke.test', 'Revoke Host'),
                 (u2, 'anon.guest@revoke.test', 'Revoke Guest')) as u(id, mail, nm);
    insert into public.business_accounts (owner_id, business_email, business_name, description)
      values (u1, 'biz@revoke.test', 'Revoke Biz', 'as written by the owner') returning id into v_ra_biz;
    insert into public.business_members (business_id, email, user_id, status)
      values (v_ra_biz, 'anon.guest@revoke.test', u2, 'accepted');
    insert into public.events (host_id, business_id, title, date, start_time, status, is_public, venue_name, slug)
      values (u1, v_ra_biz, 'Revoke Night', current_date + 30, '21:00', 'published', true, 'Revoke Hall', 'revoke-night')
      returning id, invite_code into v_ra_ev, v_ra_invite;
    insert into public.events (host_id, title, date, start_time, status)
      values (u1, 'Revoke Draft', current_date + 31, '21:00', 'draft') returning id into v_ra_draft;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_ra_ev, 'General', 1000, 10) returning id into v_ra_tier;
    insert into public.event_co_hosts (event_id, email, user_id, status)
      values (v_ra_ev, 'anon.guest@revoke.test', u2, 'accepted');
    insert into public.event_staff (event_id, email, name, role)
      values (v_ra_ev, 'door@revoke.test', 'Door Person', 'doorman');
    insert into public.event_dj_lineup (event_id, dj_name, sort_order) values (v_ra_ev, 'DJ Revoke', 0);
    insert into public.event_messages (event_id, sender_id, text) values (v_ra_ev, u1, 'hello');
    insert into public.friend_requests (sender_id, receiver_id, status) values (u1, u2, 'accepted');
    insert into public.guestlist_entries (event_id, guest_email, guest_user_id, guest_name, status)
      values (v_ra_ev, 'anon.guest@revoke.test', u2, 'Revoke Guest', 'approved') returning id into v_ra_entry;
    insert into public.promo_codes (event_id, code, discount_percent, max_uses)
      values (v_ra_ev, 'REVOKE10', 10, 5);
    insert into public.ticket_orders (event_id, tier_id, guest_user_id, guest_email, unit_price_minor, paid_minor, status)
      values (v_ra_ev, v_ra_tier, u2, 'anon.guest@revoke.test', 1000, 1000, 'paid');
    insert into public.ticket_transfers (guestlist_entry_id, event_id, sender_id, recipient_email)
      values (v_ra_entry, v_ra_ev, u2, 'someone@revoke.test');
    insert into public.promoters (event_id, name, commission_type, commission_percent, link_name)
      values (v_ra_ev, 'Revoke Promoter', 'percent', 0, 'revoker') returning tracking_code into v_ra_code;

    -- 1. tables anon needs nothing from: no privilege, no row, no change
    foreach v_tbl in array v_none
    loop
      execute 'reset role';
      execute format('select count(*) from public.%I', v_tbl) into v_n0;
      if v_n0 = 0 then raise exception 'FAIL: test setup, public.% must have a row', v_tbl; end if;
      foreach v_priv in array v_all_privs
      loop
        if has_table_privilege('anon', 'public.' || v_tbl, v_priv) then
          raise exception 'FAIL: anon holds % on public.%', v_priv, v_tbl;
        end if;
      end loop;
      if has_any_column_privilege('anon', 'public.' || v_tbl, 'SELECT, INSERT, UPDATE, REFERENCES') then
        raise exception 'FAIL: anon holds a column privilege on public.%', v_tbl;
      end if;
      -- a copy of a real row under a new id: a row the table would take
      execute format('select to_jsonb(t) || jsonb_build_object(''id'', gen_random_uuid()) from public.%I t limit 1', v_tbl)
        into v_row;

      perform pg_temp.go_anon();
      begin
        execute format('select count(*) from public.%I', v_tbl) into v_seen;
      exception when insufficient_privilege then v_seen := 0;
      end;
      if v_seen <> 0 then raise exception 'FAIL: anon saw % row(s) of public.%', v_seen, v_tbl; end if;
      begin
        execute format('insert into public.%I select * from jsonb_populate_record(null::public.%I, $1)', v_tbl, v_tbl)
          using v_row;
      exception when others then null;
      end;
      v_moved := 0;
      begin
        execute format('update public.%I set id = id', v_tbl);
        get diagnostics v_moved = row_count;
      exception when insufficient_privilege then null;
      end;
      if v_moved <> 0 then raise exception 'FAIL: anon updated % row(s) of public.%', v_moved, v_tbl; end if;
      v_moved := 0;
      begin
        execute format('delete from public.%I', v_tbl);
        get diagnostics v_moved = row_count;
      exception when insufficient_privilege then null;
      end;
      if v_moved <> 0 then raise exception 'FAIL: anon deleted % row(s) of public.%', v_moved, v_tbl; end if;

      execute 'reset role';
      execute format('select count(*) from public.%I', v_tbl) into v_n;
      if v_n <> v_n0 then
        raise exception 'FAIL: public.% had % rows, has % after anon insert/update/delete', v_tbl, v_n0, v_n;
      end if;
    end loop;
    perform pg_temp.ok('anon holds no privilege on 12 tables it does not need, sees no row and changes none');

    -- 2. the guestlist view: nothing for anon, and nothing written through it
    execute 'reset role';
    select count(*) into v_n0 from public.guestlist_entries;
    foreach v_priv in array v_all_privs
    loop
      if has_table_privilege('anon', 'public.guestlist_entries_view', v_priv) then
        raise exception 'FAIL: anon holds % on public.guestlist_entries_view', v_priv;
      end if;
    end loop;
    perform pg_temp.go_anon();
    begin
      select count(*) into v_seen from public.guestlist_entries_view;
    exception when insufficient_privilege then v_seen := 0;
    end;
    if v_seen <> 0 then raise exception 'FAIL: anon saw % row(s) of guestlist_entries_view', v_seen; end if;
    -- The view joins orders and tiers (20261216120000), so Postgres also
    -- refuses a write as "cannot update view": either refusal is fine, the
    -- row count below is the check.
    begin
      update public.guestlist_entries_view set guest_name = 'changed by anon';
    exception when insufficient_privilege or object_not_in_prerequisite_state
                   or feature_not_supported then null;
    end;
    begin
      delete from public.guestlist_entries_view;
    exception when insufficient_privilege or object_not_in_prerequisite_state
                   or feature_not_supported then null;
    end;
    execute 'reset role';
    select count(*) into v_n from public.guestlist_entries;
    if v_n <> v_n0 or exists (select 1 from public.guestlist_entries where guest_name = 'changed by anon') then
      raise exception 'FAIL: anon changed the guestlist through guestlist_entries_view';
    end if;
    perform pg_temp.ok('anon holds no privilege on guestlist_entries_view and writes nothing through it');

    -- 3. what anon reads stays readable, and is read-only
    foreach v_tbl in array v_read
    loop
      foreach v_priv in array v_write_privs
      loop
        if has_table_privilege('anon', 'public.' || v_tbl, v_priv) then
          raise exception 'FAIL: anon holds % on public.%', v_priv, v_tbl;
        end if;
      end loop;
      if has_any_column_privilege('anon', 'public.' || v_tbl, 'INSERT, UPDATE, REFERENCES') then
        raise exception 'FAIL: anon holds a column write privilege on public.%', v_tbl;
      end if;
    end loop;

    perform pg_temp.go_anon();
    select count(*) into v_seen from public.events where id in (v_ra_ev, v_ra_draft);
    if v_seen <> 1 then raise exception 'FAIL: anon should read the published event and not the draft, saw %', v_seen; end if;
    select title into v_name from public.events where slug = 'revoke-night';
    if v_name is distinct from 'Revoke Night' then raise exception 'FAIL: anon cannot read a published event by slug'; end if;
    select count(*) into v_seen from public.ticket_tiers where event_id = v_ra_ev;
    if v_seen <> 1 then raise exception 'FAIL: anon should read 1 tier of a published event, saw %', v_seen; end if;
    select count(*) into v_seen from public.app_config;
    if v_seen <> 1 then raise exception 'FAIL: anon cannot read app_config'; end if;
    select business_name into v_name from public.business_public where id = v_ra_biz;
    if v_name is distinct from 'Revoke Biz' then raise exception 'FAIL: anon cannot read business_public'; end if;

    -- writes by anon change nothing, in the tables and through the view
    begin
      update public.business_public set description = 'changed by anon', business_name = 'changed by anon';
    exception when insufficient_privilege then null;
    end;
    begin
      delete from public.business_public;
    exception when insufficient_privilege then null;
    end;
    begin
      insert into public.business_public (id, business_name) values (gen_random_uuid(), 'made by anon');
    exception when others then null;
    end;
    begin
      update public.events set title = 'changed by anon';
    exception when insufficient_privilege then null;
    end;
    begin
      delete from public.events;
    exception when insufficient_privilege then null;
    end;
    begin
      update public.ticket_tiers set price_minor = 0, quantity = 9999;
    exception when insufficient_privilege then null;
    end;
    begin
      delete from public.ticket_tiers;
    exception when insufficient_privilege then null;
    end;
    begin
      insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (v_ra_ev, 'made by anon', 0, 1);
    exception when others then null;
    end;
    begin
      update public.app_config set ios_min_version = '99.0.0';
    exception when insufficient_privilege then null;
    end;
    begin
      delete from public.app_config;
    exception when insufficient_privilege then null;
    end;
    execute 'reset role';
    if exists (select 1 from public.business_accounts
                where description = 'changed by anon' or business_name in ('changed by anon', 'made by anon'))
       or (select description from public.business_accounts where id = v_ra_biz) is distinct from 'as written by the owner' then
      raise exception 'FAIL: anon wrote to business_accounts through business_public';
    end if;
    if not exists (select 1 from public.business_accounts where id = v_ra_biz) then
      raise exception 'FAIL: anon deleted a business through business_public';
    end if;
    if (select title from public.events where id = v_ra_ev) is distinct from 'Revoke Night'
       or not exists (select 1 from public.events where id = v_ra_draft) then
      raise exception 'FAIL: anon changed or deleted an event';
    end if;
    if (select count(*) from public.ticket_tiers where event_id = v_ra_ev) <> 1
       or (select price_minor from public.ticket_tiers where id = v_ra_tier) <> 1000 then
      raise exception 'FAIL: anon changed the ticket tiers';
    end if;
    if (select count(*) from public.app_config) <> 1
       or (select ios_min_version from public.app_config) is not distinct from '99.0.0' then
      raise exception 'FAIL: anon changed app_config';
    end if;
    perform pg_temp.ok('anon still reads published events, tiers, app_config and business_public, and writes none of them');

    -- 4. the signed-out lookups still work: they read as their owner
    perform pg_temp.go_anon();
    if (select event_id from public.resolve_short_link('revoke-night')) is distinct from v_ra_ev then
      raise exception 'FAIL: anon resolve_short_link(slug) no longer gives the event';
    end if;
    if (select tracking_code from public.resolve_short_link('revoke-night', 'revoker')) is distinct from v_ra_code then
      raise exception 'FAIL: anon resolve_short_link(slug, name) no longer gives the tracking code';
    end if;
    v_json := public.resolve_promoter_ref(v_ra_ev, v_ra_code, true);
    if (v_json ->> 'valid')::boolean is not true then
      raise exception 'FAIL: anon resolve_promoter_ref no longer gives the promoter: %', v_json;
    end if;
    v_json := public.get_event_by_invite(v_ra_invite);
    if (v_json ->> 'id')::uuid is distinct from v_ra_ev then
      raise exception 'FAIL: anon get_event_by_invite no longer gives the event: %', v_json;
    end if;
    v_json := public.get_event_people(v_ra_ev);
    if v_json ->> 'host_name' is distinct from 'Revoke Biz'
       or jsonb_array_length(v_json -> 'dj_lineup') <> 1
       or jsonb_array_length(v_json -> 'co_hosts') <> 1 then
      raise exception 'FAIL: anon get_event_people no longer gives host, DJ and co-host: %', v_json;
    end if;
    if (select venue_name from public.get_events_location(array[v_ra_ev])) is distinct from 'Revoke Hall' then
      raise exception 'FAIL: anon get_events_location no longer gives the venue of a public event';
    end if;
    execute 'reset role';
    if (select clicks from public.promoters where tracking_code = v_ra_code) <> 1 then
      raise exception 'FAIL: an anon promoter click was not counted';
    end if;
    perform pg_temp.ok('anon lookups still work: short link, promoter ref (click counted), invite, people, location');

    -- 5. signed-in users are not affected: they keep their reads
    perform pg_temp.impersonate(u2, 'anon.guest@revoke.test');
    if (select count(*) from public.guestlist_entries_view where id = v_ra_entry) <> 1 then
      raise exception 'FAIL: a guest no longer reads their own guestlist entry';
    end if;
    if (select count(*) from public.ticket_orders where event_id = v_ra_ev) <> 1 then
      raise exception 'FAIL: a buyer no longer reads their own order';
    end if;
    if (select count(*) from public.profiles where id in (u1, u2)) <> 2 then
      raise exception 'FAIL: a signed-in user no longer reads profiles';
    end if;
    perform pg_temp.impersonate(u1, 'anon.host@revoke.test');
    if (select count(*) from public.business_accounts where id = v_ra_biz) <> 1
       or (select count(*) from public.event_staff where event_id = v_ra_ev) <> 1
       or (select count(*) from public.promo_codes where event_id = v_ra_ev) <> 1 then
      raise exception 'FAIL: a host no longer reads their business, staff or promo codes';
    end if;
    perform pg_temp.ok('signed-in guest and host keep their reads');

    -- clean up, so nothing here reaches the later suites
    execute 'reset role';
    delete from public.ticket_transfers where event_id = v_ra_ev;
    delete from public.ticket_orders where event_id = v_ra_ev;
    delete from public.events where id in (v_ra_ev, v_ra_draft);
    delete from public.business_accounts where id = v_ra_biz;
    delete from auth.users where id in (u1, u2);
    if exists (select 1 from public.profiles where id in (u1, u2)) then
      raise exception 'FAIL: test cleanup left a profile behind';
    end if;
  end;

  -- ---- new-event push: one claim per event, live events only, a cap ----
  execute 'reset role';
  declare
    v_np_pub uuid; v_np_priv uuid; v_np_third uuid; v_np_fourth uuid; v_np_other uuid;
    v_np_biz uuid; v_np_ans text; v_np_n int; v_np_ids uuid[];
    v_np_soon date := current_date + 30;
    carol uuid := '33333333-3333-3333-3333-333333333333';
  begin
    -- service-role only: table and functions
    if exists (
      select 1 from unnest(array['anon', 'authenticated']) r(role),
                    unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p(priv)
       where has_table_privilege(r.role, 'public.event_live_pushes', p.priv)
    ) then raise exception 'FAIL: a client role has a privilege on event_live_pushes'; end if;
    if not has_table_privilege('service_role', 'public.event_live_pushes', 'INSERT') then
      raise exception 'FAIL: service_role cannot write event_live_pushes';
    end if;
    if exists (
      select 1 from unnest(array['anon', 'authenticated']) r(role),
                    unnest(array['public.claim_event_live_push(uuid, integer, interval)',
                                 'public.push_users_without_entry(uuid, text[], uuid[])',
                                 'public.event_is_live(public.events)',
                                 'public.trg_event_live_push()']) f(fn)
       where has_function_privilege(r.role, f.fn, 'EXECUTE')
    ) then raise exception 'FAIL: a client role can run a new-event push function'; end if;
    if not has_function_privilege('service_role', 'public.claim_event_live_push(uuid, integer, interval)', 'EXECUTE')
       or not has_function_privilege('service_role', 'public.push_users_without_entry(uuid, text[], uuid[])', 'EXECUTE') then
      raise exception 'FAIL: service_role cannot run the new-event push functions';
    end if;
    perform pg_temp.ok('new-event push: table and functions are service-role only');

    -- dave is the host here; he has had no push before
    delete from public.event_live_pushes where host_id = dave;

    -- a public, published, upcoming event: one claim, then never again.
    -- (The insert also goes through the events_live_push_insert trigger; with
    -- no Vault secrets it sends nothing, and the insert works.)
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NP public', v_np_soon, '21:00', 'published', true) returning id into v_np_pub;
    v_np_ans := public.claim_event_live_push(v_np_pub);
    if v_np_ans <> 'send' then raise exception 'FAIL: a public event was not claimed (%)', v_np_ans; end if;
    v_np_ans := public.claim_event_live_push(v_np_pub);
    if v_np_ans <> 'already' then raise exception 'FAIL: a second call claimed again (%)', v_np_ans; end if;
    update public.events set title = 'NP public, edited', date = v_np_soon + 1 where id = v_np_pub;
    v_np_ans := public.claim_event_live_push(v_np_pub);
    if v_np_ans <> 'already' then raise exception 'FAIL: an edit made the event claimable again (%)', v_np_ans; end if;
    select count(*) into v_np_n from public.event_live_pushes where event_id = v_np_pub and outcome = 'send';
    if v_np_n <> 1 then raise exception 'FAIL: % claim rows for one event', v_np_n; end if;
    perform pg_temp.ok('new-event push: a public event is claimed one time; a second call and an edit get nothing');

    -- a private event is never claimed, and leaves no row ...
    insert into public.events (host_id, title, date, start_time, status, is_public, discoverable)
      values (dave, 'NP private', v_np_soon, '21:00', 'published', false, false) returning id into v_np_priv;
    v_np_ans := public.claim_event_live_push(v_np_priv);
    if v_np_ans <> 'not_live' then raise exception 'FAIL: a private event was claimed (%)', v_np_ans; end if;
    if exists (select 1 from public.event_live_pushes where event_id = v_np_priv) then
      raise exception 'FAIL: a private event got a claim row';
    end if;
    -- ... until it is made public: then one time
    update public.events set is_public = true where id = v_np_priv;
    v_np_ans := public.claim_event_live_push(v_np_priv);
    if v_np_ans <> 'send' then raise exception 'FAIL: private then public was not claimed (%)', v_np_ans; end if;
    update public.events set is_public = false where id = v_np_priv;
    update public.events set is_public = true where id = v_np_priv;
    v_np_ans := public.claim_event_live_push(v_np_priv);
    if v_np_ans <> 'already' then raise exception 'FAIL: public again claimed again (%)', v_np_ans; end if;
    perform pg_temp.ok('new-event push: a private event is not claimed; made public, it is claimed one time');

    -- the cap: dave has 2 in 24 hours, so the third gets 'capped' for good
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NP third', v_np_soon, '21:00', 'published', true) returning id into v_np_third;
    v_np_ans := public.claim_event_live_push(v_np_third);
    if v_np_ans <> 'capped' then raise exception 'FAIL: the third event in 24h was not capped (%)', v_np_ans; end if;
    -- a day later dave can push again, but the capped event stays silent
    update public.event_live_pushes set created_at = created_at - interval '25 hours' where host_id = dave;
    v_np_ans := public.claim_event_live_push(v_np_third);
    if v_np_ans <> 'already' then raise exception 'FAIL: a capped event pushed later (%)', v_np_ans; end if;
    insert into public.events (host_id, title, date, start_time, status, is_public, discoverable)
      values (dave, 'NP fourth, listed', v_np_soon, '21:00', 'published', false, true) returning id into v_np_fourth;
    v_np_ans := public.claim_event_live_push(v_np_fourth);
    if v_np_ans <> 'send' then raise exception 'FAIL: the cap did not end after 24h, or a discoverable event is not live (%)', v_np_ans; end if;
    perform pg_temp.ok('new-event push: at most 2 per host in 24 hours; a capped event never pushes; discoverable counts as live');

    -- the cap also counts a business: two hosts, one business
    insert into public.business_accounts (owner_id, business_email, business_name)
      values (alice, 'np-biz@test.dev', 'NP Biz') returning id into v_np_biz;
    delete from public.event_live_pushes where host_id in (alice, bob, carol);
    insert into public.events (host_id, business_id, title, date, start_time, status, is_public)
      values (alice, v_np_biz, 'NP biz 1', v_np_soon, '21:00', 'published', true) returning id into v_np_other;
    if public.claim_event_live_push(v_np_other) <> 'send' then raise exception 'FAIL: business event 1'; end if;
    insert into public.events (host_id, business_id, title, date, start_time, status, is_public)
      values (bob, v_np_biz, 'NP biz 2', v_np_soon, '21:00', 'published', true) returning id into v_np_other;
    if public.claim_event_live_push(v_np_other) <> 'send' then raise exception 'FAIL: business event 2'; end if;
    insert into public.events (host_id, business_id, title, date, start_time, status, is_public)
      values (carol, v_np_biz, 'NP biz 3', v_np_soon, '21:00', 'published', true) returning id into v_np_other;
    v_np_ans := public.claim_event_live_push(v_np_other);
    if v_np_ans <> 'capped' then raise exception 'FAIL: a business got a third push through another host (%)', v_np_ans; end if;
    -- carol's own (personal) events are not held back by the business
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (carol, 'NP carol personal', v_np_soon, '21:00', 'published', true) returning id into v_np_other;
    v_np_ans := public.claim_event_live_push(v_np_other);
    if v_np_ans <> 'send' then raise exception 'FAIL: a personal event was capped by a business (%)', v_np_ans; end if;
    perform pg_temp.ok('new-event push: the cap counts a business across its hosts');

    -- never live: draft, cancelled, completed, in the past, banned host, no such event
    delete from public.event_live_pushes where host_id = dave;
    for v_np_ans in select unnest(array['draft', 'cancelled', 'completed']) loop
      insert into public.events (host_id, title, date, start_time, status, is_public)
        values (dave, 'NP ' || v_np_ans, v_np_soon, '21:00', v_np_ans, true) returning id into v_np_other;
      if public.claim_event_live_push(v_np_other) <> 'not_live' then
        raise exception 'FAIL: a % event was claimed', v_np_ans;
      end if;
    end loop;
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NP past', current_date - 2, '21:00', 'published', true) returning id into v_np_other;
    if public.claim_event_live_push(v_np_other) <> 'not_live' then raise exception 'FAIL: a past event was claimed'; end if;
    update public.profiles set banned_at = now() where id = dave;
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NP banned host', v_np_soon, '21:00', 'published', true) returning id into v_np_other;
    if public.claim_event_live_push(v_np_other) <> 'not_live' then raise exception 'FAIL: a banned host''s event was claimed'; end if;
    update public.profiles set banned_at = null where id = dave;
    if public.claim_event_live_push(gen_random_uuid()) <> 'not_found' then raise exception 'FAIL: an unknown event id'; end if;
    if exists (select 1 from public.event_live_pushes where host_id = dave) then
      raise exception 'FAIL: an event that is not live got a claim row';
    end if;
    perform pg_temp.ok('new-event push: draft, cancelled, completed, past and banned-host events are never claimed');

    -- the audience: users with a device and no entry for the event
    delete from public.push_devices;
    delete from public.user_blocks;  -- blocks left by the checks above
    insert into public.push_devices (token, user_id) values
      (repeat('a1', 32), alice), (repeat('a2', 32), alice),
      (repeat('b1', 32), bob), (repeat('c1', 32), carol), (repeat('d1', 32), dave);
    -- bob has a ticket by user id; carol has one by email only, in another case
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status)
      values (v_np_pub, bob, 'bob@test.dev', 'approved');
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status)
      values (v_np_pub, null, 'CAROL@Test.Dev', 'invited');
    -- a phone-only entry with alice's number does not make it alice's ticket
    update public.profiles set phone = '+447700900123' where id = alice;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, guest_phone, status)
      values (v_np_pub, null, '', '+447700900123', 'approved');
    v_np_ids := public.push_users_without_entry(v_np_pub, array['invited', 'approved', 'checked_in'], array[dave]);
    if v_np_ids is distinct from array[alice] then
      raise exception 'FAIL: audience is % (wanted alice only: no ticket, not the host)', v_np_ids;
    end if;
    -- the host is in unless the caller leaves them out
    v_np_ids := public.push_users_without_entry(v_np_pub);
    if v_np_ids is distinct from array[alice, dave] then raise exception 'FAIL: audience without exclude is %', v_np_ids; end if;
    -- another event: nobody has an entry, so everyone but the host
    v_np_ids := public.push_users_without_entry(v_np_priv, array['invited', 'approved', 'checked_in'], array[dave]);
    if v_np_ids is distinct from array[alice, bob, carol] then raise exception 'FAIL: audience of an event with no entries is %', v_np_ids; end if;
    -- a revoked entry is no ticket (default statuses), but it is "has seen the event" (all statuses)
    update public.guestlist_entries set status = 'revoked' where event_id = v_np_pub and guest_user_id = bob;
    v_np_ids := public.push_users_without_entry(v_np_pub, array['invited', 'approved', 'checked_in'], array[dave]);
    if v_np_ids is distinct from array[alice, bob] then raise exception 'FAIL: a revoked entry counted as a ticket (%)', v_np_ids; end if;
    v_np_ids := public.push_users_without_entry(v_np_pub,
      array['invited', 'requested', 'approved', 'denied', 'waitlist', 'checked_in', 'revoked'], array[dave]);
    if v_np_ids is distinct from array[alice] then raise exception 'FAIL: all statuses: audience is %', v_np_ids; end if;
    -- a block with the host, in either direction, and a banned account
    insert into public.user_blocks (blocker_id, blocked_id) values (alice, dave);
    v_np_ids := public.push_users_without_entry(v_np_priv, array['approved'], array[dave]);
    if v_np_ids is distinct from array[bob, carol] then raise exception 'FAIL: a user who blocked the host is in the audience (%)', v_np_ids; end if;
    delete from public.user_blocks where blocker_id = alice and blocked_id = dave;
    insert into public.user_blocks (blocker_id, blocked_id) values (dave, bob);
    update public.profiles set banned_at = now() where id = carol;
    v_np_ids := public.push_users_without_entry(v_np_priv, array['approved'], array[dave]);
    if v_np_ids is distinct from array[alice] then raise exception 'FAIL: a blocked or banned user is in the audience (%)', v_np_ids; end if;
    update public.profiles set banned_at = null where id = carol;
    delete from public.user_blocks where blocker_id = dave and blocked_id = bob;
    update public.profiles set phone = null where id = alice;
    delete from public.push_devices;
    perform pg_temp.ok('new-event push: audience is users with a device and no entry (by user id or email, never phone), no host, no blocked or banned');

    -- deleting the event removes its claim
    delete from public.events where id = v_np_pub;
    if exists (select 1 from public.event_live_pushes where event_id = v_np_pub) then
      raise exception 'FAIL: a claim outlived its event';
    end if;
    delete from public.events where title like 'NP %';
    delete from public.business_accounts where id = v_np_biz;
  end;

  -- ---- new-tier push: one decision per tier, live events only, launch rule, caps ----
  -- now() does not move inside this transaction, so "time passes" is done by
  -- moving the stored times back.
  execute 'reset role';
  declare
    v_a uuid; v_b uuid; v_c uuid; v_d uuid; v_x uuid;
    v_t1 uuid; v_t2 uuid; v_t3 uuid; v_t uuid;
    v_batch uuid; v_n int; v_out text; v_take jsonb;
    v_soon date := current_date + 30;
    v_tier public.ticket_tiers;
    v_carol uuid := '33333333-3333-3333-3333-333333333333';
  begin
    -- service-role only: table and functions
    if exists (
      select 1 from unnest(array['anon', 'authenticated']) r(role),
                    unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p(priv)
       where has_table_privilege(r.role, 'public.tier_open_pushes', p.priv)
    ) then raise exception 'FAIL: a client role has a privilege on tier_open_pushes'; end if;
    if not has_table_privilege('service_role', 'public.tier_open_pushes', 'INSERT') then
      raise exception 'FAIL: service_role cannot write tier_open_pushes';
    end if;
    if exists (
      select 1 from unnest(array['anon', 'authenticated']) r(role),
                    unnest(array['public.sweep_tier_open_pushes(interval, integer, interval)',
                                 'public.take_tier_open_push(uuid, interval)',
                                 'public.tier_is_on_sale(public.ticket_tiers)',
                                 'public.tier_is_public_sale(public.ticket_tiers)']) f(fn)
       where has_function_privilege(r.role, f.fn, 'EXECUTE')
    ) then raise exception 'FAIL: a client role can run a new-tier push function'; end if;
    if not has_function_privilege('service_role', 'public.sweep_tier_open_pushes(interval, integer, interval)', 'EXECUTE')
       or not has_function_privilege('service_role', 'public.take_tier_open_push(uuid, interval)', 'EXECUTE') then
      raise exception 'FAIL: service_role cannot run the new-tier push functions';
    end if;
    if not exists (select 1 from cron.job where jobname = 'sweep-tier-open-pushes' and schedule = '* * * * *') then
      raise exception 'FAIL: the sweep is not scheduled each minute';
    end if;
    perform pg_temp.ok('new-tier push: table and functions are service-role only; the sweep runs each minute');

    -- the migration's backfill: tiers that are there already never push.
    -- (The tiers the checks above made stand in for "tiers from before".)
    delete from public.event_live_pushes;
    delete from public.tier_open_pushes;
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NT old', v_soon, '21:00', 'published', true) returning id into v_x;
    insert into public.event_live_pushes (event_id, host_id, outcome, created_at)
      values (v_x, dave, 'send', now() - interval '3 days');
    insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (v_x, 'Old GA', 2000, 50);
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, release_at)
      values (v_x, 'Old scheduled', 2000, 50, now() + interval '1 hour') returning id into v_t;
    insert into public.tier_open_pushes (tier_id, event_id, outcome)
    select t.id, t.event_id, 'backfill' from public.ticket_tiers t
    on conflict (tier_id) do nothing;
    update public.ticket_tiers set release_at = now() - interval '1 second' where id = v_t;
    v_n := public.sweep_tier_open_pushes();
    if v_n <> 0 or exists (select 1 from public.tier_open_pushes where outcome <> 'backfill') then
      raise exception 'FAIL: a tier from before the feature got a push (% asked)', v_n;
    end if;
    perform pg_temp.ok('new-tier push: tiers from before the feature never push, also a release planned before');

    -- the on-sale rule (same as reserve_tier_seats)
    insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (v_x, 'Rule', 1500, 2) returning id into v_t;
    select * into v_tier from public.ticket_tiers where id = v_t;
    if not public.tier_is_on_sale(v_tier) then raise exception 'FAIL: an open tier with seats is not on sale'; end if;
    update public.ticket_tiers set sales_status = 'closed' where id = v_t returning * into v_tier;
    if public.tier_is_on_sale(v_tier) then raise exception 'FAIL: a closed tier is on sale'; end if;
    update public.ticket_tiers set sales_status = 'open', release_at = now() + interval '1 minute' where id = v_t returning * into v_tier;
    if public.tier_is_on_sale(v_tier) then raise exception 'FAIL: a tier before its release is on sale'; end if;
    update public.ticket_tiers set release_at = null, sold = 1, reserved = 1 where id = v_t returning * into v_tier;
    if public.tier_is_on_sale(v_tier) then raise exception 'FAIL: a tier with no free seat is on sale'; end if;
    if public.reserve_tier_seats(v_t, 1) then raise exception 'FAIL: reserve_tier_seats and tier_is_on_sale disagree'; end if;
    update public.ticket_tiers set reserved = 0 where id = v_t returning * into v_tier;
    if not public.tier_is_on_sale(v_tier) or not public.tier_is_public_sale(v_tier) then
      raise exception 'FAIL: a freed seat did not put the tier on sale';
    end if;
    update public.ticket_tiers set door_only = true where id = v_t returning * into v_tier;
    if public.tier_is_public_sale(v_tier) then raise exception 'FAIL: a door tier is on public sale'; end if;
    update public.ticket_tiers set door_only = false, price_minor = 0 where id = v_t returning * into v_tier;
    if public.tier_is_public_sale(v_tier) then raise exception 'FAIL: a free tier is on public sale'; end if;
    delete from public.ticket_tiers where id = v_t;
    perform pg_temp.ok('new-tier push: on sale = open, released, a free seat; public sale = also paid and not a door tier');

    -- A: a live event that launched an hour ago. A new tier: one push, one time.
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NT a', v_soon, '21:00', 'published', true) returning id into v_a;
    insert into public.event_live_pushes (event_id, host_id, outcome, created_at)
      values (v_a, dave, 'send', now() - interval '1 hour');
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_a, 'Second release', 2500, 100) returning id into v_t1;
    v_n := public.sweep_tier_open_pushes();
    select outcome, batch_id into v_out, v_batch from public.tier_open_pushes where tier_id = v_t1;
    if v_n <> 1 or v_out is distinct from 'send' or v_batch is null then
      raise exception 'FAIL: a new tier on a live event was not claimed (asked %, outcome %)', v_n, v_out;
    end if;
    -- a second sweep, an edit, and the tier switched off and on: nothing more
    v_n := public.sweep_tier_open_pushes();
    update public.ticket_tiers set name = 'Second release (edited)', quantity = 120 where id = v_t1;
    v_n := v_n + public.sweep_tier_open_pushes();
    update public.ticket_tiers set sales_status = 'closed' where id = v_t1;
    v_n := v_n + public.sweep_tier_open_pushes();
    update public.ticket_tiers set sales_status = 'open' where id = v_t1;
    v_n := v_n + public.sweep_tier_open_pushes();
    if v_n <> 0 or (select count(*) from public.tier_open_pushes where event_id = v_a) <> 1 then
      raise exception 'FAIL: a second sweep, an edit or an off/on flip claimed again (% asked)', v_n;
    end if;
    perform pg_temp.ok('new-tier push: a new tier on a live event is claimed one time; sweeps, edits and off/on flips get nothing');

    -- the batch goes to the sender one time
    v_take := public.take_tier_open_push(v_batch);
    if v_take->>'outcome' <> 'send' or (v_take->>'event_id')::uuid <> v_a
       or v_take->'tier_ids' <> jsonb_build_array(v_t1) then
      raise exception 'FAIL: take gave %', v_take;
    end if;
    v_take := public.take_tier_open_push(v_batch);
    if v_take->>'outcome' <> 'already' then raise exception 'FAIL: a batch was taken two times (%)', v_take; end if;
    if public.take_tier_open_push(gen_random_uuid())->>'outcome' <> 'not_found' then
      raise exception 'FAIL: an unknown batch';
    end if;
    perform pg_temp.ok('new-tier push: a batch is given to the sender one time');

    -- the cap in time: a second tier 0 hours later is capped, for good
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_a, 'Third release', 3000, 100) returning id into v_t2;
    v_n := public.sweep_tier_open_pushes();
    select outcome into v_out from public.tier_open_pushes where tier_id = v_t2;
    if v_n <> 0 or v_out is distinct from 'capped' then
      raise exception 'FAIL: a second tier push inside 6 hours was not capped (asked %, outcome %)', v_n, v_out;
    end if;
    update public.tier_open_pushes set created_at = created_at - interval '7 hours' where event_id = v_a;
    update public.ticket_tiers set sales_status = 'closed' where id = v_t2;
    update public.ticket_tiers set sales_status = 'open' where id = v_t2;
    if public.sweep_tier_open_pushes() <> 0 then raise exception 'FAIL: a capped tier pushed later'; end if;
    -- 7 hours later the event can push again: the second and the third of its life
    insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (v_a, 'Fourth release', 3500, 100);
    if public.sweep_tier_open_pushes() <> 1 then raise exception 'FAIL: the 6 hour cap did not end'; end if;
    update public.tier_open_pushes set created_at = created_at - interval '7 hours' where event_id = v_a;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (v_a, 'Fifth release', 4000, 100);
    if public.sweep_tier_open_pushes() <> 1 then raise exception 'FAIL: the third push of an event was refused'; end if;
    -- the cap in total: 3 sent, so a fourth never goes, however long after
    update public.tier_open_pushes set created_at = created_at - interval '30 days' where event_id = v_a;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_a, 'Sixth release', 4500, 100) returning id into v_t3;
    v_n := public.sweep_tier_open_pushes();
    select outcome into v_out from public.tier_open_pushes where tier_id = v_t3;
    if v_n <> 0 or v_out is distinct from 'capped' then
      raise exception 'FAIL: a fourth tier push of one event was not capped (asked %, outcome %)', v_n, v_out;
    end if;
    if (select count(distinct batch_id) from public.tier_open_pushes where event_id = v_a and outcome = 'send') <> 3 then
      raise exception 'FAIL: event A does not have 3 pushes';
    end if;
    perform pg_temp.ok('new-tier push: at most 1 per event in 6 hours and 3 per event in total; a capped tier never pushes');

    -- B: launch tiers. The event went live now; its tiers are covered by the
    -- new-event push.
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NT b', v_soon, '21:00', 'published', true) returning id into v_b;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_b, 'Early bird', 1000, 100) returning id into v_t1;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, release_at)
      values (v_b, 'General', 2000, 100, now() + interval '2 days') returning id into v_t2;
    -- live, but no launch decision yet (notifyEventLive has not answered): wait
    v_n := public.sweep_tier_open_pushes();
    if v_n <> 0 or exists (select 1 from public.tier_open_pushes where event_id = v_b) then
      raise exception 'FAIL: a tier got a decision before its event had its launch decision';
    end if;
    insert into public.event_live_pushes (event_id, host_id, outcome) values (v_b, dave, 'send');
    v_n := public.sweep_tier_open_pushes();
    select outcome into v_out from public.tier_open_pushes where tier_id = v_t1;
    if v_n <> 0 or v_out is distinct from 'launch' then
      raise exception 'FAIL: a launch tier was not marked launch (asked %, outcome %)', v_n, v_out;
    end if;
    -- a tier added 9 minutes after launch is still a launch tier
    update public.event_live_pushes set created_at = now() - interval '9 minutes' where event_id = v_b;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_b, 'Added in setup', 1500, 100) returning id into v_t3;
    v_n := public.sweep_tier_open_pushes();
    select outcome into v_out from public.tier_open_pushes where tier_id = v_t3;
    if v_n <> 0 or v_out is distinct from 'launch' then
      raise exception 'FAIL: a tier added 9 minutes after launch pushed (asked %, outcome %)', v_n, v_out;
    end if;
    -- the scheduled tier has no decision until its time
    if exists (select 1 from public.tier_open_pushes where tier_id = v_t2) then
      raise exception 'FAIL: a scheduled tier got a decision before its release';
    end if;
    -- two days later a launch tier is still done ...
    update public.event_live_pushes set created_at = now() - interval '2 days' where event_id = v_b;
    update public.ticket_tiers set sales_status = 'closed' where id = v_t1;
    update public.ticket_tiers set sales_status = 'open' where id = v_t1;
    if public.sweep_tier_open_pushes() <> 0 then raise exception 'FAIL: a launch tier pushed later'; end if;
    -- ... and release_at passes: one push, one time
    update public.ticket_tiers set release_at = now() - interval '1 second' where id = v_t2;
    v_n := public.sweep_tier_open_pushes();
    select outcome into v_out from public.tier_open_pushes where tier_id = v_t2;
    if v_n <> 1 or v_out is distinct from 'send' then
      raise exception 'FAIL: release_at passing did not claim the tier (asked %, outcome %)', v_n, v_out;
    end if;
    if public.sweep_tier_open_pushes() <> 0 then raise exception 'FAIL: release_at passing claimed two times'; end if;
    perform pg_temp.ok('new-tier push: launch tiers (and tiers added in the 10 minutes after) never push; release_at passing pushes one time');

    -- C: two tiers that open together are one push
    insert into public.events (host_id, title, date, start_time, status, is_public, discoverable)
      values (dave, 'NT c', v_soon, '21:00', 'published', false, true) returning id into v_c;
    insert into public.event_live_pushes (event_id, host_id, outcome, created_at)
      values (v_c, dave, 'capped', now() - interval '1 hour');
    insert into public.ticket_tiers (event_id, name, price_minor, quantity)
      values (v_c, 'Standard', 2500, 100), (v_c, 'VIP', 6000, 20);
    v_n := public.sweep_tier_open_pushes();
    if v_n <> 1
       or (select count(*) from public.tier_open_pushes where event_id = v_c and outcome = 'send') <> 2
       or (select count(distinct batch_id) from public.tier_open_pushes where event_id = v_c) <> 1 then
      raise exception 'FAIL: two tiers together were not one batch (% asked)', v_n;
    end if;
    select batch_id into v_batch from public.tier_open_pushes where event_id = v_c limit 1;
    v_take := public.take_tier_open_push(v_batch);
    if v_take->>'outcome' <> 'send' or jsonb_array_length(v_take->'tier_ids') <> 2 then
      raise exception 'FAIL: the batch of two tiers gave %', v_take;
    end if;
    perform pg_temp.ok('new-tier push: tiers of one event that open together are one push (also when the new-event push was capped)');

    -- D: free, door, closed and sold-out tiers get no decision
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'NT d', v_soon, '21:00', 'published', true) returning id into v_d;
    insert into public.event_live_pushes (event_id, host_id, outcome, created_at)
      values (v_d, dave, 'send', now() - interval '1 hour');
    insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (v_d, 'Free', 0, 100);
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, door_only)
      values (v_d, 'Door', 2000, 100, true) returning id into v_t1;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, sales_status) values (v_d, 'Closed', 2000, 100, 'closed');
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, sold, sales_status) values (v_d, 'Gone', 2000, 5, 5, 'sold_out');
    v_n := public.sweep_tier_open_pushes();
    if v_n <> 0 or exists (select 1 from public.tier_open_pushes where event_id = v_d) then
      raise exception 'FAIL: a free, door, closed or sold-out tier got a decision (% asked)', v_n;
    end if;
    -- the host makes the door tier a normal tier: now it opens to the public
    update public.ticket_tiers set door_only = false where id = v_t1;
    v_n := public.sweep_tier_open_pushes();
    if v_n <> 1 or (select count(*) from public.tier_open_pushes where event_id = v_d) <> 1 then
      raise exception 'FAIL: a door tier made public was not claimed (% asked)', v_n;
    end if;
    select batch_id into v_batch from public.tier_open_pushes where tier_id = v_t1;
    perform pg_temp.ok('new-tier push: free, door, closed and sold-out tiers do not push; a door tier made public does');

    -- events the public cannot see: nothing, and no row (so nothing is used up)
    for v_out in select unnest(array['private', 'draft', 'cancelled', 'completed', 'past', 'banned']) loop
      insert into public.events (host_id, title, date, start_time, status, is_public, discoverable)
        values (case when v_out = 'banned' then v_carol else dave end, 'NT ' || v_out,
                case when v_out = 'past' then current_date - 2 else v_soon end, '21:00',
                case when v_out in ('draft', 'cancelled', 'completed') then v_out else 'published' end,
                v_out <> 'private', false)
        returning id into v_x;
      -- a launch row an hour old, so only the live rule can stop the push
      insert into public.event_live_pushes (event_id, host_id, outcome, created_at)
        select v_x, host_id, 'send', now() - interval '1 hour' from public.events where id = v_x;
      insert into public.ticket_tiers (event_id, name, price_minor, quantity) values (v_x, 'GA', 2500, 100);
    end loop;
    update public.profiles set banned_at = now() where id = v_carol;
    v_n := public.sweep_tier_open_pushes();
    update public.profiles set banned_at = null where id = v_carol;
    if v_n <> 0 or exists (
      select 1 from public.tier_open_pushes p join public.events e on e.id = p.event_id
       where e.title in ('NT private', 'NT draft', 'NT cancelled', 'NT completed', 'NT past', 'NT banned')
    ) then raise exception 'FAIL: a tier of an event that is not live got a decision (% asked)', v_n; end if;
    delete from public.events where title = 'NT banned';
    perform pg_temp.ok('new-tier push: private, draft, cancelled, completed, past and banned-host events never push a tier');

    -- a batch that is too old, or of an event that stopped being live, is used up and not sent
    update public.tier_open_pushes set created_at = now() - interval '31 minutes' where batch_id = v_batch;
    v_take := public.take_tier_open_push(v_batch);
    if v_take->>'outcome' <> 'expired' then raise exception 'FAIL: an old batch gave %', v_take; end if;
    if public.take_tier_open_push(v_batch)->>'outcome' <> 'already' then raise exception 'FAIL: an expired batch can be taken again'; end if;
    select batch_id into v_batch from public.tier_open_pushes where tier_id = v_t2;  -- event B, not taken
    update public.events set status = 'cancelled' where id = v_b;
    v_take := public.take_tier_open_push(v_batch);
    if v_take->>'outcome' <> 'not_live' then raise exception 'FAIL: a batch of a cancelled event gave %', v_take; end if;
    perform pg_temp.ok('new-tier push: an old batch, or one of an event that is no longer live, is not sent');

    -- deleting a tier or an event removes the rows
    delete from public.ticket_tiers where id = v_t3;
    if exists (select 1 from public.tier_open_pushes where tier_id = v_t3) then
      raise exception 'FAIL: a decision outlived its tier';
    end if;
    delete from public.events where title like 'NT %';
    if exists (select 1 from public.tier_open_pushes p where not exists (select 1 from public.events e where e.id = p.event_id)) then
      raise exception 'FAIL: a decision outlived its event';
    end if;
  end;


  -- ---- tier release rules (20261222120000): waiting tiers, end-on-open, end time, hidden ----
  execute 'reset role';
  declare
    v_ev uuid; v_a uuid; v_b uuid; v_c uuid; v_d uuid; v_e uuid; v_h uuid; v_s uuid; v_n int;
  begin
    if exists (
      select 1 from unnest(array['anon', 'authenticated']) r(role),
                    unnest(array['public.open_ticket_tier(uuid)', 'public.open_due_ticket_tiers()']) f(fn)
       where has_function_privilege(r.role, f.fn, 'EXECUTE')
    ) then raise exception 'FAIL: a client role can run a tier release function'; end if;
    if not exists (select 1 from cron.job where jobname = 'open-due-ticket-tiers' and schedule = '* * * * *') then
      raise exception 'FAIL: the tier release sweep is not scheduled each minute';
    end if;
    perform pg_temp.ok('tier release: functions are service-role only; the sweep runs each minute');

    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (dave, 'TR event', current_date + 30, '21:00', 'published', true) returning id into v_ev;
    -- A and B are on sale; C opens when A sells out and ends B.
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, opened_at)
      values (v_ev, 'TR A', 2000, 2, now()) returning id into v_a;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, opened_at)
      values (v_ev, 'TR B', 2000, 10, now()) returning id into v_b;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, sales_status, opens_after_tier_id, end_tier_ids)
      values (v_ev, 'TR C', 3000, 10, 'waiting', v_a, array[v_b]) returning id into v_c;

    if public.reserve_tier_seats(v_c, 1) then raise exception 'FAIL: a waiting tier was reserved'; end if;
    if public.tier_is_on_sale((select t from public.ticket_tiers t where id = v_c)) then
      raise exception 'FAIL: a waiting tier counts as on sale';
    end if;
    perform pg_temp.ok('tier release: a waiting tier cannot be bought');

    -- selling A out opens C in the same transaction, ends B and closes A
    perform public.reserve_tier_seats(v_a, 2);
    perform public.record_tier_sale(v_a, 2);
    if (select sales_status from public.ticket_tiers where id = v_c) <> 'open'
       or (select opened_at from public.ticket_tiers where id = v_c) is null then
      raise exception 'FAIL: the sell-out did not open the waiting tier';
    end if;
    if (select sales_status from public.ticket_tiers where id = v_b) <> 'closed' then
      raise exception 'FAIL: opening a tier did not end the tiers it ends';
    end if;
    if (select sales_status from public.ticket_tiers where id = v_a) <> 'closed' then
      raise exception 'FAIL: the sold-out tier was not closed (adding tickets would reopen it)';
    end if;
    if not public.reserve_tier_seats(v_c, 1) then raise exception 'FAIL: the opened tier cannot be bought'; end if;
    perform pg_temp.ok('tier release: a sell-out opens the next tier, ends the listed tiers and closes the sold-out one');

    -- the rules run once: reopening B by hand and selling more of nothing changes nothing
    update public.ticket_tiers set sales_status = 'open' where id = v_b;
    if public.open_ticket_tier(v_c) then raise exception 'FAIL: a tier opened twice'; end if;
    if (select sales_status from public.ticket_tiers where id = v_b) <> 'open' then
      raise exception 'FAIL: the end rule ran again';
    end if;
    perform pg_temp.ok('tier release: a tier opens once; its rules do not run again');

    -- fallback time: D waits for B (not sold out) or a time that has passed; the sweep opens it
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, sales_status, opens_after_tier_id, release_at)
      values (v_ev, 'TR D', 3000, 10, 'waiting', v_b, now() - interval '1 minute') returning id into v_d;
    -- E is scheduled (open, release time passed, not yet opened) and ends C when it opens
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, release_at, end_tier_ids)
      values (v_ev, 'TR E', 3000, 10, now() - interval '1 minute', array[v_c]) returning id into v_e;
    v_n := public.open_due_ticket_tiers();
    if (select sales_status from public.ticket_tiers where id = v_d) <> 'open' then
      raise exception 'FAIL: the sweep did not open a waiting tier past its fallback time';
    end if;
    if (select opened_at from public.ticket_tiers where id = v_e) is null
       or (select sales_status from public.ticket_tiers where id = v_c) <> 'closed' then
      raise exception 'FAIL: the sweep did not run the end rule of a scheduled tier';
    end if;
    if public.open_due_ticket_tiers() <> 0 then raise exception 'FAIL: a second sweep opened something again'; end if;
    perform pg_temp.ok('tier release: the sweep opens tiers at their time and runs their rules once');

    -- end time: past it, nothing is reserved and the sweep closes the tier
    update public.ticket_tiers set sales_end_at = now() - interval '1 second' where id = v_d;
    if public.reserve_tier_seats(v_d, 1) then raise exception 'FAIL: reserved a tier past its end time'; end if;
    if public.tier_is_on_sale((select t from public.ticket_tiers t where id = v_d)) then
      raise exception 'FAIL: a tier past its end time counts as on sale';
    end if;
    perform public.open_due_ticket_tiers();
    if (select sales_status from public.ticket_tiers where id = v_d) <> 'closed' then
      raise exception 'FAIL: the sweep did not close a tier past its end time';
    end if;
    perform pg_temp.ok('tier release: a tier stops selling at its end time');

    -- hidden until open: guests and anon do not see it; the host does; visible once open
    update public.ticket_tiers set sales_status = 'closed' where id = v_e;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, sales_status, opens_after_tier_id, hide_until_open)
      values (v_ev, 'TR hidden', 5000, 10, 'waiting', v_e, true) returning id into v_h;
    insert into public.ticket_tiers (event_id, name, price_minor, quantity, release_at, hide_until_open)
      values (v_ev, 'TR hidden scheduled', 5000, 10, now() + interval '1 day', true) returning id into v_s;
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    if exists (select 1 from public.ticket_tiers where id in (v_h, v_s)) then
      raise exception 'FAIL: a guest can see a tier hidden until it opens';
    end if;
    if not exists (select 1 from public.ticket_tiers where id = v_c) then
      raise exception 'FAIL: a guest cannot see an ordinary tier';
    end if;
    perform pg_temp.go_anon();
    if exists (select 1 from public.ticket_tiers where id in (v_h, v_s)) then
      raise exception 'FAIL: anon can see a tier hidden until it opens';
    end if;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    select count(*) into v_n from public.ticket_tiers where id in (v_h, v_s);
    if v_n <> 2 then raise exception 'FAIL: the host cannot see their hidden tiers'; end if;
    execute 'reset role';
    perform public.open_ticket_tier(v_h);
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    if not exists (select 1 from public.ticket_tiers where id = v_h) then
      raise exception 'FAIL: a hidden tier stayed hidden after it opened';
    end if;
    execute 'reset role';
    perform pg_temp.ok('tier release: a tier hidden until it opens is invisible to guests and anon, visible to the host, and shows once open');

    -- the status check takes 'waiting' and nothing new; a tier cannot wait for itself
    begin
      update public.ticket_tiers set sales_status = 'paused' where id = v_c;
      raise exception 'FAIL: an unknown sales status was stored' using errcode = 'assert_failure';
    exception when check_violation then null;
    end;
    begin
      update public.ticket_tiers set opens_after_tier_id = v_c where id = v_c;
      raise exception 'FAIL: a tier waits for itself' using errcode = 'assert_failure';
    exception when check_violation then null;
    end;
    perform pg_temp.ok('tier release: status check and no self-wait');

    delete from public.ticket_tiers where event_id = v_ev;
    delete from public.events where id = v_ev;
  end;

  -- Guest status rules (20261224130000): the host decides who is on the list.
  execute 'reset role';
  declare
    v_paid uuid;
    v_free uuid;
    v_req uuid;
    v_from text;
  begin
    insert into public.events (host_id, title, date, start_time, status, is_public, is_paid)
      values (alice, 'Paid night', current_date + 30, '20:00', 'published', true, true) returning id into v_paid;
    insert into public.events (host_id, title, date, start_time, status, is_public, is_paid)
      values (alice, 'Free night', current_date + 30, '20:00', 'published', true, false) returning id into v_free;

    perform pg_temp.impersonate(dave, 'dave@test.dev');
    begin
      perform public.join_public_event(v_paid);
      raise exception 'FAIL: a guest joined a paid event without a ticket' using errcode = 'assert_failure';
    exception when raise_exception then null;
    end;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source)
      values (v_paid, dave, 'dave@test.dev', 'requested', 'request') returning id into v_req;
    foreach v_from in array array['requested', 'waitlist', 'denied', 'revoked'] loop
      execute 'reset role';
      update public.guestlist_entries set status = v_from where id = v_req;
      perform pg_temp.impersonate(dave, 'dave@test.dev');
      begin
        update public.guestlist_entries set status = 'approved' where id = v_req;
        raise exception 'FAIL: a guest approved their own % entry', v_from using errcode = 'assert_failure';
      exception when check_violation or insufficient_privilege then null;
      end;
    end loop;
    execute 'reset role';
    if (select status from public.guestlist_entries where id = v_req) <> 'revoked' then
      raise exception 'FAIL: a guest changed the status of their entry';
    end if;
    perform pg_temp.ok('a guest cannot approve themselves or join a paid event without a ticket');

    -- The host can, and a free public event stays open to join and rejoin.
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.guestlist_entries set status = 'approved' where id = v_req;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    v_req := public.join_public_event(v_free);
    execute 'reset role';
    update public.guestlist_entries set status = 'denied' where id = v_req;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    update public.guestlist_entries set status = 'approved' where id = v_req;
    execute 'reset role';
    if (select count(*) from public.guestlist_entries where guest_user_id = dave and event_id in (v_paid, v_free) and status = 'approved') <> 2 then
      raise exception 'FAIL: the host could not approve, or a free event could not be joined';
    end if;
    delete from public.events where id in (v_paid, v_free);
    perform pg_temp.ok('the host approves requests; a free public event can be joined');
  end;

  -- Guestlist links (20261225120000).
  execute 'reset role';
  declare
    v_ev uuid;
    v_l uuid;
    v_l2 uuid;
    v_token text;
    v_r jsonb;
    v_t text;
    v_i int;
  begin
    insert into public.events (host_id, title, date, start_time, status, is_public, is_paid, plus_one_allowed)
      values (alice, 'Link night', current_date + 30, '20:00', 'published', true, true, true) returning id into v_ev;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    insert into public.event_guestlist_links (event_id, label, password, max_people)
      values (v_ev, 'Front row', 'Santa', 2) returning id, token into v_l, v_token;
    if v_token !~ '^[A-Za-z0-9_-]{12}$' then raise exception 'FAIL: link token is %', v_token; end if;
    begin
      update public.event_guestlist_links set password = 'abc' where id = v_l;
      raise exception 'FAIL: a password of 3 characters was stored' using errcode = 'assert_failure';
    exception when check_violation then null;
    end;

    -- strangers: no read, no write, no password in the public answer
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if exists (select 1 from public.event_guestlist_links) then
      raise exception 'FAIL: a stranger reads guestlist links';
    end if;
    begin
      insert into public.event_guestlist_links (event_id, label) values (v_ev, 'Mine');
      raise exception 'FAIL: a stranger made a guestlist link' using errcode = 'assert_failure';
    exception when insufficient_privilege then null;
    end;
    update public.event_guestlist_links set password = null where id = v_l;
    perform pg_temp.go_anon();
    v_r := public.get_guestlist_link(v_token);
    if v_r ->> 'state' <> 'open' or (v_r ->> 'needs_password')::boolean is not true
       or v_r::text ilike '%santa%' or public.get_guestlist_link('nope') is not null then
      raise exception 'FAIL: public link answer is %', v_r;
    end if;
    execute 'reset role';
    if has_table_privilege('anon', 'public.event_guestlist_links', 'select')
       or has_table_privilege('anon', 'public.guestlist_link_tries', 'select, insert, delete')
       or has_table_privilege('authenticated', 'public.guestlist_link_tries', 'select, insert, delete')
       or has_column_privilege('authenticated', 'public.guestlist_entries', 'guest_link_id', 'insert, update')
       or has_column_privilege('authenticated', 'public.guestlist_entries', 'guest_instagram', 'insert, update')
       or has_column_privilege('authenticated', 'public.guestlist_entries', 'details_emailed_at', 'select, insert, update')
       or has_column_privilege('anon', 'public.guestlist_entries', 'details_emailed_at', 'select, insert, update') then
      raise exception 'FAIL: a client role has too much on guestlist links';
    end if;
    perform pg_temp.ok('guestlist links: managers only; the public answer says a password is needed, not what it is');

    -- wrong passwords are counted and lock; the right one does not pass while locked
    perform pg_temp.go_anon();
    if public.check_guestlist_password(v_token, ' sANTA ') <> 'ok' then
      raise exception 'FAIL: the password is not compared ignoring case';
    end if;
    for v_i in 1..10 loop
      v_t := public.check_guestlist_password(v_token, 'nope');
      if v_t <> 'wrong_password' then raise exception 'FAIL: wrong password % answered %', v_i, v_t; end if;
    end loop;
    if public.check_guestlist_password(v_token, 'Santa') <> 'locked' then
      raise exception 'FAIL: not locked after 10 wrong passwords';
    end if;
    execute 'reset role';
    delete from public.guestlist_link_tries where link_id = v_l;
    perform pg_temp.ok('guestlist links: 10 wrong passwords lock the caller out');

    -- asking needs an account, and uses the account's own details
    if has_function_privilege('anon', 'public.request_guestlist_spot(text, text, boolean, text)', 'execute') then
      raise exception 'FAIL: a request is possible with no account';
    end if;
    update public.profiles set full_name = 'Dave Guest', instagram = '@dave.g' where id = dave;
    update public.profiles set full_name = 'Bob Guest' where id = bob;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if public.request_guestlist_spot(v_token, 'nope') ->> 'state' <> 'wrong_password' then
      raise exception 'FAIL: a request passed with a wrong password';
    end if;
    v_r := public.request_guestlist_spot(v_token, 'santa', true, 'Fern');
    if v_r ->> 'state' <> 'sent' then raise exception 'FAIL: request answered %', v_r; end if;
    if public.request_guestlist_spot(v_token, 'santa') ->> 'state' <> 'already' then
      raise exception 'FAIL: a second request was taken';
    end if;
    if public.get_guestlist_link(v_token) ->> 'my_status' <> 'requested' then
      raise exception 'FAIL: the guest does not see that they asked';
    end if;
    if exists (select 1 from public.guestlist_entries_view where event_id = v_ev and guest_link_label is not null) then
      raise exception 'FAIL: the guest sees the name of the link';
    end if;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    select count(*) into v_count from public.guestlist_entries_view
      where event_id = v_ev and status = 'requested' and guest_link_id = v_l and guest_user_id = dave
        and guest_name = 'Dave Guest' and guest_email = 'dave@test.dev' and guest_instagram = 'dave.g'
        and guest_link_label = 'Front row' and plus_one and plus_one_name = 'Fern';
    if v_count <> 1 or (select count(*) from public.guestlist_entries_view where event_id = v_ev) <> 1 then
      raise exception 'FAIL: the host does not see exactly the one request';
    end if;
    perform pg_temp.ok('guestlist links: a guest asks once, with their account, and the host sees who it is');

    -- once approved it is a ticket like a bought one: in Invites, on Discover, with a pass
    update public.guestlist_entries set status = 'approved' where event_id = v_ev and guest_user_id = dave;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if not exists (select 1 from jsonb_array_elements(public.get_guest_dashboard() -> 'inviteEvents') x
                    where x ->> 'id' = v_ev::text and x ->> 'guestStatus' = 'approved') then
      raise exception 'FAIL: an approved guest has no ticket in Invites';
    end if;
    if not exists (select 1 from jsonb_array_elements(public.get_discover_feed() -> 'events') x
                    where x -> 'event' ->> 'id' = v_ev::text and x ->> 'holdsTicket' = 'true') then
      raise exception 'FAIL: Discover does not show the ticket';
    end if;
    select id into v_l2 from public.guestlist_entries_view where event_id = v_ev;
    if coalesce(public.my_qr_payload(v_l2), '') = '' then
      raise exception 'FAIL: an approved guest has no pass';
    end if;
    perform pg_temp.ok('guestlist links: an approved guest has a normal ticket in their account');

    -- details added after asking reach the host's list (20261227120000); what
    -- is already there stays, and so does a row that came another way
    execute 'reset role';
    update public.guestlist_entries set guest_phone = null, guest_instagram = null where id = v_l2;
    update public.profiles set phone = null, instagram = null where id = dave;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source)
      values (v_ev, dave, 'dave.other@test.dev', 'invited', 'manual');
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    update public.profiles set phone = '+447700900456' where id = dave;
    update public.profiles set instagram = '@dave.new' where id = dave;
    update public.profiles set phone = '+447700900789', instagram = 'dave.later' where id = dave;
    execute 'reset role';
    if not exists (select 1 from public.guestlist_entries where id = v_l2 and status = 'approved'
                    and guest_phone = '+447700900456' and guest_instagram = 'dave.new') then
      raise exception 'FAIL: details added later did not fill the request once';
    end if;
    if exists (select 1 from public.guestlist_entries where event_id = v_ev and source = 'manual'
                and (guest_phone is not null or guest_instagram is not null)) then
      raise exception 'FAIL: details went to a row that is not from a guestlist link';
    end if;
    delete from public.guestlist_entries where event_id = v_ev and source = 'manual';
    perform pg_temp.ok('guestlist links: a phone and Instagram added later reach the host, once');

    -- the limit, removed guests, off and closing time
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.event_guestlist_links set max_people = 1 where id = v_l;
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    if public.request_guestlist_spot(v_token, 'santa') ->> 'state' <> 'full' then
      raise exception 'FAIL: the limit was passed';
    end if;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.guestlist_entries set status = 'denied' where event_id = v_ev and guest_user_id = dave;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    if public.request_guestlist_spot(v_token, 'santa') ->> 'state' <> 'declined' then
      raise exception 'FAIL: a removed guest could ask again';
    end if;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.event_guestlist_links set turned_off_at = now() where id = v_l;
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    if public.request_guestlist_spot(v_token, 'santa') ->> 'state' <> 'off' then
      raise exception 'FAIL: a link that is off took a request';
    end if;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.event_guestlist_links set turned_off_at = null, closes_at = now() - interval '1 minute' where id = v_l;
    perform pg_temp.impersonate(bob, 'bob@test.dev');
    if public.request_guestlist_spot(v_token, 'santa') ->> 'state' <> 'closed' then
      raise exception 'FAIL: a closed link took a request';
    end if;
    execute 'reset role';
    delete from public.events where id = v_ev;
    perform pg_temp.ok('guestlist links: limit, removed guests, off and closing time');
  end;


  -- "You're on the list" push (20261226120000).
  execute 'reset role';
  declare
    v_ev uuid; v_old uuid;
    v_dave uuid; v_bob uuid; v_inv uuid; v_late uuid;
    v_batch uuid; v_batch2 uuid;
    v_take jsonb;
  begin
    if has_table_privilege('anon', 'public.guestlist_approval_pushes', 'select, insert, update, delete')
       or has_table_privilege('authenticated', 'public.guestlist_approval_pushes', 'select, insert, update, delete')
       or has_function_privilege('anon', 'public.take_guest_approval_push(uuid, interval)', 'execute')
       or has_function_privilege('authenticated', 'public.take_guest_approval_push(uuid, interval)', 'execute')
       or not has_function_privilege('service_role', 'public.take_guest_approval_push(uuid, interval)', 'execute') then
      raise exception 'FAIL: privileges on the approval push are wrong';
    end if;
    delete from public.user_blocks where alice in (blocker_id, blocked_id);
    update public.profiles set banned_at = null where id in (bob, dave);

    insert into public.events (host_id, title, date, start_time, status, is_public, requests_open)
      values (alice, 'Approve night', current_date + 30, '20:00', 'published', true, true) returning id into v_ev;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source)
      values (v_ev, dave, 'dave@test.dev', 'requested', 'request') returning id into v_dave;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source)
      values (v_ev, bob, 'bob@test.dev', 'waitlist', 'request') returning id into v_bob;
    insert into public.guestlist_entries (event_id, guest_email, status, source)
      values (v_ev, 'invited@test.dev', 'invited', 'manual') returning id into v_inv;

    -- the host approves all in one statement: one batch; an invite is not a request
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.guestlist_entries set status = 'approved' where event_id = v_ev;
    execute 'reset role';
    select count(*) into v_count from public.guestlist_approval_pushes where event_id = v_ev;
    if v_count <> 2 then raise exception 'FAIL: % entries claimed, expected 2', v_count; end if;
    if (select count(distinct batch_id) from public.guestlist_approval_pushes where event_id = v_ev) <> 1 then
      raise exception 'FAIL: approve all made more than one batch';
    end if;
    if exists (select 1 from public.guestlist_approval_pushes where entry_id = v_inv) then
      raise exception 'FAIL: an invited guest got an approval push';
    end if;
    perform pg_temp.ok('approval push: approve all is one batch of the guests who asked');

    -- someone removed before the send is left out; a batch is given out once
    select batch_id into v_batch from public.guestlist_approval_pushes where entry_id = v_dave;
    update public.guestlist_entries set status = 'denied' where id = v_bob;
    v_take := public.take_guest_approval_push(v_batch);
    if v_take ->> 'outcome' <> 'send' or v_take -> 'user_ids' <> to_jsonb(array[dave]) then
      raise exception 'FAIL: take answered %', v_take;
    end if;
    if public.take_guest_approval_push(v_batch) ->> 'outcome' <> 'already'
       or public.take_guest_approval_push(gen_random_uuid()) ->> 'outcome' <> 'not_found' then
      raise exception 'FAIL: a batch was given out twice, or an unknown one was found';
    end if;
    -- approved again: the same entry never pushes a second time
    update public.guestlist_entries set status = 'approved' where id = v_bob;
    if (select batch_id from public.guestlist_approval_pushes where entry_id = v_bob) <> v_batch then
      raise exception 'FAIL: an entry was claimed again';
    end if;
    perform pg_temp.ok('approval push: one per guest, only to those still approved, and once');

    -- a guest who joins a free event themselves is not told what they just did
    update public.guestlist_entries set status = 'requested' where id = v_dave;
    delete from public.guestlist_approval_pushes where entry_id = v_dave;
    perform pg_temp.impersonate(dave, 'dave@test.dev');
    perform public.join_public_event(v_ev);
    execute 'reset role';
    if (select status from public.guestlist_entries where id = v_dave) <> 'approved'
       or exists (select 1 from public.guestlist_approval_pushes where entry_id = v_dave) then
      raise exception 'FAIL: a guest who joined got an approval push';
    end if;

    -- old batches and nights that are over send nothing
    insert into public.events (host_id, title, date, start_time, status, is_public)
      values (alice, 'Last week', current_date - 7, '20:00', 'published', true) returning id into v_old;
    insert into public.guestlist_entries (event_id, guest_user_id, guest_email, status, source)
      values (v_old, dave, 'dave@test.dev', 'requested', 'request') returning id into v_late;
    perform pg_temp.impersonate(alice, 'alice@test.dev');
    update public.guestlist_entries set status = 'approved' where id = v_late;
    execute 'reset role';
    select batch_id into v_batch2 from public.guestlist_approval_pushes where entry_id = v_late;
    if public.take_guest_approval_push(v_batch2) ->> 'outcome' is distinct from 'over' then
      raise exception 'FAIL: a night that is over still pushed';
    end if;
    update public.guestlist_approval_pushes set taken_at = null, created_at = now() - interval '1 hour' where entry_id = v_late;
    if public.take_guest_approval_push(v_batch2) ->> 'outcome' is distinct from 'expired' then
      raise exception 'FAIL: an old batch still pushed';
    end if;
    delete from public.events where id in (v_ev, v_old);
    perform pg_temp.ok('approval push: not for joining yourself, a night that is over, or an old batch');
  end;

  execute 'reset role';
end $test$;

-- ---------------------------------------------------------------------------
-- Admin > Live (20261230120000): admin_live_event is service-role only, and
-- its door counts, names and sales are right.
-- ---------------------------------------------------------------------------
do $test$
declare
  alice uuid := '11111111-1111-1111-1111-111111111111';
  v_ev uuid;
  v_tier uuid;
  v_order uuid;
  r jsonb;
begin
  if exists (
    select 1 from unnest(array['anon', 'authenticated']) x(role)
     where has_function_privilege(x.role, 'public.admin_live_event(uuid)', 'EXECUTE')
  ) then raise exception 'FAIL: a client role can run admin_live_event'; end if;
  if not has_function_privilege('service_role', 'public.admin_live_event(uuid)', 'EXECUTE') then
    raise exception 'FAIL: service_role cannot run admin_live_event';
  end if;
  perform pg_temp.ok('admin live: admin_live_event is service-role only');

  if public.admin_live_event(gen_random_uuid()) is not null then
    raise exception 'FAIL: admin_live_event answered for an unknown event';
  end if;

  insert into public.events (host_id, title, date, start_time, end_time, status, is_public)
    values (alice, 'Live panel night', current_date, '23:00', '03:00', 'published', true) returning id into v_ev;
  insert into public.ticket_tiers (event_id, name, price_minor, quantity)
    values (v_ev, 'Early', 2000, 100) returning id into v_tier;
  insert into public.ticket_orders (event_id, tier_id, guest_email, guest_name, quantity, unit_price_minor, paid_minor, status)
    values (v_ev, v_tier, 'buyer1@test.dev', 'Buyer One', 1, 2000, 2000, 'paid') returning id into v_order;
  insert into public.ticket_orders (event_id, tier_id, guest_email, guest_name, quantity, unit_price_minor, paid_minor, status)
    values (v_ev, v_tier, 'buyer2@test.dev', 'Buyer Two', 1, 2000, 2000, 'cancelled');
  insert into public.guestlist_entries (event_id, guest_email, guest_name, status, source, checked_in_at, checked_in_by)
    values (v_ev, 'in1@test.dev', 'In One', 'checked_in', 'manual', now() - interval '2 minutes', alice),
           (v_ev, 'in2@test.dev', 'In Two', 'checked_in', 'manual', now() - interval '40 minutes', alice),
           (v_ev, 'wait@test.dev', 'Still Coming', 'approved', 'manual', null, null),
           (v_ev, 'ask@test.dev', 'Asking', 'requested', 'request', null, null),
           (v_ev, 'no@test.dev', 'Denied', 'denied', 'request', null, null);

  r := public.admin_live_event(v_ev);
  if (r #>> '{door,on_list}')::int <> 3 or (r #>> '{door,checked_in}')::int <> 2
     or (r #>> '{door,checkins_5m}')::int <> 1 or (r #>> '{door,checkins_15m}')::int <> 1
     or (r #>> '{door,requested}')::int <> 1 then
    raise exception 'FAIL: admin_live_event door counts are wrong: %', r -> 'door';
  end if;
  if jsonb_array_length(r -> 'names') <> 2 or r #>> '{names,0,name}' <> 'In One' then
    raise exception 'FAIL: admin_live_event names are wrong: %', r -> 'names';
  end if;
  if jsonb_array_length(r -> 'scanners') <> 1 or (r #>> '{scanners,0,total}')::int <> 2
     or (r #>> '{scanners,0,last_15m}')::int <> 1 then
    raise exception 'FAIL: admin_live_event scanners are wrong: %', r -> 'scanners';
  end if;
  if jsonb_array_length(r -> 'timeline') <> 36
     or (select sum((x ->> 'n')::int) from jsonb_array_elements(r -> 'timeline') x) <> 2 then
    raise exception 'FAIL: admin_live_event timeline is wrong: %', r -> 'timeline';
  end if;
  if (r #>> '{sales,tickets}')::int <> 1 or (r #>> '{sales,gross_minor}')::int <> 2000
     or r #>> '{last_buyer,name}' <> 'Buyer One' or r #>> '{last_buyer,tier}' <> 'Early' then
    raise exception 'FAIL: admin_live_event sales are wrong: % %', r -> 'sales', r -> 'last_buyer';
  end if;
  -- 23:00 to 03:00 ends at 03:00 the next morning on the event's clock
  -- (compared on the clock, so a clock-change night still passes)
  if ((r #>> '{event,ends_at}')::timestamptz at time zone 'Europe/London')
       <> (current_date + 1) + time '03:00'
     or ((r #>> '{event,starts_at}')::timestamptz at time zone 'Europe/London')
       <> current_date + time '23:00' then
    raise exception 'FAIL: admin_live_event end of night is wrong: %', r -> 'event';
  end if;
  if (r #>> '{health,max_connections}')::int < 1 or (r #>> '{health,connections}')::int < 1 then
    raise exception 'FAIL: admin_live_event health is wrong: %', r -> 'health';
  end if;
  perform pg_temp.ok('admin live: door counts, names, scanners, timeline, sales and night end are right');

  delete from public.guestlist_entries where event_id = v_ev;
  delete from public.ticket_orders where event_id = v_ev;
  delete from public.ticket_tiers where id = v_tier;
  delete from public.events where id = v_ev;
end $test$;

-- ---------------------------------------------------------------------------
-- Payments reliability (20261231120000): fulfil_ticket_order turns a paid
-- order into tickets and counters in one go, exactly once, honours a payment
-- that arrives after the order was cancelled, and the promoter payout
-- functions reserve, settle and give back commission exactly once. All
-- service-role only.
-- ---------------------------------------------------------------------------
do $test$
declare
  alice uuid := '11111111-1111-1111-1111-111111111111';
  bob   uuid := '22222222-2222-2222-2222-222222222222';
  v_ev uuid;
  v_tier uuid;
  v_full uuid;
  v_promo uuid;
  v_prom uuid;
  v_order uuid;
  v_late uuid;
  v_over uuid;
  v_ref uuid;
  v_hold uuid;
  r jsonb;
  t record;
  v_n int;
  v_payout uuid;
  v_payout2 uuid;
  v_ok boolean;
begin
  execute 'reset role';
  insert into public.events (host_id, title, date, start_time, status)
    values (alice, 'Payments test', current_date + 30, '22:00', 'published') returning id into v_ev;
  insert into public.ticket_tiers (event_id, name, price_minor, quantity)
    values (v_ev, 'General', 1500, 10) returning id into v_tier;
  insert into public.ticket_tiers (event_id, name, price_minor, quantity)
    values (v_ev, 'Tiny', 1500, 1) returning id into v_full;
  insert into public.promo_codes (event_id, code, discount_percent, max_uses)
    values (v_ev, 'PAYTEST', 10, 5) returning id into v_promo;
  insert into public.promoters (event_id, name, email, commission_percent)
    values (v_ev, 'Pay Promoter', 'paypromoter@test.dev', 10) returning id into v_prom;

  -- A pending order of 2 that holds its seats, with a promo code and a promoter.
  perform public.reserve_tier_seats(v_tier, 2);
  insert into public.ticket_orders (event_id, tier_id, guest_user_id, guest_email, guest_name, quantity,
      unit_price_minor, paid_minor, discount_minor, commission_minor, promoter_discount_minor,
      promo_code_id, promoter_id, status)
    values (v_ev, v_tier, bob, 'bob@test.dev', 'Bob Guest', 2, 1500, 2700, 300, 270, 0,
      v_promo, v_prom, 'pending') returning id into v_order;
  -- Another buyer's hold on the same tier, which must survive everything below.
  perform public.reserve_tier_seats(v_tier, 3);

  r := public.fulfil_ticket_order(v_order, 'pi_test_1');
  select count(*) into v_n from public.guestlist_entries where order_id = v_order and status = 'approved';
  select sold, reserved into t from public.ticket_tiers where id = v_tier;
  if r ->> 'state' <> 'fulfilled' or (r ->> 'new')::boolean is not true or v_n <> 2
     or jsonb_array_length(r -> 'entry_ids') <> 2 or t.sold <> 2 or t.reserved <> 3 then
    raise exception 'FAIL: fulfil_ticket_order: % entries %, tier sold % reserved %', r, v_n, t.sold, t.reserved;
  end if;
  if (select status from public.ticket_orders where id = v_order) <> 'paid'
     or (select stripe_payment_intent_id from public.ticket_orders where id = v_order) <> 'pi_test_1'
     or (select guestlist_entry_id from public.ticket_orders where id = v_order) <> ((r -> 'entry_ids') ->> 0)::uuid
     or (select guest_name from public.guestlist_entries where id = ((r -> 'entry_ids') ->> 1)::uuid) <> 'Bob Guest (2 of 2)'
     or (select used_count from public.promo_codes where id = v_promo) <> 1
     or (select tickets_sold from public.promoters where id = v_prom) <> 2
     or (select commission_owed_minor from public.promoters where id = v_prom) <> 270 then
    raise exception 'FAIL: fulfil_ticket_order order, names or counters are wrong';
  end if;

  -- The same payment again: nothing more.
  r := public.fulfil_ticket_order(v_order, 'pi_test_1');
  select count(*) into v_n from public.guestlist_entries where order_id = v_order;
  if r ->> 'state' <> 'already' or (r ->> 'new')::boolean or v_n <> 2
     or (select sold from public.ticket_tiers where id = v_tier) <> 2
     or (select used_count from public.promo_codes where id = v_promo) <> 1
     or (select tickets_sold from public.promoters where id = v_prom) <> 2 then
    raise exception 'FAIL: a second delivery changed something: % (% entries)', r, v_n;
  end if;
  perform pg_temp.ok('fulfil_ticket_order issues tickets and counts the sale once, keeping other holds');

  -- Paid after the order was cancelled: the tickets are issued, the seats are
  -- taken again, other holds are untouched.
  perform public.reserve_tier_seats(v_tier, 1);
  insert into public.ticket_orders (event_id, tier_id, guest_user_id, guest_email, guest_name, quantity,
      unit_price_minor, paid_minor, status)
    values (v_ev, v_tier, bob, 'bob@test.dev', 'Bob Guest', 1, 1500, 1500, 'pending') returning id into v_late;
  perform public.cancel_pending_ticket_order(v_late);
  r := public.fulfil_ticket_order(v_late, 'pi_test_2');
  select sold, reserved into t from public.ticket_tiers where id = v_tier;
  if r ->> 'state' <> 'late' or (r ->> 'new')::boolean is not true or (r ->> 'oversold')::int <> 0
     or (select count(*) from public.guestlist_entries where order_id = v_late) <> 1
     or t.sold <> 3 or t.reserved <> 3 then
    raise exception 'FAIL: late payment: % (sold % reserved %)', r, t.sold, t.reserved;
  end if;

  -- Paid late into a tier that filled up: tickets anyway, reported as oversold,
  -- capacity rule intact.
  insert into public.ticket_orders (event_id, tier_id, guest_user_id, guest_email, guest_name, quantity,
      unit_price_minor, paid_minor, status)
    values (v_ev, v_full, bob, 'bob@test.dev', 'Bob Guest', 1, 1500, 1500, 'cancelled') returning id into v_over;
  perform public.reserve_tier_seats(v_full, 1);
  r := public.fulfil_ticket_order(v_over, 'pi_test_3');
  select sold, reserved, quantity into t from public.ticket_tiers where id = v_full;
  if r ->> 'state' <> 'late' or (r ->> 'oversold')::int <> 1
     or (select oversold_qty from public.ticket_orders where id = v_over) <> 1
     or (select oversold_qty from public.ticket_orders where id = v_late) <> 0
     or (select count(*) from public.guestlist_entries where order_id = v_over) <> 1
     or t.sold <> 0 or t.reserved <> 1 then
    raise exception 'FAIL: late payment into a full tier: % (sold % reserved %)', r, t.sold, t.reserved;
  end if;
  perform pg_temp.ok('fulfil_ticket_order honours a payment after cancellation, and reports a full tier');

  -- The sweep gives a hold five minutes past its deadline, and leaves a hold
  -- with a later deadline (a delayed payment method) alone.
  declare
    v_a uuid; v_b uuid; v_c uuid;
  begin
    perform public.reserve_tier_seats(v_tier, 3);
    insert into public.ticket_orders (event_id, tier_id, guest_email, guest_name, quantity, unit_price_minor, paid_minor, status, expires_at)
      values (v_ev, v_tier, 'a@test.dev', 'A', 1, 1500, 1500, 'pending', now() - interval '3 minutes') returning id into v_a;
    insert into public.ticket_orders (event_id, tier_id, guest_email, guest_name, quantity, unit_price_minor, paid_minor, status, expires_at)
      values (v_ev, v_tier, 'b@test.dev', 'B', 1, 1500, 1500, 'pending', now() - interval '6 minutes') returning id into v_b;
    insert into public.ticket_orders (event_id, tier_id, guest_email, guest_name, quantity, unit_price_minor, paid_minor, status, expires_at)
      values (v_ev, v_tier, 'c@test.dev', 'C', 1, 1500, 1500, 'pending', now() + interval '14 days') returning id into v_c;
    perform public.expire_stale_ticket_orders();
    if (select status from public.ticket_orders where id = v_a) <> 'pending'
       or (select status from public.ticket_orders where id = v_b) <> 'cancelled'
       or (select status from public.ticket_orders where id = v_c) <> 'pending' then
      raise exception 'FAIL: the sweep grace is wrong';
    end if;
  end;
  perform pg_temp.ok('unpaid holds are swept five minutes after their deadline, not before');

  -- A refunded order and an unknown order issue nothing.
  insert into public.ticket_orders (event_id, tier_id, guest_email, guest_name, quantity,
      unit_price_minor, paid_minor, status)
    values (v_ev, v_tier, 'x@test.dev', 'X', 1, 1500, 1500, 'refunded') returning id into v_ref;
  r := public.fulfil_ticket_order(v_ref, 'pi_test_4');
  if r ->> 'state' <> 'refunded' or (r ->> 'new')::boolean
     or exists (select 1 from public.guestlist_entries where order_id = v_ref) then
    raise exception 'FAIL: refunded order: %', r;
  end if;
  r := public.fulfil_ticket_order(gen_random_uuid(), 'pi_test_5');
  if r ->> 'state' <> 'missing' then
    raise exception 'FAIL: unknown order: %', r;
  end if;

  -- Clients cannot call any of the new functions.
  perform pg_temp.impersonate(bob, 'bob@test.dev');
  begin
    perform public.fulfil_ticket_order(v_ref, 'x');
    raise exception 'FAIL: a client called fulfil_ticket_order';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.reserve_promoter_payout(bob, 'gbp', '[]'::jsonb);
    raise exception 'FAIL: a client called reserve_promoter_payout';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.release_promoter_payout(gen_random_uuid());
    raise exception 'FAIL: a client called release_promoter_payout';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.complete_promoter_payout(gen_random_uuid(), 'tr_x');
    raise exception 'FAIL: a client called complete_promoter_payout';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';
  perform pg_temp.ok('fulfil_ticket_order: refunded and unknown orders issue nothing; all new functions are service-role only');

  -- Promoter payouts: 270 owed. Reserve 200, then 100 more is refused whole.
  v_payout := public.reserve_promoter_payout(bob, 'GBP', jsonb_build_array(jsonb_build_object('id', v_prom, 'share', 200)));
  if (select commission_paid_minor from public.promoters where id = v_prom) <> 200
     or (select status || ':' || amount_minor || ':' || currency from public.payouts where id = v_payout) <> 'pending:200:gbp' then
    raise exception 'FAIL: reserve_promoter_payout did not reserve 200';
  end if;
  begin
    perform public.reserve_promoter_payout(bob, 'gbp', jsonb_build_array(jsonb_build_object('id', v_prom, 'share', 100)));
    raise exception 'FAIL: reserved more than was owed';
  exception when raise_exception then
    if sqlerrm like 'FAIL:%' then raise; end if;
  end;
  if (select commission_paid_minor from public.promoters where id = v_prom) <> 200
     or (select count(*) from public.payouts where user_id = bob and role = 'promoter') <> 1 then
    raise exception 'FAIL: a refused reservation left something behind';
  end if;

  -- Released: failed, and the 200 is owed again. Only once.
  -- (one call per statement: the order of an OR is not fixed)
  v_ok := public.release_promoter_payout(v_payout);
  if not v_ok
     or (select commission_paid_minor from public.promoters where id = v_prom) <> 0
     or (select status from public.payouts where id = v_payout) <> 'failed' then
    raise exception 'FAIL: release_promoter_payout';
  end if;
  v_ok := public.release_promoter_payout(v_payout);
  if v_ok or (select commission_paid_minor from public.promoters where id = v_prom) <> 0 then
    raise exception 'FAIL: a second release gave the commission back twice';
  end if;

  -- Completed: paid with its transfer, only once, and it cannot be released after.
  v_payout2 := public.reserve_promoter_payout(bob, 'gbp', jsonb_build_array(jsonb_build_object('id', v_prom, 'share', 270)));
  if not public.complete_promoter_payout(v_payout2, 'tr_test_1') then
    raise exception 'FAIL: complete_promoter_payout did not complete';
  end if;
  v_ok := public.complete_promoter_payout(v_payout2, 'tr_test_2');
  if v_ok then raise exception 'FAIL: a payout completed twice'; end if;
  v_ok := public.release_promoter_payout(v_payout2);
  if v_ok then raise exception 'FAIL: a paid payout was released'; end if;
  if (select status || ':' || stripe_transfer_id from public.payouts where id = v_payout2) <> 'paid:tr_test_1'
     or (select commission_paid_minor from public.promoters where id = v_prom) <> 270 then
    raise exception 'FAIL: complete_promoter_payout left the wrong state';
  end if;
  perform pg_temp.ok('promoter payouts: reserve refuses more than owed, release and complete happen once');

  delete from public.payouts where user_id = bob and role = 'promoter';
  delete from public.guestlist_entries where event_id = v_ev;
  delete from public.ticket_orders where event_id = v_ev;
  delete from public.promoters where id = v_prom;
  delete from public.promo_codes where id = v_promo;
  delete from public.ticket_tiers where event_id = v_ev;
  delete from public.events where id = v_ev;
end $test$;
