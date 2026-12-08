import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addDays, mondayOfIsoWeek } from "../lib/calendar-date";
import { todayIn } from "../lib/time-zone";
import {
  createLocalFollow,
  createLocalPostFor,
  createLocalSocialProfile,
  makeLocalMember,
  serviceClient,
  signInAsNewLocalMember,
  supabaseState,
  supabaseUrl,
} from "./local-supabase";

/**
 * REC-10 (HLD_REVIEW R01, R02, R05, H01/H05/H09): measures four private
 * journeys on a production build, for one member with a realistic amount of
 * data: the week planner (and Home), the feed, the workout player, and a
 * workout save.
 *
 * For each journey, after a warm-up, MEASURE_RUNS times (default 9):
 *
 *   requests  every request the app server made to Supabase, from the local
 *             API gateway's access log (user agent "node"), by endpoint
 *   bytes     the response bytes of those requests
 *   latency   the browser's timing of the page (time to first byte, and to
 *             the end of the streamed response) or of the save's action call
 *   output    the page's accessibility tree, to show a change keeps it identical
 *
 * The result is written to MEASURE_OUT (JSON). Run it on two builds and
 * compare (scripts/compare-journeys.ts). Requests from other local sessions
 * in the same window would be counted too: run it with nothing else using
 * the local stack, and check the runs agree.
 */

const RUNS = Number(process.env.MEASURE_RUNS ?? 9);
const OUT = process.env.MEASURE_OUT ?? ".next/measure-results/journeys.json";
const LABEL = process.env.MEASURE_LABEL ?? "unlabelled";

type GatewayRequest = { method: string; endpoint: string; status: number; bytes: number };
/**
 * ttfbMs / totalMs: the final response's first byte and end, from its request.
 * navigationMs: the whole navigation as the browser saw it, redirects included
 * (the page's PerformanceNavigationTiming: start to the response's end); the
 * same as totalMs for the save.
 */
type Run = { requests: GatewayRequest[]; ttfbMs: number; totalMs: number; navigationMs: number };
type Journey = { name: string; runs: Run[]; output: string };

/** The local stack's API gateway container, checked against the URL the app uses. */
function gateway(): string {
  const config = readFileSync("supabase/config.toml", "utf8");
  const project = /^project_id\s*=\s*"([a-zA-Z0-9_-]+)"/m.exec(config)?.[1];
  if (!project) throw new Error("Cannot identify the local Supabase project.");
  const container = `supabase_kong_${project}`;
  const port = spawnSync("docker", ["port", container, "8000/tcp"], { encoding: "utf8" });
  if (port.status !== 0) throw new Error("Needs docker access to the local API gateway.");
  if (!port.stdout.split(/\s+/).some((binding) => binding.endsWith(`:${new URL(supabaseUrl).port}`))) {
    throw new Error("The configured Supabase API and the Docker project do not match.");
  }
  return container;
}

/** The app server's requests (user agent "node") in the gateway log between two moments. */
function serverRequests(container: string, since: string, until: string): GatewayRequest[] {
  const logs = spawnSync("docker", ["logs", "--since", since, "--until", until, container], { encoding: "utf8" });
  const lines = `${logs.stdout}\n${logs.stderr}`.split("\n");
  const requests: GatewayRequest[] = [];
  for (const line of lines) {
    const match = /"(GET|HEAD|POST|PATCH|PUT|DELETE) (\S+) HTTP\/[\d.]+" (\d{3}) (\d+|-) "[^"]*" "([^"]*)"/.exec(line);
    if (!match || match[5] !== "node") continue;
    const url = new URL(match[2]!, "http://gateway");
    requests.push({ method: match[1]!, endpoint: url.pathname, status: Number(match[3]), bytes: match[4] === "-" ? 0 : Number(match[4]) });
  }
  return requests;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `step` once to warm up, then RUNS times measured; `prepare` runs before each, unmeasured. */
async function measure(
  container: string,
  page: Page,
  name: string,
  step: () => Promise<{ ttfbMs: number; totalMs: number; navigationMs: number }>,
  output: () => Promise<string>,
  prepare: () => Promise<void> = async () => undefined,
): Promise<Journey> {
  await prepare();
  await step();
  const runs: Run[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    await prepare();
    await pause(1200);
    const since = new Date().toISOString();
    const timing = await step();
    await pause(1200);
    const until = new Date().toISOString();
    runs.push({ ...timing, requests: serverRequests(container, since, until) });
  }
  return { name, runs, output: await output() };
}

async function load(page: Page, url: string, ready: () => Promise<void>) {
  const response = await page.goto(url, { waitUntil: "load" });
  await ready();
  const timing = response!.request().timing();
  const navigationMs = await page.evaluate(() => {
    const entry = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
    return entry.responseEnd - entry.startTime;
  });
  return { ttfbMs: timing.responseStart, totalMs: timing.responseEnd, navigationMs };
}

async function newMember(label: string) {
  const email = `measure-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${crypto.randomUUID()}@example.test`;
  const { data, error } = await serviceClient().auth.admin.createUser({ email, password: `local-${crypto.randomUUID()}`, email_confirm: true });
  if (error || !data.user) throw new Error(`createUser failed: ${error?.message}`);
  await makeLocalMember(data.user.id, label);
  return data.user.id;
}

const item = (name: string, i: number) => ({
  id: crypto.randomUUID(),
  source_item_id: null,
  name,
  instruction: `${3 + (i % 3)} × ${5 + i}`,
  rest: "90 sec",
  target: "RPE 7–8",
  notes: "Keep the bar path over mid-foot; pause briefly at the bottom of each rep. ".repeat(2),
  equipment: ["barbell"],
  video_url: null,
});

const LIFTS = ["Bench Press", "Back Squat", "Romanian Deadlift", "Overhead Press", "Barbell Row", "Pull-up"];

/** A member with a full week, 40 finished workouts, follows with posts, and three follow requests. */
async function seed(userId: string) {
  const db = serviceClient();
  const today = todayIn("UTC");
  const monday = mondayOfIsoWeek(today.weekId);
  // Each session its own start time, so the order on a day never depends on random ids.
  const session = (date: string, name: string, extra: Record<string, unknown> = {}, startTime = "06:30") => ({
    user_id: userId,
    date,
    start_time: startTime,
    name,
    category: "strength",
    duration_minutes: 60,
    notes: "Warm up well. Last week the top set moved fast, so add 2.5 kg if it feels the same. ".repeat(4),
    snapshot: { version: 1, items: LIFTS.map(item) },
    ...extra,
  });

  // This week: ten sessions, one today for the player.
  const week = Array.from({ length: 10 }, (_, i) => session(addDays(monday, i % 7), `Session ${i + 1}`, {}, `${String(7 + i).padStart(2, "0")}:00`));
  const { data: weekRows, error: weekError } = await db.from("scheduled_sessions").insert(week).select("id, date");
  if (weekError) throw new Error(weekError.message);
  const { data: todayRow, error: todayError } = await db.from("scheduled_sessions").insert(session(today.date, "Upper body", {}, "05:45")).select("id, snapshot").single();
  if (todayError) throw new Error(todayError.message);

  // Forty finished workouts in earlier weeks, for "last time".
  const entries = (items: Array<{ id: string; name: string }>) => ({
    version: 1,
    items: items.map((it) => ({ item_id: it.id, name: it.name, sets: Array.from({ length: 4 }, () => ({ weight: 80, reps: 5, done: true })) })),
  });
  const history = Array.from({ length: 40 }, (_, i) => session(addDays(monday, -7 - i), `Past ${i + 1}`));
  const { data: past, error: pastError } = await db.from("scheduled_sessions").insert(history).select("id, date, snapshot");
  if (pastError) throw new Error(pastError.message);
  for (const row of past!) {
    const snapshot = row.snapshot as { items: Array<{ id: string; name: string }> };
    const started = `${row.date}T06:30:00Z`;
    const { error } = await db.from("workout_logs").insert({
      session_id: row.id,
      user_id: userId,
      status: "completed",
      started_at: started,
      finished_at: `${row.date}T07:30:00Z`,
      unit: "kg",
      entries: entries(snapshot.items),
    } as never);
    if (error) throw new Error(error.message);
  }
  // Today's workout is under way.
  const todaySnapshot = todayRow!.snapshot as { items: Array<{ id: string; name: string }> };
  const started = await db.from("workout_logs").insert({
    session_id: todayRow!.id,
    user_id: userId,
    unit: "kg",
    entries: { version: 1, items: todaySnapshot.items.map((it) => ({ item_id: it.id, name: it.name, sets: Array.from({ length: 4 }, () => ({ weight: null, reps: null, done: false })) })) },
  } as never);
  if (started.error) throw new Error(started.error.message);

  // Social: a public profile, fifteen followed members with two posts each, three requests waiting.
  await createLocalSocialProfile(userId, { username: `m_${userId.slice(0, 8)}`, displayName: "Measured Member", visibility: "private" });
  for (let i = 0; i < 15; i += 1) {
    const author = await newMember(`Author ${i}`);
    await createLocalSocialProfile(author, { username: `a${i}_${author.slice(0, 6)}`, displayName: `Author ${i}`, visibility: "public" });
    await createLocalFollow(userId, author);
    for (let p = 0; p < 2; p += 1) {
      const { data: s } = await db.from("scheduled_sessions").insert({ ...session(addDays(today.date, -p), `Run ${p}`), user_id: author }).select("id").single();
      await createLocalPostFor(author, s!.id, `Session ${p} done`, false, new Date(Date.now() - (i * 2 + p) * 3_600_000).toISOString());
    }
  }
  for (let i = 0; i < 3; i += 1) {
    const follower = await newMember(`Follower ${i}`);
    await createLocalSocialProfile(follower, { username: `f${i}_${follower.slice(0, 6)}`, displayName: `Follower ${i}`, visibility: "public" });
    await createLocalFollow(follower, userId, "pending");
  }
  return { sessions: weekRows!.length, todaySessionId: todayRow!.id as string };
}

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok", "needs the local Supabase stack");
});

test("measure private journeys", async ({ page, context, baseURL }) => {
  const container = gateway();
  const { userId } = await signInAsNewLocalMember(context, baseURL!);
  const { todaySessionId } = await seed(userId);
  const ariaOf = (selector: string) => () => page.locator(selector).first().ariaSnapshot();

  const journeys: Journey[] = [];
  journeys.push(
    await measure(container, page, "week", () => load(page, "/week/current", () => expect(page.getByRole("link", { name: /^Session 1\b/ }).first()).toBeAttached()), ariaOf("main")),
  );
  journeys.push(
    await measure(container, page, "home", () => load(page, "/home", () => expect(page.getByRole("heading", { name: "Today’s planned sessions" })).toBeVisible()), ariaOf("main")),
  );
  journeys.push(
    await measure(container, page, "feed", () => load(page, "/feed", () => expect(page.getByText("Session 0 done").first()).toBeVisible()), ariaOf("main")),
  );
  journeys.push(
    await measure(container, page, "player", () => load(page, `/workout/${todaySessionId}`, () => expect(page.getByRole("heading", { level: 1, name: "Bench Press" })).toBeVisible()), ariaOf("main")),
  );

  // A save: one set logged on the open workout, measured on its action call.
  // The player is opened fresh before each (unmeasured), on its first open set.
  let weight = 60;
  const player = `/workout/${todaySessionId}`;
  journeys.push(
    await measure(
      container,
      page,
      "save",
      async () => {
        const saved = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === player);
        await page.getByRole("textbox", { name: /Weight/ }).fill(String((weight += 2.5)));
        await page.getByRole("button", { name: "Log set" }).click();
        const response = await saved;
        // The action's reply streams; wait for its end, but never for ever.
        await Promise.race([response.finished().catch(() => null), pause(15_000)]);
        await expect(page.getByText("Saved", { exact: true })).toBeVisible();
        const timing = response.request().timing();
        return { ttfbMs: timing.responseStart, totalMs: timing.responseEnd, navigationMs: timing.responseEnd };
      },
      async () => "",
      async () => {
        await page.goto(player);
        await expect(page.getByRole("textbox", { name: /Weight/ })).toBeVisible();
        await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      },
    ),
  );

  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify({ label: LABEL, runs: RUNS, at: new Date().toISOString(), journeys }, null, 2)}\n`);

  // A readable summary in the test output.
  for (const journey of journeys) {
    const counts = journey.runs.map((run) => run.requests.length);
    const bytes = journey.runs.map((run) => run.requests.reduce((sum, r) => sum + r.bytes, 0));
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    console.log(
      `MEASURE ${LABEL} ${journey.name}: requests ${median(counts)} (${Math.min(...counts)}–${Math.max(...counts)}), bytes ${median(bytes)}, ttfb ${median(journey.runs.map((r) => r.ttfbMs)).toFixed(0)} ms, total ${median(journey.runs.map((r) => r.totalMs)).toFixed(0)} ms, navigation ${median(journey.runs.map((r) => r.navigationMs)).toFixed(0)} ms`,
    );
  }
});
