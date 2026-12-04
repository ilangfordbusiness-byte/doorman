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

create table public.event_door_links (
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
create index event_door_links_event_idx on public.event_door_links (event_id);

-- RLS on and no policy: nothing for anon or authenticated, even if a grant is
-- added by mistake later. The service role bypasses RLS.
alter table public.event_door_links enable row level security;
revoke all on public.event_door_links from public, anon, authenticated;
grant all on public.event_door_links to service_role;

-- Which link checked a guest in. Null for every check-in by a signed-in person
-- (those keep checked_in_by). The column is in no client column grant and not
-- in guestlist_entries_view, so clients can neither read nor write it.
alter table public.guestlist_entries
  add column checked_in_via_link uuid references public.event_door_links(id) on delete set null;
create index guestlist_entries_door_link_idx on public.guestlist_entries (checked_in_via_link)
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

create trigger guestlist_clear_door_link
  before update on public.guestlist_entries
  for each row
  when (new.checked_in_via_link is not null)
  execute function public.clear_door_link_stamp();
