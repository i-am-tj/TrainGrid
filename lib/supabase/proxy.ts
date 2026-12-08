import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { REQUEST_PATH_HEADER, isApiPath, isPublicPath, loginPathFor } from "@/lib/auth/routes";
import { TIME_ZONE_COOKIE, currentWeekPath, decodeTimeZoneCookie, resolveTimeZone, todayIn } from "@/lib/time-zone";
import { getSupabaseEnv } from "./env";

/**
 * Runs on every request. It does three things:
 *
 *   1. refreshes the Supabase session and writes rotated auth cookies onto
 *      the response;
 *   2. keeps anonymous visitors away from private routes;
 *   3. tells the page which path was asked for (REQUEST_PATH_HEADER), so a
 *      page that can't check membership can offer to try it again.
 *
 * This is the outer door only. It checks that there is a valid session, not
 * that the user is a member or may see a particular record: every page,
 * server action and data query checks that again for itself, and Row Level
 * Security enforces it in the database.
 *
 * It fails closed. If Supabase is not configured, or the session cannot be
 * verified, private routes are not served.
 */
export async function updateSession(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;
  const isPublic = isPublicPath(pathname);
  // Always replaced, so a value sent by the browser never reaches a page.
  request.headers.set(REQUEST_PATH_HEADER, `${pathname}${search}`);

  let env;
  try {
    env = getSupabaseEnv();
  } catch {
    env = null;
  }
  if (!env) {
    return isPublic ? NextResponse.next({ request }) : deny(request, pathname, search);
  }

  let response = NextResponse.next({ request });

  const supabase = createServerClient(env.url, env.publishableKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
        // Responses that carry auth cookies must never be cached.
        for (const [key, value] of Object.entries(headers)) {
          response.headers.set(key, value);
        }
      },
    },
  });

  // Verifies the token and refreshes it when it has expired. Do not add code
  // between creating the client and this call.
  let authenticated = false;
  try {
    const { data, error } = await supabase.auth.getClaims();
    authenticated = !error && typeof data?.claims?.sub === "string" && data.claims.sub !== "";
  } catch {
    authenticated = false;
  }

  // The planner link: straight to this week, before anything renders (REC-10).
  // Rendering /week/current only to redirect cost a second app shell, with its
  // membership and badge reads, on every visit. Same target as the page's own
  // redirect (currentWeekPath), which still covers any other way in.
  if (authenticated && pathname === "/week/current") {
    const timeZone = resolveTimeZone(
      decodeTimeZoneCookie(request.cookies.get(TIME_ZONE_COOKIE)?.value),
      process.env.TRAINGRID_DEFAULT_TIME_ZONE,
    );
    const target = new URL(currentWeekPath(todayIn(timeZone), request.nextUrl.searchParams.get("day")), request.nextUrl.origin);
    const redirected = NextResponse.redirect(target);
    for (const cookie of response.cookies.getAll()) redirected.cookies.set(cookie);
    redirected.headers.set("Cache-Control", "no-store");
    return redirected;
  }

  if (isPublic || authenticated) return response;

  // Keep any cookie changes (for example a cleared, expired session).
  const denied = deny(request, pathname, search);
  for (const cookie of response.cookies.getAll()) {
    denied.cookies.set(cookie);
  }
  return denied;
}

function deny(request: NextRequest, pathname: string, search: string): NextResponse {
  if (isApiPath(pathname)) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
  const url = request.nextUrl.clone();
  const target = new URL(loginPathFor(pathname, search), url.origin);
  url.pathname = target.pathname;
  url.search = target.search;
  const response = NextResponse.redirect(url);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
