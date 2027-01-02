-- ===========================================================================
-- Admin: what DoorMan keeps from ticket sales, per event and in total.
--
-- Checkout uses destination charges (createTicketCheckout): Stripe takes its
-- processing fee on the whole charge from the PLATFORM balance. What we keep
-- on an order is therefore its platform fee minus Stripe's fee:
--
--   kept = ticket_orders.platform_fee_minor - ticket_order_stripe_fees.fee_minor
--
-- The Stripe fee is the real figure from the charge's balance transaction,
-- fetched by adminEvents (action sync_stripe_fees) and converted to the
-- order's currency. It is not on ticket_orders because hosts can read their
-- events' orders and our costs are not theirs to see: the new table is
-- service-role only, and admins read it through the functions below.
--
-- Orders counted: status 'paid', the same rule as the Dashboard's platform fee
-- figure, so per-event figures add up to the totals. An order whose Stripe fee
-- is not fetched yet is counted in stripe_pending and left out of stripe fees.
-- An order with nothing charged (paid_minor = 0) costs nothing at Stripe.
-- ===========================================================================

create table public.ticket_order_stripe_fees (
  order_id   uuid primary key references public.ticket_orders(id) on delete cascade,
  -- Stripe's fee on the charge, in the order's currency (minor units).
  fee_minor  bigint not null check (fee_minor >= 0),
  -- The balance transaction as Stripe reported it, for checking.
  balance_fee_minor bigint not null check (balance_fee_minor >= 0),
  balance_currency  text not null,
  fetched_at timestamptz not null default now()
);

revoke all on public.ticket_order_stripe_fees from public, anon, authenticated;
grant select, insert, update, delete on public.ticket_order_stripe_fees to service_role;
alter table public.ticket_order_stripe_fees enable row level security;

-- Paid orders whose Stripe fee is still to be fetched (sync_stripe_fees).
create index if not exists ticket_orders_paid_idx on public.ticket_orders (created_at desc) where status = 'paid';

-- Stripe fee of one order: the fetched figure, 0 when nothing was charged,
-- null when it is not known yet.
create or replace function public.order_stripe_fee_minor(p_paid_minor bigint, p_fee bigint)
returns bigint language sql immutable as $$
  select case when p_paid_minor <= 0 then 0 else p_fee end
$$;
revoke all on function public.order_stripe_fee_minor(bigint, bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Dashboard totals: as before, plus Stripe fees, what we keep and the number
-- of orders still waiting for their Stripe figure, per currency.
-- (latest definition = 20260917120000_admin_metrics_by_currency.sql)
-- ---------------------------------------------------------------------------
create or replace function public.admin_dashboard_metrics()
returns jsonb language plpgsql security definer set search_path = public stable as $$
declare result jsonb;
begin
  if not public.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  select jsonb_build_object(
    'users',            (select count(*) from public.profiles),
    'admins',           (select count(*) from public.profiles where role = 'admin'),
    'banned',           (select count(*) from public.profiles where banned_at is not null),
    'events',           (select count(*) from public.events),
    'published_events', (select count(*) from public.events where status = 'published'),
    'paid_orders',      (select count(*) from public.ticket_orders where status = 'paid'),
    'gmv_minor',        (select coalesce(sum(paid_minor), 0) from public.ticket_orders where status = 'paid'),
    'fees_minor',       (select coalesce(sum(platform_fee_minor), 0) from public.ticket_orders where status = 'paid'),
    'refunded_orders',  (select count(*) from public.ticket_orders where status = 'refunded'),
    'refunded_minor',   (select coalesce(sum(paid_minor), 0) from public.ticket_orders where status = 'refunded'),
    'by_currency', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'currency',         c.currency,
               'paid_orders',      c.paid_orders,
               'gmv_minor',        c.gmv_minor,
               'fees_minor',       c.fees_minor,
               'stripe_fee_minor', c.stripe_fee_minor,
               'kept_minor',       c.fees_minor - c.stripe_fee_minor,
               'stripe_pending',   c.stripe_pending,
               'refunded_orders',  c.refunded_orders,
               'refunded_minor',   c.refunded_minor) order by c.currency), '[]'::jsonb)
      from (
        select lower(o.currency) as currency,
               count(*) filter (where o.status = 'paid')                             as paid_orders,
               coalesce(sum(o.paid_minor) filter (where o.status = 'paid'), 0)         as gmv_minor,
               coalesce(sum(o.platform_fee_minor) filter (where o.status = 'paid'), 0) as fees_minor,
               coalesce(sum(public.order_stripe_fee_minor(o.paid_minor, s.fee_minor))
                          filter (where o.status = 'paid'), 0)                       as stripe_fee_minor,
               count(*) filter (where o.status = 'paid'
                 and public.order_stripe_fee_minor(o.paid_minor, s.fee_minor) is null) as stripe_pending,
               count(*) filter (where o.status = 'refunded')                         as refunded_orders,
               coalesce(sum(o.paid_minor) filter (where o.status = 'refunded'), 0)     as refunded_minor
        from public.ticket_orders o
        left join public.ticket_order_stripe_fees s on s.order_id = o.id
        where o.status in ('paid', 'refunded')
        group by lower(o.currency)
      ) c
    )
  ) into result;
  return result;
end $$;
grant execute on function public.admin_dashboard_metrics() to authenticated;

-- ---------------------------------------------------------------------------
-- Per event. p_event_ids: only these events (the events list passes its page
-- of ids). null: the events that kept the most, at most p_limit (1 to 500).
-- One row per event and currency; an event without paid orders has no row.
-- ---------------------------------------------------------------------------
create or replace function public.admin_event_fees(p_event_ids uuid[] default null, p_limit int default 10)
returns jsonb language plpgsql security definer set search_path = public stable as $$
declare result jsonb;
begin
  if not public.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'event_id',         f.event_id,
           'title',            e.title,
           'date',             e.date,
           'status',           e.status,
           'currency',         f.currency,
           'paid_orders',      f.paid_orders,
           'tickets',          f.tickets,
           'gmv_minor',        f.gmv_minor,
           'fees_minor',       f.fees_minor,
           'stripe_fee_minor', f.stripe_fee_minor,
           'kept_minor',       f.fees_minor - f.stripe_fee_minor,
           'stripe_pending',   f.stripe_pending)
           order by f.fees_minor - f.stripe_fee_minor desc, e.date desc), '[]'::jsonb)
    into result
  from (
    select o.event_id,
           lower(o.currency)                      as currency,
           count(*)                               as paid_orders,
           coalesce(sum(o.quantity), 0)           as tickets,
           coalesce(sum(o.paid_minor), 0)         as gmv_minor,
           coalesce(sum(o.platform_fee_minor), 0) as fees_minor,
           coalesce(sum(public.order_stripe_fee_minor(o.paid_minor, s.fee_minor)), 0) as stripe_fee_minor,
           count(*) filter (where public.order_stripe_fee_minor(o.paid_minor, s.fee_minor) is null) as stripe_pending
    from public.ticket_orders o
    left join public.ticket_order_stripe_fees s on s.order_id = o.id
    where o.status = 'paid'
      and (p_event_ids is null or o.event_id = any(p_event_ids))
    group by o.event_id, lower(o.currency)
    order by coalesce(sum(o.platform_fee_minor), 0)
             - coalesce(sum(public.order_stripe_fee_minor(o.paid_minor, s.fee_minor)), 0) desc
    limit case when p_event_ids is null then greatest(1, least(coalesce(p_limit, 10), 500)) end
  ) f
  join public.events e on e.id = f.event_id;
  return result;
end $$;

revoke all on function public.admin_event_fees(uuid[], int) from public, anon;
grant execute on function public.admin_event_fees(uuid[], int) to authenticated;
