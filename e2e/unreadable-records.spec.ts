import { expect, test, type Page } from "@playwright/test";
import { todayIn } from "../lib/time-zone";
import {
  createLocalSessionFor,
  createLocalWorkoutSessionFor,
  readRows,
  serviceClient,
  signInAsNewLocalMember,
} from "./local-supabase";

/**
 * REC-04 (HLD_REVIEW F04): a stored workout record TrainGrid can't read never
 * looks like an empty workout. The fixtures pass the database's envelope
 * checks (object, version 1, an items array) but not the app's field checks,
 * as a legacy or incompatible document would.
 */

const UNREADABLE_ENTRIES = {
  version: 1,
  items: [{ item_id: "legacy-bench", name: "Bench Press", sets: [{ weight: 9999, reps: 5, done: true }] }],
};
const UNREADABLE_SNAPSHOT = { version: 1, items: [{ id: "legacy-item", label: "Tempo 3×10 min" }] };

async function hydrated(page: Page) {
  await page.waitForFunction(() => {
    const root = document.getElementById("main-content") ?? document.querySelector(".workout-screen");
    return !!root && Object.keys(root).some((key) => key.startsWith("__reactFiber"));
  });
}

async function addUnreadableLog(sessionId: string, userId: string, status: "in_progress" | "completed") {
  const startedAt = new Date(Date.now() - 3_600_000).toISOString();
  const { error } = await serviceClient()
    .from("workout_logs")
    .insert({
      session_id: sessionId,
      user_id: userId,
      status,
      started_at: startedAt,
      finished_at: status === "completed" ? new Date().toISOString() : null,
      entries: UNREADABLE_ENTRIES,
    });
  if (error) throw new Error(error.message);
}

async function storedEntries(sessionId: string) {
  return (await readRows("workout_logs", { session_id: sessionId }))[0]?.entries;
}

test("an unreadable workout opens no workout screen, saves nothing over it, and is discarded only on request", async ({
  page,
  context,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { userId } = await signInAsNewLocalMember(context, baseURL!);
  const sessionId = await createLocalWorkoutSessionFor(userId, "Legacy Upper", todayIn("UTC").date);
  await addUnreadableLog(sessionId, userId, "in_progress");

  // The session says the sets can't be read: no "In progress · 0 of 2 sets", no Resume.
  await page.goto(`/session/${sessionId}`);
  await hydrated(page);
  const notice = page.getByRole("region", { name: "Can’t read this workout’s sets" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("kept exactly as stored");
  await expect(page.getByRole("link", { name: "Resume workout" })).toHaveCount(0);
  await expect(page.getByText(/0 of \d+ sets/)).toHaveCount(0);

  // The workout screen shows the same state instead of empty sets to log over.
  await page.goto(`/workout/${sessionId}`);
  await hydrated(page);
  await expect(page.getByRole("heading", { level: 1, name: "Can’t read this workout’s sets" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Log set" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: /Weight/ })).toHaveCount(0);
  // Nothing is saved behind the member's back (the player saved about a second after a change).
  await page.waitForTimeout(1500);
  expect(await storedEntries(sessionId)).toEqual(UNREADABLE_ENTRIES);

  // Keeping it is the default: back to the session, the record untouched.
  await page.getByRole("link", { name: "Keep it as it is" }).click();
  await expect(page).toHaveURL(new RegExp(`/session/${sessionId}$`));
  expect(await storedEntries(sessionId)).toEqual(UNREADABLE_ENTRIES);

  // Discarding is an explicit choice, and the dialog says the stored record goes for good.
  await hydrated(page);
  await page.getByRole("button", { name: "Discard workout: Legacy Upper" }).click();
  const dialog = page.getByRole("dialog", { name: "Discard this workout?" });
  await expect(dialog).toContainText("which TrainGrid can’t read, is deleted for good");
  await expect(dialog).toContainText("download your data first");
  await dialog.getByRole("button", { name: "Keep workout" }).click();
  expect(await storedEntries(sessionId)).toEqual(UNREADABLE_ENTRIES);

  await page.getByRole("button", { name: "Discard workout: Legacy Upper" }).click();
  await dialog.getByRole("button", { name: "Discard workout" }).click();
  await expect(page.getByRole("link", { name: "Start workout" })).toBeVisible();
  expect(await readRows("workout_logs", { session_id: sessionId })).toHaveLength(0);
  expect(await readRows("scheduled_sessions", { id: sessionId })).toHaveLength(1);
});

test("one unreadable session leaves the rest of the week, its page and the download working", async ({
  page,
  context,
  baseURL,
}) => {
  const { userId } = await signInAsNewLocalMember(context, baseURL!);
  const today = todayIn("UTC");
  const readableId = await createLocalSessionFor(userId, "Readable Run", today.date);
  const brokenId = await createLocalSessionFor(userId, "Legacy Tempo", today.date);
  const { error } = await serviceClient()
    .from("scheduled_sessions")
    .update({ snapshot: UNREADABLE_SNAPSHOT })
    .eq("id", brokenId);
  if (error) throw new Error(error.message);
  const finishedId = await createLocalWorkoutSessionFor(userId, "Legacy Finished", today.date);
  await addUnreadableLog(finishedId, userId, "completed");

  // The week renders, every session on it; the unreadable one says so.
  await page.goto(`/week/${today.weekId}?day=${today.day}`);
  await hydrated(page);
  await expect(page.getByRole("link", { name: /^Readable Run,/ }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: /^Legacy Tempo, .*exercises can’t be read/ }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: /^Legacy Finished,/ }).first()).toBeVisible();

  // Its page: not "Nothing planned", no exercise editor, no workout to start.
  await page.goto(`/session/${brokenId}`);
  await hydrated(page);
  await expect(page.getByRole("region", { name: "Can’t read this session’s exercises" })).toBeVisible();
  await expect(page.getByText(/Nothing planned/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Edit exercises" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Start workout" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Edit schedule & details" })).toBeVisible();

  // The editor, reached directly, offers nothing to save over it.
  await page.goto(`/session/${brokenId}/customize`);
  await expect(page.getByRole("region", { name: "Can’t read this session’s exercises" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Save/ })).toHaveCount(0);

  // A finished workout with unreadable sets is not "Workout done · 0 sets".
  await page.goto(`/session/${finishedId}`);
  await expect(page.getByRole("region", { name: "Can’t read this workout’s sets" })).toContainText(
    "You finished this workout.",
  );
  await expect(page.getByText(/\b0 sets\b/)).toHaveCount(0);

  // The download: complete is false, the sections are partial, and the stored documents come as stored.
  const response = await page.request.get("/api/export");
  expect(response.ok()).toBe(true);
  const data = await response.json();
  expect(data).toMatchObject({
    format: "traingrid-export",
    version: 7,
    complete: false,
    sections: { routines: "included", sessions: "partial", workoutLogs: "partial" },
    unreadable: { sessions: [brokenId] },
  });
  expect(data.sessions.find((s: { id: string }) => s.id === readableId).items).toHaveLength(1);
  expect(data.sessions.find((s: { id: string }) => s.id === brokenId)).toMatchObject({
    items: null,
    storedSnapshot: UNREADABLE_SNAPSHOT,
  });
  const log = data.workoutLogs.find((l: { sessionId: string }) => l.sessionId === finishedId);
  expect(data.unreadable.workoutLogs).toEqual([log.id]);
  expect(log).toMatchObject({ status: "completed", entries: null, storedEntries: UNREADABLE_ENTRIES });
});
