-- ===========================================================================
-- Show a ticket's type (and its entrance time) on the guest's pass.
--
-- Hosts write things like "Entrance 11:45-12:30" in a tier's description.
-- Until now that text only showed on the event page and at checkout, so a
-- guest's pass, ticket email and Wallet pass said "Early Bird" at most.
--
-- guestlist_entries_view gains two columns at the end: tier_name and
-- tier_description, from the entry's paid order (guestlist_entries.order_id).
-- Entries with no order (invites, requests, manual adds) get nulls. Both
-- values are already public on the event page; the view keeps its row filter
-- and notes rule unchanged, so nobody sees an entry they couldn't see before.
--
-- The join goes through the view, not the client, on purpose: a ticket
-- transferred to someone else keeps its order_id, and the new holder can't
-- read the original buyer's order under RLS. The view (security_barrier,
-- owner's rights, the same as before) can.
--
-- Columns are only added at the end (create or replace view allows that), so
-- the view's grants (select only, from 20261210130000) stay as they are.
-- ===========================================================================
set lock_timeout = '5s';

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
         t.description as tier_description
  from public.guestlist_entries g
  left join public.ticket_orders o on o.id = g.order_id
  left join public.ticket_tiers t on t.id = o.tier_id
  where g.guest_user_id = auth.uid()
     or g.guest_email = public.current_email()
     or g.event_id in (select public.my_staff_event_ids());

reset lock_timeout;
