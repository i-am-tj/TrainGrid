import { describe, expect, it } from "vitest";
import { safeNextPath } from "./redirect";
import { isApiPath, isPublicPath, loginPathFor, unavailablePathFor } from "./routes";

describe("isPublicPath", () => {
  it("allows only the landing page, sign-in, health check, information pages and the manifest", () => {
    expect(isPublicPath("/")).toBe(true);
    expect(isPublicPath("/login")).toBe(true);
    expect(isPublicPath("/login/")).toBe(true);
    expect(isPublicPath("/auth/callback")).toBe(true);
    expect(isPublicPath("/api/health")).toBe(true);
    expect(isPublicPath("/privacy")).toBe(true);
    expect(isPublicPath("/terms/")).toBe(true);
    expect(isPublicPath("/whats-new")).toBe(true);
    expect(isPublicPath("/manifest.webmanifest")).toBe(true);
  });

  it("treats everything else as private", () => {
    for (const path of [
      "/home",
      "/home/",
      "/privacy/extra",
      "/terms-and-more",
      "//",
      "/index",
      "/week/current",
      "/week/2026-W46",
      "/library",
      "/library/lower-a",
      "/session/abc",
      "/admin",
      "/admin/invitations",
      "/api/export",
      "/api",
      "/auth",
      "/auth/callback/extra",
      "/login/anything",
      "/loginx",
      "/LOGIN",
    ]) {
      expect(isPublicPath(path), path).toBe(false);
    }
  });
});

describe("isApiPath", () => {
  it("recognises API routes", () => {
    expect(isApiPath("/api/export")).toBe(true);
    expect(isApiPath("/api")).toBe(true);
    expect(isApiPath("/apiary")).toBe(false);
    expect(isApiPath("/library")).toBe(false);
  });
});

describe("loginPathFor", () => {
  it("remembers /home like any other private page", () => {
    expect(loginPathFor("/home", "")).toBe("/login?next=%2Fhome");
  });

  it("goes to plain /login from the home page", () => {
    expect(loginPathFor("/", "")).toBe("/login");
  });

  it("remembers the requested page, in a form safeNextPath accepts", () => {
    const login = loginPathFor("/week/2026-W46", "?day=4");
    expect(login).toBe("/login?next=%2Fweek%2F2026-W46%3Fday%3D4");
    const next = new URL(login, "http://x.invalid").searchParams.get("next");
    expect(safeNextPath(next)).toBe("/week/2026-W46?day=4");
  });
});

describe("unavailablePathFor", () => {
  it("remembers the page to try again", () => {
    expect(unavailablePathFor("/week/current")).toBe("/unavailable?next=%2Fweek%2Fcurrent");
    expect(unavailablePathFor("/library?category=running")).toBe("/unavailable?next=%2Flibrary%3Fcategory%3Drunning");
  });

  it("drops the framework's _rsc parameter", () => {
    expect(unavailablePathFor("/home?_rsc=1x2y3")).toBe("/unavailable?next=%2Fhome");
  });

  it("never points anywhere off the site, or back at itself", () => {
    expect(unavailablePathFor(null)).toBe("/unavailable");
    expect(unavailablePathFor("")).toBe("/unavailable");
    expect(unavailablePathFor("//evil.example/x")).toBe("/unavailable?next=%2Fx");
    expect(unavailablePathFor("https://evil.example/x")).toBe("/unavailable?next=%2Fx");
    expect(unavailablePathFor("/unavailable?next=%2Fhome")).toBe("/unavailable");
  });
});
