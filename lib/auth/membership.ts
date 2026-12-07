/**
 * What a read of the caller's own profile row says about their membership.
 * Pure, so the three ways of not getting in stay distinct and testable
 * (REC-05, HLD_REVIEW F09):
 *
 *   member       a row that is not revoked
 *   not_member   no row (never invited), or a revoked one: access is gone
 *   unavailable  the read itself failed (timeout, no connection, a 5xx): we
 *                don't know. Private access is still denied, but the member
 *                is told TrainGrid can't be reached, never that they lost
 *                access or need an invitation.
 */

export type ProfileRow = { display_name: string | null; revoked_at: string | null; created_at: string };

export type ProfileRead =
  | { data: ProfileRow | null; error: null }
  | { data: unknown; error: { code?: string | null } };

export type Membership =
  | { status: "member"; profile: ProfileRow }
  | { status: "not_member"; reason: "no_profile" | "revoked" }
  | { status: "unavailable"; code: string | null };

export function membershipFrom(read: ProfileRead): Membership {
  if (read.error) return { status: "unavailable", code: read.error.code || null };
  const profile = read.data as ProfileRow | null;
  if (!profile) return { status: "not_member", reason: "no_profile" };
  // A revoked member is treated exactly like someone who was never invited.
  if (profile.revoked_at) return { status: "not_member", reason: "revoked" };
  return { status: "member", profile };
}
