import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toPlannerSession } from "@/lib/data/planner";
import { createAdhocSession, listPlannerWeek, listSessionsForWeek } from "@/lib/data/sessions";
import { finishWorkout, startWorkout } from "@/lib/data/workouts";
import { EMPTY_ENTRIES } from "@/lib/workouts/model";
import { createTestUser, currentVersion, deleteTestUsers, integrationReady, service, type TestUser } from "./helpers";

/**
 * REC-10: the planner's thin read (listPlannerWeek) shows exactly what the
 * full read did through toPlannerSession: the same sessions, in the same
 * order, with the same finished and unreadable flags.
 */

const WEEK = "2026-W46";
const MONDAY = "2026-11-09";

describe.skipIf(!integrationReady)("planner week read (local Supabase)", () => {
  let member: TestUser;

  beforeAll(async () => {
    member = await createTestUser("planner-read");
    const add = (name: string, date: string, startTime: string | null) =>
      createAdhocSession(member.db, member.id, {
        name,
        category: "strength",
        date,
        startTime,
        durationMinutes: 45,
        notes: "Long notes the grid never shows. ".repeat(20),
        items: [{ name: "Squat", instruction: "5 × 5", rest: "", target: "", notes: "", equipment: ["barbell"], videoUrl: "" }],
      });
    await add("Evening", MONDAY, "18:00");
    await add("Untimed", MONDAY, null);
    await add("Morning", MONDAY, "06:30");
    const done = await add("Finished", "2026-11-10", "07:00");
    await add("Next week", "2026-11-16", "07:00");

    // A finished workout, and a session whose stored exercises can't be read (REC-04).
    await startWorkout(member.db, member.id, done.id, { unit: "kg", entries: EMPTY_ENTRIES });
    await finishWorkout(member.db, member.id, done.id, { unit: "kg", entries: EMPTY_ENTRIES, notes: "" }, new Date().toISOString(), await currentVersion(done.id));
    const unreadable = await add("Legacy", "2026-11-11", null);
    const { error } = await service()
      .from("scheduled_sessions")
      .update({ snapshot: { version: 1, items: [{ id: "legacy", label: "Squat 5×5" }] } })
      .eq("id", unreadable.id);
    if (error) throw new Error(error.message);
  });

  afterAll(async () => {
    if (!integrationReady) return;
    await deleteTestUsers();
  });

  it("gives the planner exactly what the full read gave it", async () => {
    const thin = await listPlannerWeek(member.db, member.id, WEEK);
    const full = (await listSessionsForWeek(member.db, member.id, WEEK)).map(toPlannerSession);
    expect(thin).toEqual(full);
    expect(thin.map((session) => session.name)).toEqual(["Untimed", "Morning", "Evening", "Finished", "Legacy"]);
    expect(thin.find((session) => session.name === "Finished")?.completed).toBe(true);
    expect(thin.find((session) => session.name === "Legacy")?.unreadable).toBe(true);
  });

  it("refuses a week that isn't one", async () => {
    await expect(listPlannerWeek(member.db, member.id, "2026-W99")).rejects.toThrow();
  });
});
