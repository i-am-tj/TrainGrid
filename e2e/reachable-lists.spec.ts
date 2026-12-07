import { expect, test, type Locator } from "@playwright/test";
import { todayIn } from "../lib/time-zone";
import {
  createAcceptedInvitation,
  createLocalPostFor,
  createLocalSessionFor,
  createLocalSocialProfile,
  hasLocalSecretKey,
  readRows,
  serviceClient,
  signInAsLocalAdmin,
  signInAsNewLocalMember,
  supabaseState,
} from "./local-supabase";

/**
 * REC-06 (HLD_REVIEW F07): long lists stay reachable. An admin can find and
 * revoke the oldest member behind 500 newer invitations, and a member sees
 * the newest comment on a post with more than 200, under a count of all of
 * them.
 */

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok" || !hasLocalSecretKey(), "needs the local Supabase stack");
});

/** Clicks a paging link and waits for the page it names, not just any page with a cursor. */
async function follow(link: Locator) {
  const href = await link.getAttribute("href");
  const page = link.page();
  await link.click();
  await page.waitForURL((url) => `${url.pathname}${url.search}${url.hash}` === href);
  await page.waitForLoadState();
}

const uniq = () => crypto.randomUUID().slice(0, 8);
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

test.describe("admin invitations", () => {
  const prefix = `reach-${uniq()}`;

  test.afterAll(async () => {
    await serviceClient().from("invitations").delete().like("email", `${prefix}-%`);
  });

  test("the oldest member behind 500 newer invitations can be found and revoked", async ({ page, context, browser, baseURL }) => {
    test.slow();
    // The oldest invitation: accepted by a real member, long ago.
    const memberContext = await browser.newContext({ baseURL });
    const member = await signInAsNewLocalMember(memberContext, baseURL!);
    await memberContext.close();
    const oldest = `${prefix}-oldest@example.test`;
    // The member signed in with another address; the invitation that admitted them is this one.
    await createAcceptedInvitation(oldest, member.userId);
    const backdated = await serviceClient().from("invitations").update({ created_at: minutesAgo(10_000) }).eq("email", oldest);
    expect(backdated.error).toBeNull();
    // 500 newer invitations, still pending.
    const newer = Array.from({ length: 500 }, (_, i) => ({ email: `${prefix}-${String(i).padStart(3, "0")}@example.test`, created_at: minutesAgo(5_000 - i) }));
    const inserted = await serviceClient().from("invitations").insert(newer);
    expect(inserted.error).toBeNull();

    await signInAsLocalAdmin(context, baseURL!);
    await page.goto("/admin/invitations");
    await expect(page.getByRole("listitem").filter({ hasText: `${prefix}-499@example.test` })).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: oldest })).toHaveCount(0);

    // Found by its address…
    await page.getByRole("searchbox", { name: "Find an invitation" }).fill(oldest);
    await page.getByRole("button", { name: "Find", exact: true }).click();
    await expect(page).toHaveURL(/[?&]q=/);
    const row = page.getByRole("listitem").filter({ hasText: oldest });
    await expect(row).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: `${prefix}-499@example.test` })).toHaveCount(0);

    // …or by going back through older pages.
    await page.goto("/admin/invitations");
    for (let pages = 0; pages < 10; pages += 1) {
      // The list streams in behind a loader; its paging links come with it.
      await expect(page.getByRole("navigation", { name: "Invitation pages" })).toBeVisible();
      if (await page.getByRole("listitem").filter({ hasText: oldest }).count()) break;
      await follow(page.getByRole("link", { name: "Older invitations" }));
    }
    await expect(row).toBeVisible();

    // And revoked from there.
    await row.getByRole("button", { name: "Revoke access", exact: true }).click();
    await page.getByRole("dialog", { name: "Revoke access?" }).getByRole("button", { name: "Revoke access", exact: true }).click();
    await expect(row.getByText("Revoked", { exact: true })).toBeVisible();
    const [profile] = await readRows("invitations", { email: oldest });
    expect(profile!.revoked_at).not.toBeNull();
  });
});

test.describe("comments", () => {
  test("a post with 201 comments shows the newest, counts them all, and reaches the oldest", async ({ page, context, browser, baseURL }) => {
    const authorContext = await browser.newContext({ baseURL });
    const author = await signInAsNewLocalMember(authorContext, baseURL!);
    await authorContext.close();
    const authorName = `auth_${uniq()}`;
    await createLocalSocialProfile(author.userId, { username: authorName, displayName: "Ada Author", visibility: "public" });
    const sessionId = await createLocalSessionFor(author.userId, "Long run", todayIn("UTC").date);
    const postId = await createLocalPostFor(author.userId, sessionId, "Ask me anything");
    // 201 comments by the author, one a minute (the service role may date them).
    const comments = Array.from({ length: 201 }, (_, i) => ({
      post_id: postId,
      author_id: author.userId,
      body: `Comment number ${i + 1}`,
      created_at: minutesAgo(300 - i),
    }));
    const inserted = await serviceClient().from("post_comments").insert(comments as never);
    expect(inserted.error).toBeNull();

    const viewer = await signInAsNewLocalMember(context, baseURL!);
    await createLocalSocialProfile(viewer.userId, { username: `view_${uniq()}`, displayName: "Vic Viewer", visibility: "public" });
    await page.goto(`/posts/${postId}`);
    const section = page.locator("#comments");
    await expect(section.getByRole("heading", { name: "Comments (201)" })).toBeVisible();
    await expect(section.getByTestId("comment").filter({ hasText: /^.*Comment number 201$/ })).toBeVisible();
    await expect(section.getByTestId("comment").last()).toContainText("Comment number 201");

    // A new comment shows at the end, and counts.
    await page.getByRole("textbox", { name: "Add a comment" }).fill("Comment number 202");
    await page.getByRole("button", { name: "Post comment" }).click();
    await expect(section.getByTestId("comment").last()).toContainText("Comment number 202");
    await expect(section.getByRole("heading", { name: "Comments (202)" })).toBeVisible();

    // Earlier comments are a link away, back to the first.
    for (let pages = 0; pages < 10; pages += 1) {
      if (await section.getByTestId("comment").filter({ hasText: /Comment number 1$/ }).count()) break;
      await follow(section.getByRole("link", { name: "Show earlier comments" }));
    }
    await expect(section.getByTestId("comment").first()).toContainText("Comment number 1");
    await expect(section.getByRole("link", { name: "Show earlier comments" })).toHaveCount(0);
    await section.getByRole("link", { name: "Back to the latest comments" }).click();
    await expect(section.getByTestId("comment").last()).toContainText("Comment number 202");
  });
});
