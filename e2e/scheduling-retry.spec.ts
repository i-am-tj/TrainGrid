import { expect, test, type BrowserContext, type Page, type Request } from "@playwright/test";
import { todayIn } from "../lib/time-zone";
import { createLocalSessionFor, hasLocalSecretKey, readRows, signInAsNewLocalMember, supabaseState } from "./local-supabase";

/**
 * REC-07 (HLD_REVIEW F06, H04): scheduling has a retry identity, and a stale
 * edit never silently replaces a newer one.
 */

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok" || !hasLocalSecretKey(), "needs the local Supabase stack");
});

async function hydrated(page: Page) {
  await page.waitForFunction(() => {
    const root = document.getElementById("main-content");
    return !!root && Object.keys(root).some((key) => key.startsWith("__reactFiber"));
  });
}

async function scheduleEasyRun(page: Page) {
  await page.getByRole("button", { name: "Schedule routine", exact: true }).click();
}

const easyRuns = async (userId: string, date: string) =>
  (await readRows("scheduled_sessions", { user_id: userId, date })).filter((row) => row.name === "Easy Run");

test.describe("scheduling", () => {
  let userId: string;
  test.beforeEach(async ({ context, baseURL }) => {
    ({ userId } = await signInAsNewLocalMember(context, baseURL!));
  });

  test("the same schedule form sent again gives one session", async ({ page }) => {
    const today = todayIn("UTC");
    await page.goto("/library/easy-run");
    await page.getByRole("link", { name: "Schedule Easy Run" }).click();
    await page.waitForURL(/\/add\?routine=/);
    await hydrated(page);
    // The form streams in; read its request id (absent on forms from before REC-07) once it is there.
    await expect(page.getByRole("button", { name: "Schedule routine", exact: true })).toBeVisible();
    const field = page.locator('input[name="request"]');
    const request = (await field.count()) ? await field.inputValue() : null;

    let sent: Request | null = null;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.headers()["next-action"]) sent = r;
    });
    await scheduleEasyRun(page);
    await page.waitForURL(new RegExp(`/week/${today.weekId}\\?day=${today.day}$`));
    expect(await easyRuns(userId, today.date)).toHaveLength(1);
    expect(sent).not.toBeNull();

    // The same request arrives again after it was saved (a reply that never
    // arrived, then the browser or the member sending it once more).
    const replay = await page.request.fetch(sent!.url(), {
      method: "POST",
      headers: sent!.headers(),
      data: sent!.postDataBuffer() ?? undefined,
    });
    expect(replay.status()).toBeLessThan(400);
    await replay.body();
    const sessions = await easyRuns(userId, today.date);
    expect(sessions).toHaveLength(1);
    // The form's request id is the session's id.
    expect(request).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessions[0]!.id).toBe(request);
  });

  test("a second, deliberate schedule on the same day gives a second session", async ({ page }) => {
    const today = todayIn("UTC");
    for (let round = 0; round < 2; round += 1) {
      await page.goto("/library/easy-run");
      await page.getByRole("link", { name: "Schedule Easy Run" }).click();
      await page.waitForURL(/\/add\?routine=/);
      await hydrated(page);
      await scheduleEasyRun(page);
      await page.waitForURL(new RegExp(`/week/${today.weekId}\\?day=${today.day}$`));
    }
    expect(await easyRuns(userId, today.date)).toHaveLength(2);
  });
});

test.describe("stale edits", () => {
  async function twoTabs(context: BrowserContext, baseURL: string, path: (id: string) => string) {
    const { userId } = await signInAsNewLocalMember(context, baseURL);
    const sessionId = await createLocalSessionFor(userId, "Tempo run", todayIn("UTC").date);
    const first = await context.newPage();
    const second = await context.newPage();
    for (const tab of [first, second]) {
      await tab.goto(path(sessionId));
      await hydrated(tab);
    }
    return { sessionId, first, second };
  }

  test("an edit from a form opened before another save is refused, and shows the newer one", async ({ context, baseURL }) => {
    const { sessionId, first, second } = await twoTabs(context, baseURL!, (id) => `/session/${id}/edit`);
    await first.getByLabel("Name", { exact: true }).fill("Tempo run (track)");
    await first.getByRole("button", { name: "Save" }).click();
    await first.waitForURL(`/session/${sessionId}`);

    await second.getByLabel("Name", { exact: true }).fill("Tempo run (road)");
    await second.getByRole("button", { name: "Save" }).click();
    await second.waitForURL(`/session/${sessionId}/edit?changed=1`);
    await expect(second.getByTestId("session-changed")).toContainText("changes weren’t saved");
    // The form now shows the session as it is, and saving from it works.
    await expect(second.getByLabel("Name", { exact: true })).toHaveValue("Tempo run (track)");
    expect((await readRows("scheduled_sessions", { id: sessionId }))[0]!.name).toBe("Tempo run (track)");
    await second.getByLabel("Name", { exact: true }).fill("Tempo run (road)");
    await second.getByRole("button", { name: "Save" }).click();
    await second.waitForURL(`/session/${sessionId}`);
    expect((await readRows("scheduled_sessions", { id: sessionId }))[0]!.name).toBe("Tempo run (road)");
  });

  test("a customisation from a form opened before another save is refused", async ({ context, baseURL }) => {
    const { sessionId, first, second } = await twoTabs(context, baseURL!, (id) => `/session/${id}/customize`);
    const items = async () =>
      ((await readRows("scheduled_sessions", { id: sessionId }))[0]!.snapshot as { items: Array<{ name: string }> }).items.map((i) => i.name);
    const firstName = (tab: Page) => tab.getByRole("textbox", { name: "Workout item 1" });
    await firstName(first).fill("Strides");
    await first.getByRole("button", { name: "Save" }).click();
    await first.waitForURL(`/session/${sessionId}`);
    expect(await items()).toEqual(["Strides"]);

    await firstName(second).fill("Hills");
    await second.getByRole("button", { name: "Save" }).click();
    await second.waitForURL(`/session/${sessionId}/customize?changed=1`);
    await expect(second.getByTestId("session-changed")).toBeVisible();
    await expect(firstName(second)).toHaveValue("Strides");
    expect(await items()).toEqual(["Strides"]);
  });
});
