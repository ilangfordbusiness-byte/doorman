-- Fixes from the independent review of 20261231120000_payments_reliability,
-- which reached production without them (the PR was merged before they were
-- pushed). That migration is applied, so this one changes what it made.
--
-- 1. ticket_orders.oversold_qty: a late payment into a full tier now records
--    on the order how many seats went over capacity, not only a log line.
--    fulfil_ticket_order is redefined to set it; nothing else changes in it.
-- 2. Unpaid holds are freed five minutes after their deadline instead of two.
--    The sweep runs every minute (since 20261231120000), so a hold now lasts
--    5 to 6 minutes past its deadline: room for a late or retried webhook of a
--    card payment made just before the Stripe session closed. (Before
--    20261231120000 it was 2 to 7 minutes.) A checkout paid by a delayed
--    method gets a 14-day deadline from ticketWebhook, so it is not swept.

-- Seats issued beyond the tier's capacity by a late payment (see below). Kept
-- on the order so an admin can find them; 0 for every normal order.
alter table public.ticket_orders
  add column if not exists oversold_qty int not null default 0 check (oversold_qty >= 0);

create or replace function public.fulfil_ticket_order(p_order uuid, p_payment_intent text)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  o public.ticket_orders;
  v_qty int;
  v_late boolean;
  v_tier_name text;
  v_ids uuid[] := '{}';
  v_id uuid;
  v_oversold int := 0;
begin
  -- The lock makes two deliveries of the same payment wait for each other:
  -- the second one finds the order paid and issues nothing.
  select * into o from public.ticket_orders where id = p_order for update;
  if not found then
    return jsonb_build_object('state', 'missing', 'new', false);
  end if;
  if o.status = 'paid' then
    return jsonb_build_object('state', 'already', 'new', false);
  end if;
  if o.status not in ('pending', 'cancelled') then
    -- refunded: nothing to issue.
    return jsonb_build_object('state', o.status, 'new', false);
  end if;

  v_late := o.status = 'cancelled';
  v_qty := greatest(1, coalesce(o.quantity, 1));
  select name into v_tier_name from public.ticket_tiers where id = o.tier_id;

  update public.ticket_orders
     set status = 'paid', stripe_payment_intent_id = coalesce(p_payment_intent, '')
   where id = o.id;

  -- One ticket (entry + QR) per seat. qr_secret comes from the column default.
  for i in 1..v_qty loop
    insert into public.guestlist_entries
      (event_id, order_id, guest_user_id, guest_email, guest_name, status, source, notes)
    values (
      o.event_id, o.id, o.guest_user_id, o.guest_email,
      case when v_qty > 1 then format('%s (%s of %s)', o.guest_name, i, v_qty) else o.guest_name end,
      'approved', 'request',
      format('Paid ticket — %s%s', coalesce(v_tier_name, ''),
        case when v_qty > 1 then format(' (%s of %s)', i, v_qty) else '' end)
    )
    returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;

  update public.ticket_orders set guestlist_entry_id = v_ids[1] where id = o.id;

  if o.tier_id is not null then
    if not v_late then
      -- The seats are held by this order: the hold becomes a sale.
      perform public.record_tier_sale(o.tier_id, v_qty);
    else
      -- The hold was given back when the order was cancelled. Take the seats
      -- again if they are free; never touch other buyers' holds.
      update public.ticket_tiers
         set sold = sold + v_qty,
             sales_status = case when sold + v_qty >= quantity then 'sold_out' else sales_status end
       where id = o.tier_id and sold + reserved + v_qty <= quantity;
      if not found then
        v_oversold := v_qty;
        update public.ticket_orders set oversold_qty = v_qty where id = o.id;
      end if;
    end if;
  end if;
  if o.promo_code_id is not null then
    perform public.record_promo_use(o.promo_code_id, o.discount_minor);
  end if;
  if o.promoter_id is not null then
    perform public.record_promoter_sale(o.promoter_id, v_qty, o.paid_minor,
      o.commission_minor, o.promoter_discount_minor);
  end if;

  return jsonb_build_object(
    'state', case when v_late then 'late' else 'fulfilled' end,
    'new', true,
    'entry_ids', to_jsonb(v_ids),
    'oversold', v_oversold
  );
end $$;

revoke execute on function public.fulfil_ticket_order(uuid, text) from public, anon, authenticated;
grant execute on function public.fulfil_ticket_order(uuid, text) to service_role;

create or replace function public.expire_stale_ticket_orders()
returns int
language plpgsql as $$
declare
  v_id uuid;
  v_n int := 0;
begin
  for v_id in
    select id from ticket_orders
     where status = 'pending'
       and expires_at is not null
       and expires_at < now() - interval '5 minutes'
  loop
    if public.cancel_pending_ticket_order(v_id) then
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end $$;
revoke execute on function public.expire_stale_ticket_orders() from public, anon, authenticated;
grant execute on function public.expire_stale_ticket_orders() to service_role;
