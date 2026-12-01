-- Avatar origins (REC-02, HLD_REVIEW F02).
--
-- A member's picture is their own sign-in picture (ADR 002). Until now the
-- database only required https, and a member could set profiles.avatar_url
-- themselves, so a social page could make other members' browsers fetch an
-- image from any host. From here on:
--
--   * private.is_allowed_avatar_url() is the one rule: an https URL on the
--     image origin of an offered sign-in provider (Google, GitHub), with no
--     user info, port, whitespace or backslash. lib/social/avatar.ts holds the
--     same list for display, and its test checks the two match.
--   * Stored values that break the rule are cleared (initials are shown), then
--     both avatar columns check it.
--   * accept_invitation() takes the picture from the verified sign-in identity
--     rather than user-editable metadata, and it and the social copy trigger
--     keep only approved pictures, so admission never fails over a picture.
--   * Members can no longer update profiles.avatar_url. No caller in the app
--     does; only the database writes it.
--
-- The live build keeps working: it never writes either avatar column, and every
-- signature, column and policy it uses is unchanged.

-- ---------------------------------------------------------------------------
-- The rule
-- ---------------------------------------------------------------------------

create function private.is_allowed_avatar_url(url text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select url is null
      or (
        char_length(url) <= 2048
        and url ~ '^https://(lh3\.googleusercontent\.com|avatars\.githubusercontent\.com)/'
        and url !~ '[[:space:][:cntrl:]\\]'
      );
$$;

comment on function private.is_allowed_avatar_url(text) is
  'True for null or an https picture on a sign-in provider''s image origin. Kept in step with lib/social/avatar.ts.';

-- Checked by the avatar column constraints, which run as the writing role.
revoke all on function private.is_allowed_avatar_url(text) from public, anon;
grant execute on function private.is_allowed_avatar_url(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Existing values
-- ---------------------------------------------------------------------------

update public.social_profiles
   set avatar_url = null
 where not private.is_allowed_avatar_url(avatar_url);

update public.profiles
   set avatar_url = null
 where not private.is_allowed_avatar_url(avatar_url);

-- ---------------------------------------------------------------------------
-- Column checks
-- ---------------------------------------------------------------------------

alter table public.profiles
  add constraint profiles_avatar_url_origin
  check (private.is_allowed_avatar_url(avatar_url));

alter table public.social_profiles
  add constraint social_profiles_avatar_url_origin
  check (private.is_allowed_avatar_url(avatar_url));

comment on column public.profiles.avatar_url is
  'The member''s sign-in picture, set at admission when it is on an approved provider origin (private.is_allowed_avatar_url); otherwise null.';

-- ---------------------------------------------------------------------------
-- Writers
-- ---------------------------------------------------------------------------

-- The social copy: an older picture that breaks the rule becomes initials
-- rather than an error when the member turns their picture on.
create or replace function private.social_profiles_fill_avatar()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  identity_avatar text;
begin
  if new.use_identity_avatar then
    select p.avatar_url into identity_avatar from public.profiles p where p.id = new.user_id;
    new.avatar_url := case when private.is_allowed_avatar_url(identity_avatar) then identity_avatar end;
  else
    new.avatar_url := null;
  end if;
  return new;
end;
$$;

-- Keep the existing signature, caller checks and function privileges; only
-- the picture changes. It now comes from the verified Google or GitHub
-- identity that admitted the caller (auth.identities.identity_data, written
-- by Supabase Auth at sign-in), not raw_user_meta_data, which the user can
-- edit through auth.updateUser(). A missing or unapproved picture is initials.
create or replace function public.accept_invitation()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := (select auth.uid());
  caller record;
  caller_email text;
  caller_avatar text;
  invitation_id uuid;
begin
  if caller_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  -- Already an active member: nothing to do.
  if exists (select 1 from public.profiles where id = caller_id and revoked_at is null) then
    return 'member';
  end if;

  select u.email, u.email_confirmed_at, u.raw_user_meta_data
    into caller
    from auth.users u
   where u.id = caller_id;

  if not found then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  caller_email := lower(btrim(coalesce(caller.email, '')));

  if caller_email = ''
     or caller.email_confirmed_at is null
     or not exists (
       select 1
         from auth.identities i
        where i.user_id = caller_id
          and i.provider in ('google', 'github')
          and i.email = caller_email
     )
  then
    return 'unverified_email';
  end if;

  select i.id
    into invitation_id
    from public.invitations i
   where i.email = caller_email
     and i.revoked_at is null
     -- Active members returned above. Every new admission needs an unused invite,
     -- including when the previously invited auth account has been deleted.
     and i.accepted_at is null
   for update;

  if not found then
    return 'not_invited';
  end if;

  -- The first approved picture of the most recently used matching identity.
  select pic.url
    into caller_avatar
    from auth.identities i
   cross join lateral unnest(array[
     i.identity_data ->> 'avatar_url',
     i.identity_data ->> 'picture'
   ]) with ordinality as pic(url, n)
   where i.user_id = caller_id
     and i.provider in ('google', 'github')
     and i.email = caller_email
     and pic.url is not null
     and private.is_allowed_avatar_url(pic.url)
   order by i.last_sign_in_at desc nulls last, i.created_at desc, pic.n
   limit 1;

  -- New member, or a revoked member invited again (their data is kept).
  insert into public.profiles (id, display_name, avatar_url)
  values (
    caller_id,
    left(nullif(btrim(coalesce(
      caller.raw_user_meta_data ->> 'full_name',
      caller.raw_user_meta_data ->> 'name',
      ''
    )), ''), 200),
    caller_avatar
  )
  on conflict (id) do update set revoked_at = null;

  update public.invitations
     set accepted_at = now(),
         accepted_by = caller_id
   where id = invitation_id;

  return 'member';
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants: only the database writes the picture
-- ---------------------------------------------------------------------------

revoke update (avatar_url) on public.profiles from authenticated;
