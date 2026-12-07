import { describe, expect, it } from "vitest";
import type { ReadableWorkoutLog } from "./model";
import {
  MAX_AFTER,
  isSettled,
  nextWrite,
  pickDraft,
  restorePlan,
  sameProgress,
  saveFailure,
  type Progress,
  type WorkoutDraft,
  type WorkoutWrite,
} from "./writes";

const ITEM = "0e000000-0000-4000-8000-000000000001";
const V1 = "2026-12-03T10:00:00.000001+00:00";
const V2 = "2026-12-03T10:00:00.000002+00:00";

function progress(...weights: number[]): Progress {
  return {
    unit: "kg",
    notes: "",
    entries: { version: 1, items: [{ item_id: ITEM, name: "Bench", sets: weights.map((weight) => ({ weight, reps: 5, done: true })) }] },
  };
}

function log(updatedAt: string, values: Progress, status: ReadableWorkoutLog["status"] = "in_progress"): ReadableWorkoutLog {
  const finishedAt = status === "completed" ? updatedAt : null;
  return { id: ITEM, sessionId: ITEM, status, startedAt: V1, finishedAt, updatedAt, ...values };
}

const ids = () => {
  let next = 0;
  return () => `id-${(next += 1)}`;
};
const save = (values: Progress) => ({ kind: "save" as const, expected: V1, progress: values });
const finish = (values: Progress, name?: string) => ({ kind: "finish" as const, expected: V1, progress: values, finishedAt: V2, name });

describe("sameProgress", () => {
  it("compares what TrainGrid would store, whatever the key order or padding", () => {
    const reordered: Progress = {
      entries: { items: [{ sets: [{ done: true, reps: 5, weight: 60.001 }], name: " Bench ", item_id: ITEM }], version: 1 },
      notes: " ",
      unit: "kg",
    };
    expect(sameProgress(progress(60), reordered)).toBe(true);
    expect(sameProgress(progress(60), progress(65))).toBe(false);
    expect(sameProgress(progress(60), { ...progress(60), unit: "lb" })).toBe(false);
    expect(sameProgress(progress(60), { ...progress(60), notes: "Hard" })).toBe(false);
  });

  it("never matches something TrainGrid would refuse", () => {
    expect(sameProgress(progress(-5), progress(-5))).toBe(false);
  });
});

describe("nextWrite", () => {
  it("sends the same request again under the same id, from a stored copy too", () => {
    const newId = ids();
    const first = nextWrite(null, save(progress(60)), newId);
    expect(first).toMatchObject({ id: "id-1", expected: V1, after: [] });
    const kept = JSON.parse(JSON.stringify(first)) as WorkoutWrite;
    expect(nextWrite(kept, save(progress(60)), newId)).toBe(kept);
  });

  it("gives a changed request its own id, after the ones before it", () => {
    const newId = ids();
    const first = nextWrite(null, save(progress(60)), newId);
    const second = nextWrite(first, save(progress(60, 60)), newId);
    expect(second).toMatchObject({ id: "id-2", after: ["id-1"] });
    const done = nextWrite(second, finish(progress(60, 60)), newId);
    expect(done).toMatchObject({ id: "id-3", kind: "finish", after: ["id-1", "id-2"] });
    // Finish tapped again: the same finish, with its first time. A new name, or a save, is not.
    expect(nextWrite(done, { ...finish(progress(60, 60)), finishedAt: "later" }, newId)).toBe(done);
    expect(nextWrite(done, finish(progress(60, 60), "Leg day"), newId)).toMatchObject({ id: "id-4", after: ["id-1", "id-2", "id-3"] });
    expect(nextWrite(done, save(progress(60, 60)), newId)).toMatchObject({ id: "id-5", kind: "save" });
  });

  it("settles the last save first rather than forget an unconfirmed one", () => {
    const newId = ids();
    let write = nextWrite(null, save(progress(0)), newId);
    for (let weight = 1; weight <= MAX_AFTER; weight += 1) write = nextWrite(write, save(progress(weight)), newId);
    expect(write.after).toHaveLength(MAX_AFTER);
    expect(nextWrite(write, save(progress(999)), newId)).toBe(write);
    expect(nextWrite(write, finish(progress(999)), newId)).toBe(write);
  });
});

describe("restoring a draft", () => {
  const draft = (values: Progress, rest: Partial<WorkoutDraft> = {}): WorkoutDraft => ({
    ...values,
    savedAt: Date.parse(V1),
    base: V1,
    pending: true,
    write: null,
    ...rest,
  });
  const sent = (values: Progress, kind: "save" | "finish" = "save"): WorkoutWrite => ({ id: "w", kind, expected: V1, after: [], progress: values });

  it("sends changes made on the current version, or on one later than the page", () => {
    expect(restorePlan(draft(progress(60)), log(V1, progress()))).toBe("resend");
    expect(restorePlan(draft(progress(60), { base: V2 }), log(V1, progress()))).toBe("resend");
  });

  it("asks when the log moved on and nothing of this screen's was on its way", () => {
    expect(restorePlan(draft(progress(60)), log(V2, progress(90)))).toBe("ask");
  });

  it("lets TrainGrid decide about an unconfirmed write, with or without further edits", () => {
    expect(restorePlan(draft(progress(60), { write: sent(progress(60)) }), log(V2, progress(60)))).toBe("resend");
    expect(restorePlan(draft(progress(60, 60), { write: sent(progress(60)) }), log(V2, progress(60)))).toBe("resend");
  });

  it("is done when the workout is finished with exactly these values, and keeps edits made after", () => {
    const finished = log(V2, progress(60), "completed");
    expect(restorePlan(draft(progress(60), { write: sent(progress(60), "finish") }), finished)).toBe("ignore");
    expect(restorePlan(draft(progress(65), { write: sent(progress(60), "finish") }), finished)).toBe("resend");
    expect(restorePlan(draft(progress(65)), finished)).toBe("ask");
  });

  it("shows a saved copy only when it is later than the page", () => {
    expect(restorePlan(draft(progress(60), { base: V2, pending: false }), log(V1, progress()))).toBe("ahead");
    expect(restorePlan(draft(progress(60), { pending: false }), log(V2, progress(90)))).toBe("ignore");
  });

  describe("in the format before write ids", () => {
    const old = (values: Progress, rest: Partial<WorkoutDraft> = {}) => {
      const kept = draft(values, rest);
      delete kept.write;
      return kept;
    };

    it("still restores", () => {
      expect(restorePlan(old(progress(60)), log(V1, progress()))).toBe("resend");
      expect(restorePlan(old(progress(60), { base: V2, pending: false }), log(V1, progress()))).toBe("ahead");
    });

    it("is dropped when its lost save did reach TrainGrid, and otherwise asks", () => {
      expect(restorePlan(old(progress(60)), log(V2, progress(60)))).toBe("ignore");
      expect(restorePlan(old(progress(60)), log(V2, progress(90)))).toBe("ask");
    });

    it("is never put onto a finished workout", () => {
      expect(restorePlan(old(progress(60)), log(V2, progress(90), "completed"))).toBe("ignore");
    });

    it("asks when it has no version and is newer by this phone's clock", () => {
      const before = old(progress(60), { base: undefined, pending: undefined, savedAt: Date.parse(V1) + 60_000 });
      expect(restorePlan(before, log(V1, progress(90)))).toBe("ask");
      expect(restorePlan(before, log(V1, progress(60)))).toBe("ignore");
      expect(restorePlan({ ...before, savedAt: Date.parse(V1) - 60_000 }, log(V1, progress(90)))).toBe("ignore");
    });
  });

  it("picks the latest unsaved draft, then the latest saved one, and keeps the rest of the unsaved", () => {
    const page = log(V1, progress());
    const saved = draft(progress(1), { pending: false });
    const savedLater = draft(progress(2), { pending: false, base: V2 });
    const unsaved = draft(progress(3), { savedAt: 10 });
    const unsavedLater = draft(progress(4), { savedAt: 20 });
    expect(pickDraft([saved, unsaved, savedLater, unsavedLater], page)).toBe(unsavedLater);
    expect(pickDraft([saved, savedLater], page)).toBe(savedLater);
    expect(pickDraft([], page)).toBeNull();
    expect([saved, savedLater, unsaved].map((one) => isSettled(one, page))).toEqual([true, true, false]);
  });
});

describe("saveFailure (HLD_REVIEW F05)", () => {
  it("retries only what may go through next time", () => {
    expect(saveFailure(null)).toBe("retry");
    expect(saveFailure({ ok: false, reason: "failed" })).toBe("retry");
  });

  it("stops retrying a write refused for good", () => {
    for (const reason of ["invalid", "too_large", "not_found"]) {
      expect(saveFailure({ ok: false, reason })).toBe("rejected");
    }
  });

  it("keeps the conflict choice and the unreadable stop", () => {
    expect(saveFailure({ ok: false, reason: "conflict" })).toBe("conflict");
    expect(saveFailure({ ok: false, reason: "unreadable" })).toBe("unreadable");
  });

  it("treats a reason it does not know as temporary", () => {
    expect(saveFailure({ ok: false, reason: "something_new" })).toBe("retry");
  });
});
