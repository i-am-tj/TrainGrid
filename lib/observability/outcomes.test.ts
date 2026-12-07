import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOutcomeReport, reportOutcome } from "./outcomes";

const NOW = new Date("2026-12-07T10:00:00.000Z");

describe("buildOutcomeReport", () => {
  it("carries the operation, the class, a fixed reason and a well-formed code", () => {
    expect(buildOutcomeReport("member_check", "dependency_failure", { code: "57014" }, NOW)).toEqual({
      event: "operation_outcome",
      at: "2026-12-07T10:00:00.000Z",
      operation: "member_check",
      outcome: "dependency_failure",
      reason: null,
      code: "57014",
    });
    expect(buildOutcomeReport("workout.save", "invalid", { reason: "too_large" }, NOW)).toMatchObject({
      operation: "workout.save",
      outcome: "invalid",
      reason: "too_large",
      code: null,
    });
    expect(buildOutcomeReport("workout.finish", "dependency_failure", { code: "PGRST002" }, NOW).code).toBe("PGRST002");
  });

  it("drops anything that could carry data", () => {
    const report = buildOutcomeReport(
      "workout.save",
      "invalid",
      { reason: "user@example.test" as never, code: "duplicate key value violates unique constraint" },
      NOW,
    );
    expect(report.reason).toBeNull();
    expect(report.code).toBeNull();
    expect(buildOutcomeReport("workout.save", "invalid", { code: { id: "x" } }, NOW).code).toBeNull();
    expect(buildOutcomeReport("workout.save", "invalid", { code: "" }, NOW).code).toBeNull();
  });
});

describe("reportOutcome", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs dependency failures as errors and the rest as warnings, one JSON line each", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    reportOutcome("member_check", "dependency_failure", { code: "57014" });
    reportOutcome("member_check", "denied", { reason: "revoked" });
    expect(JSON.parse(error.mock.calls[0]![0] as string)).toMatchObject({ outcome: "dependency_failure", code: "57014" });
    expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({ outcome: "denied", reason: "revoked" });
  });

  it("never throws", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("log sink gone");
    });
    expect(() => reportOutcome("workout.save", "conflict")).not.toThrow();
  });
});
