-- Payments reliability.
--
-- 1. fulfil_ticket_order: a paid Stripe checkout becomes tickets in ONE
--    transaction. Before, ticketWebhook marked the order paid, then inserted
--    the tickets, then updated the counters, each in its own request: a crash
--    between them left a paid order with no ticket (Stripe's retry found the
--    order already paid and did nothing), and a failed counter update left
--    seats held forever. Now the order row is locked, and the status change,
--    the tickets and every counter commit together or not at all.
--
--    A payment that arrives after its order was cancelled (the hold expired,
--    or the webhook was late) is still honoured: the buyer has paid, so they
--    get their tickets. The seats were released when the order was cancelled,
--    so they are taken again if there is room; if the tier filled up in the
--    meantime the tickets are issued anyway, the order records `oversold_qty`
--    and the webhook logs it.
--
-- 2. Promoter payouts reserve the commission before the transfer is sent
--    (reserve_promoter_payout), so a run that dies after Stripe paid cannot
--    pay the same commission again next week. A transfer that definitely
--    failed gives the reservation back (release_promoter_payout); an unknown
--    outcome stays pending until the next run asks Stripe.
--
-- 3. Unpaid holds are swept every minute instead of every five, five minutes
--    after the order's deadline instead of two.

-- ---------------------------------------------------------------------------
-- 1. Ticket fulfilment
-- ---------------------------------------------------------------------------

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

-- ---------------------------------------------------------------------------
-- 2. Promoter payouts
-- ---------------------------------------------------------------------------

-- What each promoter row contributed to a payout: [{"id": uuid, "share": minor}].
-- Kept so a payout that failed can give exactly that back.
alter table public.payouts add column if not exists promoter_shares jsonb;

-- Count the commission as paid and create the pending payout, together. A
-- share larger than what is still unpaid on its row refuses the whole payout,
-- so two runs at once cannot both reserve the same money.
create or replace function public.reserve_promoter_payout(p_user uuid, p_currency text, p_shares jsonb)
returns uuid
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r record;
  v_total bigint := 0;
  v_id uuid;
begin
  if p_shares is null or jsonb_typeof(p_shares) <> 'array' or jsonb_array_length(p_shares) = 0 then
    raise exception 'reserve_promoter_payout: no shares';
  end if;
  for r in
    select (x->>'id')::uuid as id, (x->>'share')::bigint as share
      from jsonb_array_elements(p_shares) x
  loop
    if r.share is null or r.share <= 0 then
      raise exception 'reserve_promoter_payout: share for % must be positive', r.id;
    end if;
    update public.promoters
       set commission_paid_minor = commission_paid_minor + r.share
     where id = r.id and commission_paid_minor + r.share <= commission_owed_minor;
    if not found then
      raise exception 'reserve_promoter_payout: promoter % has less than % unpaid', r.id, r.share;
    end if;
    v_total := v_total + r.share;
  end loop;

  insert into public.payouts (user_id, role, amount_minor, currency, status, promoter_shares)
  values (p_user, 'promoter', v_total, lower(p_currency), 'pending', p_shares)
  returning id into v_id;
  return v_id;
end $$;

-- The transfer went through.
create or replace function public.complete_promoter_payout(p_payout uuid, p_transfer text)
returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
begin
  update public.payouts
     set status = 'paid', stripe_transfer_id = p_transfer
   where id = p_payout and role = 'promoter' and status = 'pending';
  return found;
end $$;

-- The transfer definitely did not happen: mark the payout failed and give
-- its shares back, so they are paid by a later run. Once only.
create or replace function public.release_promoter_payout(p_payout uuid)
returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_shares jsonb;
  r record;
begin
  update public.payouts
     set status = 'failed'
   where id = p_payout and role = 'promoter' and status = 'pending'
  returning promoter_shares into v_shares;
  if not found then
    return false;
  end if;
  for r in
    select (x->>'id')::uuid as id, (x->>'share')::bigint as share
      from jsonb_array_elements(coalesce(v_shares, '[]'::jsonb)) x
  loop
    update public.promoters
       set commission_paid_minor = greatest(0, commission_paid_minor - r.share)
     where id = r.id;
  end loop;
  return true;
end $$;

revoke execute on function public.reserve_promoter_payout(uuid, text, jsonb) from public, anon, authenticated;
revoke execute on function public.complete_promoter_payout(uuid, text) from public, anon, authenticated;
revoke execute on function public.release_promoter_payout(uuid) from public, anon, authenticated;
grant execute on function public.reserve_promoter_payout(uuid, text, jsonb) to service_role;
grant execute on function public.complete_promoter_payout(uuid, text) to service_role;
grant execute on function public.release_promoter_payout(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 3. Sweep unpaid holds every minute (the query uses
--    ticket_orders_pending_expiry_idx, so it is cheap), five minutes after
--    the order's deadline. With the old five-minute schedule and two-minute
--    grace a hold lasted 2 to 7 minutes past its deadline; now 5 to 6, which
--    leaves room for a late or retried webhook of a card payment made just
--    before the Stripe session closed. A checkout paid by a delayed method
--    gets a later deadline from ticketWebhook, so it is not swept.
-- ---------------------------------------------------------------------------

do $$
begin
  perform cron.unschedule('expire-ticket-orders');
exception when others then null;
end $$;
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

select cron.schedule('expire-ticket-orders', '* * * * *',
  $$select public.expire_stale_ticket_orders()$$);
