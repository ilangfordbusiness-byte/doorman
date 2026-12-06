-- Short, readable links.
--
--   /e/<event slug>                  the event page
--   /e/<event slug>/<promoter name>  the event page, credited to that promoter
--
-- The long links (/event/<uuid> and /event/<uuid>?ref=<tracking_code>) keep
-- working unchanged. A short link only resolves to the long one: the app then
-- runs the same ?ref= capture and checkout attribution as before, so nothing
-- in the purchase path reads these columns.
--
-- Both names are optional, stored in lower case, and set only by event
-- managers (the existing events_update / promoters_insert / promoters_update
-- policies gate the rows; the column grants below open the two columns).

-- Adding a column takes a short exclusive lock on the table. If a long query
-- holds events or promoters, give up after 5 seconds instead of making every
-- reader queue behind this migration; it can simply be run again.
set lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- events.slug: unique across all events.
-- ---------------------------------------------------------------------------
alter table public.events
  add column if not exists slug text;
alter table public.events
  drop constraint if exists events_slug_format;
alter table public.events
  add constraint events_slug_format check (
    slug is null
    or (char_length(slug) between 3 and 40 and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
  );
create unique index if not exists events_slug_key
  on public.events (lower(slug));

-- Public information: readable by everyone who can read the event row (same
-- pattern as the other event columns). Written only on update, by managers;
-- there is no insert grant because an event is created without a slug.
grant select (slug) on public.events to authenticated, anon;
grant update (slug) on public.events to authenticated;

-- ---------------------------------------------------------------------------
-- promoters.link_name: unique inside one event.
-- ---------------------------------------------------------------------------
alter table public.promoters
  add column if not exists link_name text;
alter table public.promoters
  drop constraint if exists promoters_link_name_format;
alter table public.promoters
  add constraint promoters_link_name_format check (
    link_name is null
    or (char_length(link_name) between 2 and 30 and link_name ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
  );
create unique index if not exists promoters_event_link_name_key
  on public.promoters (event_id, lower(link_name));

-- promoters already has table-level select and insert for signed-in users
-- (RLS gates the rows); update is per column, so the new column is added.
grant update (link_name) on public.promoters to authenticated;

-- ---------------------------------------------------------------------------
-- Resolver: a tiny privileged lookup (promoter rows are RLS-hidden from
-- guests), public so that signed-out visitors can open a short link.
--
-- Returns the event id and, only when p_name is an ACTIVE promoter of that
-- event, the promoter's tracking code. Nothing else leaves. No row for an
-- unknown slug. An event that is not published resolves only for its own
-- managers, the same events a signed-out visitor cannot open by id today.
-- It does not count a click: the app does that through resolve_promoter_ref,
-- exactly as for a long link.
-- ---------------------------------------------------------------------------
create or replace function public.resolve_short_link(
  p_slug text, p_name text default null)
returns table (event_id uuid, tracking_code text)
language sql stable security definer set search_path = public as $$
  select e.id,
         (select p.tracking_code
            from promoters p
           where p.event_id = e.id
             and p.status = 'active'
             and lower(p.link_name) = lower(trim(p_name)))
    from events e
   where lower(e.slug) = lower(trim(p_slug))
     and (e.status = 'published' or public.is_event_manager(e.id))
$$;

revoke execute on function public.resolve_short_link(text, text) from public;
grant execute on function public.resolve_short_link(text, text)
  to anon, authenticated, service_role;

reset lock_timeout;
