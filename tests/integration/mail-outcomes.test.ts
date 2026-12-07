import { afterAll, afterEach, describe, expect, it } from "vitest";
import { deliverInvitationEmail } from "@/lib/admin/invitation-email";
import { latestEmailDelivery } from "@/lib/admin/invitation-model";
import type { EmailTransport, OutgoingEmail, SendResult } from "@/lib/email/resend";
import { createTestUser, deleteTestUsers, integrationReady, service } from "./helpers";

/**
 * REC-08 (HLD_REVIEW F08, H06): invitation email outcomes are reconciled,
 * not guessed. With a fake provider that honours idempotency keys the way
 * Resend does (the same key within 24 hours returns the first answer and
 * sends nothing new):
 *
 *   - accepted, but the answer is lost: the attempt is "uncertain", and the
 *     next send reuses its key, so the person gets one email, not two;
 *   - no answer and nothing sent: the next send, same key, sends it once;
 *   - an attempt closed elsewhere before its answer is recorded (the
 *     completion no-op) is put right with the provider's answer;
 *   - a provider outage (it answers with an error) is a definite failure;
 *   - after an accepted send, Resend is a deliberate new email, new key.
 */

const LOGIN_URL = "https://traingrid.example.test/login";

/** An email provider that keeps idempotency keys, and whose answers can go missing. */
function fakeProvider() {
  const delivered: OutgoingEmail[] = [];
  const answers = new Map<string, SendResult>();
  const state: { mode: "ok" | "lose_answer" | "no_answer" | "outage"; during?: () => Promise<void> } = { mode: "ok" };
  const keys: string[] = [];
  const transport: EmailTransport = async (email) => {
    keys.push(email.idempotencyKey);
    await state.during?.();
    if (state.mode === "outage") return { ok: false, code: "provider_unavailable", status: 503 };
    if (state.mode === "no_answer") return { ok: false, code: "timeout", status: null };
    let answer = answers.get(email.idempotencyKey);
    if (!answer) {
      delivered.push(email);
      answer = { ok: true, messageId: `msg_${delivered.length}` };
      answers.set(email.idempotencyKey, answer);
    }
    // Sent, but the answer never reached TrainGrid.
    if (state.mode === "lose_answer") return { ok: false, code: "timeout", status: null };
    return answer;
  };
  return { transport, delivered, keys, state };
}

describe.skipIf(!integrationReady)("invitation email outcomes (local Supabase)", () => {
  const emails: string[] = [];

  async function invite(label: string) {
    const email = `it-outcome-${label}-${crypto.randomUUID()}@example.test`;
    emails.push(email);
    const { data, error } = await service().from("invitations").insert({ email }).select("id").single();
    if (error) throw new Error(error.message);
    return data.id;
  }

  async function history(invitationId: string) {
    const { data, error } = await service()
      .from("invitation_email_deliveries")
      .select("id, status, failure_code, provider_message_id, created_at, finished_at")
      .eq("invitation_id", invitationId)
      .order("created_at");
    if (error) throw new Error(error.message);
    return data;
  }

  const send = (invitationId: string, transport: EmailTransport, requestedBy: string) =>
    deliverInvitationEmail({ db: service(), invitationId, requestedBy, loginUrl: LOGIN_URL, transport });

  let adminId: string;
  const admin = async () => (adminId ??= (await createTestUser("outcome-admin")).id);

  afterEach(async () => {
    if (emails.length) await service().from("invitations").delete().in("email", emails.splice(0));
  });
  afterAll(deleteTestUsers);

  it("treats an accepted send whose answer was lost as uncertain, and never sends it twice", async () => {
    const id = await invite("lost");
    const provider = fakeProvider();
    provider.state.mode = "lose_answer";

    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "uncertain" });
    expect(latestEmailDelivery(await history(id)).state).toBe("uncertain");
    expect(provider.delivered).toHaveLength(1);

    // Sending again checks with the provider under the same key: the first send stands.
    provider.state.mode = "ok";
    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "accepted" });
    expect(provider.keys[1]).toBe(provider.keys[0]);
    expect(provider.delivered).toHaveLength(1);
    expect(latestEmailDelivery(await history(id)).state).toBe("accepted");
  });

  it("sends once, under the same key, after an attempt the provider never answered", async () => {
    const id = await invite("silent");
    const provider = fakeProvider();
    provider.state.mode = "no_answer";
    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "uncertain" });
    expect(provider.delivered).toHaveLength(0);

    provider.state.mode = "ok";
    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "accepted" });
    expect(provider.keys[1]).toBe(provider.keys[0]);
    expect(provider.delivered).toHaveLength(1);
  });

  it("puts right an attempt closed elsewhere before its answer was recorded", async () => {
    const id = await invite("closed");
    const provider = fakeProvider();
    // While the provider is answering, another send closes this attempt as interrupted
    // (as begin_invitation_email does after two minutes).
    provider.state.during = async () => {
      await service()
        .from("invitation_email_deliveries")
        .update({ status: "failed", failure_code: "interrupted", finished_at: new Date().toISOString() })
        .eq("invitation_id", id)
        .eq("status", "preparing");
    };

    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "accepted" });
    const [row] = await history(id);
    expect(row).toMatchObject({ status: "accepted", failure_code: null, provider_message_id: "msg_1" });
    expect(latestEmailDelivery(await history(id)).state).toBe("accepted");
  });

  it("records a provider outage as a definite failure, and the next send is a new one", async () => {
    const id = await invite("outage");
    const provider = fakeProvider();
    provider.state.mode = "outage";
    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "failed", code: "provider_unavailable" });
    expect(latestEmailDelivery(await history(id))).toMatchObject({ state: "failed", failureCode: "provider_unavailable" });

    provider.state.mode = "ok";
    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "accepted" });
    expect(provider.keys[1]).not.toBe(provider.keys[0]);
    expect(provider.delivered).toHaveLength(1);
  });

  it("treats Resend after an accepted send as a deliberate new email, with a new key", async () => {
    const id = await invite("again");
    const provider = fakeProvider();
    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "accepted" });
    // Past the one-minute pause after an accepted send.
    await service()
      .from("invitation_email_deliveries")
      .update({ finished_at: new Date(Date.now() - 5 * 60_000).toISOString(), created_at: new Date(Date.now() - 5 * 60_000).toISOString() })
      .eq("invitation_id", id);
    expect(await send(id, provider.transport, await admin())).toEqual({ kind: "accepted" });
    expect(provider.keys[1]).not.toBe(provider.keys[0]);
    expect(provider.delivered).toHaveLength(2);
  });

  it("does not reuse a key the provider no longer keeps (over a day old)", async () => {
    const id = await invite("stale");
    const provider = fakeProvider();
    provider.state.mode = "no_answer";
    await send(id, provider.transport, await admin());
    const dayAgo = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await service().from("invitation_email_deliveries").update({ created_at: dayAgo, finished_at: dayAgo }).eq("invitation_id", id);
    provider.state.mode = "ok";
    await send(id, provider.transport, await admin());
    expect(provider.keys[1]).not.toBe(provider.keys[0]);
  });
});
