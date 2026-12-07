import { describe, expect, it } from "vitest";
import { membershipFrom } from "./membership";

const ROW = { display_name: "Sam", revoked_at: null, created_at: "2026-11-20T10:00:00Z" };

describe("membershipFrom (HLD_REVIEW F09)", () => {
  it("is a member with a row that is not revoked", () => {
    expect(membershipFrom({ data: ROW, error: null })).toEqual({ status: "member", profile: ROW });
  });

  it("is not a member without a row, or with a revoked one", () => {
    expect(membershipFrom({ data: null, error: null })).toEqual({ status: "not_member", reason: "no_profile" });
    expect(membershipFrom({ data: { ...ROW, revoked_at: "2026-12-01T00:00:00Z" }, error: null })).toEqual({
      status: "not_member",
      reason: "revoked",
    });
  });

  it("does not know when the read fails: unavailable, never not a member", () => {
    // A statement timeout, a dropped connection (no code), PostgREST unable to reach the database.
    expect(membershipFrom({ data: null, error: { code: "57014" } })).toEqual({ status: "unavailable", code: "57014" });
    expect(membershipFrom({ data: null, error: { code: "" } })).toEqual({ status: "unavailable", code: null });
    expect(membershipFrom({ data: null, error: { code: "PGRST002" } })).toEqual({ status: "unavailable", code: "PGRST002" });
    // Even if a row came back with the error, the error decides.
    expect(membershipFrom({ data: ROW, error: { code: "08006" } }).status).toBe("unavailable");
  });
});
