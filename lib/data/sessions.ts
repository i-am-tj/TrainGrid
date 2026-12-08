import { addDays, weekDateRange, weekDayOfDate, weeksBetween } from "@/lib/calendar-date";
import type { Json } from "@/lib/database.types";
import {
  copySnapshot,
  parseSnapshot,
  snapshotToJson,
  sessionFromRow,
  snapshotFromInputItems,
  snapshotFromRoutineItems,
} from "./mappers";
import { DataError, type Db, type ScheduledSessionRecord } from "./model";
import { toPlannerSession } from "./planner";
import type { PlannerSession } from "@/lib/domain";
import { readAllPages } from "./paging";
import { getRoutine } from "./routines";
import {
  adhocSessionInputSchema,
  duplicateWeekInputSchema,
  idSchema,
  scheduleRoutineInputSchema,
  sessionDetailsInputSchema,
  sessionItemsInputSchema,
  weekIdSchema,
  type AdhocSessionInput,
  type DuplicateWeekInput,
  type ScheduleRoutineInput,
  type SessionDetailsInput,
  type WorkoutItemInput,
} from "./schemas";
import { validate } from "./validate";
import { z } from "zod";

/**
 * The signed-in user's calendar.
 *
 * Every query is narrowed to `user_id = userId` here AND restricted to the
 * same rows by Row Level Security. `userId` must come from the verified
 * session; no function accepts an owner from request input.
 *
 * A scheduled session is a snapshot (D-03): its workout is copied in when it
 * is created and never read from the routine again.
 */

const SESSION_COLUMNS =
  "id, date, start_time, name, category, duration_minutes, notes, source_routine_id, origin, snapshot, updated_at, workout_logs(status)";

const NOT_FOUND = () => new DataError("not_found", "Session not found.");

/**
 * The session changed (somewhere else: another tab or device) after the form
 * that edits it was opened, so the edit was not saved over it (REC-07).
 */
export class SessionChangedError extends Error {
  constructor(readonly sessionId: string) {
    super("This session changed since you opened it.");
    this.name = "SessionChangedError";
  }
}

/** A version the server handed out (`updated_at`), sent back unchanged. */
const versionSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/, "Unknown version.");

/**
 * The version an edit builds on, or null for a form opened before edits
 * carried one (it is applied as before). Anything else is refused.
 */
function expectedVersion(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  return validate(versionSchema, raw);
}

/** After an edit that matched no row: changed since (it exists), or gone. */
async function changedOrNotFound(db: Db, userId: string, id: string): Promise<never> {
  const { data, error } = await db.from("scheduled_sessions").select("id").eq("id", id).eq("user_id", userId).maybeSingle();
  if (error) throw new Error("Could not update the session.");
  if (data) throw new SessionChangedError(id);
  throw NOT_FOUND();
}

async function readWeek(db: Db, userId: string, weekId: string) {
  const { start, end } = weekDateRange(weekId);
  return readAllPages((from, to) =>
    db.from("scheduled_sessions")
      .select(SESSION_COLUMNS)
      .eq("user_id", userId)
      .gte("date", start)
      .lte("date", end)
      .order("date")
      .order("start_time", { nullsFirst: true })
      .order("created_at")
      .order("id")
      .range(from, to),
  ).catch(() => { throw new Error("Could not load the week."); });
}

export async function listSessionsForWeek(
  db: Db,
  userId: string,
  rawWeekId: unknown,
): Promise<ScheduledSessionRecord[]> {
  const weekId = validate(weekIdSchema, rawWeekId);
  const data = await readWeek(db, userId, weekId);
  return data.map(sessionFromRow);
}

/** How many of the caller's sessions fall in each of the given weeks. */
/**
 * The fields the planner grid and agenda show (toPlannerSession), for one
 * week: the session's details and its snapshot, which decides whether its
 * exercises can be read (REC-04), but not its notes, routine or version
 * (REC-10: measured, the same page for fewer bytes).
 */
const PLANNER_COLUMNS = "id, date, start_time, name, category, duration_minutes, snapshot, workout_logs(status)";

export async function listPlannerWeek(db: Db, userId: string, weekId: string): Promise<PlannerSession[]> {
  const id = validate(weekIdSchema, weekId);
  const { start, end } = weekDateRange(id);
  const rows = await readAllPages((from, to) =>
    db.from("scheduled_sessions")
      .select(PLANNER_COLUMNS)
      .eq("user_id", userId)
      .gte("date", start)
      .lte("date", end)
      .order("date")
      .order("start_time", { nullsFirst: true })
      .order("created_at")
      .order("id")
      .range(from, to),
  ).catch(() => { throw new Error("Could not load the week."); });
  // Only what toPlannerSession reads; the record is never handed out.
  return rows.map((row) => toPlannerSession(sessionFromRow({ ...row, notes: "", source_routine_id: null })));
}

export async function countSessionsByWeek(
  db: Db,
  userId: string,
  rawWeekIds: unknown[],
): Promise<Record<string, number>> {
  const weekIds = rawWeekIds.map((weekId) => validate(weekIdSchema, weekId));
  if (weekIds.length === 0) return {};
  const ranges = weekIds.map((weekId) => weekDateRange(weekId));
  const start = ranges.map((range) => range.start).sort()[0]!;
  const end = ranges.map((range) => range.end).sort().at(-1)!;

  const data = await readAllPages((from, to) =>
    db.from("scheduled_sessions")
      .select("date")
      .eq("user_id", userId)
      .gte("date", start)
      .lte("date", end)
      .order("date")
      .order("id")
      .range(from, to),
  ).catch(() => { throw new Error("Could not load the calendar."); });

  const counts: Record<string, number> = Object.fromEntries(weekIds.map((weekId) => [weekId, 0]));
  for (const row of data) {
    const { weekId } = weekDayOfDate(row.date);
    if (weekId in counts) counts[weekId]! += 1;
  }
  return counts;
}

export async function getSession(
  db: Db,
  userId: string,
  rawId: unknown,
): Promise<ScheduledSessionRecord | null> {
  const id = idSchema.safeParse(rawId);
  if (!id.success) return null;
  const { data, error } = await db
    .from("scheduled_sessions")
    .select(SESSION_COLUMNS)
    .eq("id", id.data)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error("Could not load the session.");
  return data ? sessionFromRow(data) : null;
}

/**
 * Puts a routine on the calendar as a snapshot of its current items. With a
 * `requestId`, sending the same request again returns the session it made
 * (insertSession).
 */
export async function scheduleRoutine(
  db: Db,
  userId: string,
  input: ScheduleRoutineInput,
): Promise<ScheduledSessionRecord> {
  const parsed = validate(scheduleRoutineInputSchema, input);
  const routine = await getRoutine(db, userId, parsed.routineId);
  if (!routine) throw new DataError("not_found", "Routine not found.");

  return insertSession(db, parsed.requestId, {
    user_id: userId,
    date: parsed.date,
    start_time: parsed.startTime,
    name: parsed.name ?? routine.name,
    category: routine.category,
    duration_minutes: parsed.durationMinutes,
    notes: parsed.notes,
    source_routine_id: routine.id,
    snapshot: snapshotToJson(snapshotFromRoutineItems(routine.items)),
  });
}

/** A one-off session with its own items. */
export async function createAdhocSession(
  db: Db,
  userId: string,
  input: AdhocSessionInput,
): Promise<ScheduledSessionRecord> {
  const parsed = validate(adhocSessionInputSchema, input);
  return insertSession(db, parsed.requestId, {
    user_id: userId,
    date: parsed.date,
    start_time: parsed.startTime,
    name: parsed.name,
    category: parsed.category,
    duration_minutes: parsed.durationMinutes,
    notes: parsed.notes,
    source_routine_id: null,
    snapshot: snapshotToJson(snapshotFromInputItems(parsed.items)),
  });
}

/**
 * Renames or reschedules one session. Its workout content is untouched. The
 * form replaces every detail, so it is applied only to the version it was
 * opened on (`rawVersion`, the session's `updatedAt`): SessionChangedError
 * if the session changed since.
 */
export async function updateSessionDetails(
  db: Db,
  userId: string,
  rawId: unknown,
  input: SessionDetailsInput,
  rawVersion?: unknown,
): Promise<ScheduledSessionRecord> {
  const id = idSchema.safeParse(rawId);
  if (!id.success) throw NOT_FOUND();
  const parsed = validate(sessionDetailsInputSchema, input);
  const version = expectedVersion(rawVersion);

  let query = db
    .from("scheduled_sessions")
    .update({
      date: parsed.date,
      start_time: parsed.startTime,
      name: parsed.name,
      category: parsed.category,
      duration_minutes: parsed.durationMinutes,
      notes: parsed.notes,
    })
    .eq("id", id.data)
    .eq("user_id", userId);
  if (version) query = query.eq("updated_at", version);
  const { data, error } = await query.select(SESSION_COLUMNS).maybeSingle();
  if (error) throw new Error("Could not update the session.");
  if (!data) return version ? changedOrNotFound(db, userId, id.data) : Promise.reject(NOT_FOUND());
  return sessionFromRow(data);
}

/**
 * Replaces the workout of one occurrence. The routine and other sessions are
 * untouched. Like a details edit, applied only to the version the form was
 * opened on (`rawVersion`): SessionChangedError if the session changed since.
 */
export async function replaceSessionItems(
  db: Db,
  userId: string,
  rawId: unknown,
  items: WorkoutItemInput[],
  rawVersion?: unknown,
): Promise<ScheduledSessionRecord> {
  const id = idSchema.safeParse(rawId);
  if (!id.success) throw NOT_FOUND();
  const parsedItems = validate(sessionItemsInputSchema, items);
  const version = expectedVersion(rawVersion);

  let read = db
    .from("scheduled_sessions")
    .select("snapshot")
    .eq("id", id.data)
    .eq("user_id", userId);
  if (version) read = read.eq("updated_at", version);
  const { data: row, error: readError } = await read.maybeSingle();
  if (readError) throw new Error("Could not load the session.");
  if (!row) return version ? changedOrNotFound(db, userId, id.data) : Promise.reject(NOT_FOUND());

  // Item ids are kept from the stored snapshot; the write is still checked
  // against the version, in case the session changed between the two calls.
  const snapshot = snapshotFromInputItems(parsedItems, parseSnapshot(row.snapshot));
  let write = db
    .from("scheduled_sessions")
    .update({ snapshot: snapshotToJson(snapshot) })
    .eq("id", id.data)
    .eq("user_id", userId);
  if (version) write = write.eq("updated_at", version);
  const { data, error } = await write.select(SESSION_COLUMNS).maybeSingle();
  if (error) throw new Error("Could not update the session.");
  if (!data) return version ? changedOrNotFound(db, userId, id.data) : Promise.reject(NOT_FOUND());
  return sessionFromRow(data);
}

export async function deleteSession(db: Db, userId: string, rawId: unknown): Promise<void> {
  const id = idSchema.safeParse(rawId);
  if (!id.success) throw NOT_FOUND();
  const { data, error } = await db
    .from("scheduled_sessions")
    .delete()
    .eq("id", id.data)
    .eq("user_id", userId)
    .select("id");
  if (error) throw new Error("Could not delete the session.");
  if (data.length === 0) throw NOT_FOUND();
}

/**
 * Copies the caller's sessions from one week into another, shifted by whole
 * weeks, as new snapshots with new ids. Existing sessions in the destination
 * week are kept. Returns how many sessions were copied.
 */
export async function duplicateWeek(
  db: Db,
  userId: string,
  input: DuplicateWeekInput,
): Promise<number> {
  const { sourceWeekId, destWeekId } = validate(duplicateWeekInputSchema, input);
  const shift = weeksBetween(sourceWeekId, destWeekId) * 7;

  const data = await readWeek(db, userId, sourceWeekId);
  if (data.length === 0) return 0;

  const copies = data.map((row) => ({
    user_id: userId,
    date: addDays(row.date, shift),
    start_time: row.start_time,
    name: row.name,
    category: row.category,
    duration_minutes: row.duration_minutes,
    notes: row.notes,
    source_routine_id: row.source_routine_id,
    snapshot: snapshotToJson(copySnapshot(parseSnapshot(row.snapshot))),
  }));

  // One statement, so the copy is all or nothing.
  const { error: insertError } = await db.from("scheduled_sessions").insert(copies);
  if (insertError) throw new Error("Could not duplicate the week.");
  return copies.length;
}

type SessionInsert = {
  /** Only from a scheduling request's id (insertSession); otherwise the database makes one. */
  id?: string;
  user_id: string;
  date: string;
  start_time: string | null;
  name: string;
  category: string;
  duration_minutes: number | null;
  notes: string;
  source_routine_id: string | null;
  snapshot: NonNullable<Json>;
};

/**
 * Inserts a session. With a `requestId` the session takes it as its id, so
 * the same scheduling request sent again (a lost reply, a resubmitted form)
 * finds the session it already made instead of making a second one (REC-07,
 * HLD_REVIEW F06). Only a send with the same details counts as the same
 * request; the id of another member's session is never adopted. A second,
 * deliberate schedule comes from a new form, with a new id.
 */
async function insertSession(db: Db, requestId: string | undefined, row: SessionInsert): Promise<ScheduledSessionRecord> {
  const { data, error } = await db
    .from("scheduled_sessions")
    .insert(requestId ? { ...row, id: requestId } : row)
    .select(SESSION_COLUMNS)
    .single();
  if (!error) return sessionFromRow(data);
  if (error.code !== "23505" || !requestId) throw new Error("Could not save the session.");

  const { data: existing, error: readError } = await db
    .from("scheduled_sessions")
    .select(SESSION_COLUMNS)
    .eq("id", requestId)
    .eq("user_id", row.user_id)
    .maybeSingle();
  if (readError) throw new Error("Could not save the session.");
  // Somebody else's id: not this member's request.
  if (!existing) throw new DataError("invalid", "This form can't be used. Open Add session again.");
  if (!sameRequest(existing, row)) {
    throw new DataError("invalid", "This form already added a session. Find it in the planner, or open Add session again for another.");
  }
  return sessionFromRow(existing);
}

/** Whether a stored session is what this insert would have made (item ids aside: each send makes new ones). */
function sameRequest(stored: Omit<SessionInsert, "id" | "user_id">, row: SessionInsert): boolean {
  const time = (value: string | null) => (value ? value.slice(0, 5) : null);
  const items = (snapshot: Json) => {
    const doc = snapshot as { items?: Array<Record<string, unknown>> } | null;
    return JSON.stringify(
      (doc?.items ?? []).map((item) =>
        Object.keys(item)
          .filter((key) => key !== "id")
          .sort()
          .map((key) => [key, item[key]]),
      ),
    );
  };
  return (
    stored.date === row.date &&
    time(stored.start_time) === time(row.start_time) &&
    stored.name === row.name &&
    stored.category === row.category &&
    stored.duration_minutes === row.duration_minutes &&
    stored.notes === row.notes &&
    stored.source_routine_id === row.source_routine_id &&
    items(stored.snapshot) === items(row.snapshot)
  );
}
