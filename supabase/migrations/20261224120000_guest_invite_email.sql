-- ===========================================================================
-- When a guest added by a manager was emailed their invite.
--
-- The sendGuestInvite edge function claims an entry by stamping
-- invite_emailed_at before it sends, so two calls for one entry send one
-- email. If nothing in a batch was sent, it puts the old value back.
--
-- Clients cannot write the column: the insert and update grants on
-- guestlist_entries are column lists and this column is not in them. Managers
-- and door staff read it through the view (it is the last column, so the
-- view's grants stay as they are); a guest gets null.
--
-- No backfill: people added before this have never been emailed, and null is
-- what says so. Nothing is sent by this migration.
-- ===========================================================================
set lock_timeout = '5s';

alter table public.guestlist_entries
  add column if not exists invite_emailed_at timestamptz;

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
              then g.invite_emailed_at end as invite_emailed_at
  from public.guestlist_entries g
  left join public.ticket_orders o on o.id = g.order_id
  left join public.ticket_tiers t on t.id = o.tier_id
  where g.guest_user_id = auth.uid()
     or g.guest_email = public.current_email()
     or g.event_id in (select public.my_staff_event_ids());

reset lock_timeout;
