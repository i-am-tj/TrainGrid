import { z } from "zod";
import type { Json, Tables } from "@/lib/database.types";
import {
  EMPTY_ENTRIES,
  MAX_ENTRIES_BYTES,
  QUICK_WORKOUT_NAMES,
  WEIGHT_UNITS,
  latestPerformances,
  storedEntriesBytes,
  workoutEntriesSchema,
  workoutProgressSchema,
  type PreviousPerformance,
  type ReadableWorkoutLog,
  type WeightUnit,
  type WorkoutEntries,
  type WorkoutLog,
  type WorkoutProgress,
} from "@/lib/workouts/model";
import { MAX_AFTER } from "@/lib/workouts/writes";
import { DataError, type Db } from "./model";
import { categorySchema, idSchema, isoDateSchema } from "./schemas";
import { validate } from "./validate";

/**
 * The signed-in member's workout logs: one per scheduled session.
 *
 * Every query is narrowed to `user_id = userId` here AND restricted by Row
 * Level Security (own rows, active membership). The database functions
 * (start_quick_workout, save_workout, finish_workout) run as the caller under
 * the same policies and act only on the caller's rows. `userId` comes from the
 * verified session only. The owner is never written from here: the column
 * defaults to the caller in the database.
 */

const LOG_COLUMNS = "id, session_id, status, started_at, finished_at, unit, entries, notes, updated_at";

type LogRow = Pick<
  Tables<"workout_logs">,
  "id" | "session_id" | "status" | "started_at" | "finished_at" | "unit" | "entries" | "notes" | "updated_at"
>;

const NOT_FOUND = () => new DataError("not_found", "Workout not found.");

/**
 * The workout was saved somewhere else (another tab or device) after the
 * sender last saw it. Carries that newer version, so the member can choose
 * which one to keep.
 */
export class WorkoutConflictError extends Error {
  constructor(readonly latest: ReadableWorkoutLog) {
    super("The workout was changed somewhere else.");
    this.name = "WorkoutConflictError";
  }
}

/**
 * The stored sets cannot be read (REC-04), so nothing may be saved over them:
 * a save would replace the member's record with whatever the screen showed.
 * The original stays as it is until the member discards it themselves.
 */
export class UnreadableWorkoutError extends Error {
  constructor() {
    super("The saved sets of this workout can't be read.");
    this.name = "UnreadableWorkoutError";
  }
}

/**
 * The sets take more room than the database stores for one workout
 * (MAX_ENTRIES_BYTES, measured as it measures them). Sending them again
 * cannot help: the member has to remove sets or exercises first.
 */
export class WorkoutTooLargeError extends DataError {
  constructor() {
    super("invalid", "This workout is too big to save. Remove some sets or exercises.");
    this.name = "WorkoutTooLargeError";
  }
}

/**
 * How a write checks that it is not overwriting somebody else's save.
 *
 *   expectedUpdatedAt  the log's version (`updated_at`) the write builds on
 *   operation          the write's own random id, recorded as `saved_operation`
 *   after              ids of the sender's earlier writes on that version whose
 *                      replies never arrived
 *
 * The write applies if the log is still at that version, or if its last write
 * is one of `after`: the sender's own, so nothing of anybody else's is lost.
 * If its last write is this very operation with the same content, it is a
 * retry and changes nothing. Otherwise it throws WorkoutConflictError with
 * the newer log.
 */
export type WriteCheck = { expectedUpdatedAt: unknown; operation?: unknown; after?: unknown };

/** A version the server handed out (`updated_at`), sent back unchanged. */
const versionSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/, "Unknown version.");

const afterSchema = z.array(idSchema).max(MAX_AFTER);

function writeCheck(raw: WriteCheck) {
  return {
    p_expected_updated_at: validate(versionSchema, raw.expectedUpdatedAt),
    // A write without an id cannot be recognised if it is sent again, but is checked the same.
    p_operation: raw.operation === undefined ? crypto.randomUUID() : validate(idSchema, raw.operation),
    p_after: raw.after === undefined ? [] : validate(afterSchema, raw.after),
  };
}

/** Refuses sets the database would refuse as too large, measured as it measures them. */
function checkSize(entries: WorkoutEntries): void {
  if (storedEntriesBytes(entries) > MAX_ENTRIES_BYTES) throw new WorkoutTooLargeError();
}

/**
 * A write the database refused for good: SQLSTATE class 22 (data exception,
 * such as text jsonb cannot hold) or 23 (a check or other constraint). The
 * same write would be refused again, so it is invalid, never "try again
 * later". Anything else (no connection, a timeout, a 5xx) may pass next time.
 */
function refusedForGood(error: { code?: string }): boolean {
  return /^2[23][0-9A-Z]{3}$/.test(error.code ?? "");
}

const REFUSED = () => new DataError("invalid", "TrainGrid can't store these changes.");

/** What save_workout and finish_workout refuse a stale write with. */
const STALE_WRITE = "PT409";

/** After a refused write: the log as it is now, or not found. */
async function conflictOrNotFound(db: Db, userId: string, id: string): Promise<never> {
  const latest = await getWorkoutLog(db, userId, id);
  if (!latest) throw NOT_FOUND();
  if (latest.entries === null) throw new UnreadableWorkoutError();
  throw new WorkoutConflictError({ ...latest, entries: latest.entries });
}

/**
 * The stored sets, or null when they cannot be read: a legacy or incompatible
 * document passes the database's envelope checks (object, version 1, an
 * items array) but not every field. Never read as "no sets" (REC-04).
 */
export function readEntries(value: Json): WorkoutEntries | null {
  const parsed = workoutEntriesSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Refuses a write over a log whose stored sets cannot be read. Read first, in
 * its own request: save_workout and finish_workout would otherwise replace
 * the document with what the screen sent. Only the app writes entries, and it
 * only writes readable ones, so a log cannot become unreadable in between.
 */
async function refuseUnreadable(db: Db, userId: string, id: string): Promise<void> {
  const { data, error } = await db
    .from("workout_logs")
    .select("entries")
    .eq("session_id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error("Could not save the workout.");
  // No log: the write itself says not found.
  if (data && readEntries(data.entries) === null) throw new UnreadableWorkoutError();
}

function entriesToJson(entries: WorkoutEntries): NonNullable<Json> {
  return entries as unknown as NonNullable<Json>;
}

function unitOf(value: string): WeightUnit {
  return value === "lb" ? "lb" : "kg";
}

export function logFromRow(row: LogRow): WorkoutLog {
  return {
    id: row.id,
    sessionId: row.session_id,
    status: row.status === "completed" ? "completed" : "in_progress",
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    unit: unitOf(row.unit),
    entries: readEntries(row.entries),
    notes: row.notes,
    updatedAt: row.updated_at,
  };
}

function sessionId(raw: unknown): string {
  const id = idSchema.safeParse(raw);
  if (!id.success) throw NOT_FOUND();
  return id.data;
}

export async function getWorkoutLog(db: Db, userId: string, rawSessionId: unknown): Promise<WorkoutLog | null> {
  const id = idSchema.safeParse(rawSessionId);
  if (!id.success) return null;
  const { data, error } = await db
    .from("workout_logs")
    .select(LOG_COLUMNS)
    .eq("session_id", id.data)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error("Could not load the workout.");
  return data ? logFromRow(data) : null;
}

/**
 * Starts the workout for one of the member's sessions, or returns the one
 * already started (a second tap, or another device), as it is stored, even
 * when its sets cannot be read. The insert policy refuses a session that is
 * not the caller's own.
 */
export async function startWorkout(
  db: Db,
  userId: string,
  rawSessionId: unknown,
  input: WorkoutProgress,
): Promise<WorkoutLog> {
  const id = sessionId(rawSessionId);
  const parsed = validate(workoutProgressSchema, input);
  checkSize(parsed.entries);

  const existing = await getWorkoutLog(db, userId, id);
  if (existing) return existing;

  const { data, error } = await db
    .from("workout_logs")
    .insert({
      session_id: id,
      unit: parsed.unit,
      entries: entriesToJson(parsed.entries),
      notes: parsed.notes,
    })
    .select(LOG_COLUMNS)
    .single();
  if (error) {
    // Started at the same moment elsewhere: use that one.
    if (error.code === "23505") {
      const raced = await getWorkoutLog(db, userId, id);
      if (raced) return raced;
    }
    // The policy refuses sessions that are not the member's own.
    if (error.code === "42501") throw NOT_FOUND();
    if (refusedForGood(error)) throw REFUSED();
    throw new Error("Could not start the workout.");
  }
  return logFromRow(data);
}

/**
 * Saves progress (sets, unit, notes) on top of the version in `check` and
 * returns the new version (`updated_at`). Refuses to overwrite a newer save
 * from somewhere else (WriteCheck), or stored sets that cannot be read
 * (UnreadableWorkoutError).
 */
export async function saveWorkout(
  db: Db,
  userId: string,
  rawSessionId: unknown,
  input: WorkoutProgress,
  check: WriteCheck,
): Promise<string> {
  const id = sessionId(rawSessionId);
  const parsed = validate(workoutProgressSchema, input);
  checkSize(parsed.entries);
  await refuseUnreadable(db, userId, id);
  const { data, error } = await db.rpc("save_workout", {
    p_session_id: id,
    p_unit: parsed.unit,
    p_entries: entriesToJson(parsed.entries),
    p_notes: parsed.notes,
    ...writeCheck(check),
  });
  if (error) {
    if (error.code === "P0002") throw NOT_FOUND();
    if (error.code === STALE_WRITE) return conflictOrNotFound(db, userId, id);
    if (refusedForGood(error)) throw REFUSED();
    throw new Error("Could not save the workout.");
  }
  return data.updated_at;
}

const quickNameSchema = z.string().trim().min(1, "Name your workout.").max(200, "Keep the name to 200 characters.");

/**
 * Saves the final state and marks the workout completed, in one call to the
 * database. `finishedAt` is the moment the member tapped Finish (it may reach
 * the server later, after a dropped connection); the database keeps it within
 * (started, now]. Finishing again after editing keeps the first finish time.
 *
 * For a quick workout, `name` is the name given at the finish: the session
 * takes it and the time actually trained in the same transaction, so a
 * workout is never left finished under its placeholder name (F18).
 *
 * A log saved somewhere else since the version in `check` is not finished,
 * and WorkoutConflictError carries it (WriteCheck). A log whose stored sets
 * cannot be read is never saved over (UnreadableWorkoutError).
 */
export async function finishWorkout(
  db: Db,
  userId: string,
  rawSessionId: unknown,
  input: WorkoutProgress,
  rawFinishedAt: unknown,
  check: WriteCheck,
  rawName?: unknown,
): Promise<ReadableWorkoutLog> {
  const id = sessionId(rawSessionId);
  const parsed = validate(workoutProgressSchema, input);
  const name = rawName === undefined ? undefined : validate(quickNameSchema, rawName);
  const requested = typeof rawFinishedAt === "string" ? Date.parse(rawFinishedAt) : Number.NaN;
  checkSize(parsed.entries);
  await refuseUnreadable(db, userId, id);

  const { data, error } = await db
    .rpc("finish_workout", {
      p_session_id: id,
      p_unit: parsed.unit,
      p_entries: entriesToJson(parsed.entries),
      p_notes: parsed.notes,
      // Unreadable: now. The database keeps it within (started, now] either way.
      p_finished_at: new Date(Number.isFinite(requested) ? requested : Date.now()).toISOString(),
      ...(name === undefined ? {} : { p_name: name }),
      ...writeCheck(check),
    })
    .maybeSingle();
  if (error) {
    if (error.code === "P0002") throw NOT_FOUND();
    if (error.code === STALE_WRITE) return conflictOrNotFound(db, userId, id);
    if (refusedForGood(error)) throw REFUSED();
    throw new Error("Could not finish the workout.");
  }
  if (!data) throw NOT_FOUND();
  const log = logFromRow(data);
  // What was just written, so readable; checked rather than assumed.
  if (log.entries === null) throw new UnreadableWorkoutError();
  return { ...log, entries: log.entries };
}

/**
 * Starts a quick workout: a session for `date` (the member's today) with no
 * plan, marked quick, and its workout already under way, created together in
 * one transaction. Returns the session id. Exercises are added during the
 * workout; it is named at the finish.
 *
 * `requestId` becomes the session id. Sending the same request again (a
 * double submit, a retry after the response was lost) returns that same
 * workout rather than starting a second one (F18). Without one, a new id is
 * made here.
 */
export async function startQuickWorkout(
  db: Db,
  userId: string,
  input: { category: unknown; date: unknown; unit: unknown; requestId?: unknown },
): Promise<string> {
  const category = validate(categorySchema, input.category);
  const date = validate(isoDateSchema, input.date);
  const unit = WEIGHT_UNITS.includes(input.unit as WeightUnit) ? (input.unit as WeightUnit) : "kg";
  const requested = idSchema.safeParse(input.requestId);
  const id = requested.success ? requested.data : crypto.randomUUID();
  const { data, error } = await db.rpc("start_quick_workout", {
    p_session_id: id,
    p_date: date,
    p_category: category,
    p_name: QUICK_WORKOUT_NAMES[category],
    p_unit: unit,
    p_entries: entriesToJson(EMPTY_ENTRIES),
  });
  if (error) {
    // The id belongs to something that is not this member's quick session.
    if (error.code === "P0002") throw NOT_FOUND();
    throw new Error("Could not start the workout.");
  }
  return data;
}

/** Discards the workout log. The planned session is untouched. */
export async function discardWorkout(db: Db, userId: string, rawSessionId: unknown): Promise<void> {
  const id = sessionId(rawSessionId);
  const { error } = await db.from("workout_logs").delete().eq("session_id", id).eq("user_id", userId);
  if (error) throw new Error("Could not discard the workout.");
}

/** How many recent completed workouts "last time" looks back over. */
const HISTORY_LIMIT = 40;

/**
 * The member's latest completed performance of each exercise name, from
 * their recent completed workouts other than this session's.
 */
export async function recentPerformances(
  db: Db,
  userId: string,
  excludeSessionId: string,
): Promise<Map<string, PreviousPerformance>> {
  const { data, error } = await db
    .from("workout_logs")
    .select("session_id, finished_at, unit, entries")
    .eq("user_id", userId)
    .eq("status", "completed")
    .neq("session_id", excludeSessionId)
    .order("finished_at", { ascending: false })
    .limit(HISTORY_LIMIT);
  if (error) throw new Error("Could not load your history.");
  return latestPerformances(
    data.flatMap((row) => {
      // A workout whose sets can't be read has no "last time" to offer.
      const entries = readEntries(row.entries);
      return entries ? [{ finishedAt: row.finished_at ?? "", unit: unitOf(row.unit), entries }] : [];
    }),
  );
}
