-- When a guestlist-link guest was last emailed "add your phone and Instagram"
-- (edge function remindGuestDetails). The function claims an entry by stamping
-- this before it sends, so two calls send one email. Service role only: it is
-- in no client column grant and not in guestlist_entries_view.
set lock_timeout = '5s';

alter table public.guestlist_entries
  add column if not exists details_emailed_at timestamptz;

reset lock_timeout;
