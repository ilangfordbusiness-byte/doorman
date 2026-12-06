-- ===========================================================================
-- An email sign-up belongs to whoever proves the address.
--
-- Supabase Auth lets anyone start a sign-up for any email address with a
-- password of their choice. The account cannot sign in until the address is
-- confirmed, but the password stays on it. If the real owner of the address
-- confirms later (they signed up themselves, or opened the email), that first
-- password still works. This class of problem is called account
-- pre-hijacking (Sudhodanan and Paverd, USENIX Security 2022).
--
-- The rule enforced here, in the database, for every confirmation path
-- (the web app, an old iOS app, a direct API call, a password-reset link):
--
--   When an email address becomes confirmed, the password that was set before
--   the confirmation is removed, UNLESS the party that confirms also proved
--   that it is the party that set this password.
--
-- The proof ("binding"): at sign-up the browser makes a random secret, keeps
-- it, and sends only its SHA-256 hash in the sign-up request. This trigger
-- stores the hash at the INSERT of the user, which is the same statement that
-- stores the password, so the hash and the password always come from one
-- party. Before the browser confirms, it calls arm_signup_confirmation() with
-- the email token and the secret. Only a party with both gets to keep the
-- password.
--
-- Other changes:
--   * An unconfirmed account owns nothing: its profile is empty and no
--     guest entry, ticket, staff row or transfer is linked to it. The links
--     and the profile details are applied at confirmation.
--   * Unconfirmed accounts are deleted after 7 days.
--   * The email comparison is case-insensitive (it was citext = varchar,
--     which Postgres resolves as a case-sensitive text comparison).
--
-- Re-runnable.
-- ===========================================================================
set lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Private state. No client role can read or write it.
-- ---------------------------------------------------------------------------
create table if not exists public.signup_claims (
  user_id           uuid primary key references auth.users (id) on delete cascade,
  -- SHA-256 (hex) of the secret that came with the sign-up request, or null.
  binding_hash      text,
  -- SHA-256 (hex) of the password hash that was stored with that request. If
  -- the stored password ever differs from it, the binding proves nothing.
  password_mark     text,
  -- The confirmation token that a holder of the secret asked to confirm.
  armed_token       text,
  -- Transaction that created the account. A confirmation in the same
  -- transaction is the server (admin API) or a sign-in provider, not a link.
  created_txid      bigint not null default txid_current(),
  -- True after a confirmation that removed the password, until the owner
  -- sets a password.
  password_required boolean not null default false,
  created_at        timestamptz not null default now()
);

alter table public.signup_claims enable row level security;
revoke all on public.signup_claims from public, anon, authenticated;
grant select on public.signup_claims to service_role;

-- ---------------------------------------------------------------------------
-- What a confirmed account gets: profile details from the sign-up form and
-- the rows that were added for its email address before it existed.
-- ---------------------------------------------------------------------------
create or replace function public.apply_confirmed_user(p_id uuid, p_email text, p_meta jsonb)
returns void
security definer set search_path = public
language plpgsql as $$
declare
  v_email citext := p_email::citext;
begin
  if p_id is null or p_email is null then
    return;
  end if;

  -- Fill only what is still empty. A problem with these details must never
  -- block a confirmation: the onboarding screens ask for what is missing.
  begin
    update public.profiles
       set full_name = case when full_name = '' then coalesce(p_meta ->> 'full_name', '') else full_name end,
           phone     = coalesce(phone, nullif(p_meta ->> 'phone', '')),
           instagram = coalesce(instagram, nullif(p_meta ->> 'instagram', ''))
     where id = p_id;
  exception when others then
    raise warning 'apply_confirmed_user: profile details skipped for %: %', p_id, sqlerrm;
  end;

  update public.guestlist_entries set guest_user_id = p_id
    where guest_user_id is null and guest_email = v_email;
  update public.event_co_hosts set user_id = p_id
    where user_id is null and email = v_email;
  update public.event_staff set user_id = p_id
    where user_id is null and email = v_email;
  update public.promoters set user_id = p_id
    where user_id is null and email = v_email;
  update public.business_members set user_id = p_id
    where user_id is null and email = v_email;
  update public.ticket_orders set guest_user_id = p_id
    where guest_user_id is null and guest_email = v_email;
  update public.ticket_transfers set recipient_id = p_id
    where recipient_id is null and recipient_email = v_email;
end $$;

revoke all on function public.apply_confirmed_user(uuid, text, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- New user. A password sign-up that is not confirmed yet is "pending": it
-- gets an empty profile, no rows, and a claim row with its binding.
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user() returns trigger
security definer set search_path = public
language plpgsql as $$
declare
  v_pending boolean := new.email_confirmed_at is null
                       and coalesce(new.encrypted_password, '') <> '';
  v_binding text := new.raw_user_meta_data ->> 'signup_binding';
begin
  insert into public.profiles (id, email, full_name, avatar_url, phone, instagram, role)
  values (
    new.id,
    new.email,
    case when v_pending then '' else coalesce(new.raw_user_meta_data ->> 'full_name', '') end,
    null,  -- never adopt the OAuth provider's picture; the user sets their own
    case when v_pending then null else new.raw_user_meta_data ->> 'phone' end,
    case when v_pending then null else new.raw_user_meta_data ->> 'instagram' end,
    case
      when new.email in ('ilangfordbusiness@gmail.com', 'akshay.irudayaraj@gmail.com') then 'admin'
      else 'user'
    end
  );

  if new.email_confirmed_at is not null then
    perform public.apply_confirmed_user(new.id, new.email, new.raw_user_meta_data);
  elsif v_pending then
    insert into public.signup_claims (user_id, binding_hash, password_mark)
    values (
      new.id,
      case when v_binding ~ '^[0-9a-f]{64}$' then v_binding end,
      encode(sha256(convert_to(new.encrypted_password, 'UTF8')), 'hex')
    )
    on conflict (user_id) do nothing;
  end if;

  return new;
end $$;

-- ---------------------------------------------------------------------------
-- The moment an address becomes confirmed (BEFORE the row is written).
-- ---------------------------------------------------------------------------
create or replace function public.handle_user_confirming() returns trigger
security definer set search_path = public
language plpgsql as $$
declare
  c public.signup_claims%rowtype;
  v_has_claim boolean;
  v_trusted boolean := false;
  v_had_password boolean := coalesce(old.encrypted_password, '') <> '';
begin
  select * into c from public.signup_claims where user_id = new.id for update;
  v_has_claim := found;

  if v_has_claim then
    v_trusted :=
      -- created and confirmed by the server in one transaction
      c.created_txid = txid_current()
      -- or: a holder of the sign-up secret asked to confirm this very token,
      -- and the password is still the one that came with that secret
      or (c.armed_token is not null
          and coalesce(old.confirmation_token, '') <> ''
          and c.armed_token = old.confirmation_token
          and c.password_mark is not distinct from
              encode(sha256(convert_to(coalesce(old.encrypted_password, ''), 'UTF8')), 'hex'));
  end if;

  if v_had_password and not v_trusted then
    -- The address is proven. The password is not: remove it, with everything
    -- else the unproven party chose.
    new.encrypted_password := null;

    update public.profiles
       set full_name = '', phone = null, instagram = null
     where id = new.id and (full_name <> '' or phone is not null or instagram is not null);

    -- No session can exist before confirmation. If one does, end it.
    begin
      delete from auth.sessions where user_id = new.id;
    exception when insufficient_privilege then
      raise warning 'handle_user_confirming: could not clear sessions for %', new.id;
    end;

    insert into public.signup_claims (user_id, password_required)
    values (new.id, true)
    on conflict (user_id) do update
      set password_required = true, binding_hash = null, armed_token = null, password_mark = null;
  else
    delete from public.signup_claims where user_id = new.id;
  end if;

  return new;
end $$;

-- After the row is written: profile details and rows for this address.
create or replace function public.handle_user_confirmed() returns trigger
security definer set search_path = public
language plpgsql as $$
begin
  -- After a confirmation that removed the password, the sign-up details came
  -- from the unproven party too: link the rows, but take no details.
  perform public.apply_confirmed_user(
    new.id, new.email,
    case when exists (select 1 from public.signup_claims
                       where user_id = new.id and password_required)
         then '{}'::jsonb else new.raw_user_meta_data end);
  return new;
end $$;

-- At the end of the confirming transaction: clean the sign-up metadata. Auth
-- writes the metadata again after it confirms, so this cannot be done in the
-- triggers above. After a confirmation that removed the password, everything
-- the unproven party sent (name, phone, ...) goes; otherwise only the binding
-- hash goes. Nothing in the app reads this metadata, so a failure here is
-- logged and does not block the confirmation.
create or replace function public.handle_user_confirmed_cleanup() returns trigger
security definer set search_path = public
language plpgsql as $$
declare
  v_scrub boolean;
begin
  select exists (select 1 from public.signup_claims
                  where user_id = new.id and password_required) into v_scrub;
  begin
    if v_scrub then
      update auth.users
         set raw_user_meta_data = coalesce((
               select jsonb_object_agg(key, value)
                 from jsonb_each(coalesce(raw_user_meta_data, '{}'::jsonb))
                where key in ('sub', 'email', 'email_verified', 'phone_verified')
             ), '{}'::jsonb)
       where id = new.id;
    else
      update auth.users
         set raw_user_meta_data = raw_user_meta_data - 'signup_binding'
       where id = new.id and raw_user_meta_data ? 'signup_binding';
    end if;
  exception when others then
    raise warning 'handle_user_confirmed_cleanup: metadata not cleaned for %: %', new.id, sqlerrm;
  end;
  return null;
end $$;

-- The owner set a password: nothing more is required of them.
create or replace function public.handle_user_password_set() returns trigger
security definer set search_path = public
language plpgsql as $$
begin
  delete from public.signup_claims where user_id = new.id and password_required;
  return new;
end $$;

revoke all on function public.handle_user_confirming() from public, anon, authenticated;
revoke all on function public.handle_user_confirmed() from public, anon, authenticated;
revoke all on function public.handle_user_password_set() from public, anon, authenticated;
revoke all on function public.handle_user_confirmed_cleanup() from public, anon, authenticated;

drop trigger if exists on_auth_user_confirming on auth.users;
create trigger on_auth_user_confirming
  before update on auth.users
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function public.handle_user_confirming();

drop trigger if exists on_auth_user_confirmed on auth.users;
create trigger on_auth_user_confirmed
  after update on auth.users
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function public.handle_user_confirmed();

drop trigger if exists on_auth_user_confirmed_cleanup on auth.users;
create constraint trigger on_auth_user_confirmed_cleanup
  after update on auth.users
  deferrable initially deferred
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function public.handle_user_confirmed_cleanup();

drop trigger if exists on_auth_user_password_set on auth.users;
create trigger on_auth_user_password_set
  after update on auth.users
  for each row
  when (new.email_confirmed_at is not null
        and coalesce(new.encrypted_password, '') <> ''
        and new.encrypted_password is distinct from old.encrypted_password)
  execute function public.handle_user_password_set();

-- ---------------------------------------------------------------------------
-- Called by the browser just before it confirms a sign-up link. It has an
-- effect only for a caller that holds BOTH the email token and the secret
-- whose hash came with the password. It never says whether it had an effect.
-- ---------------------------------------------------------------------------
create or replace function public.arm_signup_confirmation(p_token_hash text, p_secret text)
returns void
security definer set search_path = public
language plpgsql as $$
declare
  v_id uuid;
begin
  if coalesce(p_token_hash, '') = '' or coalesce(p_secret, '') = ''
     or length(p_token_hash) > 200 or length(p_secret) > 200 then
    return;
  end if;

  select u.id into v_id
    from auth.users u
   where u.confirmation_token = p_token_hash
     and u.email_confirmed_at is null;
  if v_id is null then
    return;
  end if;

  update public.signup_claims
     set armed_token = p_token_hash
   where user_id = v_id
     and binding_hash is not null
     and binding_hash = encode(sha256(convert_to(p_secret, 'UTF8')), 'hex');
end $$;

revoke all on function public.arm_signup_confirmation(text, text) from public;
grant execute on function public.arm_signup_confirmation(text, text) to anon, authenticated;

-- True when the signed-in account was confirmed without a trusted password
-- and has not chosen one yet. The app asks for a password while this is true.
create or replace function public.signup_password_required()
returns boolean
security definer set search_path = public
language sql stable as $$
  select exists (
    select 1 from public.signup_claims
     where user_id = auth.uid() and password_required
  );
$$;

revoke all on function public.signup_password_required() from public, anon;
grant execute on function public.signup_password_required() to authenticated;

-- ---------------------------------------------------------------------------
-- Unconfirmed accounts do not live forever.
--
-- event_staff, event_co_hosts and business_members rows are deleted with the
-- profile they point at (ON DELETE CASCADE), so the links that were made by
-- email are removed first. An account that anything else still points at is
-- left alone: it cannot sign in, and a confirmation removes its password.
-- ---------------------------------------------------------------------------
create or replace function public.purge_unconfirmed_accounts(
  p_older_than interval default interval '7 days',
  p_limit integer default 500
) returns integer
security definer set search_path = public
language plpgsql as $$
declare
  u record;
  fk record;
  v_used boolean;
  v_deleted integer := 0;
begin
  for u in
    select a.id, a.email::citext as email
      from auth.users a
     where a.email is not null
       and a.email_confirmed_at is null
       and a.phone_confirmed_at is null
       and a.last_sign_in_at is null
       and coalesce(a.is_anonymous, false) = false
       and a.created_at < now() - greatest(p_older_than, interval '1 hour')
       -- not while a confirmation or reset link may still be in someone's inbox
       and coalesce(a.confirmation_sent_at, a.created_at) < now() - interval '1 day'
       and coalesce(a.recovery_sent_at, a.created_at) < now() - interval '1 day'
       and not exists (select 1 from auth.identities i
                        where i.user_id = a.id and i.provider <> 'email')
     order by a.created_at
     limit greatest(p_limit, 0)
  loop
    update public.guestlist_entries set guest_user_id = null
      where guest_user_id = u.id and guest_email = u.email;
    update public.event_co_hosts set user_id = null
      where user_id = u.id and email = u.email;
    update public.event_staff set user_id = null
      where user_id = u.id and email = u.email;
    update public.promoters set user_id = null
      where user_id = u.id and email = u.email;
    update public.business_members set user_id = null
      where user_id = u.id and email = u.email;
    update public.ticket_orders set guest_user_id = null
      where guest_user_id = u.id and guest_email = u.email;
    update public.ticket_transfers set recipient_id = null
      where recipient_id = u.id and recipient_email = u.email;

    -- Does any row outside the auth schema still point at this account?
    v_used := false;
    for fk in
      select c.conrelid::regclass as tbl, a.attname as col
        from pg_constraint c
        join pg_class r on r.oid = c.conrelid
        join pg_namespace n on n.oid = r.relnamespace
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
       where c.contype = 'f'
         and c.confrelid in ('public.profiles'::regclass, 'auth.users'::regclass)
         and array_length(c.conkey, 1) = 1
         and n.nspname <> 'auth'
         and c.conrelid not in ('public.profiles'::regclass, 'public.signup_claims'::regclass)
    loop
      execute format('select exists (select 1 from %s where %I = $1)', fk.tbl, fk.col)
        into v_used using u.id;
      exit when v_used;
    end loop;

    if not v_used then
      delete from auth.users where id = u.id and email_confirmed_at is null;
      v_deleted := v_deleted + 1;
    end if;
  end loop;

  return v_deleted;
end $$;

revoke all on function public.purge_unconfirmed_accounts(interval, integer) from public, anon, authenticated;
grant execute on function public.purge_unconfirmed_accounts(interval, integer) to service_role;

do $$
begin
  perform cron.unschedule('purge-unconfirmed-accounts');
exception when others then null;
end $$;

-- Every day at 04:20 UTC.
select cron.schedule('purge-unconfirmed-accounts', '20 4 * * *',
  $$select public.purge_unconfirmed_accounts()$$);

-- ---------------------------------------------------------------------------
-- Email change: the same idea in the other direction. A signed-in account can
-- ask to move to any address, and Auth mails that address a confirmation
-- link. The page that receives the link verifies it only when the browser is
-- signed in to the account that asked, so an owner of the address who opens
-- such an email does not hand their address to someone else's account.
-- ---------------------------------------------------------------------------
create or replace function public.email_change_is_mine(p_token_hash text)
returns boolean
security definer set search_path = public
language sql stable as $$
  select coalesce(p_token_hash, '') <> '' and exists (
    select 1 from auth.users u
     where u.id = auth.uid()
       and p_token_hash in (u.email_change_token_new, u.email_change_token_current)
  );
$$;

revoke all on function public.email_change_is_mine(text) from public, anon;
grant execute on function public.email_change_is_mine(text) to authenticated;

reset lock_timeout;
