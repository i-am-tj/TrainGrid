/**
 * The production schema gate (docs/RELEASING.md, HLD_REVIEW REC-01).
 *
 * Vercel deploys every merge to `main`, and the owner applies production
 * migrations by hand. On 25 November 2026 a PR merged before its migration was
 * applied and workouts failed for about 27 minutes. The gate ties the check to
 * the exact commit being merged: a required commit status, `release/production-schema`,
 * that is green only when
 *
 *   - the PR changes no migration and no schema manifest (posted by the
 *     `Release gate` workflow, which never sees a production key), or
 *   - the owner has checked production against that commit's manifest
 *     (`npm run release:gate -- <PR>`, run from the owner's terminal with the
 *     production secret key, which never leaves that machine).
 *
 * A new push is a new commit with no status yet, so it has to be checked again.
 */
import { describeGap, isBehind, schemaGap, type SchemaShape } from "./schema";

/** The commit status context the `main` ruleset requires. */
export const GATE_CONTEXT = "release/production-schema";

/** Files whose change means production must be checked before merging. */
export function isSchemaPath(file: string): boolean {
  return file.startsWith("supabase/migrations/") || file === "lib/release/schema-manifest.json";
}

export type GateState = "success" | "failure";

export type GateDecision = {
  state: GateState;
  /** For the commit status: at most 140 characters, no project URL or key. */
  description: string;
  /** For the owner's terminal: every missing item, one per line. */
  details: string[];
};

/**
 * Why this checkout must not run the gate, or null. The gate hands the
 * production secret key to the code it runs, so that code must be exactly
 * `main`: HEAD at `origin/main` and no tracked file changed.
 *
 * This catches running it from the PR's branch by mistake. It cannot stop a
 * checkout whose code was already replaced, since that code is what runs; the
 * separate release worktree in docs/RELEASING.md is the real boundary.
 */
export function untrustedCheckoutReason({
  head,
  main,
  changedFiles,
}: {
  head: string;
  main: string;
  changedFiles: string[];
}): string | null {
  if (head !== main) {
    return `This checkout is at ${head.slice(0, 7)}, not origin/main (${main.slice(0, 7)}).`;
  }
  if (changedFiles.length) {
    return `This checkout has changed tracked files: ${changedFiles.slice(0, 5).join(", ")}${changedFiles.length > 5 ? ", …" : ""}.`;
  }
  return null;
}

/** GitHub's limit for a commit status description. */
export const MAX_DESCRIPTION = 140;

function fit(text: string): string {
  return text.length <= MAX_DESCRIPTION ? text : `${text.slice(0, MAX_DESCRIPTION - 1)}…`;
}

/**
 * Whether production can serve the candidate commit. `actual` is production's
 * shape, or the error that prevented reading it: an unknown answer blocks,
 * exactly like a missing migration.
 */
export function gateDecision(expected: SchemaShape, actual: SchemaShape | Error): GateDecision {
  if (actual instanceof Error) {
    return {
      state: "failure",
      description: "Could not read the production schema; nothing was confirmed",
      details: [actual.message],
    };
  }
  const gap = schemaGap(expected, actual);
  if (isBehind(gap)) {
    const missing = gap.missingMigrations.length
      ? `missing migration${gap.missingMigrations.length === 1 ? "" : "s"} ${gap.missingMigrations.join(", ")}`
      : `${describeGap(gap).length} missing table, column or function`;
    return { state: "failure", description: fit(`Production is behind: ${missing}`), details: describeGap(gap) };
  }
  // schemaGap skips migrations when either side has no list; the gate must not.
  if (expected.migrations && !actual.migrations) {
    return {
      state: "failure",
      description: "Production did not report its migration history; nothing was confirmed",
      details: ["release_applied_migrations() is missing or returned nothing."],
    };
  }
  const count = expected.migrations?.length ?? 0;
  return {
    state: "success",
    description: fit(`Production has all ${count} migrations and the schema this commit needs`),
    details: [],
  };
}
