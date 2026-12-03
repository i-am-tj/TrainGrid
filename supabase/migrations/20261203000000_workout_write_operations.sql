-- ===========================================================================
-- Workout saves: a strict version for every distinct write (REC-03, F03)
--
-- A save carried the updated_at it was built on and the browser's device id,
-- and a stale version was accepted when that device made the last save: its
-- own save, whose reply was lost. But every tab of a browser shares the
-- device id, so one tab could silently replace what another had saved, on a
-- plain save and on a finish.
--
-- A write is now one operation with its own random id, recorded on the log:
--
--   * p_operation  this write's id. Sent again with the same content (a retry
--                  after a lost reply), it changes nothing and returns the log.
--   * p_expected_updated_at  the version it builds on, always required.
--   * p_after      ids of this screen's own earlier writes whose replies were
--                  lost. If the last write is one of those, nobody else wrote
--                  in between and the sender holds everything in it, so this
--                  write goes on top.
--
-- Anything else is a distinct edit on a stale version and is refused with
-- PT409. Not 40001, which the older check uses: PostgREST 14 retries a
-- transaction that fails with a serialization error without end, so that
-- refusal may never reach the caller.
--
-- The build that is live before this one keeps working: its columns, its
-- direct update and finish_workout with its own arguments are unchanged.
--   * finish_workout gains two parameters with defaults. The old signature is
--     replaced rather than overloaded, so a call by name stays unambiguous.
--   * Without p_operation it checks as before, device exception included. The
--     new build never calls it that way, and never records a device
--     (saved_by is null after its writes), so the exception cannot reach a
--     write of the new build.
--   * A write by the live build clears saved_operation (trigger), so it is
--     never mistaken for the operation before it.
-- Once that build is gone, a later migration can drop p_device, saved_by and
-- the unversioned path.
-- ===========================================================================

alter table public.workout_logs add column saved_operation uuid;

comment on column public.workout_logs.saved_operation is
  'Random id of the write that last saved this log, so a retry of that write is recognised. Null when the last write had none. Chosen by the client; not used for access.';
comment on column public.workout_logs.saved_by is
  'Device that last saved this log, written only by builds before saved_operation. Not used for access.';

grant update (saved_operation) on table public.workout_logs to authenticated;

-- A write that does not name a new operation is not the last one named.
create function private.clear_stale_workout_operation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.saved_operation is not distinct from old.saved_operation then
    new.saved_operation := null;
  end if;
  return new;
end;
$$;

comment on function private.clear_stale_workout_operation() is
  'Trigger function: an update that does not set a new saved_operation clears it.';

revoke all on function private.clear_stale_workout_operation() from public, anon, authenticated;

create trigger workout_logs_clear_stale_operation
  before update on public.workout_logs
  for each row execute function private.clear_stale_workout_operation();

-- ---------------------------------------------------------------------------
-- Saving progress
-- ---------------------------------------------------------------------------

create function public.save_workout(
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
         saved_by = null,
         saved_operation = p_operation
   where l.session_id = p_session_id
     and l.user_id = v_caller_id
  returning * into v_log;

  return v_log;
end;
$$;

comment on function public.save_workout(uuid, text, jsonb, text, timestamptz, uuid, uuid[]) is
  'Saves the caller''s workout progress on top of p_expected_updated_at, or of one of the caller''s own writes in p_after. A repeat of the last write changes nothing; any other stale write is refused (PT409). Runs as the caller under RLS.';

revoke execute on function public.save_workout(uuid, text, jsonb, text, timestamptz, uuid, uuid[]) from public, anon;
grant execute on function public.save_workout(uuid, text, jsonb, text, timestamptz, uuid, uuid[]) to authenticated;

-- ---------------------------------------------------------------------------
-- Finishing
-- ---------------------------------------------------------------------------

drop function public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid);

create function public.finish_workout(
  p_session_id uuid,
  p_unit text,
  p_entries jsonb,
  p_notes text,
  p_finished_at timestamptz,
  p_name text default null,
  p_expected_updated_at timestamptz default null,
  p_device uuid default null,
  p_operation uuid default null,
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
  if p_operation is not null and p_expected_updated_at is null then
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

  if p_operation is not null then
    -- A retry of the last write: the workout is already finished by it, and
    -- a quick one already named, in the same transaction.
    if v_log.saved_operation = p_operation
       and v_log.status = 'completed'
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
  elsif p_expected_updated_at is not null
     and v_log.updated_at <> p_expected_updated_at
     and (p_device is null or v_log.saved_by is distinct from p_device)
  then
    -- The check of the build before saved_operation.
    raise exception 'Workout changed since it was loaded' using errcode = '40001';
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
         saved_by = case when p_operation is null then coalesce(p_device, l.saved_by) end,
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

comment on function public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid, uuid, uuid[]) is
  'Completes the caller''s workout for a session and, for a quick session given p_name, names it and records the time trained, in one transaction. With p_operation, the version check of save_workout; without it, the one of the build before (40001, p_device). Runs as the caller under RLS.';

revoke execute on function public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid, uuid, uuid[]) from public, anon;
grant execute on function public.finish_workout(uuid, text, jsonb, text, timestamptz, text, timestamptz, uuid, uuid, uuid[]) to authenticated;
