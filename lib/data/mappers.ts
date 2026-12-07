import type { z } from "zod";
import { weekDayOfDate } from "@/lib/calendar-date";
import type { Json, Tables } from "@/lib/database.types";
import { isEquipmentType, isSessionType, type SessionType } from "@/lib/domain";
import {
  DataError,
  type PlannedItem,
  type RoutineSummary,
  type ScheduledSessionRecord,
  type SnapshotItem,
} from "./model";
import { snapshotSchema, type SnapshotDoc, type workoutItemInputSchema } from "./schemas";
import type { WorkoutStatus } from "@/lib/workouts/model";

/** Pure conversions between database rows and the app's types. */

type RoutineRow = Pick<
  Tables<"routines">,
  "id" | "scope" | "owner_user_id" | "slug" | "name" | "category" | "description"
>;
type ItemRow = Pick<
  Tables<"workout_items">,
  "id" | "name" | "instruction" | "rest" | "target" | "notes" | "equipment" | "video_url"
>;
type SessionRow = Pick<
  Tables<"scheduled_sessions">,
  | "id"
  | "date"
  | "start_time"
  | "name"
  | "category"
  | "duration_minutes"
  | "notes"
  | "source_routine_id"
  | "snapshot"
> & {
  /** The row's version; read by the session queries, absent in older selects. */
  updated_at?: string;
  /** Read by the planner and session queries; absent in older selects (then "planned"). */
  origin?: string;
  /** Embedded when the query asks for it (one log per session). */
  workout_logs?: { status: string } | Array<{ status: string }> | null;
};

type ParsedItem = z.output<typeof workoutItemInputSchema>;

function category(value: string): SessionType {
  return isSessionType(value) ? value : "other";
}

export function routineFromRow(row: RoutineRow, userId: string): RoutineSummary {
  return {
    id: row.id,
    scope: row.scope === "GLOBAL" ? "GLOBAL" : "PERSONAL",
    isOwn: row.scope === "PERSONAL" && row.owner_user_id === userId,
    slug: row.slug,
    name: row.name,
    category: category(row.category),
    description: row.description,
  };
}

export function itemFromRow(row: ItemRow): PlannedItem {
  return {
    id: row.id,
    name: row.name,
    instruction: row.instruction,
    rest: row.rest,
    target: row.target,
    notes: row.notes,
    equipment: row.equipment.filter(isEquipmentType),
    videoUrl: row.video_url,
  };
}

/** "07:30:00" → "07:30". */
export function startTimeFromRow(value: string | null): string | null {
  return value ? value.slice(0, 5) : null;
}

/** For writes built on the stored snapshot: refuses one that cannot be read, so it is never replaced. */
export function parseSnapshot(value: Json): SnapshotDoc {
  const snapshot = readSnapshot(value);
  if (!snapshot) throw new DataError("invalid", "Stored session content is not readable.");
  return snapshot;
}

/**
 * The stored snapshot, or null when it cannot be read: a legacy or
 * incompatible document passes the database's envelope checks (object,
 * version 1, an items array) but not every field. Reading one session never
 * fails the week, the calendar or the download around it (REC-04).
 */
export function readSnapshot(value: Json): SnapshotDoc | null {
  const parsed = snapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function snapshotItems(snapshot: SnapshotDoc): SnapshotItem[] {
  return snapshot.items.map(
    (item): SnapshotItem => ({
      id: item.id,
      sourceItemId: item.source_item_id,
      name: item.name,
      instruction: item.instruction,
      rest: item.rest,
      target: item.target,
      notes: item.notes,
      equipment: item.equipment,
      videoUrl: item.video_url,
    }),
  );
}

function workoutStatus(value: SessionRow["workout_logs"]): WorkoutStatus | null {
  const log = Array.isArray(value) ? value[0] : value;
  if (!log) return null;
  return log.status === "completed" ? "completed" : "in_progress";
}

export function sessionFromRow(row: SessionRow): ScheduledSessionRecord {
  const { weekId, day } = weekDayOfDate(row.date);
  return {
    id: row.id,
    date: row.date,
    weekId,
    day,
    startTime: startTimeFromRow(row.start_time),
    name: row.name,
    category: category(row.category),
    durationMinutes: row.duration_minutes,
    notes: row.notes,
    sourceRoutineId: row.source_routine_id,
    origin: row.origin === "quick" ? "quick" : "planned",
    ...(row.workout_logs !== undefined ? { workoutStatus: workoutStatus(row.workout_logs) } : {}),
    items: snapshotOf(row.snapshot),
    ...(row.updated_at !== undefined ? { updatedAt: row.updated_at } : {}),
  };
}

function snapshotOf(value: Json): SnapshotItem[] | null {
  const snapshot = readSnapshot(value);
  return snapshot ? snapshotItems(snapshot) : null;
}

/**
 * A snapshot copied from routine items. Every copied item gets its own new id
 * and remembers the routine item it came from (D-04B).
 */
export function snapshotFromRoutineItems(
  items: PlannedItem[],
  newId: () => string = () => crypto.randomUUID(),
): SnapshotDoc {
  return {
    version: 1,
    items: items.map((item) => ({
      id: newId(),
      source_item_id: item.id,
      name: item.name,
      instruction: item.instruction,
      rest: item.rest,
      target: item.target,
      notes: item.notes,
      equipment: [...item.equipment],
      video_url: item.videoUrl,
    })),
  };
}

/**
 * A snapshot from edited items. An item keeps its id (and provenance) only if
 * that id is already in the session's current snapshot.
 */
export function snapshotFromInputItems(
  items: ParsedItem[],
  current: SnapshotDoc = { version: 1, items: [] },
  newId: () => string = () => crypto.randomUUID(),
): SnapshotDoc {
  const existing = new Map(current.items.map((item) => [item.id, item]));
  return {
    version: 1,
    items: items.map((item) => {
      const kept = item.id ? existing.get(item.id) : undefined;
      return {
        id: kept?.id ?? newId(),
        source_item_id: kept?.source_item_id ?? null,
        name: item.name,
        instruction: item.instruction,
        rest: item.rest,
        target: item.target,
        notes: item.notes,
        equipment: item.equipment,
        video_url: item.videoUrl,
      };
    }),
  };
}

/** The snapshot as a JSON value for the database column. */
export function snapshotToJson(snapshot: SnapshotDoc): NonNullable<Json> {
  return snapshot as unknown as NonNullable<Json>;
}

/** A copy of a snapshot with fresh item ids, for Duplicate Week. */
export function copySnapshot(
  snapshot: SnapshotDoc,
  newId: () => string = () => crypto.randomUUID(),
): SnapshotDoc {
  return {
    version: 1,
    items: snapshot.items.map((item) => ({ ...item, id: newId(), equipment: [...item.equipment] })),
  };
}

/** Items in the shape save_personal_routine() expects. */
export function routineItemsForRpc(items: ParsedItem[]) {
  return items.map((item) => ({
    ...(item.id ? { id: item.id } : {}),
    name: item.name,
    instruction: item.instruction,
    rest: item.rest,
    target: item.target,
    notes: item.notes,
    equipment: item.equipment,
    video_url: item.videoUrl,
  }));
}
