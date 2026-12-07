import { expect, test, type Page } from "@playwright/test";
import { todayIn } from "../lib/time-zone";
import { MAX_ENTRIES_BYTES, storedEntriesBytes, type LoggedExercise, type WorkoutEntries } from "../lib/workouts/model";
import {
  createLocalWorkoutSessionFor,
  hasLocalSecretKey,
  lockLocalTable,
  readRows,
  revokeLocalMember,
  serviceClient,
  signInAsNewLocalMember,
  supabaseState,
} from "./local-supabase";

/**
 * REC-05 (HLD_REVIEW F05, F09): a save TrainGrid refuses for good is kept on
 * the phone and not retried until the member changes something, and says
 * what to do; a temporary failure is still retried. A membership check that
 * fails because the database can't be reached still keeps private pages
 * closed, but says TrainGrid can't be reached instead of "invite-only".
 */

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
test.use(PHONE);

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok" || !hasLocalSecretKey(), "needs the local Supabase stack");
});

const saved = (page: Page) => expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 15_000 });
const notSaved = (page: Page) => expect(page.getByText("Not saved", { exact: true })).toBeVisible({ timeout: 15_000 });
const rejected = (page: Page) => page.getByTestId("save-rejected");
const retryNow = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

/** Counts the workout screen's writes (server action POSTs) from now on. */
function countWrites(page: Page, sessionId: string) {
  const writes: number[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === `/workout/${sessionId}`) writes.push(Date.now());
  });
  return () => writes.length;
}

async function startedWorkout(page: Page, context: Parameters<typeof signInAsNewLocalMember>[0], baseURL: string, name: string) {
  const { userId } = await signInAsNewLocalMember(context, baseURL);
  const sessionId = await createLocalWorkoutSessionFor(userId, name, todayIn("UTC").date);
  await page.goto(`/workout/${sessionId}`);
  await page.getByRole("button", { name: "Start workout" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Bench Press" })).toBeVisible();
  return { userId, sessionId };
}

async function logSet(page: Page, weight: string) {
  const timer = page.getByRole("region", { name: "Rest timer" });
  if (await timer.isVisible()) await timer.getByRole("button", { name: "Skip" }).click();
  await page.getByRole("textbox", { name: /Weight/ }).fill(weight);
  await page.getByRole("button", { name: "Log set" }).click();
}

/** This browser's kept drafts of the workout. */
function drafts(page: Page, sessionId: string) {
  return page.evaluate((id) => {
    const found: Array<{ pending?: boolean; entries: WorkoutEntries }> = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (key.startsWith(`traingrid:workout:${id}`)) found.push(JSON.parse(localStorage.getItem(key)!));
    }
    return found;
  }, sessionId);
}

test.describe("workout saves refused for good", () => {
  test("a workout too big to store is kept on the phone, not retried, and saves once trimmed", async ({ page, context, baseURL }) => {
    const { sessionId } = await startedWorkout(page, context, baseURL!, "Too Big");

    // Grow the stored workout to 20 bytes under the limit with finished exercises from
    // elsewhere (kept on screen as "no longer in the plan"); one more set will not fit.
    const [row] = await readRows("workout_logs", { session_id: sessionId });
    const entries = structuredClone(row!.entries) as WorkoutEntries;
    const extra = (nameLength: number, sets: number): LoggedExercise => ({
      item_id: crypto.randomUUID(),
      name: "x".repeat(nameLength),
      sets: Array.from({ length: sets }, (_, i) => ({ weight: 100, reps: 5, done: i === 0 })),
    });
    const target = MAX_ENTRIES_BYTES - 20;
    while (target - storedEntriesBytes(entries) > 3000) entries.items.push(extra(200, 30));
    for (;;) {
      entries.items.push(extra(1, 1));
      const missing = target - storedEntriesBytes(entries);
      if (missing < 200) {
        entries.items[entries.items.length - 1] = extra(1 + missing, 1);
        break;
      }
      // Leave room for one more small exercise.
      entries.items[entries.items.length - 1] = extra(Math.min(200, missing - 199), 1);
    }
    expect(storedEntriesBytes(entries)).toBe(target);
    const { error } = await serviceClient().from("workout_logs").update({ entries: entries as never }).eq("session_id", sessionId);
    expect(error).toBeNull();
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Bench Press" })).toBeVisible();
    await saved(page);

    const writes = countWrites(page, sessionId);
    await page.getByRole("button", { name: "Add set" }).click();
    await expect(rejected(page)).toHaveText(/Too much to save in one workout\. Remove some sets or exercises/);
    await notSaved(page);
    await expect(page.getByText("Saved on this phone")).toHaveCount(0);
    expect(writes()).toBe(1);

    // Reconnecting does not send it again: the same sets would be refused again.
    await retryNow(page);
    await page.waitForTimeout(1500);
    expect(writes()).toBe(1);
    // The change is still on this phone.
    expect((await drafts(page, sessionId)).some((draft) => draft.pending && draft.entries.items[0]!.sets.length === 3)).toBe(true);
    expect(storedEntriesBytes((await readRows("workout_logs", { session_id: sessionId }))[0]!.entries as WorkoutEntries)).toBe(target);

    // Doing what it says: the next change is sent, and fits.
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await saved(page);
    await expect(rejected(page)).toHaveCount(0);
    expect(writes()).toBe(2);
  });

  test("a workout discarded on another device is not retried, and says so", async ({ page, context, baseURL }) => {
    const { sessionId } = await startedWorkout(page, context, baseURL!, "Gone Elsewhere");
    const { error } = await serviceClient().from("workout_logs").delete().eq("session_id", sessionId);
    expect(error).toBeNull();

    const writes = countWrites(page, sessionId);
    await logSet(page, "60");
    await expect(rejected(page)).toHaveText(/This workout isn’t on TrainGrid any more/);
    await notSaved(page);
    expect(writes()).toBe(1);
    await retryNow(page);
    await page.waitForTimeout(1500);
    expect(writes()).toBe(1);
    expect((await drafts(page, sessionId)).some((draft) => draft.pending && draft.entries.items[0]!.sets[0]!.weight === 60)).toBe(true);
  });

  test("a save that fails for a temporary reason is still retried", async ({ page, context, baseURL }) => {
    const { sessionId } = await startedWorkout(page, context, baseURL!, "Temporary");
    const url = `**/workout/${sessionId}*`;
    await page.route(url, (route) => (route.request().method() === "POST" ? route.abort("connectionfailed") : route.fallback()));
    await logSet(page, "60");
    await expect(page.getByText("Saved on this phone")).toBeVisible({ timeout: 15_000 });
    await expect(rejected(page)).toHaveCount(0);

    await page.unroute(url);
    await retryNow(page);
    await saved(page);
    await expect
      .poll(async () => ((await readRows("workout_logs", { session_id: sessionId }))[0]!.entries as WorkoutEntries).items[0]!.sets[0]!.weight)
      .toBe(60);
  });
});

test.describe("membership check outages", () => {
  test("a member is told TrainGrid can't be reached, not that they lost access, and can try again", async ({ page, context, baseURL }) => {
    test.slow();
    await signInAsNewLocalMember(context, baseURL!);
    await page.goto("/week/current");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    // The profile read waits behind the lock until the API gives up (8 s).
    const lock = await lockLocalTable("profiles", 12_000);
    test.skip(!lock, "Needs docker access to the local database container");
    await page.goto("/week/current", { timeout: 30_000 });
    // The proxy has already turned /week/current into this week (REC-10); that is the page to try again.
    await expect(page).toHaveURL(/\/unavailable\?next=%2Fweek%2F\d{4}-W\d{2}%3Fday%3D[1-7]$/, { timeout: 20_000 });
    await expect(page.getByRole("heading", { level: 1, name: "Can’t reach TrainGrid right now" })).toBeVisible();
    await expect(page.getByText(/invite-only/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Continue with/ })).toHaveCount(0);

    // Once the database answers again, Try again opens the page asked for.
    await lock!.released;
    await page.getByRole("link", { name: "Try again" }).click();
    await expect(page).toHaveURL(/\/week\/\d{4}-W\d{2}\?day=[1-7]$/);
    await expect(page.getByRole("heading", { level: 1 })).not.toHaveText(/Can’t reach TrainGrid/);
  });

  test("the export answers 503, not 401, while membership can't be checked", async ({ page, context, baseURL }) => {
    test.slow();
    await signInAsNewLocalMember(context, baseURL!);
    const lock = await lockLocalTable("profiles", 12_000);
    test.skip(!lock, "Needs docker access to the local database container");
    const response = await page.request.get("/api/export", { timeout: 30_000 });
    expect(response.status()).toBe(503);
    expect(await response.json()).toEqual({ error: "Unavailable" });
    await lock!.released;
  });

  test("a workout save during the outage stays on the phone and is retried, without leaving the workout", async ({ page, context, baseURL }) => {
    test.slow();
    const { sessionId } = await startedWorkout(page, context, baseURL!, "Outage Save");
    const lock = await lockLocalTable("profiles", 12_000);
    test.skip(!lock, "Needs docker access to the local database container");
    await logSet(page, "60");
    await expect(page.getByText("Saved on this phone")).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveURL(new RegExp(`/workout/${sessionId}$`));
    await expect(rejected(page)).toHaveCount(0);

    await lock!.released;
    await retryNow(page);
    await saved(page);
    await expect
      .poll(async () => ((await readRows("workout_logs", { session_id: sessionId }))[0]!.entries as WorkoutEntries).items[0]!.sets[0]!.weight)
      .toBe(60);
  });

  test("signed-out visitors and revoked members are still sent to sign in", async ({ page, context, baseURL }) => {
    await page.goto("/week/current");
    await expect(page).toHaveURL(/\/login\?next=%2Fweek%2Fcurrent$/);

    const { userId } = await signInAsNewLocalMember(context, baseURL!);
    await revokeLocalMember(userId);
    await page.goto("/week/current");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByText("TrainGrid is currently invite-only.")).toBeVisible();
    await expect(page.getByText("Can’t reach TrainGrid right now.")).toHaveCount(0);
  });
});
