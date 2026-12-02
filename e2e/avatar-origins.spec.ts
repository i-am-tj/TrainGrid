import { createServer } from "http";
import type { AddressInfo } from "net";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { AVATAR_ORIGINS, IMAGE_CONTENT_SECURITY_POLICY } from "../lib/social/avatar";
import { createLocalSocialProfile, serviceClient, signInAsNewLocalMember } from "./local-supabase";

/**
 * REC-02: a member's picture is loaded only from a sign-in provider's image
 * origin, from the database to the browser. The rule itself is tested in
 * supabase/tests/database/19_avatar_origins.test.sql and lib/social/avatar.test.ts;
 * this checks what a viewer's browser actually requests.
 */

const TRACKER = "https://avatar-tracker.example.test";
const GITHUB_PICTURE = "https://avatars.githubusercontent.com/u/9919?v=4";
// A provider picture whose stub answers with a redirect to another host.
const REDIRECTING_PICTURE = "https://avatars.githubusercontent.com/u/31337?v=4";
// A 1×1 transparent PNG, served in place of the provider so the test stays offline.
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const uniq = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);

/**
 * Records every request that leaves the local app. Provider pictures get the
 * pixel, except REDIRECTING_PICTURE, which redirects to `redirectTo`; anything
 * else is refused (but still recorded, so a request that was made is seen).
 * Redirect hops are not offered to route handlers, so a redirect target is
 * checked by counting hits on a server of its own.
 */
async function watchOutbound(context: BrowserContext, redirectTo?: string) {
  const outbound: string[] = [];
  await context.route(/^https?:\/\/(?!127\.0\.0\.1[:/]|localhost[:/])/, async (route) => {
    const url = route.request().url();
    outbound.push(url);
    if (url === REDIRECTING_PICTURE && redirectTo) {
      await route.fulfill({ status: 302, headers: { location: redirectTo } });
    } else if (AVATAR_ORIGINS.some((origin) => url.startsWith(`${origin}/`))) {
      await route.fulfill({ status: 200, contentType: "image/png", body: PIXEL });
    } else {
      await route.abort("blockedbyclient");
    }
  });
  return outbound;
}

async function avatarImages(page: Page) {
  return page.locator("#main-content .profile-avatar img").evaluateAll((images) =>
    images.map((image) => ({ src: (image as HTMLImageElement).src, loaded: (image as HTMLImageElement).naturalWidth > 0 })),
  );
}

test("an off-origin picture never reaches the database or a viewer's browser; a provider picture does", async ({
  context,
  page,
  baseURL,
}) => {
  const admin = serviceClient();
  const viewer = await signInAsNewLocalMember(context, baseURL!);
  const outbound = await watchOutbound(context);

  // The owner of the profile being viewed, public so any member may see it.
  const ownerContext = await context.browser()!.newContext({ baseURL });
  const owner = await signInAsNewLocalMember(ownerContext, baseURL!);
  await ownerContext.close();
  const username = `pic_${uniq()}`;

  try {
    await createLocalSocialProfile(owner.userId, { username, displayName: "Pic Owner", visibility: "public" });

    // The database refuses an off-origin picture from any writer, the service role included.
    const base = await admin.from("profiles").update({ avatar_url: `${TRACKER}/pixel.png` }).eq("id", owner.userId);
    expect(base.error?.code).toBe("23514");
    const social = await admin.from("social_profiles").update({ avatar_url: `${TRACKER}/pixel.png` }).eq("user_id", owner.userId);
    expect(social.error?.code).toBe("23514");
    for (const lookalike of [
      "https://avatars.githubusercontent.com.avatar-tracker.example.test/u/1",
      "https://avatars.githubusercontent.com@avatar-tracker.example.test/u/1",
      "https://avatars.githubusercontent.com:8443/u/1",
      "http://avatars.githubusercontent.com/u/1",
    ]) {
      const attempt = await admin.from("profiles").update({ avatar_url: lookalike }).eq("id", owner.userId);
      expect(attempt.error?.code, lookalike).toBe("23514");
    }

    // With the picture switched on but nothing approved stored, the viewer sees initials only.
    const switchedOn = await admin.from("social_profiles").update({ use_identity_avatar: true }).eq("user_id", owner.userId);
    expect(switchedOn.error).toBeNull();
    await page.goto(`/people/${username}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Pic Owner");
    await expect(page.locator("#main-content .profile-avatar").first()).toHaveText("PO");
    expect(await avatarImages(page)).toEqual([]);

    // An approved provider picture, copied by the database, is the one image request.
    const picture = await admin.from("profiles").update({ avatar_url: GITHUB_PICTURE }).eq("id", owner.userId);
    expect(picture.error).toBeNull();
    // The trigger copies the picture when the choice changes, so switch it off and on again.
    for (const useIdentityAvatar of [false, true]) {
      const toggled = await admin
        .from("social_profiles")
        .update({ use_identity_avatar: useIdentityAvatar })
        .eq("user_id", owner.userId);
      expect(toggled.error).toBeNull();
    }
    await page.goto(`/people/${username}`);
    await expect(page.locator("#main-content .profile-avatar img").first()).toHaveAttribute("src", GITHUB_PICTURE);
    await expect.poll(() => avatarImages(page)).toEqual([{ src: GITHUB_PICTURE, loaded: true }]);

    // Compare parsed origins, not text: every request off the app went to a provider's image host.
    const origins = new Set(outbound.map((url) => new URL(url).origin));
    expect(origins.has(new URL(TRACKER).origin)).toBe(false);
    expect([...origins]).toEqual([new URL(GITHUB_PICTURE).origin]);
    expect(AVATAR_ORIGINS).toContain(new URL(GITHUB_PICTURE).origin);
    expect(outbound).toContain(GITHUB_PICTURE);
  } finally {
    await admin.auth.admin.deleteUser(owner.userId);
    await admin.auth.admin.deleteUser(viewer.userId);
  }
});

test("a provider picture that redirects to another host makes no request there", async ({ context, page, baseURL }) => {
  // The redirect target is a real server on another origin, so a request that
  // reached it would be counted, whatever the browser reports.
  const hits: string[] = [];
  const tracker = createServer((request, response) => {
    hits.push(request.url ?? "");
    response.writeHead(200, { "content-type": "image/png" }).end(PIXEL);
  });
  await new Promise<void>((resolve) => tracker.listen(0, "127.0.0.1", resolve));
  const trackerUrl = `http://127.0.0.1:${(tracker.address() as AddressInfo).port}/followed-redirect.png`;

  const admin = serviceClient();
  const viewer = await signInAsNewLocalMember(context, baseURL!);
  const outbound = await watchOutbound(context, trackerUrl);
  const violations: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) violations.push(message.text());
  });

  const ownerContext = await context.browser()!.newContext({ baseURL });
  const owner = await signInAsNewLocalMember(ownerContext, baseURL!);
  await ownerContext.close();
  const username = `redir_${uniq()}`;

  try {
    await createLocalSocialProfile(owner.userId, { username, displayName: "Redirect Owner", visibility: "public" });
    const picture = await admin.from("profiles").update({ avatar_url: REDIRECTING_PICTURE }).eq("id", owner.userId);
    expect(picture.error).toBeNull();
    const switchedOn = await admin.from("social_profiles").update({ use_identity_avatar: true }).eq("user_id", owner.userId);
    expect(switchedOn.error).toBeNull();

    const response = await page.goto(`/people/${username}`);
    expect(response?.headers()["content-security-policy"]).toBe(IMAGE_CONTENT_SECURITY_POLICY);
    // The approved URL is rendered and requested; the browser refuses to follow its redirect.
    await expect(page.locator("#main-content .profile-avatar img").first()).toHaveAttribute("src", REDIRECTING_PICTURE);
    await expect.poll(() => outbound).toContain(REDIRECTING_PICTURE);
    await expect.poll(() => violations.some((text) => text.includes(trackerUrl))).toBe(true);
    expect(await avatarImages(page)).toEqual([{ src: REDIRECTING_PICTURE, loaded: false }]);
    // Initials stay visible underneath the picture that did not load.
    await expect(page.locator("#main-content .profile-avatar").first()).toContainText("RO");
    expect(hits).toEqual([]);
  } finally {
    tracker.close();
    await admin.auth.admin.deleteUser(owner.userId);
    await admin.auth.admin.deleteUser(viewer.userId);
  }
});
