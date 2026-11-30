/**
 * Synthetic recovery markers (docs/RECOVERY.md, HLD review REC-01).
 *
 * A marker is a small, timestamped set of rows that exercises everything a
 * restore must bring back together: Auth users linked to `profiles`, an
 * active and a revoked member, a public and a private social profile, an
 * accepted and a pending follow, and a scheduled session with a finished
 * workout log for each member. The owner writes markers into a rehearsal
 * project, backs it up, restores the backup into another project, and
 * reads them back: the newest complete marker recovered is the restore
 * point, compared with the newest one written.
 *
 * Markers are never written to, or read from, production. `resolveTarget`
 * accepts only the local stack or a project named on the command line, and
 * `foreignProfiles` refuses any project with a member who is not a marker.
 */
import { createClient } from "@supabase/supabase-js";
import type { Database } from "../database.types";
import type { Db } from "../data/model";
import { isLocalSupabaseOrigin } from "../supabase/local-origin";
import { migrationsFromResponse, MIGRATIONS_FUNCTION } from "../release/schema";

export const MARKER_PREFIX = "Recovery marker";
const EMAIL_DOMAIN = "example.test";

/** The three members of one marker, and what each one stands for. */
export const MARKER_ROLES = ["public", "private", "revoked"] as const;
export type MarkerRole = (typeof MARKER_ROLES)[number];

/** Rows one complete marker has. */
export const MARKER_ROWS = {
  users: 3,
  profiles: 3,
  revoked: 1,
  socialProfiles: 2,
  follows: 2,
  sessions: 3,
  logs: 3,
} as const;
export type MarkerCounts = { -readonly [K in keyof typeof MARKER_ROWS]: number };

// ---------------------------------------------------------------------------
// Target: the local stack, or a rehearsal project named on the command line
// ---------------------------------------------------------------------------

export type Mode = "write" | "verify";
export type Args = { mode: Mode; rehearsalProject: string | null };

/** `write|verify [--rehearsal-project <ref>]`. */
export function parseArgs(argv: string[]): Args | { error: string } {
  const usage = "Usage: npm run recovery:markers -- write|verify [--rehearsal-project <project-ref>]";
  let mode: Mode | null = null;
  let rehearsalProject: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "write" || arg === "verify") {
      if (mode) return { error: usage };
      mode = arg;
    } else if (arg === "--rehearsal-project") {
      rehearsalProject = argv[++i] ?? "";
    } else if (arg.startsWith("--rehearsal-project=")) {
      rehearsalProject = arg.slice("--rehearsal-project=".length);
    } else {
      return { error: `Unknown argument: ${arg}\n${usage}` };
    }
  }
  if (!mode) return { error: usage };
  if (rehearsalProject !== null && !isProjectRef(rehearsalProject)) {
    return { error: "--rehearsal-project takes a project ref: the first part of https://<ref>.supabase.co." };
  }
  return { mode, rehearsalProject };
}

export function isProjectRef(value: string): boolean {
  return /^[a-z0-9]{10,40}$/.test(value);
}

/** `.env.local` holds the local stack's settings; it is read only when no project is named. */
export function shouldReadEnvFile(args: Args, envUrl: string | undefined): boolean {
  return args.rehearsalProject === null && !envUrl?.trim();
}

export type Target = { kind: "local"; url: string; label: string } | { kind: "rehearsal"; url: string; label: string };

/**
 * Where the markers go. Without `--rehearsal-project`, only the local stack.
 * With it, only `https://<ref>.supabase.co`, and never the project this
 * checkout is linked to (`supabase/.temp/project-ref`), which the production
 * runbook links to production.
 */
export function resolveTarget(
  args: Args,
  { envUrl, linkedRef }: { envUrl: string | undefined; linkedRef: string | null },
): Target | { error: string } {
  const url = envUrl?.trim() || undefined;
  if (args.rehearsalProject === null) {
    if (!url) return { error: "Set NEXT_PUBLIC_SUPABASE_URL for the local stack, or name a rehearsal project." };
    if (!isLocalSupabaseOrigin(url)) {
      return {
        error:
          `${safeHost(url)} is not the local stack. Markers go only to the local stack or to a ` +
          "rehearsal project named with --rehearsal-project <ref>; never to production.",
      };
    }
    return { kind: "local", url, label: "the local stack" };
  }
  const ref = args.rehearsalProject;
  const projectUrl = `https://${ref}.supabase.co`;
  if (url && url.replace(/\/$/, "") !== projectUrl) {
    return { error: `NEXT_PUBLIC_SUPABASE_URL (${safeHost(url)}) is not the rehearsal project ${ref}. Unset it.` };
  }
  if (linkedRef && linkedRef === ref) {
    return {
      error:
        `${ref} is the project this checkout is linked to (supabase link), which is production. ` +
        "Use a separate rehearsal project.",
    };
  }
  return { kind: "rehearsal", url: projectUrl, label: `rehearsal project ${ref}` };
}

function safeHost(url: string): string {
  return URL.canParse(url) ? new URL(url).host : "that URL";
}

/**
 * A rehearsal project holds markers and nothing else. Production has real
 * members, so any profile that is not a marker means the wrong project.
 */
export function foreignProfiles(total: number, markers: number): number {
  return Math.max(0, total - markers);
}

// ---------------------------------------------------------------------------
// Names: every marker row carries the time it was written
// ---------------------------------------------------------------------------

/** 2026-12-01T10:15:00.123Z → 20261201101500123: unique to the millisecond. */
export function markerStamp(writtenAt: Date): string {
  return writtenAt.toISOString().replace(/\D/g, "");
}

export function markerEmail(writtenAt: Date, role: MarkerRole): string {
  return `recovery-${markerStamp(writtenAt)}-${role}@${EMAIL_DOMAIN}`;
}

/** Fits the social username rule: 3–30 lower-case letters, digits and single underscores. */
export function markerUsername(writtenAt: Date, role: Exclude<MarkerRole, "revoked">): string {
  return `rm_${markerStamp(writtenAt)}_${role === "public" ? "pub" : "priv"}`;
}

/** profiles.display_name: how `verify` finds markers. */
export function markerDisplayName(writtenAt: Date, role: MarkerRole): string {
  return `${MARKER_PREFIX} ${writtenAt.toISOString()} ${role}`;
}

export function parseMarkerDisplayName(value: string | null): { writtenAt: string; role: MarkerRole } | null {
  const match = value?.match(/^Recovery marker (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) (public|private|revoked)$/);
  if (!match || Number.isNaN(Date.parse(match[1]))) return null;
  return { writtenAt: match[1], role: match[2] as MarkerRole };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export type MarkerBatch = {
  writtenAt: string;
  counts: MarkerCounts;
  /** Marker rows that are missing or wrong. Empty for a complete marker. */
  gaps: string[];
};

export function emptyCounts(): MarkerCounts {
  return { users: 0, profiles: 0, revoked: 0, socialProfiles: 0, follows: 0, sessions: 0, logs: 0 };
}

export function batchGaps(counts: MarkerCounts): string[] {
  return (Object.keys(MARKER_ROWS) as (keyof MarkerCounts)[])
    .filter((key) => counts[key] !== MARKER_ROWS[key])
    .map((key) => `${key}: ${counts[key]} of ${MARKER_ROWS[key]}`);
}

/** The newest marker found at all, and the newest complete one. */
export function lastMarkers(batches: MarkerBatch[]): { lastFound: string | null; lastComplete: string | null } {
  const sorted = [...batches].sort((a, b) => a.writtenAt.localeCompare(b.writtenAt));
  return {
    lastFound: sorted.at(-1)?.writtenAt ?? null,
    lastComplete: sorted.filter((batch) => batch.gaps.length === 0).at(-1)?.writtenAt ?? null,
  };
}

/** Restore point gap: how much older the last recovered marker is than the last written one. */
export function describeLoss(lastWritten: string, lastRecovered: string | null): string {
  if (!lastRecovered) return "no complete marker recovered";
  const ms = Date.parse(lastWritten) - Date.parse(lastRecovered);
  if (ms <= 0) return "none: the last marker written was recovered";
  return `${formatDuration(ms)} of writes lost`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h && `${h} h`, m && `${m} min`, (s || (!h && !m)) && `${s} s`].filter(Boolean).join(" ");
}

export function migrationGap(expected: string[], applied: string[]): { missing: string[]; extra: string[] } {
  const have = new Set(applied);
  const want = new Set(expected);
  return {
    missing: expected.filter((version) => !have.has(version)),
    extra: applied.filter((version) => !want.has(version)),
  };
}

export type Check = { name: string; ok: boolean; detail: string };

export type VerifyReport = {
  batches: MarkerBatch[];
  lastFound: string | null;
  lastComplete: string | null;
  totals: { authUsers: number; profiles: number; sessions: number; logs: number; follows: number; socialProfiles: number };
  checks: Check[];
};

export function formatReport(report: VerifyReport, target: string): string[] {
  const lines = [`Recovery markers on ${target}:`];
  if (report.batches.length === 0) lines.push("  none found");
  for (const batch of report.batches) {
    lines.push(`  ${batch.writtenAt}  ${batch.gaps.length === 0 ? "complete" : `incomplete (${batch.gaps.join(", ")})`}`);
  }
  lines.push(`Last marker found:    ${report.lastFound ?? "none"}`);
  lines.push(`Last complete marker: ${report.lastComplete ?? "none"}`);
  const t = report.totals;
  lines.push(
    `Totals: ${t.authUsers} auth users, ${t.profiles} profiles, ${t.socialProfiles} social profiles, ` +
      `${t.follows} follows, ${t.sessions} sessions, ${t.logs} workout logs`,
  );
  for (const check of report.checks) lines.push(`${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Supabase I/O
// ---------------------------------------------------------------------------

export type Keys = { url: string; secretKey: string; publishableKey: string };

export function adminClient({ url, secretKey }: Keys): Db {
  return createClient<Database>(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

function must<T>(result: { data: T; error: { message: string } | null }, what: string): NonNullable<T> {
  if (result.error || result.data === null || result.data === undefined) {
    throw new Error(`${what}: ${result.error?.message ?? "no data"}`);
  }
  return result.data as NonNullable<T>;
}

async function count(query: PromiseLike<{ count: number | null; error: { message: string } | null }>, what: string) {
  const { count: n, error } = await query;
  if (error || n === null) throw new Error(`count ${what}: ${error?.message ?? "no count"}`);
  return n;
}

/** Refuses a project with members who are not markers (see foreignProfiles). */
export async function assertOnlyMarkers(admin: Db): Promise<void> {
  const total = await count(admin.from("profiles").select("id", { count: "exact", head: true }), "profiles");
  const markers = await count(
    admin.from("profiles").select("id", { count: "exact", head: true }).like("display_name", `${MARKER_PREFIX} %`),
    "marker profiles",
  );
  const foreign = foreignProfiles(total, markers);
  if (foreign > 0) {
    throw new Error(
      `This project has ${foreign} profile(s) that are not recovery markers. A rehearsal project holds ` +
        "markers only; this looks like a real project. Nothing was written.",
    );
  }
}

/**
 * Writes one marker, stamped `writtenAt`. If any step fails, the marker's
 * users are deleted again (their rows go with them), so a half-written
 * marker is never mistaken for a restore gap.
 */
export async function writeMarker(admin: Db, writtenAt: Date): Promise<{ writtenAt: string; userIds: string[] }> {
  const ids: Partial<Record<MarkerRole, string>> = {};
  try {
    for (const role of MARKER_ROLES) {
      const created = await admin.auth.admin.createUser({
        email: markerEmail(writtenAt, role),
        email_confirm: true,
        user_metadata: { recovery_marker: writtenAt.toISOString() },
      });
      if (created.error || !created.data.user) throw new Error(`create ${role} user: ${created.error?.message}`);
      ids[role] = created.data.user.id;
    }
    const id = ids as Record<MarkerRole, string>;

    must(
      await admin
        .from("profiles")
        .insert(
          MARKER_ROLES.map((role) => ({
            id: id[role],
            display_name: markerDisplayName(writtenAt, role),
            revoked_at: role === "revoked" ? writtenAt.toISOString() : null,
          })),
        )
        .select("id"),
      "insert profiles",
    );

    must(
      await admin
        .from("social_profiles")
        .insert(
          (["public", "private"] as const).map((role) => ({
            user_id: id[role],
            username: markerUsername(writtenAt, role),
            display_name: `${MARKER_PREFIX} ${role}`,
            visibility: role,
          })),
        )
        .select("user_id"),
      "insert social profiles",
    );

    // The database decides the status: following a public profile is
    // accepted at once, following a private one waits as a request.
    must(
      await admin
        .from("follows")
        .insert([
          { follower_id: id.private, followee_id: id.public },
          { follower_id: id.public, followee_id: id.private },
        ])
        .select("follower_id"),
      "insert follows",
    );

    const iso = writtenAt.toISOString();
    const sessions = must(
      await admin
        .from("scheduled_sessions")
        .insert(
          MARKER_ROLES.map((role) => ({
            user_id: id[role],
            name: `${MARKER_PREFIX} ${iso}`,
            category: "other",
            date: iso.slice(0, 10),
            start_time: iso.slice(11, 16),
            duration_minutes: 1,
            notes: "Synthetic recovery marker",
          })),
        )
        .select("id, user_id"),
      "insert sessions",
    );

    must(
      await admin
        .from("workout_logs")
        .insert(
          sessions.map((session) => ({
            session_id: session.id,
            user_id: session.user_id,
            status: "completed",
            started_at: new Date(writtenAt.getTime() - 60_000).toISOString(),
            finished_at: iso,
            entries: { version: 1, items: [] },
          })),
        )
        .select("id"),
      "insert workout logs",
    );

    return { writtenAt: iso, userIds: Object.values(id) };
  } catch (error) {
    for (const userId of Object.values(ids)) await admin.auth.admin.deleteUser(userId);
    throw error;
  }
}

type MarkerProfile = { id: string; writtenAt: string; role: MarkerRole; revoked: boolean };

async function markerProfiles(admin: Db): Promise<MarkerProfile[]> {
  const rows = must(
    await admin.from("profiles").select("id, display_name, revoked_at").like("display_name", `${MARKER_PREFIX} %`),
    "read marker profiles",
  );
  return rows.flatMap((row) => {
    const parsed = parseMarkerDisplayName(row.display_name);
    return parsed ? [{ id: row.id, ...parsed, revoked: row.revoked_at !== null }] : [];
  });
}

async function countAuthUsers(admin: Db): Promise<number> {
  let total = 0;
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`list auth users: ${error.message}`);
    total += data.users.length;
    if (data.users.length < 1000) return total;
  }
}

/** A session for a marker member without a password: a one-time link, verified at once. */
async function signInAs(admin: Db, keys: Keys, email: string): Promise<Db> {
  const link = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (link.error) throw new Error(`sign-in link for ${email}: ${link.error.message}`);
  const client = createClient<Database>(keys.url, keys.publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const verified = await client.auth.verifyOtp({ type: "magiclink", token_hash: link.data.properties.hashed_token });
  if (verified.error) throw new Error(`sign in as ${email}: ${verified.error.message}`);
  return client;
}

async function visibleRows(client: Db, table: "scheduled_sessions" | "workout_logs", userId: string) {
  const { data, error } = await client.from(table).select("id").eq("user_id", userId);
  if (error) throw new Error(`read ${table}: ${error.message}`);
  return data.length;
}

/**
 * Reads every marker back and checks the newest complete one end to end.
 * `expectedMigrations` is the build's list (lib/release/schema-manifest.json).
 * Signs in as two marker members to check Row Level Security, so it writes
 * Auth sessions on the target; it changes no TrainGrid rows.
 */
export async function verifyMarkers(admin: Db, keys: Keys, expectedMigrations: string[]): Promise<VerifyReport> {
  const profiles = await markerProfiles(admin);
  const ids = profiles.map((p) => p.id);
  const byId = new Map(profiles.map((p) => [p.id, p]));

  const [social, follows, sessions, logs] = ids.length
    ? await Promise.all([
        admin.from("social_profiles").select("user_id, visibility").in("user_id", ids),
        admin.from("follows").select("follower_id, followee_id, status").in("follower_id", ids),
        admin.from("scheduled_sessions").select("id, user_id").in("user_id", ids),
        admin.from("workout_logs").select("id, user_id").in("user_id", ids),
      ]).then(([a, b, c, d]) => [
        must(a, "read social profiles"),
        must(b, "read follows"),
        must(c, "read sessions"),
        must(d, "read workout logs"),
      ] as const)
    : ([[], [], [], []] as const);

  const users = new Map<string, { email: string | undefined; identities: number }>();
  for (const id of ids) {
    const { data, error } = await admin.auth.admin.getUserById(id);
    if (!error && data.user) users.set(id, { email: data.user.email, identities: data.user.identities?.length ?? 0 });
  }

  const batches = new Map<string, MarkerCounts>();
  const countsFor = (userId: string) => {
    const writtenAt = byId.get(userId)!.writtenAt;
    if (!batches.has(writtenAt)) batches.set(writtenAt, emptyCounts());
    return batches.get(writtenAt)!;
  };
  const identityGaps: string[] = [];
  for (const p of profiles) {
    const c = countsFor(p.id);
    c.profiles++;
    if (p.revoked) c.revoked++;
    const user = users.get(p.id);
    const email = markerEmail(new Date(p.writtenAt), p.role);
    if (user && user.email === email && user.identities > 0) c.users++;
    else identityGaps.push(`${p.writtenAt} ${p.role}`);
  }
  for (const row of social) countsFor(row.user_id).socialProfiles++;
  for (const row of follows) if (byId.has(row.followee_id)) countsFor(row.follower_id).follows++;
  for (const row of sessions) countsFor(row.user_id).sessions++;
  for (const row of logs) countsFor(row.user_id).logs++;

  const report: MarkerBatch[] = [...batches.entries()]
    .map(([writtenAt, counts]) => ({ writtenAt, counts, gaps: batchGaps(counts) }))
    .sort((a, b) => a.writtenAt.localeCompare(b.writtenAt));
  const { lastFound, lastComplete } = lastMarkers(report);

  const checks: Check[] = [];
  checks.push({
    name: "Auth identities linked to profiles",
    ok: identityGaps.length === 0 && profiles.length > 0,
    detail:
      profiles.length === 0
        ? "no marker profiles"
        : identityGaps.length === 0
          ? `${profiles.length} of ${profiles.length} marker profiles`
          : `missing or wrong for ${identityGaps.join(", ")}`,
  });
  checks.push({
    name: "Complete marker",
    ok: lastComplete !== null,
    detail: lastComplete ?? "none",
  });

  if (lastComplete) {
    const member = (role: MarkerRole) => profiles.find((p) => p.writtenAt === lastComplete && p.role === role)!;
    const date = new Date(lastComplete);
    try {
      const pub = await signInAs(admin, keys, markerEmail(date, "public"));
      const own = await visibleRows(pub, "scheduled_sessions", member("public").id);
      const othersSessions = await visibleRows(pub, "scheduled_sessions", member("private").id);
      const othersLogs = await visibleRows(pub, "workout_logs", member("private").id);
      const revoked = await signInAs(admin, keys, markerEmail(date, "revoked"));
      const revokedOwn = await visibleRows(revoked, "scheduled_sessions", member("revoked").id);
      checks.push({
        name: "RLS",
        ok: own === 1 && othersSessions === 0 && othersLogs === 0 && revokedOwn === 0,
        detail:
          `a member sees ${own} of 1 own session and ${othersSessions + othersLogs} of another member's rows; ` +
          `a revoked member sees ${revokedOwn} own sessions`,
      });
    } catch (error) {
      checks.push({ name: "RLS", ok: false, detail: (error as Error).message });
    }
  }

  const history = await admin.rpc(MIGRATIONS_FUNCTION as "release_applied_migrations");
  if (history.error) {
    checks.push({ name: "Migration history", ok: false, detail: history.error.message });
  } else {
    const gap = migrationGap(expectedMigrations, migrationsFromResponse(history.data));
    checks.push({
      name: "Migration history",
      ok: gap.missing.length === 0,
      detail:
        gap.missing.length === 0
          ? `all ${expectedMigrations.length} migrations of this checkout` +
            (gap.extra.length ? `, plus ${gap.extra.length} newer: ${gap.extra.join(", ")}` : "")
          : `missing ${gap.missing.join(", ")}`,
    });
  }

  const totalOf = (table: "profiles" | "scheduled_sessions" | "workout_logs" | "follows" | "social_profiles") =>
    count(admin.from(table).select("*", { count: "exact", head: true }), table);
  const [authUsers, totalProfiles, totalSessions, totalLogs, totalFollows, totalSocial] = await Promise.all([
    countAuthUsers(admin),
    totalOf("profiles"),
    totalOf("scheduled_sessions"),
    totalOf("workout_logs"),
    totalOf("follows"),
    totalOf("social_profiles"),
  ]);

  return {
    batches: report,
    lastFound,
    lastComplete,
    totals: {
      authUsers,
      profiles: totalProfiles,
      sessions: totalSessions,
      logs: totalLogs,
      follows: totalFollows,
      socialProfiles: totalSocial,
    },
    checks,
  };
}
