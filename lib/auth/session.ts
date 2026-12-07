import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getSupabaseEnv } from "@/lib/supabase/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { isFirstVisit } from "@/lib/auth/first-visit";
import { membershipFrom, type ProfileRead } from "@/lib/auth/membership";
import { REQUEST_PATH_HEADER, unavailablePathFor } from "@/lib/auth/routes";
import { reportOutcome } from "@/lib/observability/outcomes";

export type Viewer =
  | { status: "anonymous" }
  | { status: "not_member"; userId: string; email: string | null }
  /**
   * Signed in, but their membership could not be read (the database timed
   * out or could not be reached). Not a member for any purpose: nothing
   * private is served. Only what the member is told differs (REC-05, F09).
   */
  | { status: "unavailable"; userId: string; email: string | null }
  | {
      status: "member";
      userId: string;
      email: string | null;
      displayName: string | null;
      /** First session since accepting the invitation (lib/auth/first-visit.ts). */
      firstVisit: boolean;
    };

/**
 * Who is making this request.
 *
 * The user id comes from the verified session token, never from the request
 * body or URL. Membership is read through Row Level Security: a user can see
 * only their own profile row, so a row that comes back and is not revoked
 * means "this caller is a member".
 */
export const getViewer = cache(viewerForRequest);

/**
 * The header, the page and its data layer all ask who the viewer is; cache()
 * answers that once per request instead of querying the profile each time.
 */
async function viewerForRequest(): Promise<Viewer> {
  if (!getSupabaseEnv()) return { status: "anonymous" };

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getClaims();
  const userId = data?.claims?.sub;
  if (error || typeof userId !== "string" || !userId) return { status: "anonymous" };

  const rawEmail = data.claims.email;
  const email = typeof rawEmail === "string" && rawEmail ? rawEmail : null;

  const read = await supabase
    .from("profiles")
    .select("display_name, revoked_at, created_at")
    .eq("id", userId)
    .maybeSingle()
    .then(
      (result): ProfileRead => result,
      (): ProfileRead => ({ data: null, error: { code: null } }),
    );

  const membership = membershipFrom(read);
  if (membership.status === "unavailable") {
    reportOutcome("member_check", "dependency_failure", { code: membership.code });
    return { status: "unavailable", userId, email };
  }
  if (membership.status === "not_member") {
    reportOutcome("member_check", "denied", { reason: membership.reason });
    return { status: "not_member", userId, email };
  }

  const profile = membership.profile;
  const displayName = profile.display_name;
  return {
    status: "member",
    userId,
    email,
    displayName: typeof displayName === "string" && displayName ? displayName : null,
    firstVisit: isFirstVisit(data.claims.amr, profile.created_at),
  };
}

export type Member = Extract<Viewer, { status: "member" }>;

/**
 * The member's membership could not be checked: TrainGrid can't be reached
 * right now. Thrown instead of redirecting where the caller handles it itself
 * (the workout screen's saves, which keep the sets on the phone and retry).
 */
export class MembershipUnavailableError extends Error {
  constructor() {
    super("TrainGrid can't check your membership right now.");
    this.name = "MembershipUnavailableError";
  }
}

/**
 * Returns the current member, or sends the request elsewhere:
 *
 *   signed out, never invited or revoked  → /login, as always
 *   membership could not be read          → /unavailable, which says TrainGrid
 *                                           can't be reached and offers to try
 *                                           the same page again (or, with
 *                                           `unavailable: "throw"`,
 *                                           MembershipUnavailableError)
 *
 * Call this at the top of every private page, server action and data
 * function. The proxy has usually already turned anonymous visitors away,
 * but nothing may rely on that: this is the check that counts, and it also
 * covers signed-in users who are not members.
 */
export async function requireMember({ unavailable = "redirect" }: { unavailable?: "redirect" | "throw" } = {}): Promise<Member> {
  const viewer = await getViewer();
  if (viewer.status === "unavailable") {
    if (unavailable === "throw") throw new MembershipUnavailableError();
    redirect(unavailablePathFor((await headers()).get(REQUEST_PATH_HEADER)));
  }
  if (viewer.status !== "member") redirect("/login");
  return viewer;
}
