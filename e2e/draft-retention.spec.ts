import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { todayIn } from "../lib/time-zone";
import {
  createLocalWorkoutSessionFor,
  hasLocalSecretKey,
  readRows,
  signInAgainAsLocalUser,
  signInAsNewLocalMember,
  supabaseState,
} from "./local-supabase";

/**
 * REC-09 (HLD_REVIEW F10, H02): what a workout leaves on this browser, and
 * what signing out does with it. Synced drafts go; the member's own unsynced
 * work is theirs to keep or discard, knowingly; another member's on a shared
 * browser is never touched; blocked storage never stops a sign-out.
 */

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok" || !hasLocalSecretKey(), "needs the local Supabase stack");
});

const drafts = (page: Page) =>
  page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("traingrid:workout:")));

async function startWorkout(page: Page, context: BrowserContext, baseURL: string) {
  const member = await signInAsNewLocalMember(context, baseURL);
  const sessionId = await createLocalWorkoutSessionFor(member.userId, "Upper body", todayIn("UTC").date);
  await page.goto(`/workout/${sessionId}`);
  await page.getByRole("button", { name: "Start workout" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Bench Press" })).toBeVisible();
  return { ...member, sessionId };
}

async function logSet(page: Page, weight: string) {
  await page.getByRole("textbox", { name: /Weight/ }).fill(weight);
  await page.getByRole("button", { name: "Log set" }).click();
}

/** The workout's saves stop reaching TrainGrid (no signal); returns how to let them through again. */
async function noSignal(page: Page, sessionId: string) {
  const matches = (url: URL) => url.pathname === `/workout/${sessionId}`;
  await page.route(matches, (route) => (route.request().method() === "POST" ? route.abort("internetdisconnected") : route.fallback()));
  return () => page.unroute(matches);
}

async function signOut(page: Page) {
  await page.goto("/home");
  await page.getByRole("banner").getByRole("button", { name: "Sign out" }).click();
}

const savedWeights = async (sessionId: string) => {
  const [row] = await readRows("workout_logs", { session_id: sessionId });
  return ((row?.entries as { items: Array<{ sets: Array<{ weight: number | null; done: boolean }> }> } | undefined)?.items[0]?.sets ?? [])
    .filter((set) => set.done)
    .map((set) => set.weight);
};

test("signing out removes workout drafts TrainGrid already has", async ({ page, context, baseURL }) => {
  const { sessionId } = await startWorkout(page, context, baseURL!);
  await logSet(page, "60");
  // TrainGrid has the set, and the draft says so.
  await expect.poll(() => savedWeights(sessionId), { timeout: 15_000 }).toEqual([60]);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith("traingrid:workout:"))
          .map((key) => JSON.parse(localStorage.getItem(key)!) as { pending?: boolean; write?: unknown })
          .every((draft) => draft.pending === false && !draft.write),
      ),
    )
    .toBe(true);
  expect(await drafts(page)).not.toHaveLength(0);
  await page.evaluate(() => localStorage.setItem("theme", "dark"));

  await signOut(page);
  await page.waitForURL("/login");
  expect(await drafts(page)).toEqual([]);
  // Device preferences are not private and stay.
  expect(await page.evaluate(() => localStorage.getItem("theme"))).toBe("dark");
});

test("unsynced sets: keep them on this browser, safe from the next account, and they save later", async ({ page, context, baseURL }) => {
  const a = await startWorkout(page, context, baseURL!);
  await noSignal(page, a.sessionId);
  await logSet(page, "70");
  await expect(page.getByText("Saved on this phone")).toBeVisible({ timeout: 15_000 });
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await signOut(page);
  const dialog = page.getByRole("dialog", { name: "Workout changes not saved yet" });
  await expect(dialog).toContainText("1 workout");
  await dialog.getByRole("button", { name: "Keep them on this browser and sign out" }).click();
  await page.waitForURL("/login");
  expect(await drafts(page)).toHaveLength(1);
  expect(await savedWeights(a.sessionId)).toEqual([]);

  // Somebody else uses this browser: nothing of the first member's is offered to them, or discarded.
  await context.clearCookies();
  await signInAsNewLocalMember(context, baseURL!);
  await signOut(page);
  await page.waitForURL("/login");
  expect(await drafts(page)).toHaveLength(1);

  // The first member comes back: opening the workout sends what was kept.
  await context.clearCookies();
  await signInAgainAsLocalUser(context, baseURL!, a.email, a.password);
  await page.goto(`/workout/${a.sessionId}`);
  await expect.poll(() => savedWeights(a.sessionId), { timeout: 15_000 }).toEqual([70]);
});

test("unsynced sets: discard them and sign out", async ({ page, context, baseURL }) => {
  const a = await startWorkout(page, context, baseURL!);
  await noSignal(page, a.sessionId);
  await logSet(page, "80");
  await expect(page.getByText("Saved on this phone")).toBeVisible({ timeout: 15_000 });
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await signOut(page);
  const dialog = page.getByRole("dialog", { name: "Workout changes not saved yet" });
  // Cancel stays signed in, with everything kept.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(page.url()).toMatch(/\/home$/);

  await page.getByRole("banner").getByRole("button", { name: "Sign out" }).click();
  await dialog.getByRole("button", { name: "Discard them and sign out" }).click();
  await page.waitForURL("/login");
  expect(await drafts(page)).toEqual([]);
  expect(await savedWeights(a.sessionId)).toEqual([]);
});

test("signing out works where this browser's storage is blocked", async ({ page, context, baseURL }) => {
  await signInAsNewLocalMember(context, baseURL!);
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
  });
  await signOut(page);
  await page.waitForURL("/login");
});
