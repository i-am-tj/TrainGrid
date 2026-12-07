-- The size limit on a workout's sets, as the app mirrors it (REC-05,
-- HLD_REVIEW F05). lib/workouts/model.ts (MAX_ENTRIES_BYTES,
-- storedEntriesBytes) measures the same jsonb text form against the same
-- number; if this constraint changes, change those too.
-- Run with: npm run db:test

begin;
select plan(3);

select is(
  (select pg_get_constraintdef(oid) from pg_constraint
    where conrelid = 'public.workout_logs'::regclass and conname = 'workout_logs_entries_size'),
  'CHECK ((octet_length((entries)::text) <= 200000))',
  'workout_logs_entries_size limits the jsonb text form to 200000 bytes'
);

-- The jsonb text form has a space after every comma and colon, so it is
-- longer than the compact JSON a client sends.
select is(
  octet_length('{"version":1,"items":[{"name":"E0","sets":[{"weight":0,"reps":0,"done":false}]}]}'::jsonb::text),
  92,
  'jsonb text is measured with its spaces (compact JSON: 81 bytes)'
);

-- Multi-byte text counts in bytes; control characters print escaped (\u0001: 6 bytes).
select is(
  octet_length('{"name":"é\u0001"}'::jsonb::text),
  20,
  'bytes, not characters, with escapes as printed'
);

select * from finish();
rollback;
