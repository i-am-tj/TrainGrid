-- ===========================================================================
-- Workout saves: the device check is gone (after REC-03, F03)
--
-- 20261203000000_workout_write_operations gave each write its own id and left
-- the path of the build before it in place, because that build was still
-- live. It no longer is, so this removes:
--
--   * finish_workout without p_operation, its 40001 refusal and p_device.
--     p_expected_updated_at and p_operation are now required, as they are in
--     save_workout.
--   * workout_logs.saved_by, which only that path read. save_workout and
--     finish_workout still set it to null, so both are recreated first.
--
-- The build that is live before this one (de7ea11) keeps working: it always
-- sends p_expected_updated_at and p_operation, by name, and never names
-- saved_by. Its readiness check does list saved_by, though, so
-- /api/health answers 503 ("behind") from the moment this is applied until
-- the next build is deployed. Builds before de7ea11 cannot save or finish a
-- workout on this schema, so they are no longer a rollback target.
--
-- Members keep their column UPDATE grants on workout_logs: both functions are
-- SECURITY INVOKER, so their row lock and update run with the caller's own
-- grants, under RLS. A member can therefore still update their own log
-- without a version; the app never does, and the trigger
-- workout_logs_clear_stale_operation stays so that such a write is never
-- mistaken for the operation before it.
-- ===========================================================================

create or replace function public.save_workout(
  p_session_id uuid,
  p_unit text,
  p_entries jsonb,
  p_notes text,
  p_expected_updated_at timestamptz,
  p_operation uuid,
  p_after uuid[] default '{}'
)
returns public.workout_logs
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_log public.workout_logs;
begin
  if v_caller_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_expected_updated_at is null or p_operation is null then
    raise exception 'version and operation are required' using errcode = '22023';
  end if;

  select * into v_log
    from public.workout_logs l
   where l.session_id = p_session_id
     and l.user_id = v_caller_id
     for update;
  if not found then
    raise exception 'Workout not found' using errcode = 'P0002';
  end if;

  -- A retry of the last write: it is already here.
  if v_log.saved_operation = p_operation
     and v_log.unit = p_unit
     and v_log.entries = p_entries
     and v_log.notes = p_notes
  then
    return v_log;
  end if;

  -- The row lock above makes this check and the update below one step.
  if v_log.updated_at <> p_expected_updated_at
     and not coalesce(v_log.saved_operation = any (p_after), false)
  then
    raise exception 'Workout changed since it was loaded' using errcode = 'PT409';
  end if;

  update public.workout_logs l
     set unit = p_unit,
         entries = p_entries,
         notes = p_notes,
         saved_operation = p_operation
   where l.session_id = p_session_id
     and l.user_id = v_caller_id
  returning * into v_log;

  return v_log;
end;
$$;

drop function public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid, uuid, uuid[]);

create function public.finish_workout(
  p_session_id uuid,
  p_unit text,
  p_entries jsonb,
  p_notes text,
  p_finished_at timestamptz,
  p_expected_updated_at timestamptz,
  p_operation uuid,
  p_name text default null,
  p_after uuid[] default '{}'
)
returns public.workout_logs
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_log public.workout_logs;
  v_finished timestamptz;
begin
  if v_caller_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_expected_updated_at is null or p_operation is null then
    raise exception 'version and operation are required' using errcode = '22023';
  end if;

  select * into v_log
    from public.workout_logs l
   where l.session_id = p_session_id
     and l.user_id = v_caller_id
     for update;
  if not found then
    raise exception 'Workout not found' using errcode = 'P0002';
  end if;

  -- A retry of the last write: the workout is already finished by it, and a
  -- quick one already named, in the same transaction.
  if v_log.saved_operation = p_operation
     and v_log.status = 'completed'
     and v_log.unit = p_unit
     and v_log.entries = p_entries
     and v_log.notes = p_notes
  then
    return v_log;
  end if;

  -- The row lock above makes this check and the update below one step. Not
  -- 40001: PostgREST 14 retries serialization failures without end.
  if v_log.updated_at <> p_expected_updated_at
     and not coalesce(v_log.saved_operation = any (p_after), false)
  then
    raise exception 'Workout changed since it was loaded' using errcode = 'PT409';
  end if;

  -- The moment the member tapped Finish (it may arrive later, after a dropped
  -- connection), kept within (started, now]. Finishing again after editing
  -- keeps the first finish time.
  v_finished := coalesce(
    v_log.finished_at,
    greatest(
      v_log.started_at + interval '1 millisecond',
      least(coalesce(p_finished_at, now()), now())
    )
  );

  update public.workout_logs l
     set unit = p_unit,
         entries = p_entries,
         notes = p_notes,
         status = 'completed',
         finished_at = v_finished,
         saved_operation = p_operation
   where l.session_id = p_session_id
     and l.user_id = v_caller_id
  returning * into v_log;

  -- A quick workout takes the name given at the finish and the time actually
  -- trained. Planned sessions keep their own name and planned duration.
  if p_name is not null then
    update public.scheduled_sessions s
       set name = p_name,
           duration_minutes = least(1440, greatest(1,
             round(extract(epoch from (v_log.finished_at - v_log.started_at)) / 60)::integer))
     where s.id = p_session_id
       and s.user_id = v_caller_id
       and s.origin = 'quick';
  end if;

  return v_log;
end;
$$;

comment on function public.finish_workout(uuid, text, jsonb, text, timestamptz, timestamptz, uuid, text, uuid[]) is
  'Completes the caller''s workout for a session and, for a quick session given p_name, names it and records the time trained, in one transaction. Same version check as save_workout (PT409). Runs as the caller under RLS.';

revoke execute on function public.finish_workout(uuid, text, jsonb, text, timestamptz, timestamptz, uuid, text, uuid[]) from public, anon;
grant execute on function public.finish_workout(uuid, text, jsonb, text, timestamptz, timestamptz, uuid, text, uuid[]) to authenticated;

-- Nothing writes or reads it any more. Its column grants go with it.
alter table public.workout_logs drop column saved_by;
