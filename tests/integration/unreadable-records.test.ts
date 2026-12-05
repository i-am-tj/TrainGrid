import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportUserData } from "@/lib/data/export";
import { DataError } from "@/lib/data/model";
import {
  createAdhocSession,
  duplicateWeek,
  getSession,
  listSessionsForWeek,
  replaceSessionItems,
  updateSessionDetails,
} from "@/lib/data/sessions";
import {
  UnreadableWorkoutError,
  finishWorkout,
  getWorkoutLog,
  recentPerformances,
  saveWorkout,
  startWorkout,
} from "@/lib/data/workouts";
import { EMPTY_ENTRIES } from "@/lib/workouts/model";
import { createTestUser, deleteTestUsers, integrationReady, service, type TestUser } from "./helpers";

/**
 * REC-04 (HLD_REVIEW F04): a stored document the app cannot read must never
 * look like an intentionally empty workout, on screen, on save or in the
 * download. The fixtures pass the database's envelope checks (object,
 * version 1, an items array) but not the app's field checks, as a legacy or
 * incompatible document would.
 */

const WEEK = "2026-W46";
const MONDAY = "2026-11-09";
const TUESDAY = "2026-11-10";

/** Passes workout_logs_entries_shape; the item id is not a uuid and a weight is out of range. */
const UNREADABLE_ENTRIES = {
  version: 1,
  items: [{ item_id: "legacy-squat", name: "Back Squat", sets: [{ weight: 9999, reps: 5, done: true }] }],
};

/** Passes scheduled_sessions_snapshot_shape; the item has no name or equipment. */
const UNREADABLE_SNAPSHOT = { version: 1, items: [{ id: "legacy-item", label: "Back Squat 5×5" }] };

describe.skipIf(!integrationReady)("unreadable stored documents (local Supabase)", () => {
  let member: TestUser;

  beforeAll(async () => {
    member = await createTestUser("unreadable");
  });

  afterAll(async () => {
    if (!integrationReady) return;
    await deleteTestUsers();
  });

  async function sessionWithUnreadableLog(
    name: string,
    status: "in_progress" | "completed" = "completed",
    owner: TestUser = member,
  ) {
    const session = await createAdhocSession(owner.db, owner.id, {
      name,
      category: "strength",
      date: MONDAY,
      items: [{ name: "Back Squat", instruction: "3 × 5", equipment: ["barbell"] }],
    });
    const started = new Date(Date.parse(`${MONDAY}T08:00:00Z`)).toISOString();
    const { data, error } = await service()
      .from("workout_logs")
      .insert({
        session_id: session.id,
        user_id: owner.id,
        status,
        started_at: started,
        finished_at: status === "completed" ? new Date(Date.parse(started) + 3_600_000).toISOString() : null,
        entries: UNREADABLE_ENTRIES,
      })
      .select("id, updated_at")
      .single();
    if (error) throw new Error(error.message);
    return { session, logId: data.id, updatedAt: data.updated_at };
  }

  async function unreadableSession(name: string) {
    const session = await createAdhocSession(member.db, member.id, {
      name,
      category: "strength",
      date: TUESDAY,
      items: [{ name: "Deadlift", instruction: "1 × 5" }],
    });
    const { error } = await service()
      .from("scheduled_sessions")
      .update({ snapshot: UNREADABLE_SNAPSHOT })
      .eq("id", session.id);
    if (error) throw new Error(error.message);
    return session.id;
  }

  async function storedEntries(sessionId: string) {
    const { data } = await service().from("workout_logs").select("entries").eq("session_id", sessionId).single();
    return data?.entries;
  }

  it("reads an unreadable log as unreadable, not as a workout with no sets", async () => {
    const { session } = await sessionWithUnreadableLog("Unreadable read");
    const log = await getWorkoutLog(member.db, member.id, session.id);
    expect(log).toMatchObject({ status: "completed", entries: null });
    // "Last time" skips it rather than failing or counting it as nothing done.
    expect((await recentPerformances(member.db, member.id, crypto.randomUUID())).size).toBe(0);
  });

  it("refuses to save or finish over an unreadable log, and keeps the stored document", async () => {
    const { session, updatedAt } = await sessionWithUnreadableLog("Unreadable resave", "in_progress");
    const empty = { unit: "kg" as const, entries: EMPTY_ENTRIES, notes: "" };

    await expect(saveWorkout(member.db, member.id, session.id, empty, { expectedUpdatedAt: updatedAt })).rejects.toBeInstanceOf(
      UnreadableWorkoutError,
    );
    await expect(
      finishWorkout(member.db, member.id, session.id, empty, new Date().toISOString(), { expectedUpdatedAt: updatedAt }),
    ).rejects.toBeInstanceOf(UnreadableWorkoutError);
    // Starting again returns the stored log as it is; it never starts over.
    expect(await startWorkout(member.db, member.id, session.id, empty)).toMatchObject({ entries: null });

    expect(await storedEntries(session.id)).toEqual(UNREADABLE_ENTRIES);
  });

  it("shows the rest of the week when one session cannot be read", async () => {
    const fine = await createAdhocSession(member.db, member.id, {
      name: "Readable neighbour",
      category: "running",
      date: MONDAY,
      items: [{ name: "Easy run" }],
    });
    const brokenId = await unreadableSession("Unreadable plan");

    const week = await listSessionsForWeek(member.db, member.id, WEEK);
    expect(week.find((s) => s.id === fine.id)?.items).toHaveLength(1);
    expect(week.find((s) => s.id === brokenId)).toMatchObject({ name: "Unreadable plan", items: null });
    expect(await getSession(member.db, member.id, brokenId)).toMatchObject({ items: null });
  });

  it("never saves over unreadable exercises; other details still change", async () => {
    const brokenId = await unreadableSession("Unreadable edit");
    const storedSnapshot = async () =>
      (await service().from("scheduled_sessions").select("snapshot").eq("id", brokenId).single()).data?.snapshot;

    await expect(replaceSessionItems(member.db, member.id, brokenId, [{ name: "Replacement" }])).rejects.toSatisfy(
      (error: unknown) => error instanceof DataError && error.code === "invalid",
    );
    // All or nothing: a week holding it is not copied at all.
    await expect(
      duplicateWeek(member.db, member.id, { sourceWeekId: WEEK, destWeekId: "2026-W47" }),
    ).rejects.toBeInstanceOf(DataError);
    expect(await listSessionsForWeek(member.db, member.id, "2026-W47")).toEqual([]);
    // The name, day and notes are the member's to change; the stored exercises come along untouched.
    const renamed = await updateSessionDetails(member.db, member.id, brokenId, {
      name: "Renamed legacy",
      category: "strength",
      date: TUESDAY,
      startTime: null,
      durationMinutes: null,
      notes: "",
    });
    expect(renamed).toMatchObject({ name: "Renamed legacy", items: null });
    expect(await storedSnapshot()).toEqual(UNREADABLE_SNAPSHOT);
  });

  it("never reports a download with an unreadable log as complete with no sets", async () => {
    const own = await createTestUser("unreadable-log-only");
    const { logId } = await sessionWithUnreadableLog("Only the log", "completed", own);

    const data = await exportUserData(own.db, own.id);

    expect(data.complete).toBe(false);
    expect(data.sections.workoutLogs).toBe("partial");
    expect(data.sections.sessions).toBe("included");
    expect(data.workoutLogs.find((l) => l.id === logId)).toMatchObject({ entries: null, storedEntries: UNREADABLE_ENTRIES });
  });

  it("never reports a download with unreadable records as complete", async () => {
    const { session, logId } = await sessionWithUnreadableLog("Unreadable export");
    const brokenSessionId = await unreadableSession("Unreadable export plan");

    const data = await exportUserData(member.db, member.id);

    expect(data.version).toBe(7);
    expect(data.complete).toBe(false);
    expect(data.sections).toMatchObject({ sessions: "partial", workoutLogs: "partial" });
    expect(data.unreadable.workoutLogs).toContain(logId);
    expect(data.unreadable.sessions).toContain(brokenSessionId);

    const log = data.workoutLogs.find((l) => l.id === logId)!;
    // The stored document comes through as stored, never as an empty list of sets.
    expect(log).toMatchObject({ sessionId: session.id, entries: null, storedEntries: UNREADABLE_ENTRIES });
    const plan = data.sessions.find((s) => s.id === brokenSessionId)!;
    expect(plan).toMatchObject({ items: null, storedSnapshot: UNREADABLE_SNAPSHOT });
    // Readable records keep the v6 shape: no stored copy.
    const readable = data.sessions.find((s) => s.id === session.id)!;
    expect(readable.items).toHaveLength(1);
    expect(readable).not.toHaveProperty("storedSnapshot");
  });
});
