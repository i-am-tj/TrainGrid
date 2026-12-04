-- The device check of builds before write ids is gone: a save or finish cannot
-- be accepted because of the device it names, and none goes without a version
-- and an id. How writes are checked now: 20_workout_write_operations.
-- Run with: npm run db:test
--
--   w1: active member with a workout under way
--
-- now() is fixed for the whole test transaction, so every write here leaves
-- updated_at at now(). A stale version is any other timestamp.

begin;

select plan(10);

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('00000000-0000-4000-8000-0000000000e1', 'member-w1@example.test', now(), '{}');
insert into public.profiles (id, display_name) values
  ('00000000-0000-4000-8000-0000000000e1', 'Member One');
insert into public.scheduled_sessions (id, user_id, date, name, category, duration_minutes) values
  ('30000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000e1', '2026-11-26', 'Upper body', 'strength', 45);
insert into public.workout_logs (session_id, user_id, started_at, notes) values
  ('30000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000e1', now() - interval '1 hour', 'From the other device');

-- --- What is gone ----------------------------------------------------------

select is(
  to_regprocedure('public.finish_workout(uuid, text, jsonb, text, timestamptz, text)'), null,
  'the finish without a version check is gone'
);
select is(
  to_regprocedure('public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid)'), null,
  'and the one with a device'
);
select is(
  to_regprocedure('public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid, uuid, uuid[])'), null,
  'and the one that took either a device or a write id'
);
select hasnt_column('public', 'workout_logs', 'saved_by', 'a log no longer records a device');

-- --- What members may still write ------------------------------------------

-- Both functions are SECURITY INVOKER, so they need exactly these grants.
select ok(
  (select bool_and(has_column_privilege('authenticated', 'public.workout_logs', c, 'UPDATE'))
     from unnest(array['unit', 'entries', 'notes', 'status', 'finished_at', 'saved_operation']) c),
  'members may update what save_workout and finish_workout write as them'
);
select ok(
  not has_column_privilege('authenticated', 'public.workout_logs', 'user_id', 'UPDATE')
    and not has_column_privilege('authenticated', 'public.workout_logs', 'updated_at', 'UPDATE'),
  'and still never the owner or the version'
);

-- --- The old calls, as the Data API would make them ------------------------

set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

select throws_ok(
  $$select public.finish_workout(p_session_id => '30000000-0000-4000-8000-0000000000e1', p_unit => 'kg',
      p_entries => '{"version": 1, "items": []}', p_notes => 'From this device', p_finished_at => now(),
      p_expected_updated_at => now(), p_device => '0e000000-0000-4000-8000-0000000000a1')$$,
  '42883', null, 'a finish that names a device is refused'
);
select throws_ok(
  $$select public.finish_workout(p_session_id => '30000000-0000-4000-8000-0000000000e1', p_unit => 'kg',
      p_entries => '{"version": 1, "items": []}', p_notes => 'From this device', p_finished_at => now())$$,
  '42883', null, 'and so is one without a version and an id'
);
select throws_ok(
  $$update public.workout_logs set saved_by = '0e000000-0000-4000-8000-0000000000a1'
     where session_id = '30000000-0000-4000-8000-0000000000e1'$$,
  '42703', null, 'and a plain save that records a device'
);
select results_eq(
  $$select status, notes from public.workout_logs where session_id = '30000000-0000-4000-8000-0000000000e1'$$,
  $$values ('in_progress'::text, 'From the other device'::text)$$,
  'and the log is left as it was'
);

reset role;

select * from finish();

rollback;
