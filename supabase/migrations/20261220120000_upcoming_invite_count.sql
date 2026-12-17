-- The invites badge (get_notifications counts.eventInvites, shown on the
-- Discover tab in the bottom nav and on the Invites tab) counted every
-- guest-list entry with status 'invited', including nights that are over,
-- cancelled or not published. A guest added to two past nights kept a badge
-- of 2 forever. It now counts only invited entries for published nights on
-- today or later on the event's own clock (the Discover date rule).
--
-- The function is otherwise unchanged from
-- 20261112120000_door_list_invite_notifications.sql.

create or replace function public.get_notifications()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_me profiles%rowtype;
  v_cohost jsonb;
  v_biz jsonb;
  v_door jsonb;
  v_friend_count int;
  v_invite_count int;
  v_transfer_count int;
begin
  select * into v_me from profiles where id = auth.uid();
  if not found then
    raise exception 'Unauthorized';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'event_id', e.id, 'title', e.title, 'date', e.date::text,
           'start_time', to_char(e.start_time, 'HH24:MI'),
           'host_name', coalesce(b.business_name, hp.full_name), 'host_email', hp.email,
           'host_picture', coalesce(b.business_picture_url, hp.avatar_url), 'cover_image', e.cover_image_url,
           'co_host_id', c.id)), '[]'::jsonb)
  into v_cohost
  from event_co_hosts c
  join events e on e.id = c.event_id
  join profiles hp on hp.id = e.host_id
  left join business_accounts b on b.id = e.business_id
  where c.status = 'pending'
    and (c.user_id = v_me.id or c.email = v_me.email);

  select coalesce(jsonb_agg(jsonb_build_object(
           'business_id', b.id, 'business_name', b.business_name,
           'business_picture', b.business_picture_url, 'member_id', m.id)), '[]'::jsonb)
  into v_biz
  from business_members m
  join business_accounts b on b.id = m.business_id
  where m.status = 'pending'
    and (m.user_id = v_me.id or m.email = v_me.email);

  select coalesce(jsonb_agg(jsonb_build_object(
           'list_id', l.id, 'list_name', l.name,
           'owner_name', op.full_name, 'owner_picture', op.avatar_url,
           'invited_at', m.created_at) order by m.created_at desc), '[]'::jsonb)
  into v_door
  from door_list_members m
  join door_lists l on l.id = m.list_id
  join profiles op on op.id = l.owner_id
  where m.opened_at is null
    and (m.user_id = v_me.id or m.email = v_me.email);

  select count(*) into v_friend_count
  from friend_requests where receiver_id = v_me.id and status = 'pending';

  select count(*) into v_invite_count
  from guestlist_entries g
  join events e on e.id = g.event_id
  where (g.guest_user_id = v_me.id or g.guest_email = v_me.email)
    and g.status = 'invited'
    and e.status = 'published'
    and e.date >= (now() at time zone e.timezone)::date;

  select count(*) into v_transfer_count
  from ticket_transfers
  where status = 'pending'
    and (recipient_id = v_me.id or recipient_email = v_me.email);

  return jsonb_build_object(
    'coHostInvites', v_cohost,
    'businessInvites', v_biz,
    'doorListInvites', v_door,
    'counts', jsonb_build_object(
      'coHost', jsonb_array_length(v_cohost),
      'businessInvite', jsonb_array_length(v_biz),
      'doorListInvite', jsonb_array_length(v_door),
      'friendRequests', v_friend_count,
      'eventInvites', v_invite_count,
      'transfers', v_transfer_count)
  );
end $$;
