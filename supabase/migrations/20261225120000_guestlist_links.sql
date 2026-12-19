-- ===========================================================================
-- Guestlist links: a link a host sends out so people can ASK for a place on
-- the guestlist, also of a paid event. Nobody gets in through a link: it only
-- creates a `requested` entry, and the host accepts or removes it.
--
--   /g/<token>   the page (src/pages/GuestlistRequest.jsx)
--
-- The guest needs no account: they give a name and an email address (and an
-- Instagram, so the host knows who is asking), and the pass waits for whoever
-- proves that address. Someone signed in asks with their own account.
--
-- A host can make several links, each with a name ("Sam's list"). A link can
-- have a password, stop after a number of people, close at a time, and be
-- turned off and on.
--
--  - event_guestlist_links: managers of the event read and write it directly
--    (RLS). Nobody else reads it, so the password is never sent to a guest.
--  - get_guestlist_link: what the page shows first. Says whether a password is
--    needed, never what it is.
--  - check_guestlist_password: the first step of the page.
--  - request_guestlist_spot: asks for the place, and checks everything again.
--    SQL and not an edge function because the password check, the limit and the
--    insert must be one step: the link row is locked, so two requests cannot
--    both take the last place and passwords cannot be tried in parallel.
-- All three work signed out, so wrong passwords and requests are limited here.
-- ===========================================================================
set lock_timeout = '5s';

create table if not exists public.event_guestlist_links (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  label text not null check (char_length(btrim(label)) between 1 and 60),
  -- 9 random bytes, base64url: 12 characters.
  token text not null unique
    default translate(encode(extensions.gen_random_bytes(9), 'base64'), '+/', '-_'),
  -- A word or digits, compared ignoring case. null = no password.
  password text check (password = btrim(password) and char_length(password) between 4 and 30),
  max_people integer check (max_people between 1 and 10000), -- null = no limit
  closes_at timestamptz,                                   -- null = no end time
  turned_off_at timestamptz,
  created_by uuid default auth.uid() references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists event_guestlist_links_event_idx on public.event_guestlist_links (event_id);

alter table public.event_guestlist_links enable row level security;
revoke all on public.event_guestlist_links from public, anon, authenticated;
grant select on public.event_guestlist_links to authenticated;
grant insert (event_id, label, password, max_people, closes_at) on public.event_guestlist_links to authenticated;
grant update (label, password, max_people, closes_at, turned_off_at) on public.event_guestlist_links to authenticated;
grant all on public.event_guestlist_links to service_role;

drop policy if exists guestlist_links_select on public.event_guestlist_links;
create policy guestlist_links_select on public.event_guestlist_links
  for select to authenticated using (public.is_event_manager(event_id));
drop policy if exists guestlist_links_insert on public.event_guestlist_links;
create policy guestlist_links_insert on public.event_guestlist_links
  for insert to authenticated with check (public.is_event_manager(event_id));
drop policy if exists guestlist_links_update on public.event_guestlist_links;
create policy guestlist_links_update on public.event_guestlist_links
  for update to authenticated
  using (public.is_event_manager(event_id)) with check (public.is_event_manager(event_id));

-- Wrong passwords ('wrong') and signed-out requests ('sent'), for the limits
-- below. `who` is the account, or a hash of the address. No client access.
create table if not exists public.guestlist_link_tries (
  link_id uuid not null references public.event_guestlist_links(id) on delete cascade,
  who text not null,
  kind text not null check (kind in ('wrong', 'sent')),
  tried_at timestamptz not null default now()
);
create index if not exists guestlist_link_tries_idx on public.guestlist_link_tries (link_id, kind, tried_at);
alter table public.guestlist_link_tries enable row level security;
revoke all on public.guestlist_link_tries from public, anon, authenticated;
grant all on public.guestlist_link_tries to service_role;

-- Which link a request came through, and the Instagram a guest gave with it.
-- Not in any client column grant.
alter table public.guestlist_entries
  add column if not exists guest_link_id uuid references public.event_guestlist_links(id) on delete set null,
  add column if not exists guest_instagram text;
create index if not exists guestlist_entries_guest_link_idx
  on public.guestlist_entries (guest_link_id) where guest_link_id is not null;

create or replace view public.guestlist_entries_view
with (security_barrier) as
  select g.id, g.event_id, g.guest_user_id, g.guest_email, g.guest_name,
         g.guest_phone, g.status, g.source, g.plus_one, g.plus_one_name,
         g.can_chat, g.checked_in_at, g.checked_in_by, g.checked_out_at,
         case when g.event_id in (select public.my_staff_event_ids())
              then g.notes end as notes,
         g.created_by, g.created_at, g.updated_at,
         g.order_id,
         t.name as tier_name,
         t.description as tier_description,
         case when g.event_id in (select public.my_staff_event_ids())
              then g.invite_emailed_at end as invite_emailed_at,
         case when g.event_id in (select public.my_staff_event_ids())
              then g.guest_link_id end as guest_link_id,
         case when g.event_id in (select public.my_staff_event_ids())
              then l.label end as guest_link_label,
         case when g.event_id in (select public.my_staff_event_ids())
              then g.guest_instagram end as guest_instagram
  from public.guestlist_entries g
  left join public.ticket_orders o on o.id = g.order_id
  left join public.ticket_tiers t on t.id = o.tier_id
  left join public.event_guestlist_links l on l.id = g.guest_link_id
  where g.guest_user_id = auth.uid()
     or g.guest_email = public.current_email()
     or g.event_id in (select public.my_staff_event_ids());

-- ---------------------------------------------------------------------------
-- Does the link take requests now? open | off | closed | full | over. A place
-- is used by everyone who asked and was not removed. The day after the event
-- still counts as open: a night runs past midnight.
-- ---------------------------------------------------------------------------
create or replace function public.guestlist_link_state(
  l public.event_guestlist_links, e public.events) returns text
language sql stable security definer set search_path = public as $$
  select case
    when e.status is distinct from 'published' then 'off'
    when e.date < (now() at time zone e.timezone)::date - 1 then 'over'
    when l.turned_off_at is not null then 'off'
    when l.closes_at is not null and l.closes_at <= now() then 'closed'
    when l.max_people is not null and l.max_people <= (
      select count(*) from guestlist_entries g
       where g.guest_link_id = l.id and g.status not in ('denied', 'revoked')) then 'full'
    else 'open' end;
$$;
revoke execute on function public.guestlist_link_state(public.event_guestlist_links, public.events)
  from public, anon, authenticated;

-- The caller's own place at an event: the best of their entries. A refunded
-- ticket (revoked, with an order) does not stop them asking.
create or replace function public.my_guestlist_status(p_event_id uuid) returns text
language sql stable security definer set search_path = public as $$
  select g.status from guestlist_entries g
   where auth.uid() is not null and g.event_id = p_event_id
     and (g.guest_user_id = auth.uid() or g.guest_email = public.current_email())
     and not (g.status = 'revoked' and g.order_id is not null)
   order by array_position(array['checked_in', 'approved', 'invited', 'requested', 'waitlist', 'denied', 'revoked'], g.status)
   limit 1;
$$;
revoke execute on function public.my_guestlist_status(uuid) from public, anon, authenticated;

create or replace function public.get_guestlist_link(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  l event_guestlist_links%rowtype;
  e events%rowtype;
begin
  select * into l from event_guestlist_links where token = p_token;
  if not found then return null; end if;
  select * into e from events where id = l.event_id;
  if e.status = 'draft' or (auth.uid() is not null and public.is_blocked_pair(auth.uid(), e.host_id)) then
    return null;
  end if;
  return jsonb_build_object(
    'state', public.guestlist_link_state(l, e),
    'needs_password', l.password is not null,
    'my_status', public.my_guestlist_status(e.id),
    'event', jsonb_build_object(
      'id', e.id,
      'title', e.title,
      'cover_image', e.cover_image_url,
      'date', e.date::text,
      'start_time', to_char(e.start_time, 'HH24:MI'),
      'end_time', to_char(e.end_time, 'HH24:MI'),
      'timezone', e.timezone,
      'venue_name', case when public.can_see_event_location(e.id) then e.venue_name end,
      'is_paid', e.is_paid,
      'plus_one_allowed', e.plus_one_allowed,
      'host_name', public.event_people_json(e) ->> 'host_name'));
end $$;
revoke execute on function public.get_guestlist_link(text) from public;
grant execute on function public.get_guestlist_link(text) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Who is asking, for the limits: the account, or the address as the platform
-- reports it. A caller can fake the address; the limit per link still holds.
-- ---------------------------------------------------------------------------
create or replace function public.guestlist_link_caller() returns text
language sql stable set search_path = public as $$
  select coalesce('u:' || auth.uid()::text, 'a:' || md5(coalesce(
    h ->> 'cf-connecting-ip', btrim(split_part(h ->> 'x-forwarded-for', ',', 1)), '')))
  from (select nullif(current_setting('request.headers', true), '')::json as h) x;
$$;
revoke execute on function public.guestlist_link_caller() from public, anon, authenticated;

-- 'ok', 'wrong_password' or 'locked'. The caller holds the lock on the link
-- row. Locked: 10 wrong ones by one caller in 15 minutes, or 200 on one link
-- in an hour. The right password does not pass while locked.
create or replace function public.guestlist_link_password_state(
  l public.event_guestlist_links, p_password text) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_who text := public.guestlist_link_caller();
begin
  if l.password is null then return 'ok'; end if;
  if (select count(*) from guestlist_link_tries where link_id = l.id and kind = 'wrong'
        and who = v_who and tried_at > now() - interval '15 minutes') >= 10
     or (select count(*) from guestlist_link_tries where link_id = l.id and kind = 'wrong'
        and tried_at > now() - interval '1 hour') >= 200 then
    return 'locked';
  end if;
  if lower(btrim(coalesce(p_password, ''))) = lower(l.password) then return 'ok'; end if;
  insert into guestlist_link_tries (link_id, who, kind) values (l.id, v_who, 'wrong');
  delete from guestlist_link_tries where link_id = l.id and tried_at < now() - interval '1 day';
  return 'wrong_password';
end $$;
revoke execute on function public.guestlist_link_password_state(public.event_guestlist_links, text)
  from public, anon, authenticated;

create or replace function public.check_guestlist_password(p_token text, p_password text) returns text
language plpgsql security definer set search_path = public as $$
declare
  l event_guestlist_links%rowtype;
begin
  select * into l from event_guestlist_links where token = p_token for update;
  if not found then return 'not_found'; end if;
  return public.guestlist_link_password_state(l, p_password);
end $$;
revoke execute on function public.check_guestlist_password(text, text) from public;
grant execute on function public.check_guestlist_password(text, text) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Ask for a place. Answers { state }:
--   sent          the host has the request. Signed out this is also the answer
--                 when that address is already on the list or was removed: the
--                 page must not tell strangers who is on a guestlist.
--   already       signed in: they have a place or a request (my_status)
--   declined      signed in: the host removed them before
--   details       a name or a valid email address is missing
--   wrong_password | locked | off | closed | full | over | not_found
--   busy          30 signed-out requests from one address in an hour
-- It never raises for these: an exception would undo the count.
-- ---------------------------------------------------------------------------
create or replace function public.request_guestlist_spot(
  p_token text, p_password text default null, p_name text default null, p_email text default null,
  p_instagram text default null, p_plus_one boolean default false, p_plus_one_name text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  l event_guestlist_links%rowtype;
  e events%rowtype;
  p profiles%rowtype;
  v_uid uuid := auth.uid();
  v_name text := nullif(left(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'), 80), '');
  v_email citext := lower(btrim(coalesce(p_email, '')));
  v_insta text := ltrim(btrim(coalesce(p_instagram, '')), '@');
  v_status text;
  v_state text;
  v_plus boolean;
begin
  select * into l from event_guestlist_links where token = p_token for update;
  if not found then return jsonb_build_object('state', 'not_found'); end if;
  select * into e from events where id = l.event_id;
  if e.status = 'draft' then return jsonb_build_object('state', 'not_found'); end if;

  if v_uid is not null then
    select * into p from profiles where id = v_uid;
    if p.id is null or p.banned_at is not null or public.is_blocked_pair(v_uid, e.host_id) then
      return jsonb_build_object('state', 'not_found');
    end if;
    v_name := coalesce(nullif(btrim(p.full_name), ''), v_name);
    v_email := p.email;
    v_insta := coalesce(p.instagram, '');
    v_status := public.my_guestlist_status(e.id);
    if v_status in ('denied', 'revoked') then
      return jsonb_build_object('state', 'declined');
    elsif v_status is not null then
      return jsonb_build_object('state', 'already', 'my_status', v_status);
    end if;
  end if;

  v_state := public.guestlist_link_state(l, e);
  if v_state <> 'open' then return jsonb_build_object('state', v_state); end if;
  v_state := public.guestlist_link_password_state(l, p_password);
  if v_state <> 'ok' then return jsonb_build_object('state', v_state); end if;

  if v_name is null or char_length(v_email) > 254 or v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then
    return jsonb_build_object('state', 'details');
  end if;
  if v_insta !~ '^[A-Za-z0-9._]{1,30}$' then v_insta := null; end if;

  if v_uid is null then
    if (select count(*) from guestlist_link_tries where link_id = l.id and kind = 'sent'
          and who = public.guestlist_link_caller() and tried_at > now() - interval '1 hour') >= 30 then
      return jsonb_build_object('state', 'busy');
    end if;
    insert into guestlist_link_tries (link_id, who, kind) values (l.id, public.guestlist_link_caller(), 'sent');
    if exists (select 1 from guestlist_entries g where g.event_id = e.id and g.guest_email = v_email
                and not (g.status = 'revoked' and g.order_id is not null)) then
      return jsonb_build_object('state', 'sent');
    end if;
  end if;

  -- Asked for, not granted: the host sees the +1 before they accept.
  v_plus := coalesce(p_plus_one, false) and e.plus_one_allowed;
  -- Signed out, no account is linked here even if the address has one: it was
  -- typed, not proved. The entry is theirs through the address itself.
  insert into guestlist_entries
      (event_id, guest_user_id, guest_email, guest_name, guest_phone, status, source,
       plus_one, plus_one_name, guest_link_id, guest_instagram, created_by)
    values (e.id, v_uid, v_email, v_name, public.normalize_phone(p.phone), 'requested', 'request',
       v_plus, case when v_plus then nullif(left(btrim(coalesce(p_plus_one_name, '')), 80), '') end,
       l.id, v_insta, v_uid);
  return jsonb_build_object('state', 'sent');
end $$;
revoke execute on function public.request_guestlist_spot(text, text, text, text, text, boolean, text) from public;
grant execute on function public.request_guestlist_spot(text, text, text, text, text, boolean, text)
  to anon, authenticated, service_role;

reset lock_timeout;
