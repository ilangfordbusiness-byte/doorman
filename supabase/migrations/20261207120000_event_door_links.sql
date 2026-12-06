-- Door scanner links: a host gives someone a link that opens the door scanner
-- for ONE event, with no account. The token in the link is the permission.
--
-- Every access goes through edge functions with the service role:
--   doorLinks   create / list / revoke (event managers), info (the link holder)
--   validateQR  scan and check in with the `x-door-link` header
-- anon and authenticated get no privileges on the table at all, so the token
-- cannot be read through the API. The token is stored as written (not hashed)
-- because a manager must be able to show the link and its QR again later.
--
-- A link stops by itself after the event: the rule is computed from the event
-- row at check time (supabase/functions/_shared/doorLink.ts), so nothing is
-- stored here for it and an edited event date moves the limit with it.

-- This migration takes short locks on guestlist_entries (new column, foreign
-- key, index, trigger). If another transaction holds that table, wait at most
-- 5 seconds and then fail, so ticket sales are never queued behind this file.
-- A failed run changes nothing that a second run cannot repeat: every
-- statement below can run again.
set lock_timeout = '5s';

create table if not exists public.event_door_links (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  -- What the host calls it, for example "Front door - Sam".
  label text not null check (char_length(label) between 1 and 60),
  -- 32 random bytes, base64url (43 characters). Made by the doorLinks function.
  token text not null unique check (token ~ '^[A-Za-z0-9_-]{43,128}$'),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_used_at timestamptz
);
create index if not exists event_door_links_event_idx on public.event_door_links (event_id);

-- RLS on and no policy: nothing for anon or authenticated, even if a grant is
-- added by mistake later. The service role bypasses RLS.
alter table public.event_door_links enable row level security;
revoke all on public.event_door_links from public, anon, authenticated;
grant all on public.event_door_links to service_role;

-- Which link checked a guest in. Null for every check-in by a signed-in person
-- (those keep checked_in_by). The column is in no client column grant and not
-- in guestlist_entries_view, so clients can neither read nor write it.
alter table public.guestlist_entries
  add column if not exists checked_in_via_link uuid references public.event_door_links(id) on delete set null;
create index if not exists guestlist_entries_door_link_idx on public.guestlist_entries (checked_in_via_link)
  where checked_in_via_link is not null;

-- The link stamp belongs to one check-in. When an entry leaves 'checked_in' by
-- any route (validateQR uncheck, a manager's edit on the guestlist, a refund),
-- the stamp goes too. Otherwise a later check-in by a signed-in person would
-- still show the old link, and that link could undo a check-in it did not make.
-- Clients cannot write the column, so only the status decides.
create or replace function public.clear_door_link_stamp()
returns trigger
language plpgsql as $$
begin
  if new.status is distinct from 'checked_in' then
    new.checked_in_via_link := null;
  end if;
  return new;
end $$;

drop trigger if exists guestlist_clear_door_link on public.guestlist_entries;
create trigger guestlist_clear_door_link
  before update on public.guestlist_entries
  for each row
  when (new.checked_in_via_link is not null)
  execute function public.clear_door_link_stamp();

-- ---------------------------------------------------------------------------
-- Rate limit for requests that come with a scanner link (validateQR with the
-- x-door-link header, and doorLinks `info`). Signed-in callers never reach it.
--
-- One counter row for each key and minute:
--   'l:<link id>'           every request that carries a token we know
--   'a:<md5 of address>'    every request that carries a token we do NOT know
-- Edge function isolates are short-lived, so the counters live here and not in
-- memory. The table is unlogged: a counter that is lost in a crash only means
-- that minute starts again from zero, and the door path pays no WAL for it.
-- ---------------------------------------------------------------------------
create unlogged table if not exists public.door_rate_counters (
  -- Minute number: floor(unix time / 60).
  bucket bigint not null,
  key text not null,
  hits integer not null default 0,
  primary key (bucket, key)
);
alter table public.door_rate_counters enable row level security;
revoke all on public.door_rate_counters from public, anon, authenticated;
grant all on public.door_rate_counters to service_role;

-- Count one request and say what to do with it. One atomic statement for the
-- caller (the reason this is SQL: a check-then-write that must not race):
--   'ok'       the token is a link's token and that link is inside its limit
--   'unknown'  the token is not a link's token; the address is inside its limit
--   'limited'  over the limit: the caller answers HTTP 429
-- An unknown token never blocks a known one: phones on one venue Wi-Fi or one
-- mobile carrier share an address, so the address limit only applies to
-- requests whose token is wrong. The limits are passed in so they have one
-- home (supabase/functions/_shared/doorRate.ts).
create or replace function public.door_link_rate_gate(
  p_token text, p_addr text, p_link_limit integer, p_fail_limit integer
) returns text
language plpgsql
set search_path = public
as $$
declare
  v_bucket bigint := floor(extract(epoch from clock_timestamp()) / 60);
  v_link uuid;
  v_key text;
  v_hits integer;
begin
  if p_token is not null then
    select id into v_link from public.event_door_links where token = p_token;
  end if;
  v_key := case when v_link is null then 'a:' || md5(coalesce(p_addr, '')) else 'l:' || v_link::text end;

  insert into public.door_rate_counters as c (bucket, key, hits)
    values (v_bucket, v_key, 1)
    on conflict (bucket, key) do update set hits = c.hits + 1
    returning c.hits into v_hits;

  -- Old minutes are of no use. About one call in a hundred removes them, so
  -- the table stays small with no scheduled job. A clean-up that fails (two at
  -- the same moment) must not fail the request.
  if random() < 0.01 then
    begin
      delete from public.door_rate_counters where bucket < v_bucket - 2;
    exception when others then null;
    end;
  end if;

  if v_hits > (case when v_link is null then p_fail_limit else p_link_limit end) then
    return 'limited';
  end if;
  return case when v_link is null then 'unknown' else 'ok' end;
end $$;

revoke all on function public.door_link_rate_gate(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.door_link_rate_gate(text, text, integer, integer) to service_role;

reset lock_timeout;
