-- The two views in public are read models. Nothing writes through them: the app
-- only selects from them and writes to the base tables, where RLS and column
-- grants decide what is allowed.
--
-- On a platform whose default privileges give anon and authenticated every
-- privilege on new tables and views, these views also carried INSERT, UPDATE
-- and DELETE. A simple view runs with its owner's rights, so a write through
-- the view would not be checked by the base table's RLS. Take every write
-- privilege away from both client roles. SELECT is left as it is.
set lock_timeout = '5s';

revoke insert, update, delete, truncate, references, trigger
  on public.business_public from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger
  on public.guestlist_entries_view from anon, authenticated;

reset lock_timeout;
