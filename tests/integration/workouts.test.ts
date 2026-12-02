import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataError } from "@/lib/data/model";
import { createAdhocSession, getSession, listSessionsForWeek } from "@/lib/data/sessions";
import {
  WorkoutConflictError,
  discardWorkout,
  finishWorkout,
  getWorkoutLog,
  recentPerformances,
  saveWorkout,
  startQuickWorkout,
  startWorkout,
} from "@/lib/data/workouts";
import { initialEntries, planExercise, type WorkoutEntries } from "@/lib/workouts/model";
import { createTestUser, currentVersion, deleteTestUsers, integrationReady, service, type TestUser } from "./helpers";

/**
 * Live workouts against a real database, as real members. Cross-member cases
 * use the attacker's own client and user id, as the app would.
 */

const WEEK = "2026-W46";
const MONDAY = "2026-11-09";

async function rejects(promise: Promise<unknown>, code: DataError["code"]) {
  await expect(promise).rejects.toSatisfy((error: unknown) => error instanceof DataError && error.code === code);
}

describe.skipIf(!integrationReady)("workout logs (local Supabase)", () => {
  let a: TestUser;
  let b: TestUser;

  beforeAll(async () => {
    a = await createTestUser("wa");
    b = await createTestUser("wb");
  });

  afterAll(async () => {
    if (!integrationReady) return;
    await deleteTestUsers();
  });

  async function sessionWithLift(user: TestUser, name: string) {
    const session = await createAdhocSession(user.db, user.id, {
      name,
      category: "strength",
      date: MONDAY,
      items: [{ name: "Bench Press", instruction: "3 × 5", rest: "2 min", equipment: ["barbell"] }],
    });
    const plans = session.items.map((item) => planExercise(item, session.category));
    return { session, entries: initialEntries(plans) };
  }

  function withSets(entries: WorkoutEntries, sets: WorkoutEntries["items"][number]["sets"]): WorkoutEntries {
    return { version: 1, items: [{ ...entries.items[0]!, sets }] };
  }

  it("starts, saves and finishes a workout; the session shows it", async () => {
    const { session, entries } = await sessionWithLift(a, "IT Workout");
    expect(entries.items[0]!.sets).toHaveLength(3);

    const started = await startWorkout(a.db, a.id, session.id, { unit: "kg", entries });
    expect(started).toMatchObject({ sessionId: session.id, status: "in_progress", finishedAt: null });
    // Starting again returns the same log.
    expect((await startWorkout(a.db, a.id, session.id, { unit: "lb", entries })).id).toBe(started.id);
    expect((await getSession(a.db, a.id, session.id))?.workoutStatus).toBe("in_progress");

    const logged = withSets(entries, [
      { weight: 80, reps: 5, done: true },
      { weight: 80, reps: 5, done: true },
      { weight: null, reps: null, done: false },
    ]);
    await saveWorkout(a.db, a.id, session.id, { unit: "kg", entries: logged, notes: "" }, await currentVersion(session.id));

    // A finish time from before the start is held to the start.
    const finished = await finishWorkout(a.db, a.id, session.id, { unit: "kg", entries: logged, notes: "Good" }, "2000-01-01T00:00:00Z", await currentVersion(session.id));
    expect(finished.status).toBe("completed");
    expect(finished.finishedAt && Date.parse(finished.finishedAt)).toBe(Date.parse(started.startedAt) + 1);
    expect(finished.entries.items[0]!.sets.filter((set) => set.done)).toHaveLength(2);

    // Editing and finishing again keeps the first finish time.
    const again = await finishWorkout(a.db, a.id, session.id, { unit: "kg", entries: logged, notes: "Edited" }, new Date().toISOString(), await currentVersion(session.id));
    expect(again.finishedAt).toBe(finished.finishedAt);

    const week = await listSessionsForWeek(a.db, a.id, WEEK);
    expect(week.find((s) => s.id === session.id)?.workoutStatus).toBe("completed");
  });

  it("remembers last time for the same exercise in another session", async () => {
    const { session } = await sessionWithLift(a, "IT Next Workout");
    const history = await recentPerformances(a.db, a.id, session.id);
    expect(history.get("bench press")).toMatchObject({ unit: "kg", sets: [{ weight: 80, reps: 5 }, { weight: 80, reps: 5 }] });
    // Another member's history is their own.
    expect((await recentPerformances(b.db, b.id, session.id)).size).toBe(0);
  });

  it("refuses invalid progress", async () => {
    const { session, entries } = await sessionWithLift(a, "IT Invalid");
    const { updatedAt } = await startWorkout(a.db, a.id, session.id, { unit: "kg", entries });
    const check = { expectedUpdatedAt: updatedAt };
    const good = { unit: "kg" as const, entries };
    await rejects(
      saveWorkout(a.db, a.id, session.id, { unit: "kg", entries: withSets(entries, [{ weight: -5, reps: 5, done: true }]) }, check),
      "invalid",
    );
    await rejects(saveWorkout(a.db, a.id, "not-a-uuid", good, check), "not_found");
    // No write without a readable version, on a save or a finish.
    for (const bad of [undefined, null, "yesterday", 'x",id.neq.0']) {
      await rejects(saveWorkout(a.db, a.id, session.id, good, { expectedUpdatedAt: bad }), "invalid");
      await rejects(finishWorkout(a.db, a.id, session.id, good, new Date().toISOString(), { expectedUpdatedAt: bad }), "invalid");
    }
    await rejects(saveWorkout(a.db, a.id, session.id, good, { ...check, operation: "phone" }), "invalid");
    await rejects(saveWorkout(a.db, a.id, session.id, good, { ...check, after: ["phone"] }), "invalid");
    expect((await getWorkoutLog(a.db, a.id, session.id))?.updatedAt).toBe(updatedAt);
  });

  it("another member can neither start, read, save nor discard my workout", async () => {
    const { session, entries } = await sessionWithLift(a, "IT Private");
    await rejects(startWorkout(b.db, b.id, session.id, { unit: "kg", entries }), "not_found");
    await startWorkout(a.db, a.id, session.id, { unit: "kg", entries });

    expect(await getWorkoutLog(b.db, b.id, session.id)).toBeNull();
    await rejects(saveWorkout(b.db, b.id, session.id, { unit: "kg", entries, notes: "hijack" }, await currentVersion(session.id)), "not_found");
    await discardWorkout(b.db, b.id, session.id);

    // Past the app's own filters: straight at the table with b's client.
    await b.db.from("workout_logs").update({ notes: "hijack" }).eq("session_id", session.id);
    await b.db.from("workout_logs").delete().eq("session_id", session.id);

    const { data } = await service().from("workout_logs").select("notes").eq("session_id", session.id).single();
    expect(data?.notes).toBe("");
  });

  it("discarding removes the log and keeps the session", async () => {
    const { session, entries } = await sessionWithLift(a, "IT Discard");
    await startWorkout(a.db, a.id, session.id, { unit: "kg", entries });
    await discardWorkout(a.db, a.id, session.id);
    expect(await getWorkoutLog(a.db, a.id, session.id)).toBeNull();
    expect((await getSession(a.db, a.id, session.id))?.workoutStatus).toBeNull();
  });

  type Lifted = Awaited<ReturnType<typeof sessionWithLift>>;
  const set = (weight: number) => ({ weight, reps: 8, done: true });
  const state = ({ entries }: Lifted, ...weights: number[]) => ({
    unit: "kg" as const,
    entries: withSets(entries, weights.map(set)),
    notes: "",
  });
  const stored = async ({ session }: Lifted) => {
    const log = await getWorkoutLog(a.db, a.id, session.id);
    return { status: log?.status, weights: log?.entries.items[0]!.sets.filter((s) => s.done).map((s) => s.weight) };
  };
  const refused = async (promise: Promise<unknown>) => {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorkoutConflictError);
    return (error as WorkoutConflictError).latest;
  };
  const at = () => new Date().toISOString();

  // The same for two tabs of one browser and for two devices: a write is known
  // only by its own id, never by where it came from.
  describe("two screens on one version", () => {
    async function opened(name: string) {
      const lifted = await sessionWithLift(a, name);
      const { updatedAt } = await startWorkout(a.db, a.id, lifted.session.id, { unit: "kg", entries: lifted.entries });
      const save = (weights: number[], check: object = {}) =>
        saveWorkout(a.db, a.id, lifted.session.id, state(lifted, ...weights), { expectedUpdatedAt: updatedAt, ...check });
      const finish = (weights: number[], check: object = {}, finishedAt = at()) =>
        finishWorkout(a.db, a.id, lifted.session.id, state(lifted, ...weights), finishedAt, { expectedUpdatedAt: updatedAt, ...check });
      return { lifted, updatedAt, save, finish };
    }

    it.each([
      ["save", "save"],
      ["save", "finish"],
      ["finish", "save"],
      ["finish", "finish"],
    ] as const)("the first %s stays when the other sends a distinct %s", async (firstKind, secondKind) => {
      const { lifted, updatedAt, save, finish } = await opened(`IT ${firstKind} ${secondKind}`);
      const first = { operation: crypto.randomUUID() };
      const second = { operation: crypto.randomUUID() };
      const version = firstKind === "save" ? await save([60], first) : (await finish([60], first)).updatedAt;
      expect(version).not.toBe(updatedAt);
      const kept = await stored(lifted);
      expect(kept.weights).toEqual([60]);

      const latest = await refused(secondKind === "save" ? save([70], second) : finish([70], second));
      expect(latest).toMatchObject({ updatedAt: version, entries: state(lifted, 60).entries });
      expect(await stored(lifted)).toEqual(kept);

      // Keeping the refused version means sending it on top of the one it was shown.
      const onTop = { expectedUpdatedAt: version, operation: crypto.randomUUID() };
      if (secondKind === "save") await save([70], onTop);
      else await finish([70], onTop);
      expect((await stored(lifted)).weights).toEqual([70]);
    });

    it("two distinct saves at the same moment: exactly one applies", async () => {
      const { save } = await opened("IT Race");
      const results = await Promise.allSettled([save([60], { operation: crypto.randomUUID() }), save([70], { operation: crypto.randomUUID() })]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    });

    it("a write with no id of its own is checked the same (a screen open since before ids)", async () => {
      const { lifted, save, finish } = await opened("IT No id");
      await save([60]);
      await refused(save([70]));
      await refused(finish([70]));
      expect((await stored(lifted)).weights).toEqual([60]);
    });

    it("a lost save sent again changes nothing the second time", async () => {
      const { lifted, save } = await opened("IT Lost save");
      const operation = crypto.randomUUID();
      const version = await save([60], { operation });
      // The same write again, twice and at once.
      expect(await Promise.all([save([60], { operation }), save([60], { operation })])).toEqual([version, version]);
      expect((await stored(lifted)).weights).toEqual([60]);
      // The id alone is not enough: different content under it is a distinct edit.
      await refused(save([70], { operation }));
    });

    it("a lost finish sent again keeps one finish", async () => {
      const { finish } = await opened("IT Lost finish");
      const operation = crypto.randomUUID();
      const done = await finish([60], { operation });
      expect(await finish([60], { operation }, at())).toEqual(done);
    });

    it("a lost quick finish sent again keeps the name and time it recorded", async () => {
      const id = await startQuickWorkout(a.db, a.id, { category: "strength", date: MONDAY, unit: "kg" });
      const empty = { unit: "kg" as const, entries: { version: 1 as const, items: [] }, notes: "" };
      const check = { ...(await currentVersion(id)), operation: crypto.randomUUID() };
      const done = await finishWorkout(a.db, a.id, id, empty, at(), check, "Evening lift");
      const session = await getSession(a.db, a.id, id);
      expect(await finishWorkout(a.db, a.id, id, empty, at(), check, "Evening lift")).toEqual(done);
      expect(await getSession(a.db, a.id, id)).toEqual(session);
      expect(session?.name).toBe("Evening lift");
    });

    it("further edits after lost replies go on top of the sender's own writes", async () => {
      const { lifted, save, finish } = await opened("IT Lost then more");
      const [one, two, three, four] = Array.from({ length: 4 }, () => crypto.randomUUID());
      await save([60], { operation: one });
      // `two` never reached TrainGrid; `three` knows about both.
      await save([60, 60, 60], { operation: three, after: [one, two] });
      expect((await stored(lifted)).weights).toEqual([60, 60, 60]);
      // That reply was lost too, and Finish is next.
      const done = await finish([60, 60, 60, 60], { operation: four, after: [one, two, three] });
      expect(done).toMatchObject({ status: "completed" });
      // And that one, and another edit follows it.
      await save([65], { operation: crypto.randomUUID(), after: [one, two, three, four] });
      expect(await stored(lifted)).toEqual({ status: "completed", weights: [65] });
    });

    it("a delayed write that arrives after a newer one of the same screen is refused", async () => {
      const { lifted, save } = await opened("IT Delayed");
      const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];
      await save([60, 60], { operation: two, after: [one] });
      await refused(save([60], { operation: one }));
      expect((await stored(lifted)).weights).toEqual([60, 60]);
    });

    it("somebody else's save on top of a lost one is never replaced", async () => {
      const { lifted, save, finish } = await opened("IT Lost, then other");
      const one = crypto.randomUUID();
      const version = await save([60], { operation: one });
      await save([60, 90], { expectedUpdatedAt: version, operation: crypto.randomUUID() });
      // Exact retry, further edits and a finish alike: not the last write any more.
      await refused(save([60], { operation: one }));
      await refused(save([60, 60], { operation: crypto.randomUUID(), after: [one] }));
      await refused(finish([60, 60], { operation: crypto.randomUUID(), after: [one] }));
      expect(await stored(lifted)).toEqual({ status: "in_progress", weights: [60, 90] });
    });

    it("two screens that took over the same lost write cannot both build on it", async () => {
      const { lifted, save } = await opened("IT Fork");
      const one = crypto.randomUUID();
      await save([60], { operation: one });
      await save([60, 70], { operation: crypto.randomUUID(), after: [one] });
      await refused(save([60, 80], { operation: crypto.randomUUID(), after: [one] }));
      expect((await stored(lifted)).weights).toEqual([60, 70]);
    });
  });

  it("a checked write of another member's workout is not found, never a conflict that reveals it", async () => {
    const { session, entries } = await sessionWithLift(a, "IT Checked other");
    const loaded = await startWorkout(a.db, a.id, session.id, { unit: "kg", entries });
    const check = { expectedUpdatedAt: loaded.updatedAt, operation: crypto.randomUUID(), after: [crypto.randomUUID()] };
    for (const expectedUpdatedAt of [loaded.updatedAt, new Date(0).toISOString()]) {
      await rejects(saveWorkout(b.db, b.id, session.id, { unit: "kg", entries, notes: "" }, { ...check, expectedUpdatedAt }), "not_found");
      await rejects(
        finishWorkout(b.db, b.id, session.id, { unit: "kg", entries, notes: "" }, at(), { ...check, expectedUpdatedAt }),
        "not_found",
      );
    }
  });

  // The build before write ids, until it is off production (RELEASING: the live build keeps working).
  describe("the build before write ids", () => {
    const DEVICE = "0e000000-0000-4000-8000-0000000000a1";

    async function opened(name: string) {
      const lifted = await sessionWithLift(a, name);
      const { updatedAt } = await startWorkout(a.db, a.id, lifted.session.id, { unit: "kg", entries: lifted.entries });
      // Exactly what that build sends.
      const save = async (expected: string, ...weights: number[]) => {
        const { entries } = state(lifted, ...weights);
        const { data, error } = await a.db
          .from("workout_logs")
          .update({ unit: "kg", entries: entries as never, notes: "", saved_by: DEVICE })
          .eq("session_id", lifted.session.id)
          .eq("user_id", a.id)
          .or(`updated_at.eq."${expected}",saved_by.eq.${DEVICE}`)
          .select("updated_at")
          .maybeSingle();
        expect(error).toBeNull();
        return data?.updated_at;
      };
      const finish = (expected: string, ...weights: number[]) =>
        a.db.rpc("finish_workout", {
          p_session_id: lifted.session.id,
          p_unit: "kg",
          p_entries: state(lifted, ...weights).entries as never,
          p_notes: "",
          p_finished_at: at(),
          p_expected_updated_at: expected,
          p_device: DEVICE,
        });
      return { lifted, updatedAt, save, finish };
    }

    it("still saves and finishes, lost replies included", async () => {
      const { lifted, updatedAt, save, finish } = await opened("IT Before ids");
      expect(await save(updatedAt, 60)).toBeTruthy();
      expect(await save(updatedAt, 60, 60)).toBeTruthy();
      expect((await finish(updatedAt, 60, 60, 60)).error).toBeNull();
      expect(await stored(lifted)).toEqual({ status: "completed", weights: [60, 60, 60] });
    });

    it("cannot replace a save made with one, in the same browser or not", async () => {
      const { lifted, updatedAt, save } = await opened("IT Before and after ids");
      const version = (await save(updatedAt, 60))!;
      await saveWorkout(a.db, a.id, lifted.session.id, state(lifted, 70), { expectedUpdatedAt: version, operation: crypto.randomUUID() });
      expect(await save(version, 80)).toBeUndefined();
      expect((await stored(lifted)).weights).toEqual([70]);
    });

    it("its save is never taken for the write before it", async () => {
      const { lifted, updatedAt, save } = await opened("IT After before ids");
      const one = crypto.randomUUID();
      const check = { expectedUpdatedAt: updatedAt, operation: one };
      const version = await saveWorkout(a.db, a.id, lifted.session.id, state(lifted, 60), check);
      expect(await save(version, 90)).toBeTruthy();
      await refused(saveWorkout(a.db, a.id, lifted.session.id, state(lifted, 60), check));
      await refused(saveWorkout(a.db, a.id, lifted.session.id, state(lifted, 60, 60), { ...check, operation: crypto.randomUUID(), after: [one] }));
      expect((await stored(lifted)).weights).toEqual([90]);
    });
  });
});
