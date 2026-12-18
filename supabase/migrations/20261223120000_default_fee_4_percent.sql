-- The standard platform fee for new events becomes 4% + the same fixed part
-- (45p / 45c / 45¢ / AED 2.00). An admin can still change it on the Admin page
-- (Events > Platform fee) and give one event its own fee.
--
-- Events that already exist keep the 2.4% they were set up with: every event
-- that is not over and has no percent of its own is pinned to 2.4 first, so
-- the change only reaches events created from now on. The fixed part is
-- unchanged, so it stays on the default. Past events are left alone: their
-- orders keep the fee they were bought with (ticket_orders.platform_fee_minor)
-- and nothing recomputes it.

update public.events
   set fee_percent    = 2.4,
       fee_updated_at = now()
 where fee_percent is null
   and (date is null or date >= current_date - 1);

alter table public.app_config alter column fee_percent set default 4;

update public.app_config
   set fee_percent    = 4,
       fee_updated_at = now()
 where fee_percent = 2.4;
