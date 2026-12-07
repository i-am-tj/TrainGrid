import {
  isLaterVersion,
  workoutProgressSchema,
  type WeightUnit,
  type WorkoutEntries,
  type ReadableWorkoutLog,
  type WorkoutProgress,
} from "./model";

/**
 * What the workout screen sends to TrainGrid, and what it keeps in the
 * browser until TrainGrid has confirmed it. Pure; components/workout/hooks.ts
 * does the sending and the storage.
 *
 * Every distinct change is one write with its own random id, built on one
 * version of the log. A write whose reply was lost may or may not have
 * reached TrainGrid, so it stays "unconfirmed" until a later reply settles
 * it: sent again unchanged it keeps its id, and a changed one lists it in
 * `after`, which lets TrainGrid put it on top of the sender's own earlier
 * write and of nobody else's.
 */

export type Progress = { unit: WeightUnit; entries: WorkoutEntries; notes: string };

export type WorkoutWrite = {
  id: string;
  kind: "save" | "finish";
  /** The version (updated_at) it builds on. */
  expected: string;
  /** This screen's earlier unconfirmed writes on that version, oldest first. */
  after: string[];
  progress: Progress;
  /** Finish only: when Finish was tapped, and a quick workout's name. */
  finishedAt?: string;
  name?: string;
};

/** The most unconfirmed writes one write can build on. */
export const MAX_AFTER = 50;

/** The workout as this screen last had it, kept in the browser so a lost signal never loses a set. */
export type WorkoutDraft = Progress & {
  /** ms since epoch, this device's clock. */
  savedAt: number;
  /** The log's updated_at these values were made on top of. Absent in drafts kept before versions. */
  base?: string | null;
  /** True while these values have not reached TrainGrid. */
  pending?: boolean;
  /** The last unconfirmed write, if any. Absent in drafts kept before writes had ids. */
  write?: WorkoutWrite | null;
  /**
   * The member it belongs to, so signing out on a shared browser only ever
   * offers a member their own unsynced work (lib/workouts/draft-retention.ts).
   * Absent in drafts kept before REC-09.
   */
  owner?: string;
  /** When the current rest ends (ms since epoch), so a reload keeps the timer. */
  restEndsAt?: number | null;
  restTotal?: number | null;
};

/** Whether two states are the same once TrainGrid has stored them. */
export function sameProgress(a: WorkoutProgress, b: WorkoutProgress): boolean {
  const stored = ({ unit, entries, notes }: WorkoutProgress) => {
    const parsed = workoutProgressSchema.safeParse({ unit, entries, notes });
    return parsed.success ? JSON.stringify(parsed.data) : null;
  };
  const first = stored(a);
  return first !== null && first === stored(b);
}

/**
 * The write to send for `intent`: the unconfirmed one again if this is the
 * same request, otherwise a new one on top of it.
 */
export function nextWrite(
  unconfirmed: WorkoutWrite | null,
  intent: Pick<WorkoutWrite, "kind" | "expected" | "progress" | "finishedAt" | "name">,
  newId: () => string,
): WorkoutWrite {
  if (!unconfirmed) return { ...intent, id: newId(), after: [] };
  const same =
    unconfirmed.kind === intent.kind &&
    unconfirmed.name === intent.name &&
    sameProgress(unconfirmed.progress, intent.progress);
  if (same) return unconfirmed;
  // No room to list another: settle the last save first, the change goes next.
  if (unconfirmed.kind === "save" && unconfirmed.after.length >= MAX_AFTER) return unconfirmed;
  return { ...intent, id: newId(), after: [...unconfirmed.after, unconfirmed.id].slice(-MAX_AFTER) };
}

/** Whether a draft may hold changes TrainGrid does not have. */
function mayBeUnsaved(draft: WorkoutDraft, log: ReadableWorkoutLog): boolean {
  // Before versions: the newer of the two by this phone's clock.
  return draft.base ? draft.pending === true : draft.savedAt > Date.parse(log.updatedAt);
}

/** The draft to restore: unsaved changes first (the latest of them), else the newest saved copy. */
export function pickDraft<T extends WorkoutDraft>(drafts: readonly T[], log: ReadableWorkoutLog): T | null {
  const unsaved = drafts.filter((draft) => mayBeUnsaved(draft, log)).sort((a, b) => b.savedAt - a.savedAt);
  if (unsaved[0]) return unsaved[0];
  return drafts.reduce<T | null>((best, draft) => {
    if (!best?.base) return draft;
    return draft.base && isLaterVersion(draft.base, best.base) ? draft : best;
  }, null);
}

/** Whether a draft that was not picked can go: TrainGrid already has it. */
export function isSettled(draft: WorkoutDraft, log: ReadableWorkoutLog): boolean {
  return !mayBeUnsaved(draft, log);
}

/**
 * What reopening a workout does with a kept draft:
 *
 *   ignore  TrainGrid has it, or something newer it was part of
 *   ahead   the page is older than this browser's last confirmed save: show that
 *   resend  restore it and send it; TrainGrid refuses it if somebody else saved since
 *   ask     restore it, but somebody else saved since: the member chooses
 */
export function restorePlan(draft: WorkoutDraft, log: ReadableWorkoutLog): "ignore" | "ahead" | "resend" | "ask" {
  // Drafts kept before writes had ids were never restored onto a finished workout.
  if (log.status === "completed" && draft.write === undefined) return "ignore";
  const same = sameProgress(draft, log);
  if (!draft.base) return same || !mayBeUnsaved(draft, log) ? "ignore" : "ask";
  if (!draft.pending) {
    return log.status === "in_progress" && isLaterVersion(draft.base, log.updatedAt) ? "ahead" : "ignore";
  }
  if (draft.write) return same && log.status === "completed" ? "ignore" : "resend";
  if (draft.base === log.updatedAt || isLaterVersion(draft.base, log.updatedAt)) return "resend";
  return same ? "ignore" : "ask";
}

/** Refusals that sending the same write again cannot change (lib/workouts/actions.ts). */
const REFUSED_FOR_GOOD = new Set(["invalid", "too_large", "not_found"]);

/**
 * What a write that did not go through means for saving (REC-05, F05):
 *
 *   retry       temporary (no reply, no connection, TrainGrid unreachable): keep
 *               it on the phone and try again on reconnect and every 15 seconds
 *   rejected    refused for good: keep it on the phone and stop trying until
 *               the member changes something (the change is a new write)
 *   conflict    saved somewhere else since: the member chooses
 *   unreadable  the stored sets can't be read: saving stops for good
 *
 * An unknown reason counts as temporary, as before.
 */
export function saveFailure(result: { ok: false; reason: string } | null): "retry" | "rejected" | "conflict" | "unreadable" {
  if (!result) return "retry";
  if (result.reason === "conflict") return "conflict";
  if (result.reason === "unreadable") return "unreadable";
  return REFUSED_FOR_GOOD.has(result.reason) ? "rejected" : "retry";
}
