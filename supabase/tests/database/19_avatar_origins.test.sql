-- Avatar origins (REC-02): a picture is only ever an https URL on a sign-in
-- provider's image origin, whoever writes it. Run with: npm run db:test
-- Pairs with 12_social.test.sql (the social copy) and lib/social/avatar.test.ts
-- (the same rule for display).
--
--   ada : member, Google picture
--   bea : member, no picture yet
--   gus : invited GitHub user whose identity carries an off-origin picture and
--         whose editable metadata carries an approved-host one (not theirs)
--   hal : invited Google user whose identity has only a `picture` claim

begin;

select plan(38);

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('00000000-0000-4000-8000-0000000a0a01', 'ada-avatar@example.test', now(), '{}'),
  ('00000000-0000-4000-8000-0000000a0b01', 'bea-avatar@example.test', now(), '{}'),
  ('00000000-0000-4000-8000-0000000a0c01', 'gus-avatar@example.test', now(),
   '{"full_name": "Gus", "avatar_url": "https://avatars.githubusercontent.com/u/666?v=4"}'),
  ('00000000-0000-4000-8000-0000000a0d01', 'hal-avatar@example.test', now(),
   '{"full_name": "Hal", "avatar_url": "https://avatars.githubusercontent.com/u/667?v=4"}');

insert into auth.identities (provider_id, user_id, provider, identity_data) values
  ('gh-avatar-gus', '00000000-0000-4000-8000-0000000a0c01', 'github',
   '{"email": "gus-avatar@example.test", "avatar_url": "https://tracker.example.test/pixel.png"}'),
  ('g-avatar-hal', '00000000-0000-4000-8000-0000000a0d01', 'google',
   '{"email": "hal-avatar@example.test", "picture": "https://lh3.googleusercontent.com/a/hal=s96-c"}');

insert into public.invitations (email) values ('gus-avatar@example.test'), ('hal-avatar@example.test');

insert into public.profiles (id, display_name, avatar_url) values
  ('00000000-0000-4000-8000-0000000a0a01', 'Ada', 'https://lh3.googleusercontent.com/a/ada=s96-c'),
  ('00000000-0000-4000-8000-0000000a0b01', 'Bea', null);

-- ===========================================================================
-- The rule
-- ===========================================================================

select ok(private.is_allowed_avatar_url(null), 'no picture is allowed');
select ok(private.is_allowed_avatar_url('https://lh3.googleusercontent.com/a/x=s96-c'), 'a Google picture is allowed');
select ok(private.is_allowed_avatar_url('https://avatars.githubusercontent.com/u/1?v=4'), 'a GitHub picture is allowed');

select ok(not private.is_allowed_avatar_url(bad), format('refused: %s', bad))
  from (values
    ('https://evil.example.test/x.png'),
    ('https://lh3.googleusercontent.com.evil.test/a'),
    ('https://evil-avatars.githubusercontent.com/u/1'),
    ('https://lh4.googleusercontent.com/a/x'),
    ('https://lh3.googleusercontent.com@evil.test/a'),
    ('https://user@lh3.googleusercontent.com/a'),
    ('https://lh3.googleusercontent.com:443/a'),
    ('http://lh3.googleusercontent.com/a'),
    ('HTTPS://LH3.GOOGLEUSERCONTENT.COM/a'),
    ('https://lh3.googleusercontent.com'),
    ('https://lh3xgoogleusercontent.com/a'),
    ('https://lh3.googleusercontent.com\@evil.test/a'),
    ('javascript:alert(1)')
  ) v(bad);

select ok(not private.is_allowed_avatar_url(E'https://lh3.googleusercontent.com/a\n'), 'refused: a trailing newline');
select ok(not private.is_allowed_avatar_url(E'https://lh3.googleusercontent.com/a\tb'), 'refused: a tab');
select ok(
  not private.is_allowed_avatar_url('https://lh3.googleusercontent.com/' || repeat('a', 2048)),
  'refused: longer than 2048 characters'
);

select ok(
  not has_function_privilege('anon', 'private.is_allowed_avatar_url(text)', 'execute'),
  'anon cannot call the rule'
);

-- ===========================================================================
-- Members cannot write the base picture
-- ===========================================================================

select ok(
  not has_column_privilege('authenticated', 'public.profiles', 'avatar_url', 'update'),
  'members have no update grant on profiles.avatar_url'
);
select ok(
  has_column_privilege('authenticated', 'public.profiles', 'display_name', 'update'),
  'members keep their display name grant'
);

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000a0b01", "role": "authenticated"}', true);
set local role authenticated;
select throws_ok(
  $$update public.profiles set avatar_url = 'https://evil.example.test/x.png' where id = auth.uid()$$,
  '42501', null, 'a member cannot point their base picture at another host'
);
select throws_ok(
  $$update public.profiles set avatar_url = 'https://lh3.googleusercontent.com/a/other' where id = auth.uid()$$,
  '42501', null, 'a member cannot set their base picture at all'
);
select lives_ok(
  $$update public.profiles set display_name = 'Bea B' where id = auth.uid()$$,
  'a member still updates their display name'
);
reset role;

-- ===========================================================================
-- Column checks hold for every writer, the service role included
-- ===========================================================================

set local role service_role;
select throws_ok(
  $$update public.profiles set avatar_url = 'https://evil.example.test/x.png' where id = '00000000-0000-4000-8000-0000000a0b01'$$,
  '23514', null, 'profiles.avatar_url refuses an unapproved origin'
);
select lives_ok(
  $$update public.profiles set avatar_url = 'https://avatars.githubusercontent.com/u/2?v=4' where id = '00000000-0000-4000-8000-0000000a0b01'$$,
  'profiles.avatar_url accepts a provider picture'
);
reset role;

-- ===========================================================================
-- The social copy
-- ===========================================================================

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000a0a01", "role": "authenticated"}', true);
set local role authenticated;
select lives_ok(
  $$insert into public.social_profiles (username, display_name, use_identity_avatar) values ('ada_avatar', 'Ada', true)$$,
  'ada turns her picture on'
);
select is(
  (select avatar_url from public.social_profiles where username = 'ada_avatar'),
  'https://lh3.googleusercontent.com/a/ada=s96-c',
  'the social picture is copied from the approved sign-in picture'
);
select throws_ok(
  $$update public.social_profiles set avatar_url = 'https://evil.example.test/x.png' where username = 'ada_avatar'$$,
  '42501', null, 'the social picture still cannot be written directly'
);
reset role;

set local role service_role;
select throws_ok(
  $$update public.social_profiles set avatar_url = 'https://evil.example.test/x.png' where username = 'ada_avatar'$$,
  '23514', null, 'social_profiles.avatar_url refuses an unapproved origin'
);
reset role;

-- ===========================================================================
-- Admission keeps only an approved picture
-- ===========================================================================

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000a0c01", "role": "authenticated"}', true);
set local role authenticated;
select is(public.accept_invitation(), 'member', 'an invited user with an off-origin picture is still admitted');
reset role;
select results_eq(
  $$select display_name, avatar_url from public.profiles where id = '00000000-0000-4000-8000-0000000a0c01'$$,
  $$values ('Gus'::text, null::text)$$,
  'the identity''s off-origin picture is dropped and the editable metadata is ignored: initials are shown'
);

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000a0c01", "role": "authenticated"}', true);
set local role authenticated;
select lives_ok(
  $$insert into public.social_profiles (username, display_name, use_identity_avatar) values ('gus_avatar', 'Gus', true)$$,
  'gus can still turn the picture option on'
);
select is(
  (select avatar_url from public.social_profiles where username = 'gus_avatar'),
  null,
  'with no approved picture the social profile shows initials'
);
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000a0d01", "role": "authenticated"}', true);
set local role authenticated;
select is(public.accept_invitation(), 'member', 'hal is admitted');
reset role;
select is(
  (select avatar_url from public.profiles where id = '00000000-0000-4000-8000-0000000a0d01'),
  'https://lh3.googleusercontent.com/a/hal=s96-c',
  'a Google identity''s picture claim is used, not the editable metadata'
);

-- ===========================================================================
-- No stored value breaks the rule
-- ===========================================================================

select is(
  (select count(*)::int from public.profiles where not private.is_allowed_avatar_url(avatar_url))
  + (select count(*)::int from public.social_profiles where not private.is_allowed_avatar_url(avatar_url)),
  0,
  'every stored picture is on an approved origin'
);

select * from finish();

rollback;
