import { expect, test, type Page } from "@playwright/test";
import {
  deleteLocalInvitations,
  hasLocalSecretKey,
  readRows,
  runLocalSql,
  signInAsLocalAdmin,
  supabaseState,
} from "./local-supabase";

/**
 * REC-08 (HLD_REVIEW F08, H06): the admin can tell an uncertain send from an
 * accepted or failed one, and an unreadable email history from "not sent".
 * The local mock provider (e2e/mock-resend.mjs) sends to a "lost" address and
 * then drops the connection without answering; like Resend, it answers the
 * same idempotency key again with its first answer and sends nothing new.
 */

const MOCK = "http://127.0.0.1:3011";

async function deliveredTo(address: string) {
  const all = (await (await fetch(`${MOCK}/__delivered`)).json()) as Array<{ to: string; idempotencyKey: string }>;
  return all.filter((email) => email.to === address);
}
async function requestsTo(address: string) {
  const all = (await (await fetch(`${MOCK}/__sent`)).json()) as Array<{ to: string; idempotencyKey: string }>;
  return all.filter((email) => email.to === address);
}

async function invite(page: Page, address: string) {
  await page.getByLabel("Email address").fill(address);
  await page.getByLabel("Email the invitation to this address").check();
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(page.locator("#invite-feedback")).toHaveText("Invitation created.");
}

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok" || !hasLocalSecretKey(), "needs the local Supabase stack");
});

test("a send whose answer was lost is shown as uncertain, and sending again doesn't send it twice", async ({ page, context, baseURL }) => {
  const address = `mail-lost-${crypto.randomUUID()}@example.test`;
  await signInAsLocalAdmin(context, baseURL!);
  try {
    await page.goto("/admin/invitations");
    await invite(page, address);

    await expect(page.locator("#invite-email-feedback")).toHaveText(
      "The email provider didn’t answer, so it may or may not have sent the email. Sending again checks first and won’t send it twice. The invitation is still valid.",
    );
    const row = page.getByRole("listitem").filter({ hasText: address });
    await expect(row.getByText(/^Email may have been sent · .* · no answer from the provider$/)).toBeVisible();
    expect(await deliveredTo(address)).toHaveLength(1);

    // Sending again asks under the same key: the provider's first answer, and no second email.
    await row.getByRole("button", { name: `Resend invitation email to ${address}` }).click();
    await expect(row.getByText("Email accepted by the email provider.", { exact: false })).toBeVisible();
    await expect(row.getByText(/^Email accepted by provider · /)).toBeVisible();
    expect(await deliveredTo(address)).toHaveLength(1);
    const requests = await requestsTo(address);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.idempotencyKey).toBe(requests[0]!.idempotencyKey);

    const [invitation] = await readRows("invitations", { email: address });
    const ledger = await readRows("invitation_email_deliveries", { invitation_id: invitation!.id as string });
    expect(ledger.map((row) => [row.status, row.failure_code]).sort()).toEqual([["accepted", null], ["failed", "timeout"]]);
  } finally {
    await deleteLocalInvitations([address]);
  }
});

test("an email history that can't be read says so, and offers no send", async ({ page, context, baseURL }) => {
  const address = `mail-history-${crypto.randomUUID()}@example.test`;
  await signInAsLocalAdmin(context, baseURL!);
  await page.goto("/admin/invitations");
  await invite(page, address);
  const row = page.getByRole("listitem").filter({ hasText: address });
  await expect(row.getByText(/^Email accepted by provider · /)).toBeVisible();

  // The delivery log becomes unreadable for the app (as during a rollout or a broken grant).
  const broken = runLocalSql("revoke select on public.invitation_email_deliveries from service_role;");
  test.skip(!broken, "Needs docker access to the local database container");
  try {
    await page.reload();
    await expect(row.getByText("Email history unavailable", { exact: true })).toBeVisible();
    await expect(row.getByText(/Email not sent|Email accepted/)).toHaveCount(0);
    await expect(row.getByRole("button", { name: /invitation email to/ })).toHaveCount(0);
    // Membership controls still work.
    await expect(row.getByRole("button", { name: "Revoke", exact: true })).toBeVisible();
  } finally {
    runLocalSql("grant all on public.invitation_email_deliveries to service_role;");
    await deleteLocalInvitations([address]);
  }
});
