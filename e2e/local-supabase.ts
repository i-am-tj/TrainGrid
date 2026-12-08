import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isLocalSupabaseOrigin } from "../lib/supabase/local-origin";
import type { BrowserContext } from "@playwright/test";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

/**
 * Helpers that create users in the LOCAL Supabase stack for E2E tests.
 * Every helper refuses to run against anything but a local URL.
 */

export const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321";

/** Fixed id of the local E2E admin; playwright.config.ts lists it in TRAINGRID_ADMIN_USER_IDS. */
export const LOCAL_ADMIN_ID = "e2e00000-0000-4000-8000-00000000ad01";
const LOCAL_ADMIN_EMAIL = "e2e-admin@example.test";

export type SupabaseState = "ok" | "unconfigured" | "unreachable";

export async function supabaseState(baseURL: string): Promise<SupabaseState> {
  const response = await fetch(`${baseURL}/api/health`);
  const body = (await response.json()) as { supabase: SupabaseState };
  return body.supabase;
}

export function hasLocalSecretKey(): boolean {
  return Boolean(process.env.SUPABASE_SECRET_KEY);
}

function assertLocal() {
  if (!isLocalSupabaseOrigin(supabaseUrl)) {
    throw new Error("Refusing to create test users outside the local Supabase stack");
  }
}

export function serviceClient() {
  assertLocal();
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  if (!secretKey) throw new Error("SUPABASE_SECRET_KEY is not set");
  return createClient(supabaseUrl, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Keep member content out of public documentation screenshots. */
export async function requireEmptyCaptureDirectory() {
  const { count, error } = await serviceClient()
    .from("social_profiles")
    .select("user_id", { count: "exact", head: true });
  if (error || count !== 0) throw new Error("Social screenshots require an empty local social directory.");
}

/** A cookie-backed client, so a sign-in produces the same cookies the app reads. */
function cookieClient() {
  assertLocal();
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!publishableKey) throw new Error("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is not set");
  const jar = new Map<string, string>();
  const client = createServerClient(supabaseUrl, publishableKey, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => cookies.forEach(({ name, value }) => jar.set(name, value)),
    },
  });
  return { client, jar };
}

async function adoptSession(context: BrowserContext, baseURL: string, jar: Map<string, string>) {
  await context.addCookies([...jar].map(([name, value]) => ({ name, value, url: baseURL })));
}

/** Creates a throwaway user and signs the browser in as them. They are not a member. */
export async function signInAsNewLocalUser(context: BrowserContext, baseURL: string) {
  const { client, jar } = cookieClient();
  const email = `e2e-${crypto.randomUUID()}@example.test`;
  const password = `local-${crypto.randomUUID()}`;
  const { data, error } = await client.auth.signUp({ email, password });
  if (error || !data.session) throw new Error(`Local sign-up failed: ${error?.message}`);
  await adoptSession(context, baseURL, jar);
  return { email, password, userId: data.session.user.id };
}

/** Signs the browser in again as a local test user made earlier (a shared browser, a second visit). */
export async function signInAgainAsLocalUser(context: BrowserContext, baseURL: string, email: string, password: string) {
  const { client, jar } = cookieClient();
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`Local sign-in failed: ${error.message}`);
  await adoptSession(context, baseURL, jar);
}

/**
 * Makes a local test user a member by creating their profile directly.
 * Real members are only ever provisioned by accept_invitation(); that path is
 * covered by the database tests, since it needs a Google or GitHub identity.
 */
export async function makeLocalMember(userId: string, displayName = "E2E Member") {
  const { error } = await serviceClient()
    .from("profiles")
    .upsert({ id: userId, display_name: displayName });
  if (error) throw new Error(`Could not create local profile: ${error.message}`);
}

/** Makes a member's profile look a day old, as for a member who joined in an earlier session. */
export async function backdateLocalProfile(userId: string) {
  const { error } = await serviceClient()
    .from("profiles")
    .update({ created_at: new Date(Date.now() - 86_400_000).toISOString() })
    .eq("id", userId);
  if (error) throw new Error(`Could not backdate local profile: ${error.message}`);
}

/** Creates a throwaway member and signs the browser in as them. */
export async function signInAsNewLocalMember(context: BrowserContext, baseURL: string) {
  const user = await signInAsNewLocalUser(context, baseURL);
  await makeLocalMember(user.userId);
  return user;
}

/** Signs the browser in as the fixed local admin, creating them on first use. */
export async function signInAsLocalAdmin(context: BrowserContext, baseURL: string) {
  const admin = serviceClient();
  const password = `local-${crypto.randomUUID()}`;

  const created = await admin.auth.admin.createUser({
    id: LOCAL_ADMIN_ID,
    email: LOCAL_ADMIN_EMAIL,
    password,
    email_confirm: true,
  });
  if (created.error) {
    // Already exists from an earlier run: give them a fresh password.
    const updated = await admin.auth.admin.updateUserById(LOCAL_ADMIN_ID, { password });
    if (updated.error) throw new Error(`Could not prepare local admin: ${updated.error.message}`);
  }
  await makeLocalMember(LOCAL_ADMIN_ID, "E2E Admin");

  const { client, jar } = cookieClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: LOCAL_ADMIN_EMAIL,
    password,
  });
  if (error || !data.session) throw new Error(`Local admin sign-in failed: ${error?.message}`);
  await adoptSession(context, baseURL, jar);
}

/** Removes invite requests from E2E runs (all on example.test), so limits start fresh. */
export async function deleteLocalInviteRequests() {
  await serviceClient().from("invite_requests").delete().like("email", "%@example.test");
}

/** An invitation that was revoked before anyone accepted it. */
export async function createRevokedInvitation(email: string) {
  const { error } = await serviceClient().from("invitations").insert({ email, revoked_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
}

/** Removes invitations created by E2E runs. */
export async function deleteLocalInvitations(emails: string[]) {
  if (emails.length === 0) return;
  await serviceClient().from("invitations").delete().in("email", emails);
}

/** Records that a user accepted an invitation for their email, as accept_invitation() would. */
export async function createAcceptedInvitation(email: string, userId: string) {
  const { error } = await serviceClient()
    .from("invitations")
    .insert({ email: email.toLowerCase(), accepted_at: new Date().toISOString(), accepted_by: userId });
  if (error) throw new Error(`Could not create accepted invitation: ${error.message}`);
}

/** Inserts a PERSONAL routine with one item directly for a user (test fixture). */
export async function createLocalRoutineFor(userId: string, name: string): Promise<string> {
  const db = serviceClient();
  const routine = await db
    .from("routines")
    .insert({ scope: "PERSONAL", owner_user_id: userId, name, category: "running" })
    .select("id")
    .single();
  if (routine.error) throw new Error(routine.error.message);
  const item = await db
    .from("workout_items")
    .insert({ routine_id: routine.data.id, name: `${name} item`, instruction: "original", sort_order: 0 });
  if (item.error) throw new Error(item.error.message);
  return routine.data.id;
}

/** Inserts a scheduled session directly for a user (test fixture). */
export async function createLocalSessionFor(userId: string, name: string, date: string): Promise<string> {
  const { data, error } = await serviceClient()
    .from("scheduled_sessions")
    .insert({
      user_id: userId,
      date,
      start_time: "06:00",
      name,
      category: "running",
      snapshot: {
        version: 1,
        items: [
          {
            id: crypto.randomUUID(),
            source_item_id: null,
            name: "Original item",
            instruction: "original",
            rest: "",
            target: "",
            notes: "",
            equipment: [],
            video_url: null,
          },
        ],
      },
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data.id;
}

/** A session with nothing planned in it (a blank session, or a quick workout's session). */
export async function createLocalEmptySessionFor(userId: string, name: string, date: string): Promise<string> {
  const { data, error } = await serviceClient()
    .from("scheduled_sessions")
    .insert({ user_id: userId, date, start_time: null, name, category: "other", snapshot: { version: 1, items: [] } })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data.id;
}

/** A strength session for today with a loaded lift and a bodyweight move (live workout tests). */
export async function createLocalWorkoutSessionFor(userId: string, name: string, date: string): Promise<string> {
  const item = (name: string, instruction: string, rest: string, equipment: string[]) => ({
    id: crypto.randomUUID(),
    source_item_id: null,
    name,
    instruction,
    rest,
    target: "",
    notes: "",
    equipment,
    video_url: null,
  });
  const { data, error } = await serviceClient()
    .from("scheduled_sessions")
    .insert({
      user_id: userId,
      date,
      start_time: null,
      name,
      category: "strength",
      snapshot: {
        version: 1,
        items: [
          item("Bench Press", "2 × 5", "60 sec", ["barbell", "bench"]),
          item("Push-up", "1 × 10", "", ["bodyweight"]),
        ],
      },
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data.id;
}

/** Reads rows as the service role, to check what really happened. */
export async function readRows(
  table: "routines" | "scheduled_sessions" | "invitations" | "invitation_email_deliveries" | "member_feedback" | "invite_requests" | "workout_logs",
  filter: Record<string, string>) {
  let query = serviceClient().from(table).select("*");
  for (const [column, value] of Object.entries(filter)) query = query.eq(column, value);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data as Array<Record<string, unknown>>;
}

/** Marks a session as scheduled from a routine (as scheduling from the library does). */
export async function linkSessionToRoutine(sessionId: string, routineId: string) {
  const { error } = await serviceClient()
    .from("scheduled_sessions")
    .update({ source_routine_id: routineId })
    .eq("id", sessionId);
  if (error) throw new Error(error.message);
}

/** Gives a local member a social profile directly (test fixture). New profiles are private unless asked. */
export async function createLocalSocialProfile(
  userId: string,
  fields: { username: string; displayName: string; bio?: string; visibility?: "public" | "private" },
) {
  const { error } = await serviceClient()
    .from("social_profiles")
    .insert({
      user_id: userId,
      username: fields.username,
      display_name: fields.displayName,
      bio: fields.bio ?? "",
      visibility: fields.visibility ?? "private",
    });
  if (error) throw new Error(`Could not create social profile: ${error.message}`);
}

/** A follow between two local members, approved or pending (test fixture). */
export async function createLocalFollow(followerId: string, followeeId: string, status: "accepted" | "pending" = "accepted") {
  const db = serviceClient();
  const inserted = await db.from("follows").insert({ follower_id: followerId, followee_id: followeeId });
  if (inserted.error) throw new Error(`Could not create follow: ${inserted.error.message}`);
  // The database decides the status from the profile's visibility; fix it up as asked.
  const updated = await db
    .from("follows")
    .update({ status, accepted_at: status === "accepted" ? new Date().toISOString() : null })
    .eq("follower_id", followerId)
    .eq("followee_id", followeeId);
  if (updated.error) throw new Error(`Could not set follow status: ${updated.error.message}`);
}

/** A session post by a member about one of their own sessions; the database copies the summary. */
export async function createLocalPostFor(
  userId: string,
  sessionId: string,
  caption: string,
  showsDuration = false,
  createdAt?: string,
) {
  const { data, error } = await serviceClient()
    .from("session_posts")
    .insert({
      author_id: userId,
      session_id: sessionId,
      caption,
      shows_duration: showsDuration,
      ...(createdAt ? { created_at: createdAt } : {}),
    } as never)
    .select("id")
    .single();
  if (error) throw new Error(`Could not create post: ${error.message}`);
  return (data as { id: string }).id;
}

/** Revokes a local member's access, as an admin would (data kept). */
export async function revokeLocalMember(userId: string) {
  const { error } = await serviceClient().from("profiles").update({ revoked_at: new Date().toISOString() }).eq("id", userId);
  if (error) throw new Error(`Could not revoke member: ${error.message}`);
}

/** The local CLI project's database container, checked against the API the app uses; null without docker. */
function localDbContainer(): string | null {
  assertLocal();
  const config = readFileSync("supabase/config.toml", "utf8");
  const project = /^project_id\s*=\s*"([a-zA-Z0-9_-]+)"/m.exec(config)?.[1];
  if (!project) throw new Error("Cannot identify the local Supabase project.");
  const gateway = spawnSync("docker", ["port", `supabase_kong_${project}`, "8000/tcp"], { encoding: "utf8" });
  if (gateway.status !== 0) return null;
  const apiPort = new URL(supabaseUrl).port;
  if (!gateway.stdout.trim().split(/\s+/).some((binding) => binding.endsWith(`:${apiPort}`))) {
    throw new Error("The configured Supabase API and the Docker project do not match.");
  }
  return `supabase_db_${project}`;
}

/**
 * Runs SQL as postgres on the LOCAL database, through its container. For
 * tests that need the database to misbehave (and put it right after). False
 * without docker access.
 */
export function runLocalSql(sql: string): boolean {
  const container = localDbContainer();
  if (!container) return false;
  const run = spawnSync("docker", ["exec", "-i", container, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-At", "-f", "-"], {
    input: sql,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`Local SQL failed: ${run.stderr}`);
  return true;
}

/**
 * Holds an exclusive lock on one table of the LOCAL database for `ms`, through
 * the database container, so reads of it wait and then fail the way they do
 * in an outage: the API roles give up after their 8 s lock/statement timeout.
 * Resolves once the lock is held, or null without docker access.
 */
export async function lockLocalTable(table: "profiles", ms: number): Promise<{ released: Promise<void> } | null> {
  const container = localDbContainer();
  if (!container) return null;
  const child = spawn("docker", ["exec", "-i", container, "psql", "-U", "postgres", "-At", "-f", "-"]);
  child.stdin.end(
    `begin;\nlock table public.${table} in access exclusive mode;\nselect 'locked';\nselect pg_sleep(${ms / 1000});\ncommit;\n`,
  );
  const released = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const locked = await new Promise<boolean>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("locked")) resolve(true);
    });
    child.on("error", () => resolve(false));
    child.on("close", () => resolve(false));
  });
  return locked ? { released } : null;
}

/**
 * The days of a long-history member (REC-11): five training days a week, each
 * a main session from the bundled routines plus its warm-up.
 */
const LONG_HISTORY_WEEK: Array<[main: string, warmUp: string]> = [
  ["Upper A", "Upper-Body Warm-up"],
  ["Lower A", "Lower-Body Warm-up"],
  ["Tempo / Threshold", "Running Warm-up"],
  ["Upper B", "Upper-Body Warm-up"],
  ["Lower B", "Lower-Body Warm-up"],
];

/**
 * Gives a member `weeks` of finished training before `before` (an ISO date):
 * LONG_HISTORY_WEEK each week, every exercise of the bundled routine copied
 * into the session and logged at four sets. Returns how many workouts.
 */
export async function seedLongHistory(userId: string, weeks: number, before: string): Promise<number> {
  const db = serviceClient();
  const { data: routines, error } = await db
    .from("routines")
    .select("name, workout_items(id, name, instruction, rest, target, notes, equipment, video_url, sort_order)")
    .eq("scope", "GLOBAL");
  if (error) throw new Error(error.message);
  const routine = (name: string) => {
    const found = routines.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`The bundled routine "${name}" is missing: seed the local database.`);
    return found;
  };
  const start = new Date(`${before}T00:00:00Z`).getTime() - weeks * 7 * 86_400_000;
  const sessions: Array<Record<string, unknown>> = [];
  for (let week = 0; week < weeks; week += 1) {
    LONG_HISTORY_WEEK.forEach(([main, warmUp], day) => {
      const date = new Date(start + (week * 7 + day) * 86_400_000).toISOString().slice(0, 10);
      [warmUp, main].forEach((name, index) => {
        const source = routine(name);
        sessions.push({
          user_id: userId,
          date,
          start_time: index === 0 ? "06:00" : "06:15",
          name: source.name,
          category: name.includes("Run") || name.includes("Tempo") ? "running" : "strength",
          duration_minutes: index === 0 ? 15 : 60,
          snapshot: {
            version: 1,
            items: [...source.workout_items]
              .sort((a, b) => a.sort_order - b.sort_order)
              .map(({ id, name, instruction, rest, target, notes, equipment, video_url }) => ({
                id: crypto.randomUUID(),
                source_item_id: id,
                name,
                instruction,
                rest,
                target,
                notes,
                equipment,
                video_url,
              })),
          },
        });
      });
    });
  }
  for (let from = 0; from < sessions.length; from += 250) {
    const { data: rows, error: insertError } = await db
      .from("scheduled_sessions")
      .insert(sessions.slice(from, from + 250) as never)
      .select("id, date, start_time, snapshot");
    if (insertError) throw new Error(insertError.message);
    const logs = rows.map((row) => {
      const started = `${row.date}T${row.start_time}+00:00`;
      const items = (row.snapshot as { items: Array<{ id: string; name: string }> }).items;
      return {
        session_id: row.id,
        user_id: userId,
        status: "completed",
        started_at: started,
        finished_at: new Date(new Date(started).getTime() + 45 * 60_000).toISOString(),
        unit: "kg",
        entries: {
          version: 1,
          items: items.map((item) => ({
            item_id: item.id,
            name: item.name,
            sets: Array.from({ length: 4 }, (_, set) => ({ weight: 60 + set * 2.5, reps: 8 - set, done: true })),
          })),
        },
      };
    });
    const { error: logError } = await db.from("workout_logs").insert(logs as never);
    if (logError) throw new Error(logError.message);
  }
  return sessions.length;
}
