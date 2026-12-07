import { describe, expect, it } from "vitest";
import type { Db } from "@/lib/data/model";
import { queryInvitations } from "./invitation-list";

/**
 * A stand-in Data API client: every query, however it is built, resolves to
 * the next of `results` in turn.
 */
function fakeDb(results: Array<{ data: unknown; error: unknown }>): Db {
  const next = () => results.shift() ?? { data: null, error: { message: "no more results" } };
  const builder = (): unknown =>
    new Proxy(
      {},
      {
        get(_, property) {
          if (property === "then") {
            const result = next();
            return (resolve: (value: unknown) => void) => resolve(result);
          }
          return () => builder();
        },
      },
    );
  return { from: () => builder() } as unknown as Db;
}

const ROW = {
  id: "0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b",
  email: "ada@example.test",
  created_at: "2026-12-01T10:00:00+00:00",
  accepted_at: null,
  accepted_by: null,
  revoked_at: null,
};

describe("queryInvitations email history (REC-08, HLD_REVIEW F08)", () => {
  it("keeps each invitation's latest email attempt", async () => {
    const delivery = { status: "accepted", failure_code: null, created_at: ROW.created_at, finished_at: ROW.created_at };
    const page = await queryInvitations(fakeDb([{ data: [{ ...ROW, invitation_email_deliveries: [delivery] }], error: null }]), {
      query: null,
      before: null,
    });
    expect(page.invitations[0]!.deliveries).toEqual([delivery]);
  });

  it("says the history is unknown when it can't be read, never that no email was sent", async () => {
    const page = await queryInvitations(
      fakeDb([
        { data: null, error: { code: "PGRST200", message: "Could not find a relationship" } },
        { data: [ROW], error: null },
      ]),
      { query: null, before: null },
    );
    expect(page.invitations).toHaveLength(1);
    expect(page.invitations[0]!.deliveries).toBeNull();
  });
});
