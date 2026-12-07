"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { MembershipUnavailableError } from "@/lib/auth/session";
import { DataError } from "@/lib/data/model";
import { memberData } from "@/lib/data/server";
import { deleteSession, getSession } from "@/lib/data/sessions";
import {
  UnreadableWorkoutError,
  WorkoutConflictError,
  WorkoutTooLargeError,
  discardWorkout,
  finishWorkout,
  saveWorkout,
  startQuickWorkout,
  startWorkout,
} from "@/lib/data/workouts";
import { reportOutcome, type Operation } from "@/lib/observability/outcomes";
import { getRequestToday } from "@/lib/today";
import type { ReadableWorkoutLog, WorkoutLog, WorkoutProgress } from "./model";

/**
 * The workout screen's mutations. Called from event handlers, so each
 * returns a result instead of throwing: a dropped connection in the gym must
 * never become an error page. Every call starts from memberData() (the
 * verified member and their own client); the data layer validates the input
 * and Row Level Security checks ownership again.
 *
 * A failed result says whether trying again can help (REC-05, F05):
 *
 *   failed       temporary: no connection, a timeout, TrainGrid or its
 *                database unreachable (membership included). Try again.
 *   too_large    for good: more sets than one workout can store. Remove some.
 *   invalid      for good: TrainGrid refuses these values. Change them.
 *   not_found    for good: the workout is gone (discarded somewhere else).
 *   unreadable   for good: the stored sets can't be read, so nothing was
 *                saved over them (REC-04).
 *   conflict     saved somewhere else since; the member chooses (REC-03).
 *
 * Each failure is also logged as a sanitized outcome (lib/observability/outcomes.ts).
 */

export type WorkoutRejection = "invalid" | "too_large" | "not_found" | "unreadable";

export type WorkoutActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: WorkoutRejection | "failed" }
  /** Saved somewhere else (another tab or device) since this screen last saw it; `latest` is that version. */
  | { ok: false; reason: "conflict"; latest: ReadableWorkoutLog };

type Failure = Exclude<WorkoutActionResult<never>, { ok: true }>;

function failure(operation: Operation, error: unknown): Failure {
  if (error instanceof WorkoutConflictError) {
    reportOutcome(operation, "conflict");
    return { ok: false, reason: "conflict", latest: error.latest };
  }
  if (error instanceof UnreadableWorkoutError) {
    reportOutcome(operation, "invalid", { reason: "unreadable" });
    return { ok: false, reason: "unreadable" };
  }
  if (error instanceof WorkoutTooLargeError) {
    reportOutcome(operation, "invalid", { reason: "too_large" });
    return { ok: false, reason: "too_large" };
  }
  if (error instanceof MembershipUnavailableError) {
    reportOutcome(operation, "dependency_failure", { reason: "member_check" });
    return { ok: false, reason: "failed" };
  }
  if (error instanceof DataError && error.code !== "unavailable") {
    reportOutcome(operation, "invalid", { reason: error.code === "not_found" ? "not_found" : "refused" });
    return { ok: false, reason: error.code };
  }
  console.error("workout action failed", { message: error instanceof Error ? error.message : "unknown" });
  reportOutcome(operation, "dependency_failure");
  return { ok: false, reason: "failed" };
}

async function attempt<T>(operation: Operation, run: () => Promise<T>): Promise<WorkoutActionResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    // memberData() redirects a signed-out visitor or a revoked member; let Next handle that.
    if (error instanceof Error && "digest" in error) throw error;
    return failure(operation, error);
  }
}

/** The member and their client; when membership can't be checked, a temporary failure, not a redirect. */
const member = () => memberData({ unavailable: "throw" });

function revalidateMemberPages() {
  revalidatePath("/", "layout");
}

export async function startWorkoutAction(
  sessionId: string,
  progress: WorkoutProgress,
): Promise<WorkoutActionResult<WorkoutLog>> {
  const result = await attempt("workout.start", async () => {
    const { db, userId } = await member();
    return startWorkout(db, userId, sessionId, progress);
  });
  if (result.ok) revalidateMemberPages();
  return result;
}

/** The version this write builds on, its own id, and the sender's unconfirmed writes before it: see WriteCheck. */
export type WorkoutWriteCheck = { expectedUpdatedAt: string; operation: string; after: string[] };

/**
 * Saves progress unless the log was saved somewhere else since this screen
 * last saw it. Returns the new version, or a conflict with the newer log. A
 * missing version is refused as invalid, never treated as "overwrite".
 */
export async function saveWorkoutAction(
  sessionId: string,
  progress: WorkoutProgress,
  check: WorkoutWriteCheck,
): Promise<WorkoutActionResult<string>> {
  return attempt("workout.save", async () => {
    const { db, userId } = await member();
    return saveWorkout(db, userId, sessionId, progress, required(check));
  });
}

/**
 * From the client, so possibly missing: a null version fails validation. A
 * screen opened before writes had ids sends no operation; its version is
 * still checked.
 */
function required(check: WorkoutWriteCheck | undefined) {
  return { expectedUpdatedAt: check?.expectedUpdatedAt ?? null, operation: check?.operation, after: check?.after };
}

/**
 * Finishes the workout. For a quick workout, `name` is the name the member
 * gave it at the finish, and the session records the time actually trained,
 * in the same transaction as the finish. Like a save, it does not overwrite
 * a newer save from somewhere else.
 */
export async function finishWorkoutAction(
  sessionId: string,
  progress: WorkoutProgress,
  finishedAt: string,
  check: WorkoutWriteCheck,
  name?: string,
): Promise<WorkoutActionResult<ReadableWorkoutLog>> {
  const result = await attempt("workout.finish", async () => {
    const { db, userId } = await member();
    return finishWorkout(db, userId, sessionId, progress, finishedAt, required(check), name);
  });
  if (result.ok) revalidateMemberPages();
  return result;
}

/**
 * "Start an unplanned workout" on Home: a quick session for the member's today, with its
 * workout already started, then straight into the workout screen. Only the
 * type, the weight unit this phone uses and the request id (so a resent
 * form returns the same workout) come from the form.
 */
export async function startQuickWorkoutAction(form: FormData) {
  const { db, userId } = await memberData();
  const today = await getRequestToday();
  const sessionId = await startQuickWorkout(db, userId, {
    category: form.get("category"),
    date: today.date,
    unit: form.get("unit"),
    requestId: form.get("request"),
  });
  revalidateMemberPages();
  redirect(`/workout/${sessionId}`);
}

/**
 * Discards the workout. A planned session stays on the calendar; a quick one
 * existed only for this workout, so it goes too (its log with it).
 */
export async function discardWorkoutAction(sessionId: string): Promise<WorkoutActionResult<null>> {
  const result = await attempt("workout.discard", async () => {
    const { db, userId } = await member();
    const session = await getSession(db, userId, sessionId);
    if (session?.origin === "quick") await deleteSession(db, userId, sessionId);
    else await discardWorkout(db, userId, sessionId);
    return null;
  });
  if (result.ok) revalidateMemberPages();
  return result;
}
