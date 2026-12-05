import type { Json } from "@/lib/database.types";
import type { WorkoutLog } from "@/lib/workouts/model";
import { itemFromRow, sessionFromRow } from "./mappers";
import type { Db, PlannedItem, ScheduledSessionRecord } from "./model";
import { SocialUnavailableError } from "@/lib/social/availability";
import { exportSocialData, type SocialExport } from "./social";
import { PAGE_SIZE, readAllPages } from "./paging";
import { logFromRow } from "./workouts";

/**
 * The signed-in user's own data, for download (D-06).
 *
 * Contains their PERSONAL routines with items, their scheduled sessions,
 * their workout logs (what they did in those sessions) and their social
 * data: profile, relationships (by username), session posts as posted, the
 * comments they wrote and the posts they liked.
 * It never contains GLOBAL routines, another user's data, invitations,
 * profile or auth details, or anything about the infrastructure.
 *
 * Complete by construction (PRODUCT_AUDIT F5): every collection is read in
 * full, page by page in a stable order, so the Data API's row cap cannot
 * shorten it; and a section that could not be read is marked "unavailable"
 * (and is null) rather than looking empty.
 *
 * Truthful about what it can't read (REC-04): a session or workout log whose
 * stored document TrainGrid can't read stays in its list with `items` /
 * `entries` null and the document exactly as stored (`storedSnapshot` /
 * `storedEntries`); its id is listed under `unreadable`, its section is
 * "partial" and `complete` is false. It is never exported as an empty
 * workout, and one such record never fails the download.
 *
 * Version 7: `unreadable`, the "partial" section state, and null `items` /
 * `entries` with the stored document. Version 6: sessions carry `origin`
 * (planned or quick), posts carry the workout totals they show, and
 * `complete` / `sections` say what is in it. docs/DATA_FORMAT.md has the
 * history.
 */

/**
 * included     every record, readable
 * partial      every record, but some can't be read: see `unreadable`
 * unavailable  the section could not be read at all; its key is null
 */
export type ExportSection = "included" | "partial" | "unavailable";

/** A session as exported: when `items` is null, `storedSnapshot` is the document as stored. */
export type ExportedSession = ScheduledSessionRecord & { storedSnapshot?: Json };

/** A workout log as exported: when `entries` is null, `storedEntries` is the document as stored. */
export type ExportedWorkoutLog = WorkoutLog & { storedEntries?: Json };

export type UserExport = {
  format: "traingrid-export";
  version: 7;
  exportedAt: string;
  /** False when any section is not "included": the file is valid but not everything in it is readable, or in it. */
  complete: boolean;
  sections: {
    routines: ExportSection;
    sessions: ExportSection;
    workoutLogs: ExportSection;
    /** "unavailable" before the social migration is applied; `social` is then null. */
    social: ExportSection;
  };
  /** Ids of the records whose stored document can't be read; each is still in its list. */
  unreadable: { sessions: string[]; workoutLogs: string[] };
  routines: Array<{
    id: string;
    name: string;
    category: string;
    description: string;
    items: PlannedItem[];
  }>;
  sessions: ExportedSession[];
  workoutLogs: ExportedWorkoutLog[];
  social: SocialExport | null;
};

export async function exportUserData(db: Db, userId: string, { pageSize = PAGE_SIZE } = {}): Promise<UserExport> {
  const [routines, sessions, logs, social] = await Promise.all([
    readAllPages(
      (from, to) =>
        db
          .from("routines")
          .select(
            "id, name, category, description, workout_items(id, name, instruction, rest, target, notes, equipment, video_url, sort_order)",
          )
          .eq("scope", "PERSONAL")
          .eq("owner_user_id", userId)
          .order("name")
          .order("id")
          .order("sort_order", { referencedTable: "workout_items" })
          .range(from, to),
      pageSize,
    ),
    readAllPages(
      (from, to) =>
        db
          .from("scheduled_sessions")
          .select("id, date, start_time, name, category, duration_minutes, notes, source_routine_id, origin, snapshot")
          .eq("user_id", userId)
          .order("date")
          .order("start_time", { nullsFirst: true })
          .order("id")
          .range(from, to),
      pageSize,
    ),
    readAllPages(
      (from, to) =>
        db
          .from("workout_logs")
          .select("id, session_id, status, started_at, finished_at, unit, entries, notes, updated_at")
          .eq("user_id", userId)
          .order("started_at")
          .order("id")
          .range(from, to),
      pageSize,
    ),
    // Before the social migration exists, the download still works, and says social is missing.
    exportSocialData(db, userId).catch((error: unknown): null => {
      if (error instanceof SocialUnavailableError) return null;
      throw error;
    }),
  ]).catch((error: unknown) => {
    throw error instanceof Error && !("code" in error) ? error : new Error("Could not export your data.");
  });

  const exportedSessions = sessions.map((row): ExportedSession => {
    const session = sessionFromRow(row);
    return session.items === null ? { ...session, storedSnapshot: row.snapshot } : session;
  });
  const exportedLogs = logs.map((row): ExportedWorkoutLog => {
    const log = logFromRow(row);
    return log.entries === null ? { ...log, storedEntries: row.entries } : log;
  });
  const unreadable = {
    sessions: exportedSessions.filter((session) => session.items === null).map((session) => session.id),
    workoutLogs: exportedLogs.filter((log) => log.entries === null).map((log) => log.id),
  };

  const sections: UserExport["sections"] = {
    routines: "included",
    sessions: unreadable.sessions.length > 0 ? "partial" : "included",
    workoutLogs: unreadable.workoutLogs.length > 0 ? "partial" : "included",
    social: social ? "included" : "unavailable",
  };
  return {
    format: "traingrid-export",
    version: 7,
    exportedAt: new Date().toISOString(),
    complete: Object.values(sections).every((section) => section === "included"),
    sections,
    unreadable,
    routines: routines.map(({ workout_items: items, ...routine }) => ({
      ...routine,
      items: items.map(itemFromRow),
    })),
    sessions: exportedSessions,
    workoutLogs: exportedLogs,
    social,
  };
}
