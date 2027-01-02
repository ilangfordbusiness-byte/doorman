-- ===========================================================================
-- Admin "what we keep": estimate Stripe's fee where Stripe has no figure.
--
-- 20270102120000 left an order without a fetched Stripe fee out of the Stripe
-- total, so events with such orders showed "£0.00 Stripe" and kept their whole
-- platform fee. In production, 647 live orders from 31 Aug to 5 Nov 2026 have
-- no record on the current Stripe account. Now:
--
--   * Stripe's real fee is used when it is known (it matched 1.5% + 20p within
--     2% over the 1,140 orders fetched: foreign and Amex cards cost more).
--   * Otherwise it is estimated at Stripe's UK card rate, 1.5% of the charge +
--     a fixed part (20p; 25c, 30¢ and 1.00 AED for the other currencies).
--   * adminEvents (sync_stripe_fees) records an order Stripe does not know
--     (resource_missing) as estimated, so it is not asked about again.
--
-- The functions report stripe_estimated (orders whose Stripe fee is an
-- estimate) and keep stripe_pending (orders not looked up yet) for callers
-- that read it.
-- ===========================================================================

alter table public.ticket_order_stripe_fees
  add column estimated boolean not null default false,
  alter column fee_minor drop not null,
  alter column balance_fee_minor drop not null,
  alter column balance_currency drop not null;
alter table public.ticket_order_stripe_fees
  add constraint ticket_order_stripe_fees_known_or_estimated
  check (estimated or (fee_minor is not null and balance_fee_minor is not null and balance_currency is not null));

-- Stripe's fee on one order: 0 when nothing was charged, the real figure when
-- known, else 1.5% of the charge + the currency's fixed part.
create or replace function public.order_stripe_fee_minor(p_paid_minor bigint, p_fee bigint, p_currency text)
returns bigint language sql immutable as $$
  select case
    when p_paid_minor <= 0 then 0
    when p_fee is not null then p_fee
    else round(p_paid_minor * 0.015)::bigint + case lower(p_currency)
      when 'eur' then 25 when 'usd' then 30 when 'aed' then 100 else 20 end
  end
$$;
revoke all on function public.order_stripe_fee_minor(bigint, bigint, text) from public, anon, authenticated;

-- (latest definition = 20270102120000_admin_event_fees.sql)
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
               'stripe_estimated', c.stripe_estimated,
               'stripe_pending',   c.stripe_pending,
               'refunded_orders',  c.refunded_orders,
               'refunded_minor',   c.refunded_minor) order by c.currency), '[]'::jsonb)
      from (
        select lower(o.currency) as currency,
               count(*) filter (where o.status = 'paid')                             as paid_orders,
               coalesce(sum(o.paid_minor) filter (where o.status = 'paid'), 0)         as gmv_minor,
               coalesce(sum(o.platform_fee_minor) filter (where o.status = 'paid'), 0) as fees_minor,
               coalesce(sum(public.order_stripe_fee_minor(o.paid_minor, s.fee_minor, o.currency))
                          filter (where o.status = 'paid'), 0)                       as stripe_fee_minor,
               count(*) filter (where o.status = 'paid' and o.paid_minor > 0
                 and (s.order_id is null or s.estimated))                            as stripe_estimated,
               count(*) filter (where o.status = 'paid' and o.paid_minor > 0
                 and s.order_id is null)                                             as stripe_pending,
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

-- (latest definition = 20270102120000_admin_event_fees.sql)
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
           'stripe_estimated', f.stripe_estimated,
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
           coalesce(sum(public.order_stripe_fee_minor(o.paid_minor, s.fee_minor, o.currency)), 0) as stripe_fee_minor,
           count(*) filter (where o.paid_minor > 0 and (s.order_id is null or s.estimated)) as stripe_estimated,
           count(*) filter (where o.paid_minor > 0 and s.order_id is null) as stripe_pending
    from public.ticket_orders o
    left join public.ticket_order_stripe_fees s on s.order_id = o.id
    where o.status = 'paid'
      and (p_event_ids is null or o.event_id = any(p_event_ids))
    group by o.event_id, lower(o.currency)
    order by coalesce(sum(o.platform_fee_minor), 0)
             - coalesce(sum(public.order_stripe_fee_minor(o.paid_minor, s.fee_minor, o.currency)), 0) desc
    limit case when p_event_ids is null then greatest(1, least(coalesce(p_limit, 10), 500)) end
  ) f
  join public.events e on e.id = f.event_id;
  return result;
end $$;

revoke all on function public.admin_event_fees(uuid[], int) from public, anon;
grant execute on function public.admin_event_fees(uuid[], int) to authenticated;

drop function if exists public.order_stripe_fee_minor(bigint, bigint);
