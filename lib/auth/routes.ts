import { safeNextPath } from "./redirect";

/**
 * Which paths can be reached without a session. Pure, no I/O.
 *
 * Everything is private unless listed here. New routes are therefore
 * protected by default. "/" is the public landing page; it is matched
 * exactly, so nothing below it becomes public.
 */

const PUBLIC_PATHS = new Set([
  "/",
  "/login",
  "/auth/callback",
  "/api/health",
  // Information pages: the privacy notice and terms must be readable before
  // signing in; What's new is the public changelog.
  "/privacy",
  "/terms",
  "/whats-new",
  // Install metadata, fetched by the browser without a session.
  "/manifest.webmanifest",
]);

export function isPublicPath(pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return PUBLIC_PATHS.has(path);
}

/** API routes answer 401 instead of redirecting to an HTML page. */
export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/** Where to send an anonymous visitor, remembering what they asked for. */
export function loginPathFor(pathname: string, search: string): string {
  const target = `${pathname}${search}`;
  if (target === "/" || target === "") return "/login";
  return `/login?next=${encodeURIComponent(target)}`;
}

/**
 * The request header the proxy sets to the path being requested (page or
 * server action), so a page can send the member back to it. Set on every
 * request, so a value sent by the browser never reaches a page.
 */
export const REQUEST_PATH_HEADER = "x-traingrid-path";

/** The page shown while TrainGrid cannot check membership (REC-05, F09). */
export const UNAVAILABLE_PATH = "/unavailable";

/**
 * Where to send a member whose membership could not be checked, remembering
 * the page to try again. Only a same-site path survives (safeNextPath), and
 * never the framework's own `_rsc` query parameter.
 */
export function unavailablePathFor(requested: string | null): string {
  if (!requested) return UNAVAILABLE_PATH;
  let url: URL;
  try {
    url = new URL(requested, "http://traingrid.invalid");
  } catch {
    return UNAVAILABLE_PATH;
  }
  url.searchParams.delete("_rsc");
  const next = safeNextPath(`${url.pathname}${url.search}`);
  if (next === UNAVAILABLE_PATH || next.startsWith(`${UNAVAILABLE_PATH}?`)) return UNAVAILABLE_PATH;
  return `${UNAVAILABLE_PATH}?next=${encodeURIComponent(next)}`;
}
