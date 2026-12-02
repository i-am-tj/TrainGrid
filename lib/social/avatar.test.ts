import { readFileSync } from "fs";
import path from "path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SocialAvatar } from "@/components/social/SocialAvatar";
import { OAUTH_PROVIDERS } from "@/lib/auth/providers";
import { AVATAR_ORIGINS, AVATAR_URL_MAX, IMAGE_CONTENT_SECURITY_POLICY, allowedAvatarUrl } from "./avatar";

const GOOGLE = "https://lh3.googleusercontent.com/a/ACg8ocJ1=s96-c";
const GITHUB = "https://avatars.githubusercontent.com/u/9919?v=4";

describe("allowedAvatarUrl", () => {
  it("keeps pictures on each provider's image origin", () => {
    expect(allowedAvatarUrl(GOOGLE)).toBe(GOOGLE);
    expect(allowedAvatarUrl(GITHUB)).toBe(GITHUB);
  });

  it.each([
    ["an unrelated host", "https://evil.example.test/x.png"],
    ["a look-alike suffix", "https://lh3.googleusercontent.com.evil.test/a"],
    ["a look-alike prefix", "https://evil-avatars.githubusercontent.com/u/1"],
    ["a sibling subdomain", "https://lh4.googleusercontent.com/a/x"],
    ["a parent domain", "https://googleusercontent.com/a/x"],
    ["a nested subdomain", "https://x.avatars.githubusercontent.com/u/1"],
    ["user info pointing elsewhere", "https://lh3.googleusercontent.com@evil.test/a"],
    ["user info before the host", "https://user:pass@lh3.googleusercontent.com/a"],
    ["an explicit port", "https://lh3.googleusercontent.com:443/a"],
    ["another port", "https://avatars.githubusercontent.com:8443/u/1"],
    ["plain http", "http://lh3.googleusercontent.com/a/x"],
    ["a protocol-relative URL", "//lh3.googleusercontent.com/a/x"],
    ["javascript", "javascript:alert(1)"],
    ["a data URL", "data:image/png;base64,AAAA"],
    ["upper case", "HTTPS://LH3.GOOGLEUSERCONTENT.COM/a/x"],
    ["no path", "https://lh3.googleusercontent.com"],
    ["a backslash", "https://lh3.googleusercontent.com\\@evil.test/a"],
    ["a tab inside the host", "https://lh3.google\tusercontent.com/a"],
    ["leading space", " https://lh3.googleusercontent.com/a"],
    ["a newline", "https://lh3.googleusercontent.com/a\n"],
    ["percent-encoded host", "https://lh3%2egoogleusercontent.com/a"],
    ["not a URL", "not a url"],
    ["empty", ""],
  ])("refuses %s", (_, url) => {
    expect(allowedAvatarUrl(url)).toBeNull();
  });

  it("refuses missing, non-string and over-long values", () => {
    expect(allowedAvatarUrl(null)).toBeNull();
    expect(allowedAvatarUrl(undefined)).toBeNull();
    expect(allowedAvatarUrl(42)).toBeNull();
    const long = `https://lh3.googleusercontent.com/${"a".repeat(AVATAR_URL_MAX)}`;
    expect(allowedAvatarUrl(long)).toBeNull();
  });

  it("has one image origin per offered sign-in provider", () => {
    expect(AVATAR_ORIGINS).toHaveLength(OAUTH_PROVIDERS.length);
    for (const origin of AVATAR_ORIGINS) expect(new URL(origin).origin).toBe(origin);
  });

  it("limits page images to the app and the provider origins", () => {
    const [directive, ...sources] = IMAGE_CONTENT_SECURITY_POLICY.split(" ");
    expect(directive).toBe("img-src");
    expect(sources).toEqual(["'self'", "data:", "blob:", ...AVATAR_ORIGINS]);
    expect(IMAGE_CONTENT_SECURITY_POLICY).not.toMatch(/[;*]|https:(?!\/\/)/);
  });

  it("matches the origins the database accepts", () => {
    const sql = readFileSync(
      path.join(__dirname, "../../supabase/migrations/20261202000000_avatar_origins.sql"),
      "utf8",
    );
    const pattern = /\^https:\/\/\(([^)]+)\)\//.exec(sql);
    expect(pattern).not.toBeNull();
    const hosts = pattern![1]!.split("|").map((host) => host.replace(/\\\./g, "."));
    expect(hosts.map((host) => `https://${host}`).sort()).toEqual([...AVATAR_ORIGINS].sort());
  });
});

describe("SocialAvatar", () => {
  const render = (avatarUrl: string | null) =>
    renderToStaticMarkup(createElement(SocialAvatar, { displayName: "Ada Lovelace", username: "ada", avatarUrl }));

  it("loads an approved provider picture without a referrer", () => {
    const html = render(GITHUB);
    expect(html).toContain(`src="${GITHUB}"`);
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
  });

  it.each([
    "https://evil.example.test/x.png",
    "https://lh3.googleusercontent.com.evil.test/a",
    "https://lh3.googleusercontent.com@evil.test/a",
    "http://lh3.googleusercontent.com/a",
  ])("shows initials and no image for %s", (url) => {
    const html = render(url);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("evil");
    expect(html).toContain("AL");
  });
});
