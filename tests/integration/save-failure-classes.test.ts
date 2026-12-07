import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataError } from "@/lib/data/model";
import { createAdhocSession } from "@/lib/data/sessions";
import { WorkoutTooLargeError, finishWorkout, saveWorkout, startWorkout } from "@/lib/data/workouts";
import {
  EMPTY_ENTRIES,
  MAX_ENTRIES_BYTES,
  storedEntriesBytes,
  type LoggedExercise,
  type WorkoutEntries,
} from "@/lib/workouts/model";
import { createTestUser, currentVersion, deleteTestUsers, integrationReady, service, type TestUser } from "./helpers";

/**
 * REC-05 (HLD_REVIEW F05): the app and the database agree on how big a
 * workout may be, measured the same way, and a write the database refuses
 * for good is reported as invalid, never as a temporary failure to retry.
 */

const MONDAY = "2026-11-09";

/** The review's upper-bound fixture: E0–E{n-1}, each with 30 sets of {weight: 0, reps: 0, done: false}. */
function fixture(exercises: number): WorkoutEntries {
  return {
    version: 1,
    items: Array.from({ length: exercises }, (_, i) => ({
      item_id: crypto.randomUUID(),
      name: `E${i}`,
      sets: Array.from({ length: 30 }, () => ({ weight: 0, reps: 0, done: false })),
    })),
  };
}

/** Starting points with what the measure has to get right: escapes, multi-byte text, decimals, nulls, optional fields. */
const VARIETY: Record<string, LoggedExercise[]> = {
  "plain numbers": fixture(3).items,
  "escapes and multi-byte names": [
    {
      item_id: crypto.randomUUID(),
      name: 'Développé "couché" \\ tab\there \u0001\u001f\u007f  スクワット 🏋️‍♀️',
      sets: [
        { weight: 102.5, reps: 5, done: true },
        { weight: 0.25, reps: null, done: false },
        { weight: null, reps: 1000, done: true },
      ],
      mode: "load",
      rest_seconds: 90,
    },
    { item_id: crypto.randomUUID(), name: "Run", sets: [{ weight: null, reps: null, done: true }], mode: "done", rest_seconds: null },
  ],
};

/** Exercises added to `base` until its stored size is exactly `target`, by the app's measure. */
function sized(base: LoggedExercise[], target: number): WorkoutEntries {
  const items = [...base];
  const measure = () => storedEntriesBytes({ version: 1, items });
  const exercise = (nameLength: number, sets: number): LoggedExercise => ({
    item_id: crypto.randomUUID(),
    name: "x".repeat(nameLength),
    sets: Array.from({ length: sets }, () => ({ weight: 2000, reps: 1000, done: true })),
  });
  // Full exercises first, then small ones whose name length takes up the last bytes.
  while (target - measure() > 3000) items.push(exercise(200, 30));
  for (;;) {
    items.push(exercise(1, 0));
    const missing = target - measure();
    if (missing < 0) throw new Error("The base is already too close to the target.");
    if (missing < 200) {
      items[items.length - 1] = exercise(1 + missing, 0);
      break;
    }
    // Leave room for one more small exercise.
    items[items.length - 1] = exercise(Math.min(200, missing - 99), 0);
  }
  const entries: WorkoutEntries = { version: 1, items };
  expect(storedEntriesBytes(entries)).toBe(target);
  expect(items.length).toBeLessThanOrEqual(200);
  return entries;
}

describe.skipIf(!integrationReady)("workout save failure classes (local Supabase)", () => {
  let member: TestUser;

  beforeAll(async () => {
    member = await createTestUser("save-classes");
  });

  afterAll(async () => {
    if (!integrationReady) return;
    await deleteTestUsers();
  });

  async function startedSession(name: string) {
    const session = await createAdhocSession(member.db, member.id, { name, category: "other", date: MONDAY, items: [] });
    await startWorkout(member.db, member.id, session.id, { unit: "kg", entries: EMPTY_ENTRIES });
    return session.id;
  }

  /** Writes entries straight to the row as the service role: only the database's own checks apply. */
  async function storeDirectly(sessionId: string, entries: WorkoutEntries) {
    const { error } = await service()
      .from("workout_logs")
      .update({ entries: entries as never })
      .eq("session_id", sessionId);
    return error?.code ?? null;
  }

  it("refuses the review's 200 × 30 fixture as too large, before it reaches the database", async () => {
    const sessionId = await startedSession("IT Too Large");
    const entries = fixture(200);
    await expect(
      saveWorkout(member.db, member.id, sessionId, { unit: "kg", entries, notes: "" }, await currentVersion(sessionId)),
    ).rejects.toBeInstanceOf(WorkoutTooLargeError);
    await expect(
      finishWorkout(member.db, member.id, sessionId, { unit: "kg", entries, notes: "" }, new Date().toISOString(), await currentVersion(sessionId)),
    ).rejects.toBeInstanceOf(WorkoutTooLargeError);
    // The database would have refused it too.
    expect(await storeDirectly(sessionId, entries)).toBe("23514");
  });

  it("fits 152 of the review's exercises and not 153, as the database does", async () => {
    const sessionId = await startedSession("IT 152");
    expect(await storeDirectly(sessionId, fixture(153))).toBe("23514");
    expect(await storeDirectly(sessionId, fixture(152))).toBeNull();
    await expect(
      saveWorkout(member.db, member.id, sessionId, { unit: "kg", entries: fixture(153), notes: "" }, await currentVersion(sessionId)),
    ).rejects.toBeInstanceOf(WorkoutTooLargeError);
    await saveWorkout(member.db, member.id, sessionId, { unit: "kg", entries: fixture(152), notes: "" }, await currentVersion(sessionId));
  });

  for (const [label, base] of Object.entries(VARIETY)) {
    it(`agrees with the database byte for byte at the limit: ${label}`, async () => {
      const sessionId = await startedSession(`IT Boundary ${label}`);
      const atLimit = sized(base, MAX_ENTRIES_BYTES);
      const over = sized(base, MAX_ENTRIES_BYTES + 1);

      // The database's own check: the limit itself is accepted, one byte more is not.
      expect(await storeDirectly(sessionId, over)).toBe("23514");
      expect(await storeDirectly(sessionId, atLimit)).toBeNull();

      // The app draws the line at the same byte.
      await expect(
        saveWorkout(member.db, member.id, sessionId, { unit: "kg", entries: over, notes: "" }, await currentVersion(sessionId)),
      ).rejects.toBeInstanceOf(WorkoutTooLargeError);
      await saveWorkout(member.db, member.id, sessionId, { unit: "kg", entries: atLimit, notes: "" }, await currentVersion(sessionId));
      const finished = await finishWorkout(
        member.db, member.id, sessionId, { unit: "kg", entries: atLimit, notes: "" }, new Date().toISOString(), await currentVersion(sessionId),
      );
      expect(storedEntriesBytes(finished.entries)).toBe(MAX_ENTRIES_BYTES);
    });
  }

  it("reports a write the database refuses for good as invalid, not as a temporary failure", async () => {
    const sessionId = await startedSession("IT Refused");
    // Passes the app's schema, but PostgreSQL's jsonb cannot hold \u0000 (22P05).
    const entries: WorkoutEntries = {
      version: 1,
      items: [{ item_id: crypto.randomUUID(), name: "Bench\u0000Press", sets: [{ weight: 60, reps: 5, done: true }] }],
    };
    const invalid = (error: unknown) => error instanceof DataError && error.code === "invalid";
    await expect(
      saveWorkout(member.db, member.id, sessionId, { unit: "kg", entries, notes: "" }, await currentVersion(sessionId)),
    ).rejects.toSatisfy(invalid);
    await expect(
      finishWorkout(member.db, member.id, sessionId, { unit: "kg", entries, notes: "" }, new Date().toISOString(), await currentVersion(sessionId)),
    ).rejects.toSatisfy(invalid);
  });
});
