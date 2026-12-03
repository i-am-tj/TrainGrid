-- Every distinct workout save or finish needs the version it builds on; a
-- write sent again after a lost reply is recognised by its own id (REC-03).
-- Run with: npm run db:test
--
--   w1: active member with a planned (p) and a quick (q) workout under way
--   w2: another active member
--   w3: not a member
--
-- now() is fixed for the whole test transaction, so every write here leaves
-- updated_at at now(). A stale version is any other timestamp.

begin;

select plan(37);

insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('00000000-0000-4000-8000-0000000000f1', 'member-o1@example.test', now(), '{}'),
  ('00000000-0000-4000-8000-0000000000f2', 'member-o2@example.test', now(), '{}'),
  ('00000000-0000-4000-8000-0000000000f3', 'member-o3@example.test', now(), '{}');
insert into public.profiles (id, display_name) values
  ('00000000-0000-4000-8000-0000000000f1', 'Member One'),
  ('00000000-0000-4000-8000-0000000000f2', 'Member Two');
insert into public.scheduled_sessions (id, user_id, date, name, category, duration_minutes, origin) values
  ('30000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000f1', '2026-12-03', 'Upper body', 'strength', 45, 'planned'),
  ('30000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000f1', '2026-12-03', 'Quick lift', 'strength', null, 'quick');
insert into public.workout_logs (session_id, user_id, started_at) values
  ('30000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000f1', now() - interval '1 hour'),
  ('30000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000f1', now() - interval '1 hour');

-- Short names for the calls below. `stale` is a version the log is not at.
create function pg_temp.save(p_notes text, p_operation uuid, p_after uuid[] default '{}', p_stale boolean default false)
returns public.workout_logs language sql as $$
  select public.save_workout('30000000-0000-4000-8000-0000000000f1', 'kg', '{"version": 1, "items": []}', p_notes,
    case when p_stale then now() - interval '1 minute' else now() end, p_operation, p_after);
$$;
create function pg_temp.finish(p_notes text, p_operation uuid, p_after uuid[] default '{}', p_stale boolean default false,
  p_session uuid default '30000000-0000-4000-8000-0000000000f1', p_name text default null, p_finished timestamptz default now())
returns public.workout_logs language sql as $$
  select public.finish_workout(p_session, 'kg', '{"version": 1, "items": []}', p_notes, p_finished, p_name,
    case when p_stale then now() - interval '1 minute' else now() end, null, p_operation, p_after);
$$;
create function pg_temp.op(p_number int) returns uuid language sql as $$
  select ('0f000000-0000-4000-8000-' || lpad(p_number::text, 12, '0'))::uuid;
$$;
create function pg_temp.log(out notes text, out operation uuid, out status text) language sql as $$
  select l.notes, l.saved_operation, l.status from public.workout_logs l where l.session_id = '30000000-0000-4000-8000-0000000000f1';
$$;

-- --- Shape -----------------------------------------------------------------

select is(
  (select count(*)::int from pg_proc where proname in ('finish_workout', 'save_workout') and pronamespace = 'public'::regnamespace),
  2,
  'one finish_workout and one save_workout: no ambiguous overload'
);
select is(
  (select count(*)::int from pg_proc where proname in ('finish_workout', 'save_workout') and pronamespace = 'public'::regnamespace and prosecdef),
  0,
  'both run as the caller (SECURITY INVOKER)'
);
select ok(
  has_function_privilege('authenticated', 'public.save_workout(uuid, text, jsonb, text, timestamptz, uuid, uuid[])', 'execute')
    and not has_function_privilege('anon', 'public.save_workout(uuid, text, jsonb, text, timestamptz, uuid, uuid[])', 'execute'),
  'save_workout is for signed-in callers only'
);
select ok(
  has_function_privilege('authenticated', 'public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid, uuid, uuid[])', 'execute')
    and not has_function_privilege('anon', 'public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid, uuid, uuid[])', 'execute'),
  'and so is finish_workout'
);
select ok(
  not has_function_privilege('authenticated', 'private.clear_stale_workout_operation()', 'execute'),
  'the trigger function is not callable'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);

-- --- Saving ----------------------------------------------------------------

select throws_ok(
  $$select public.save_workout('30000000-0000-4000-8000-0000000000f1', 'kg', '{"version": 1, "items": []}', '', null, pg_temp.op(1))$$,
  '22023', 'version and operation are required', 'no save without a version'
);
select throws_ok(
  $$select public.save_workout('30000000-0000-4000-8000-0000000000f1', 'kg', '{"version": 1, "items": []}', '', now(), null)$$,
  '22023', 'version and operation are required', 'nor without an id'
);
select is((pg_temp.save('First', pg_temp.op(1))).notes, 'First', 'a save on the current version applies');
select is((select operation from pg_temp.log()), pg_temp.op(1), 'and records its id');
select is(
  (select saved_by from public.workout_logs where session_id = '30000000-0000-4000-8000-0000000000f1'), null,
  'and no device, so an older build''s device exception cannot match it'
);

select throws_ok(
  $$select pg_temp.save('Second', pg_temp.op(2), '{}', true)$$,
  'PT409', 'Workout changed since it was loaded', 'a distinct save on a stale version is refused, not retried by the Data API'
);
select throws_ok(
  $$select pg_temp.save('Second', pg_temp.op(2), array[pg_temp.op(9)], true)$$,
  'PT409', null, 'also when it follows a write that is not the last one'
);
select throws_ok(
  $$select pg_temp.save('Second', pg_temp.op(2), null, true)$$,
  'PT409', null, 'and when it lists nothing at all'
);
select throws_ok(
  $$select pg_temp.save('Different', pg_temp.op(1), '{}', true)$$,
  'PT409', null, 'the last write''s id with other content is a distinct edit'
);
select results_eq(
  'select notes, operation from pg_temp.log()', $$values ('First'::text, pg_temp.op(1))$$,
  'the first save is left as it was'
);

-- The log has moved on from the version the sender knows, by its own write.
select is((pg_temp.save('First', pg_temp.op(1), '{}', true)).notes, 'First', 'the same write again is not a conflict');
select is((select operation from pg_temp.log()), pg_temp.op(1), 'and leaves the log as it was');
select is(
  (pg_temp.save('Third', pg_temp.op(3), array[pg_temp.op(1), pg_temp.op(2)], true)).notes, 'Third',
  'a further edit goes on top of the sender''s own unconfirmed write'
);
select throws_ok(
  $$select pg_temp.save('First', pg_temp.op(1), '{}', true)$$,
  'PT409', null, 'after which the earlier write, arriving late, is refused'
);
select throws_ok(
  $$select pg_temp.save('Fourth', pg_temp.op(4), array[pg_temp.op(1), pg_temp.op(2)], true)$$,
  'PT409', null, 'and so is another edit on top of the same one'
);

-- --- A write that names no operation ---------------------------------------

update public.workout_logs set notes = 'Older build' where session_id = '30000000-0000-4000-8000-0000000000f1';
select is((select operation from pg_temp.log()), null, 'an update without an id clears the last one');
select throws_ok(
  $$select pg_temp.save('Fifth', pg_temp.op(5), array[pg_temp.op(3)], true)$$,
  'PT409', null, 'so nothing is put on top of it by mistake'
);
select is((pg_temp.save('Third', pg_temp.op(3))).notes, 'Third', 'set up: the log is at a known write again');
select is(
  (public.finish_workout('30000000-0000-4000-8000-0000000000f1', 'kg', '{"version": 1, "items": []}', 'Older finish', now(), null, now(),
     '0f000000-0000-4000-8000-0000000000d1')).saved_operation,
  null,
  'a finish without an id clears it too'
);
select throws_ok(
  $$select pg_temp.save('Sixth', pg_temp.op(6), array[pg_temp.op(3)], true)$$,
  'PT409', null, 'a finish by an older build is never overwritten either'
);

reset role;
update public.workout_logs set status = 'in_progress', finished_at = null, notes = '' where session_id = '30000000-0000-4000-8000-0000000000f1';
set local role authenticated;

-- --- Finishing -------------------------------------------------------------

select throws_ok(
  $$select public.finish_workout('30000000-0000-4000-8000-0000000000f1', 'kg', '{"version": 1, "items": []}', '', now(), null, null, null, pg_temp.op(10))$$,
  '22023', 'version and operation are required', 'no finish with an id but no version'
);
select is((pg_temp.save('By the first tab', pg_temp.op(10))).notes, 'By the first tab', 'set up: the first tab saves');
select throws_ok(
  $$select pg_temp.finish('By the second tab', pg_temp.op(11), '{}', true)$$,
  'PT409', 'Workout changed since it was loaded', 'a distinct finish on a stale version is refused'
);
select throws_ok(
  $$select pg_temp.finish('By the first tab', pg_temp.op(10), '{}', true)$$,
  'PT409', null, 'a save''s id does not pass for a finish'
);
select results_eq(
  'select notes, status from pg_temp.log()', $$values ('By the first tab'::text, 'in_progress'::text)$$,
  'the save stays and the workout is not finished'
);
select is(
  (pg_temp.finish('Done', pg_temp.op(12), array[pg_temp.op(10)], true, p_finished => now() - interval '30 minutes')).finished_at,
  now() - interval '30 minutes',
  'a finish goes on top of the sender''s own unconfirmed save'
);
select results_eq(
  $$select (f).finished_at, (f).saved_operation from pg_temp.finish('Done', pg_temp.op(12), '{}', true) f$$,
  $$values (now() - interval '30 minutes', pg_temp.op(12))$$,
  'the same finish again is not a conflict and keeps its time'
);
select is((pg_temp.save('Done, edited', pg_temp.op(13), array[pg_temp.op(12)], true)).status, 'completed',
  'an edit after a finish whose reply was lost goes on top of it');

select is(
  (pg_temp.finish('', pg_temp.op(20), p_session => '30000000-0000-4000-8000-0000000000f2', p_name => 'Evening lift',
     p_finished => now() - interval '20 minutes')).status, 'completed', 'a quick workout finishes');
update public.scheduled_sessions set name = 'Renamed since' where id = '30000000-0000-4000-8000-0000000000f2';
select lives_ok(
  $$select pg_temp.finish('', pg_temp.op(20), '{}', true, '30000000-0000-4000-8000-0000000000f2', 'Evening lift')$$,
  'the same quick finish again is not a conflict'
);
select results_eq(
  $$select name, duration_minutes from public.scheduled_sessions where id = '30000000-0000-4000-8000-0000000000f2'$$,
  $$values ('Renamed since'::text, 40)$$,
  'and has no second effect on the session'
);

-- --- Other members ---------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000f2", "role": "authenticated"}', true);
select throws_ok(
  $$select pg_temp.save('Hijack', pg_temp.op(13))$$,
  'P0002', 'Workout not found', 'another member''s workout is not found, whatever id is sent'
);

reset role;
select * from finish();
rollback;
