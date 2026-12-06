-- Signed-out visitors (the `anon` role) hold no table privilege that they do
-- not need. This finishes the work of 20261209120000_promoters_revoke_anon.
--
-- Why: the baseline migration gives `anon` almost nothing, but the Supabase
-- platform also gives `anon` default privileges on each new table and view in
-- `public`, and those differ between versions. Where a default privilege is
-- there, row-level security (or, for a view, nothing) is the only barrier.
-- After this migration the privileges are the same on every version.
--
-- What a signed-out visitor reads directly, in every web and iOS build:
--   events (the granted columns, published rows), ticket_tiers, app_config and
--   the business_public view. Those reads stay.
-- Everything else a signed-out page shows comes from SECURITY DEFINER
-- functions (get_event_people, get_events_location, get_event_by_invite,
-- resolve_short_link, resolve_promoter_ref, get_dj_link_preview) or from edge
-- functions with the service role. They read as their owner and are not
-- affected.
--
-- Only `anon` changes. `authenticated` and `service_role` are not touched, and
-- no policy changes.
--
-- REVOKE ALL on a table also removes column-level privileges. Every statement
-- is safe to run when `anon` has nothing to remove, so the file can run again.
set lock_timeout = '5s';

-- 1. No privilege at all: nothing signed out reads or writes these.
revoke all on
  public.profiles,
  public.business_accounts,
  public.business_members,
  public.event_co_hosts,
  public.event_staff,
  public.event_dj_lineup,
  public.event_messages,
  public.friend_requests,
  public.guestlist_entries,
  public.guestlist_entries_view,
  public.promo_codes,
  public.ticket_orders,
  public.ticket_transfers
  from anon;

-- 2. Read stays, every other privilege goes. (events: the column-level SELECT
--    grants stay as they are; there is no table-level SELECT to keep.)
revoke insert, update, delete, truncate, references, trigger on
  public.events,
  public.ticket_tiers,
  public.app_config,
  public.business_public
  from anon;

-- MAINTAIN is a table privilege from Postgres 17 on (the word is a syntax
-- error before that), so it is revoked only where it exists.
do $$
begin
  if current_setting('server_version_num')::int >= 170000 then
    execute 'revoke maintain on public.events, public.ticket_tiers, public.app_config, public.business_public from anon';
  end if;
end
$$;
