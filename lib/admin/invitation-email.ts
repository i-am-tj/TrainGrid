/**
 * Sends the invitation email for one invitation and records the outcome.
 *
 * The CALLER must already have confirmed the current user is an admin and
 * must pass the secret-key client (lib/admin/invitations.ts does both). This
 * module has no Next.js or `server-only` import so the integration tests can
 * run it against the local database with a fake transport.
 *
 * Rules (enforced in the database by begin_invitation_email()):
 *   - only a live, not yet accepted invitation is emailed, to its own address;
 *   - one attempt in flight per invitation; a minute's pause after an accepted
 *     send; at most five attempts a day;
 *   - the invitation itself is never changed, whatever the provider says.
 *
 * Outcomes are reconciled, not guessed (REC-08, HLD_REVIEW F08):
 *   - A send the provider never answered (timeout, dropped connection) is
 *     "uncertain": it may have been sent. The next send for the invitation
 *     reuses that attempt's idempotency key, with the same email, so the
 *     provider returns its first answer instead of sending again. Keys are
 *     reused for 23 hours (the provider keeps them for 24).
 *   - A send the provider answered (accepted, or an error such as an outage)
 *     is definite. After an accepted one, sending again is a deliberate new
 *     email with a new key.
 *   - If the attempt was closed before its answer could be recorded (another
 *     send closed it as interrupted), the provider's answer is written over
 *     that guess.
 */

import { KEY_REUSE_MS, isUncertainFailure } from "@/lib/admin/invitation-model";
import type { Db } from "@/lib/data/model";
import { renderInvitationEmail } from "@/lib/email/invitation";
import type { EmailTransport, SendFailureCode } from "@/lib/email/resend";

export type DeliveryRefusal =
  | "not_found"
  | "revoked"
  | "already_accepted"
  | "in_progress"
  | "recently_sent"
  | "limit_reached";

export type DeliveryOutcome =
  | { kind: "accepted" }
  /** The provider never answered: it may or may not have sent the email. */
  | { kind: "uncertain" }
  | { kind: "failed"; code: SendFailureCode }
  | { kind: "refused"; reason: DeliveryRefusal }
  /** The database could not be read or written; nothing is known to be sent. */
  | { kind: "error" };

const REFUSALS: readonly DeliveryRefusal[] = [
  "not_found",
  "revoked",
  "already_accepted",
  "in_progress",
  "recently_sent",
  "limit_reached",
];

export async function deliverInvitationEmail({
  db,
  invitationId,
  requestedBy,
  loginUrl,
  transport,
}: {
  db: Db;
  invitationId: string;
  requestedBy: string | null;
  loginUrl: string;
  transport: EmailTransport;
}): Promise<DeliveryOutcome> {
  const begin = await db.rpc("begin_invitation_email", {
    p_invitation_id: invitationId,
    p_requested_by: requestedBy as string,
  });
  const row = begin.data?.[0];
  if (begin.error || !row) return { kind: "error" };
  if (row.outcome !== "started") {
    const reason = REFUSALS.find((value) => value === row.outcome);
    return reason ? { kind: "refused", reason } : { kind: "error" };
  }

  const deliveryId = row.delivery_id;
  const idempotencyKey = await keyFor(db, invitationId, deliveryId);
  if (!idempotencyKey) {
    // Without the history no key can safely be chosen; close the attempt unsent.
    await db.rpc("complete_invitation_email", { p_delivery_id: deliveryId, p_status: "failed", p_failure_code: "provider_unavailable" });
    return { kind: "error" };
  }
  let result: Awaited<ReturnType<EmailTransport>>;
  // Whether the provider gave an answer. Without one the email may have gone.
  let answered = true;
  try {
    const email = renderInvitationEmail({ recipientEmail: row.recipient_email, loginUrl });
    result = await transport({
      to: row.recipient_email,
      subject: email.subject,
      html: email.html,
      text: email.text,
      idempotencyKey,
    });
    answered = result.ok || result.status !== null;
  } catch {
    // The template refused its input (an unusable address or URL): nothing was sent.
    result = { ok: false, code: "provider_rejected", status: null };
  }

  // No answer is recorded as `timeout`, the ledger's "no answer" code, whatever the cause.
  const failureCode = result.ok ? null : answered ? result.code : "timeout";
  const finish = await db.rpc(
    "complete_invitation_email",
    result.ok
      ? {
          p_delivery_id: deliveryId,
          p_status: "accepted",
          ...(result.messageId ? { p_provider_message_id: result.messageId } : {}),
        }
      : { p_delivery_id: deliveryId, p_status: "failed", p_failure_code: failureCode! },
  );
  if (finish.error) return { kind: "error" };
  // Closed before the answer arrived (interrupted by another send): the answer wins over that guess.
  if (finish.data === "not_preparing" && answered) {
    const corrected = await db
      .from("invitation_email_deliveries")
      .update(
        result.ok
          ? { status: "accepted", failure_code: null, provider_message_id: result.messageId, finished_at: new Date().toISOString() }
          : { failure_code: failureCode },
      )
      .eq("id", deliveryId)
      .eq("status", "failed")
      .select("id");
    if (corrected.error || corrected.data.length !== 1) return { kind: "error" };
  }

  if (result.ok) return { kind: "accepted" };
  return answered ? { kind: "failed", code: result.code } : { kind: "uncertain" };
}

/**
 * The idempotency key for this attempt: its own, unless the attempts just
 * before it got no answer from the provider, in which case the first of them
 * (still within KEY_REUSE_MS): sending under that key returns the provider's
 * first answer rather than a second email. Null if the history can't be read.
 */
async function keyFor(db: Db, invitationId: string, deliveryId: string): Promise<string | null> {
  const { data, error } = await db
    .from("invitation_email_deliveries")
    .select("id, status, failure_code, created_at")
    .eq("invitation_id", invitationId)
    .neq("id", deliveryId)
    .gt("created_at", new Date(Date.now() - KEY_REUSE_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(10);
  if (error) return null;
  let source = deliveryId;
  for (const previous of data) {
    if (previous.status !== "failed" || !isUncertainFailure(previous.failure_code)) break;
    source = previous.id;
  }
  return `traingrid-invitation-email/${source}`;
}
