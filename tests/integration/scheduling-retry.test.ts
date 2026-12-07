import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataError } from "@/lib/data/model";
import { savePersonalRoutine } from "@/lib/data/routines";
import {
  SessionChangedError,
  createAdhocSession,
  getSession,
  replaceSessionItems,
  scheduleRoutine,
  updateSessionDetails,
} from "@/lib/data/sessions";
import { createTestUser, deleteTestUsers, integrationReady, service, type TestUser } from "./helpers";

/**
 * REC-07 (HLD_REVIEW F06, H04): scheduling has a retry identity, and a stale
 * edit never silently replaces a newer one.
 *
 *   - the same scheduling request sent again (a lost reply, a resubmitted
 *     form) gives the same occurrence, not a second one;
 *   - a second, deliberate schedule on the same day gives a second one;
 *   - an edit or customisation made on an old version is refused;
 *   - forms from before the change (no request id, no version) still work.
 */

const DATE = "2026-11-10";

describe.skipIf(!integrationReady)("scheduling retries and stale edits (local Supabase)", () => {
  let member: TestUser;
  let other: TestUser;
  let routineId: string;

  beforeAll(async () => {
    member = await createTestUser("sched-retry");
    other = await createTestUser("sched-other");
    routineId = await savePersonalRoutine(member.db, null, {
      name: "IT Tempo",
      category: "running",
      description: "",
      items: [{ name: "Tempo", instruction: "20 min", rest: "", target: "", notes: "", equipment: [], videoUrl: "" }],
    });
  });

  afterAll(async () => {
    if (!integrationReady) return;
    await deleteTestUsers();
  });

  async function sessionsOn(user: TestUser, date: string) {
    const { data } = await service().from("scheduled_sessions").select("id, name").eq("user_id", user.id).eq("date", date);
    return data ?? [];
  }

  it("gives the same occurrence when the same request is sent again", async () => {
    const requestId = crypto.randomUUID();
    const input = { routineId, date: DATE, startTime: "06:30", durationMinutes: null, notes: "", requestId };
    const first = await scheduleRoutine(member.db, member.id, input);
    const again = await scheduleRoutine(member.db, member.id, input);
    expect(again.id).toBe(first.id);
    expect(first.id).toBe(requestId);
    expect(await sessionsOn(member, DATE)).toHaveLength(1);

    const adhocRequest = crypto.randomUUID();
    const adhoc = { name: "Easy jog", category: "running" as const, date: "2026-11-11", startTime: null, durationMinutes: 30, notes: "", items: [], requestId: adhocRequest };
    const one = await createAdhocSession(member.db, member.id, adhoc);
    const two = await createAdhocSession(member.db, member.id, adhoc);
    expect(two.id).toBe(one.id);
    expect(await sessionsOn(member, "2026-11-11")).toHaveLength(1);
  });

  it("gives a second occurrence for a second, deliberate schedule on the same day", async () => {
    const date = "2026-11-12";
    const input = { routineId, date, startTime: "06:30", durationMinutes: null, notes: "" };
    await scheduleRoutine(member.db, member.id, { ...input, requestId: crypto.randomUUID() });
    await scheduleRoutine(member.db, member.id, { ...input, requestId: crypto.randomUUID() });
    expect(await sessionsOn(member, date)).toHaveLength(2);
  });

  it("refuses a request id sent again with different details", async () => {
    const requestId = crypto.randomUUID();
    await scheduleRoutine(member.db, member.id, { routineId, date: "2026-11-13", startTime: "06:30", durationMinutes: null, notes: "", requestId });
    await expect(
      scheduleRoutine(member.db, member.id, { routineId, date: "2026-11-13", startTime: "18:00", durationMinutes: null, notes: "", requestId }),
    ).rejects.toSatisfy((error: unknown) => error instanceof DataError && error.code === "invalid");
    expect(await sessionsOn(member, "2026-11-13")).toHaveLength(1);
  });

  it("never adopts another member's session through its id", async () => {
    const theirs = await createAdhocSession(other.db, other.id, {
      name: "Theirs", category: "other", date: DATE, startTime: null, durationMinutes: null, notes: "", items: [], requestId: crypto.randomUUID(),
    });
    await expect(
      createAdhocSession(member.db, member.id, {
        name: "Theirs", category: "other", date: DATE, startTime: null, durationMinutes: null, notes: "", items: [], requestId: theirs.id,
      }),
    ).rejects.toSatisfy((error: unknown) => error instanceof DataError);
    expect((await getSession(other.db, other.id, theirs.id))?.name).toBe("Theirs");
  });

  it("still schedules from a form without a request id, a new occurrence each time", async () => {
    const date = "2026-11-14";
    const input = { routineId, date, startTime: null, durationMinutes: null, notes: "" };
    await scheduleRoutine(member.db, member.id, input);
    await scheduleRoutine(member.db, member.id, input);
    expect(await sessionsOn(member, date)).toHaveLength(2);
  });

  it("refuses an edit made on an old version, and keeps the newer one", async () => {
    const session = await createAdhocSession(member.db, member.id, {
      name: "Long run", category: "running", date: "2026-11-15", startTime: null, durationMinutes: 90, notes: "", items: [], requestId: crypto.randomUUID(),
    });
    const details = { name: "Long run", category: "running" as const, date: "2026-11-15", startTime: null, durationMinutes: 90, notes: "" };
    // Two tabs opened the edit form on the same version; the first saves.
    const saved = await updateSessionDetails(member.db, member.id, session.id, { ...details, name: "Long run (hilly)" }, session.updatedAt);
    expect(saved.updatedAt).not.toBe(session.updatedAt);
    // The second, still on the old version, is refused.
    await expect(
      updateSessionDetails(member.db, member.id, session.id, { ...details, notes: "Easy pace" }, session.updatedAt),
    ).rejects.toBeInstanceOf(SessionChangedError);
    expect((await getSession(member.db, member.id, session.id))?.name).toBe("Long run (hilly)");
    // On the current version it goes through.
    const again = await updateSessionDetails(member.db, member.id, session.id, { ...details, notes: "Easy pace" }, saved.updatedAt);
    expect(again.notes).toBe("Easy pace");
  });

  it("refuses a customisation made on an old version", async () => {
    const session = await scheduleRoutine(member.db, member.id, {
      routineId, date: "2026-11-16", startTime: null, durationMinutes: null, notes: "", requestId: crypto.randomUUID(),
    });
    const item = { name: "Strides", instruction: "6 × 20 s", rest: "", target: "", notes: "", equipment: [], videoUrl: "" };
    const saved = await replaceSessionItems(member.db, member.id, session.id, [item], session.updatedAt);
    await expect(
      replaceSessionItems(member.db, member.id, session.id, [{ ...item, name: "Hills" }], session.updatedAt),
    ).rejects.toBeInstanceOf(SessionChangedError);
    expect((await getSession(member.db, member.id, session.id))?.items?.map((i) => i.name)).toEqual(["Strides"]);
    await replaceSessionItems(member.db, member.id, session.id, [{ ...item, name: "Hills" }], saved.updatedAt);
  });

  it("still applies an edit from a form without a version", async () => {
    const session = await createAdhocSession(member.db, member.id, {
      name: "Swim", category: "other", date: "2026-11-17", startTime: null, durationMinutes: null, notes: "", items: [], requestId: crypto.randomUUID(),
    });
    const updated = await updateSessionDetails(member.db, member.id, session.id, {
      name: "Swim drills", category: "other", date: "2026-11-17", startTime: null, durationMinutes: null, notes: "",
    });
    expect(updated.name).toBe("Swim drills");
  });
});
