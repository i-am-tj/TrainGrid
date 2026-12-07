/**
 * Handled outcomes of member operations (REC-05, HLD_REVIEW H09/R05): one
 * structured log line, beside the `server_error` lines of instrumentation.ts,
 * for the failures a page or action handles itself and the framework never
 * sees. Searchable in Vercel's logs by `"event":"operation_outcome"`.
 *
 *   denied              not allowed: a signed-in user who is not (or no longer) a member
 *   dependency_failure  TrainGrid could not reach what it needed (database, network, timeout); may pass next time
 *   invalid             refused for good: sending the same thing again cannot help
 *   conflict            changed somewhere else since it was loaded; the member chooses
 *
 * Privacy: a line carries only names from the fixed lists below and an error
 * code shaped like a PostgreSQL SQLSTATE or a PostgREST code. Never a
 * message, an id, a path with ids in it, or anything the member typed.
 * Nothing is retried or sent anywhere from here.
 */

export const OPERATIONS = [
  "member_check",
  "workout.start",
  "workout.save",
  "workout.finish",
  "workout.discard",
] as const;
export type Operation = (typeof OPERATIONS)[number];

export const OUTCOMES = ["denied", "dependency_failure", "invalid", "conflict"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const REASONS = [
  // member_check
  "no_profile",
  "revoked",
  // workouts
  "too_large",
  "refused",
  "not_found",
  "unreadable",
  "member_check",
] as const;
export type Reason = (typeof REASONS)[number];

export type OutcomeReport = {
  event: "operation_outcome";
  at: string;
  operation: Operation;
  outcome: Outcome;
  reason: Reason | null;
  code: string | null;
};

/** SQLSTATE (57014, 08006…) or PostgREST (PGRST002…) codes; anything else is dropped. */
const CODE = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/;

export function buildOutcomeReport(
  operation: Operation,
  outcome: Outcome,
  details: { reason?: Reason; code?: unknown },
  now: Date,
): OutcomeReport {
  const code = typeof details.code === "string" && CODE.test(details.code) ? details.code : null;
  return {
    event: "operation_outcome",
    at: now.toISOString(),
    operation: OPERATIONS.includes(operation) ? operation : "member_check",
    outcome,
    reason: details.reason && REASONS.includes(details.reason) ? details.reason : null,
    code,
  };
}

/** Logs one handled outcome. Never throws: reporting must not make a failure worse. */
export function reportOutcome(operation: Operation, outcome: Outcome, details: { reason?: Reason; code?: unknown } = {}) {
  try {
    const line = JSON.stringify(buildOutcomeReport(operation, outcome, details, new Date()));
    if (outcome === "dependency_failure") console.error(line);
    else console.warn(line);
  } catch {
    // Nothing to report with.
  }
}
