import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { todayIn } from "../lib/time-zone";
import {
  createLocalWorkoutSessionFor,
  hasLocalSecretKey,
  readRows,
  signInAsNewLocalMember,
  supabaseState,
} from "./local-supabase";

/**
 * One workout open in two tabs of the same browser, so with shared storage
 * (REC-03), and writes whose replies are lost. A distinct save or finish
 * never silently replaces another tab's; a screen's own write, sent again or
 * built on, is never a conflict.
 */

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
test.use(PHONE);

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok" || !hasLocalSecretKey(), "needs the local Supabase stack");
});

async function logSet(page: Page, weight: string) {
  const timer = page.getByRole("region", { name: "Rest timer" });
  if (await timer.isVisible()) await timer.getByRole("button", { name: "Skip" }).click();
  await page.getByRole("textbox", { name: /Weight/ }).fill(weight);
  await page.getByRole("button", { name: "Log set" }).click();
}

async function tapFinish(page: Page) {
  await page.getByRole("button", { name: "All exercises and workout options" }).click();
  await page.getByRole("dialog", { name: "Workout" }).getByRole("button", { name: "Finish workout" }).click();
  await confirmFinish(page);
}

const confirmFinish = (page: Page) =>
  page.getByRole("dialog", { name: "Finish workout?" }).getByRole("button", { name: "Finish workout" }).click();

const conflictIn = (page: Page) => page.getByRole("dialog", { name: "Changed in another tab or device" });
const finished = (page: Page) => page.getByText("Workout complete", { exact: true });

const finishFailed = (page: Page) =>
  expect(page.getByRole("dialog", { name: "Finish workout?" }).getByText(/Couldn’t finish just now/)).toBeVisible();

async function readLog(sessionId: string) {
  const [row] = await readRows("workout_logs", { session_id: sessionId });
  return row as { status: string; updated_at: string; finished_at: string | null; entries: Entries };
}
type Entries = { version: 1; items: Array<{ sets: Array<{ weight: number | null; reps: number | null; done: boolean }> }> };

async function savedWeights(sessionId: string) {
  return (await readLog(sessionId)).entries.items[0]!.sets.filter((set) => set.done).map((set) => set.weight);
}

/** A started workout, open in `page`. */
async function started(page: Page, context: BrowserContext, baseURL: string, name: string) {
  const { userId } = await signInAsNewLocalMember(context, baseURL);
  const sessionId = await createLocalWorkoutSessionFor(userId, name, todayIn("UTC").date);
  await page.goto(`/workout/${sessionId}`);
  await page.getByRole("button", { name: "Start workout" }).click();
  await ready(page);
  return sessionId;
}

const ready = (page: Page) => expect(page.getByRole("heading", { level: 1, name: "Bench Press" })).toBeVisible();

async function openTab(context: BrowserContext, sessionId: string) {
  const tab = await context.newPage();
  await tab.goto(`/workout/${sessionId}`);
  await ready(tab);
  return tab;
}

/**
 * From now on this tab's writes are lost: `"reply"` after reaching TrainGrid,
 * `"request"` before. Returns how to restore the connection.
 */
async function loseWrites(page: Page, sessionId: string, what: "reply" | "request") {
  const url = `**/workout/${sessionId}*`;
  await page.route(url, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    if (what === "reply") await route.fetch().catch(() => undefined);
    await route.abort("connectionfailed").catch(() => undefined);
  });
  return () => page.unroute(url);
}

const retryNow = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
const unsaved = (page: Page) => expect(page.getByText("Saved on this phone")).toBeVisible({ timeout: 15_000 });
const saved = (page: Page) => expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 15_000 });

test.describe("two tabs", () => {
  test("a second tab's save asks before replacing the first tab's", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Tabs Save");
    const second = await openTab(context, sessionId);

    await logSet(page, "60");
    await expect.poll(() => savedWeights(sessionId)).toEqual([60]);
    await logSet(second, "70");
    await expect(conflictIn(second)).toBeVisible();
    await expect(second.getByText("Not saved: changed elsewhere")).toBeVisible();
    expect(await savedWeights(sessionId)).toEqual([60]);

    // The choice is the one two devices get: take the other version…
    await conflictIn(second).getByRole("button", { name: "Use the other version" }).click();
    await logSet(second, "80");
    await expect.poll(() => savedWeights(sessionId)).toEqual([60, 80]);

    // …or keep this one.
    await logSet(page, "65");
    await expect(conflictIn(page)).toBeVisible();
    expect(await savedWeights(sessionId)).toEqual([60, 80]);
    await conflictIn(page).getByRole("button", { name: "Keep this version" }).click();
    await expect.poll(() => savedWeights(sessionId)).toEqual([60, 65]);
  });

  test("a second tab's finish asks before replacing the first tab's sets", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Tabs Finish");
    const second = await openTab(context, sessionId);

    await logSet(page, "60");
    await expect.poll(() => savedWeights(sessionId)).toEqual([60]);
    await tapFinish(second);
    await expect(conflictIn(second)).toBeVisible();
    expect(await readLog(sessionId)).toMatchObject({ status: "in_progress" });
    expect(await savedWeights(sessionId)).toEqual([60]);
  });

  test("a second tab's save and finish ask before changing what the first tab finished", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Tabs Finished");
    const second = await openTab(context, sessionId);
    const third = await openTab(context, sessionId);

    await logSet(page, "60");
    await tapFinish(page);
    await expect(finished(page)).toBeVisible();
    const done = await readLog(sessionId);
    await logSet(second, "70");
    await expect(conflictIn(second).getByText("1 set done · finished")).toBeVisible();
    await tapFinish(third);
    await expect(conflictIn(third)).toBeVisible();
    expect(await readLog(sessionId)).toEqual(done);

    await conflictIn(second).getByRole("button", { name: "Use the other version" }).click();
    await expect(finished(second)).toBeVisible();
    expect(await readLog(sessionId)).toEqual(done);
  });

  test("a second tab leaves the first tab's unsaved sets to it", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Tabs Live Draft");
    const { updated_at: before } = await readLog(sessionId);
    const reconnect = await loseWrites(page, sessionId, "request");
    await logSet(page, "60");
    await unsaved(page);

    // Opened while the first tab is still open: its set is not shown, or sent, here.
    const second = await openTab(context, sessionId);
    await second.waitForTimeout(2500);
    await expect(second.getByRole("button", { name: /Bench Press: 0 of 2 sets/ })).toBeVisible();
    expect((await readLog(sessionId)).updated_at).toBe(before);

    // So the first tab's own save is not a conflict.
    await reconnect();
    await retryNow(page);
    await saved(page);
    expect(await savedWeights(sessionId)).toEqual([60]);
    await second.waitForTimeout(1500);
    await expect(conflictIn(page)).toBeHidden();
    await expect(conflictIn(second)).toBeHidden();

    // And its draft is still its own: a reload while offline keeps the next set.
    const again = await loseWrites(page, sessionId, "request");
    await logSet(page, "65");
    await unsaved(page);
    await page.reload();
    await expect(page.getByRole("button", { name: /Bench Press: 2 of 2 sets/ })).toBeVisible();
    await again();
    await retryNow(page);
    await expect.poll(() => savedWeights(sessionId)).toEqual([60, 65]);
    await expect(conflictIn(page)).toBeHidden();
  });

  test("one tab's unsaved sets survive another tab saving, and closing", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Tabs Drafts");
    const second = await openTab(context, sessionId);

    await loseWrites(second, sessionId, "request");
    await logSet(second, "70");
    await unsaved(second);
    // The first tab saves and the second, never back online, is closed.
    await logSet(page, "60");
    await expect.poll(() => savedWeights(sessionId)).toEqual([60]);
    await second.close();

    // Opened again, its set is still here, and it asks before replacing the saved one.
    const again = await openTab(context, sessionId);
    await expect(conflictIn(again)).toBeVisible();
    expect(await savedWeights(sessionId)).toEqual([60]);
    await conflictIn(again).getByRole("button", { name: "Keep this version" }).click();
    await expect.poll(() => savedWeights(sessionId)).toEqual([70]);

    // Settled: nothing is offered a second time.
    await saved(again);
    await again.reload();
    await ready(again);
    await again.waitForTimeout(1500);
    await expect(conflictIn(again)).toBeHidden();
    expect(await savedWeights(sessionId)).toEqual([70]);
  });
});

test.describe("a lost reply", () => {
  test("a save sent again is not a conflict and changes nothing", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Lost Save");
    const reconnect = await loseWrites(page, sessionId, "reply");
    await logSet(page, "60");
    await unsaved(page);
    const landed = await readLog(sessionId);
    expect(await savedWeights(sessionId)).toEqual([60]);

    await reconnect();
    await retryNow(page);
    await saved(page);
    expect(await readLog(sessionId)).toEqual(landed);
    await expect(conflictIn(page)).toBeHidden();
  });

  test("a save sent again after a reload is not a conflict and changes nothing", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Lost Save Reload");
    const reconnect = await loseWrites(page, sessionId, "reply");
    await logSet(page, "60");
    await unsaved(page);
    const landed = await readLog(sessionId);

    await page.reload();
    await ready(page);
    await reconnect();
    await retryNow(page);
    await saved(page);
    await expect(page.getByRole("button", { name: /Bench Press: 1 of 2 sets/ })).toBeVisible();
    expect(await readLog(sessionId)).toEqual(landed);
    await expect(conflictIn(page)).toBeHidden();

    // And the next set saves.
    await logSet(page, "65");
    await expect.poll(() => savedWeights(sessionId)).toEqual([60, 65]);
  });

  for (const reload of [false, true]) {
    test(`further sets after one save, then${reload ? ", after a reload," : ""} Finish, raise no conflict`, async ({ page, context, baseURL }) => {
      const sessionId = await started(page, context, baseURL!, "Lost Then More");
      const loseReplies = await loseWrites(page, sessionId, "reply");
      await logSet(page, "60");
      await unsaved(page);
      await loseReplies();
      // The next set never reaches TrainGrid at all.
      const reconnect = await loseWrites(page, sessionId, "request");
      await logSet(page, "65");
      await unsaved(page);
      expect(await savedWeights(sessionId)).toEqual([60]);

      if (reload) {
        await page.reload();
        await expect(page.getByRole("button", { name: /Bench Press: 2 of 2 sets/ })).toBeVisible();
      }
      await reconnect();
      if (reload) await retryNow(page);
      await tapFinish(page);
      await expect(finished(page)).toBeVisible();
      expect(await readLog(sessionId)).toMatchObject({ status: "completed" });
      expect(await savedWeights(sessionId)).toEqual([60, 65]);
    });
  }

  test("a finish tapped again is one finish", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Lost Finish");
    await logSet(page, "60");
    await saved(page);
    const reconnect = await loseWrites(page, sessionId, "reply");
    await tapFinish(page);
    await finishFailed(page);
    const done = await readLog(sessionId);
    expect(done.status).toBe("completed");

    await reconnect();
    await confirmFinish(page);
    await expect(finished(page)).toBeVisible();
    expect(await readLog(sessionId)).toEqual(done);
  });

  test("a finish that landed is simply finished after a reload", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Lost Finish Reload");
    const reconnect = await loseWrites(page, sessionId, "reply");
    await logSet(page, "60");
    await tapFinish(page);
    await finishFailed(page);
    const done = await readLog(sessionId);
    expect(done.status).toBe("completed");

    await reconnect();
    await page.reload();
    await expect(finished(page)).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(conflictIn(page)).toBeHidden();
    expect(await readLog(sessionId)).toMatchObject({ status: "completed", finished_at: done.finished_at, entries: done.entries });
  });

  test("a finish that never arrived is finished after a reload, with the sets in it", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Unsent Finish Reload");
    const reconnect = await loseWrites(page, sessionId, "request");
    await logSet(page, "60");
    await tapFinish(page);
    await finishFailed(page);
    await page.reload();
    await ready(page);
    await reconnect();
    await expect(page.getByRole("button", { name: /Bench Press: 1 of 2 sets/ })).toBeVisible();
    await tapFinish(page);
    await expect(finished(page)).toBeVisible();
    expect(await savedWeights(sessionId)).toEqual([60]);
  });

  test("editing on after a finish whose reply was lost is not a conflict", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Lost Finish Edit");
    const reconnect = await loseWrites(page, sessionId, "reply");
    await logSet(page, "60");
    await tapFinish(page);
    await finishFailed(page);
    const done = await readLog(sessionId);
    await reconnect();
    await page.getByRole("dialog", { name: "Finish workout?" }).getByRole("button", { name: "Keep going" }).click();
    await logSet(page, "65");
    await expect.poll(() => savedWeights(sessionId)).toEqual([60, 65]);
    await expect(conflictIn(page)).toBeHidden();
    await tapFinish(page);
    await expect(finished(page)).toBeVisible();
    expect((await readLog(sessionId)).finished_at).toBe(done.finished_at);
  });

  test("another tab's save on top of a lost one is not replaced", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Lost Then Other");
    const reconnect = await loseWrites(page, sessionId, "reply");
    await logSet(page, "60");
    await unsaved(page);
    // Another tab loads that save (and this tab's draft of it) and logs the next set.
    const second = await openTab(context, sessionId);
    await saved(second);
    await logSet(second, "70");
    await expect.poll(() => savedWeights(sessionId)).toEqual([60, 70]);

    await logSet(page, "80");
    await reconnect();
    await retryNow(page);
    await expect(conflictIn(page)).toBeVisible();
    expect(await savedWeights(sessionId)).toEqual([60, 70]);
  });
});

test.describe("a draft kept before this version", () => {
  /** What the build before write ids keeps: one draft per session, shared by every tab. */
  async function keepOldDraft(page: Page, sessionId: string, weight: number, base: string | undefined, pending: boolean | undefined) {
    const { entries } = await readLog(sessionId);
    const values = structuredClone(entries);
    values.items[0]!.sets[0] = { weight, reps: 5, done: true };
    const draft = { unit: "kg", entries: values, notes: "", savedAt: Date.now() + 60_000, base, pending, restEndsAt: null, restTotal: null };
    // Leave first, so the open screen keeps nothing of its own; then exactly that build's storage.
    await page.goto("/home");
    await page.evaluate(
      ([key, value]) => {
        window.localStorage.clear();
        window.localStorage.setItem("traingrid:device", "0e000000-0000-4000-8000-0000000000a1");
        window.localStorage.setItem(key!, value!);
      },
      [`traingrid:workout:${sessionId}`, JSON.stringify(draft)],
    );
  }

  test("is restored and saved", async ({ page, context, baseURL }) => {
    const sessionId = await started(page, context, baseURL!, "Old Draft");
    await keepOldDraft(page, sessionId, 60, (await readLog(sessionId)).updated_at, true);
    await page.goto(`/workout/${sessionId}`);
    await expect(page.getByRole("button", { name: /Bench Press: 1 of 2 sets/ })).toBeVisible();
    await expect.poll(() => savedWeights(sessionId)).toEqual([60]);
    await saved(page);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), `traingrid:workout:${sessionId}`)).toBeNull();
  });

  for (const base of ["an older version", "no version"]) {
    test(`made on ${base} is restored and asks`, async ({ page, context, baseURL }) => {
      const sessionId = await started(page, context, baseURL!, "Old Draft Behind");
      const { updated_at: before } = await readLog(sessionId);
      await logSet(page, "90");
      await expect.poll(() => savedWeights(sessionId)).toEqual([90]);
      await saved(page);
      await keepOldDraft(page, sessionId, 60, base === "no version" ? undefined : before, base === "no version" ? undefined : true);
      await page.goto(`/workout/${sessionId}`);
      await expect(conflictIn(page)).toBeVisible();
      // Left unanswered, it asks again.
      await page.reload();
      await expect(conflictIn(page)).toBeVisible();
      await page.waitForTimeout(1500);
      expect(await savedWeights(sessionId)).toEqual([90]);
      await conflictIn(page).getByRole("button", { name: "Keep this version" }).click();
      await expect.poll(() => savedWeights(sessionId)).toEqual([60]);
    });
  }
});
