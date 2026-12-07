import { z } from "zod";

/** Pure invitation helpers shared by the server functions and the page. */

export type InvitationRow = {
  id: string;
  email: string;
  created_at: string;
  accepted_at: string | null;
  accepted_by: string | null;
  revoked_at: string | null;
};

export type InvitationStatus = "Pending" | "Accepted" | "Revoked";

export function invitationStatus(row: Pick<InvitationRow, "accepted_at" | "revoked_at">): InvitationStatus {
  if (row.revoked_at) return "Revoked";
  if (row.accepted_at) return "Accepted";
  return "Pending";
}

/**
 * What an admin may revoke for this row:
 *   "invitation" — a pending invitation;
 *   "access"     — an accepted member's access (their data is kept);
 *   null         — nothing (already revoked, or the member is an admin).
 */
export type RevokeKind = "invitation" | "access" | null;

export function revokeKind(
  row: Pick<InvitationRow, "accepted_at" | "accepted_by" | "revoked_at">,
  protectedUserIds: ReadonlySet<string>,
): RevokeKind {
  if (row.revoked_at) return null;
  if (!row.accepted_at) return "invitation";
  if (row.accepted_by && protectedUserIds.has(row.accepted_by.toLowerCase())) return null;
  return "access";
}

/** Email as stored and matched: trimmed and lower-cased. */
export const invitationEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(320)
  .pipe(z.email());

export const invitationIdSchema = z.uuid();

// ---------------------------------------------------------------------------
// Invitation email delivery (separate from membership status)
// ---------------------------------------------------------------------------

/** A row of invitation_email_deliveries, as the list reads it. */
export type EmailDeliveryRow = {
  status: string;
  failure_code: string | null;
  created_at: string;
  finished_at: string | null;
};

/**
 * What is known about the latest email for an invitation. "accepted" means
 * the provider accepted the request; there is deliberately no "delivered".
 *
 *   uncertain    the provider never answered (a timeout, a dropped
 *                connection, a send interrupted midway): it may or may not
 *                have sent it. Sending again checks under the same key
 *                (deliverInvitationEmail), so it is never sent twice.
 *   failed       the provider answered no (or nothing could be sent)
 *   unavailable  the email history itself could not be read (REC-08)
 */
export type EmailDeliveryState = "not_requested" | "preparing" | "accepted" | "uncertain" | "failed" | "unavailable";

/**
 * Ledger failure codes that mean "no answer from the provider", so the send
 * may have happened: `timeout` (no answer in time, or the connection failed)
 * and `interrupted` (the attempt never finished).
 */
export const UNCERTAIN_FAILURES: readonly string[] = ["timeout", "interrupted"];

export function isUncertainFailure(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && UNCERTAIN_FAILURES.includes(code);
}

/**
 * How long a send's idempotency key may be reused to check on it. Resend
 * keeps a key for 24 hours; an hour less leaves room for clocks and delays.
 */
export const KEY_REUSE_MS = 23 * 60 * 60 * 1000;

export type EmailDeliverySummary = {
  state: EmailDeliveryState;
  /** When the latest attempt finished (or started, while preparing). */
  at: string | null;
  failureCode: string | null;
};

const STALE_PREPARING_MS = 2 * 60 * 1000;

/**
 * The latest attempt decides the state. An attempt still "preparing" after
 * two minutes was interrupted (the database closes it on the next send), so
 * it is shown as uncertain rather than as sending forever. `null` rows mean
 * the history could not be read: "unavailable", never "not sent".
 */
export function latestEmailDelivery(
  rows: readonly EmailDeliveryRow[] | null | undefined,
  now: Date = new Date(),
): EmailDeliverySummary {
  if (rows === null) return { state: "unavailable", at: null, failureCode: null };
  const latest = [...(rows ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (!latest) return { state: "not_requested", at: null, failureCode: null };
  if (latest.status === "accepted") {
    return { state: "accepted", at: latest.finished_at, failureCode: null };
  }
  if (latest.status === "preparing") {
    const stale = now.getTime() - new Date(latest.created_at).getTime() > STALE_PREPARING_MS;
    return stale
      ? { state: "uncertain", at: latest.created_at, failureCode: "interrupted" }
      : { state: "preparing", at: latest.created_at, failureCode: null };
  }
  return {
    state: isUncertainFailure(latest.failure_code) ? "uncertain" : "failed",
    at: latest.finished_at,
    failureCode: latest.failure_code,
  };
}

/**
 * Only a live invitation that has not been accepted can be emailed, and not
 * while a send is under way or while its history can't be read (it might
 * show one just sent).
 */
export function canEmailInvitation(
  row: Pick<InvitationRow, "accepted_at" | "revoked_at">,
  delivery: EmailDeliverySummary,
): boolean {
  return invitationStatus(row) === "Pending" && delivery.state !== "preparing" && delivery.state !== "unavailable";
}

export type EmailFeedback = { tone: "success" | "warning" | "error"; message: string };

type OutcomeLike =
  | { kind: "accepted" }
  | { kind: "uncertain" }
  | { kind: "failed"; code: string }
  | { kind: "refused"; reason: string }
  | { kind: "error" }
  | { kind: "not_configured" };

/**
 * Admin-facing feedback for one send. Never includes provider responses,
 * keys or addresses, and never claims the email reached the inbox.
 */
export function emailFeedback(outcome: OutcomeLike): EmailFeedback {
  switch (outcome.kind) {
    case "accepted":
      return {
        tone: "success",
        message:
          "Email accepted by the email provider. This doesn’t confirm it reached their inbox.",
      };
    case "uncertain":
      return {
        tone: "warning",
        message:
          "The email provider didn’t answer, so it may or may not have sent the email. Sending again checks first and won’t send it twice. The invitation is still valid.",
      };
    case "failed":
      return outcome.code === "rate_limited"
        ? {
            tone: "warning",
            message:
              "The email service is busy, so the email wasn’t sent. The invitation is still valid — try again in a few minutes.",
          }
        : {
            tone: "warning",
            message:
              "The email couldn’t be sent. The invitation is still valid — try again, or share the sign-in link yourself.",
          };
    case "refused":
      switch (outcome.reason) {
        case "in_progress":
          return { tone: "warning", message: "An email for this invitation is already being sent." };
        case "recently_sent":
          return {
            tone: "warning",
            message: "An email was just sent for this invitation. Wait a minute before sending again.",
          };
        case "limit_reached":
          return {
            tone: "warning",
            message:
              "This invitation has been emailed five times today. Share the sign-in link yourself instead.",
          };
        case "revoked":
          return { tone: "error", message: "That invitation is revoked, so no email was sent." };
        case "already_accepted":
          return { tone: "error", message: "That invitation is already accepted, so no email was sent." };
        default:
          return { tone: "error", message: "Unknown invitation." };
      }
    case "not_configured":
      return {
        tone: "warning",
        message: "Email sending isn’t set up on this deployment. Share the sign-in link yourself.",
      };
    default:
      return {
        tone: "error",
        message: "The email status couldn’t be recorded. Check the list before trying again.",
      };
  }
}

/** The list's email line. Truthful: "accepted by provider", never "delivered". */
export function emailStatusLabel(
  delivery: EmailDeliverySummary,
  formatTime: (iso: string) => string,
): { label: string; tone: "neutral" | "success" | "warning" } {
  const when = delivery.at ? ` · ${formatTime(delivery.at)}` : "";
  switch (delivery.state) {
    case "accepted":
      return { label: `Email accepted by provider${when}`, tone: "success" };
    case "preparing":
      return { label: "Email sending…", tone: "neutral" };
    case "uncertain":
      return { label: `Email may have been sent${when} · no answer from the provider`, tone: "warning" };
    case "failed":
      return { label: `Email failed${when} · invitation still valid`, tone: "warning" };
    case "unavailable":
      return { label: "Email history unavailable", tone: "warning" };
    default:
      return { label: "Email not sent", tone: "neutral" };
  }
}

/** How many invitations one page of the admin list shows; older ones are a link away (REC-06). */
export const INVITATION_PAGE = 100;

/**
 * The admin list's search: part of an email address, as typed. Lowercased
 * (addresses are stored lowercase), at most an address long. Null for no
 * search.
 */
export function invitationSearch(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const query = value.trim().toLowerCase().slice(0, 254);
  return query === "" ? null : query;
}

/** An `ilike` pattern matching `query` anywhere, with its own `%`, `_` and `\` taken literally. */
export function containsPattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}
