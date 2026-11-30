import { describe, expect, it } from "vitest";
import {
  batchGaps,
  describeLoss,
  emptyCounts,
  foreignProfiles,
  formatDuration,
  formatReport,
  lastMarkers,
  MARKER_ROWS,
  markerDisplayName,
  markerEmail,
  markerStamp,
  markerUsername,
  migrationGap,
  parseArgs,
  parseMarkerDisplayName,
  resolveTarget,
  shouldReadEnvFile,
  type Args,
  type MarkerBatch,
} from "./markers";

const REF = "abcdefghijklmnopqrst";
const local: Args = { mode: "write", rehearsalProject: null };
const rehearsal: Args = { mode: "write", rehearsalProject: REF };

describe("parseArgs", () => {
  it("takes a mode and an optional rehearsal project", () => {
    expect(parseArgs(["verify"])).toEqual({ mode: "verify", rehearsalProject: null });
    expect(parseArgs(["write", "--rehearsal-project", REF])).toEqual(rehearsal);
    expect(parseArgs([`--rehearsal-project=${REF}`, "write"])).toEqual(rehearsal);
  });

  it("refuses a missing or repeated mode and unknown arguments", () => {
    expect(parseArgs([])).toHaveProperty("error");
    expect(parseArgs(["write", "verify"])).toHaveProperty("error");
    expect(parseArgs(["write", "--force"])).toHaveProperty("error");
  });

  it("accepts only a bare project ref, never a URL or host", () => {
    for (const value of ["", "https://x.supabase.co", "abc.evil.com", "ABCDEFGHIJKLMNOPQRST", "short"]) {
      expect(parseArgs(["write", "--rehearsal-project", value])).toHaveProperty("error");
    }
    expect(parseArgs(["write", "--rehearsal-project"])).toHaveProperty("error");
  });
});

describe("shouldReadEnvFile", () => {
  it("reads .env.local only for the local stack, when no URL is set", () => {
    expect(shouldReadEnvFile(local, undefined)).toBe(true);
    expect(shouldReadEnvFile(local, "http://127.0.0.1:54321")).toBe(false);
    expect(shouldReadEnvFile(rehearsal, undefined)).toBe(false);
  });
});

describe("resolveTarget", () => {
  it("accepts the local stack without a flag", () => {
    expect(resolveTarget(local, { envUrl: "http://127.0.0.1:54321", linkedRef: null })).toMatchObject({
      kind: "local",
      url: "http://127.0.0.1:54321",
    });
  });

  it("refuses any other URL without a flag, including production", () => {
    for (const envUrl of ["https://prodref123456789.supabase.co", "http://10.0.0.2:54321", undefined]) {
      expect(resolveTarget(local, { envUrl, linkedRef: null })).toHaveProperty("error");
    }
  });

  it("builds the rehearsal project's URL from its ref", () => {
    expect(resolveTarget(rehearsal, { envUrl: undefined, linkedRef: null })).toEqual({
      kind: "rehearsal",
      url: `https://${REF}.supabase.co`,
      label: `rehearsal project ${REF}`,
    });
    expect(resolveTarget(rehearsal, { envUrl: `https://${REF}.supabase.co/`, linkedRef: null })).toHaveProperty(
      "kind",
      "rehearsal",
    );
  });

  it("refuses a rehearsal project when the URL in the environment names another project", () => {
    const result = resolveTarget(rehearsal, { envUrl: "https://prodref123456789.supabase.co", linkedRef: null });
    expect(result).toHaveProperty("error");
  });

  it("refuses the project this checkout is linked to", () => {
    expect(resolveTarget(rehearsal, { envUrl: undefined, linkedRef: REF })).toHaveProperty("error");
    expect(resolveTarget(rehearsal, { envUrl: undefined, linkedRef: "otherref1234567890ab" })).toHaveProperty("kind");
  });
});

describe("foreignProfiles", () => {
  it("counts members who are not markers", () => {
    expect(foreignProfiles(6, 6)).toBe(0);
    expect(foreignProfiles(7, 6)).toBe(1);
    expect(foreignProfiles(0, 0)).toBe(0);
  });
});

describe("marker names", () => {
  const at = new Date("2026-12-01T10:15:00.123Z");

  it("carry the time written, to the millisecond", () => {
    expect(markerStamp(at)).toBe("20261201101500123");
    expect(markerEmail(at, "revoked")).toBe("recovery-20261201101500123-revoked@example.test");
    expect(markerDisplayName(at, "public")).toBe("Recovery marker 2026-12-01T10:15:00.123Z public");
  });

  it("make usernames the database accepts", () => {
    const rule = /^[a-z0-9](?:[a-z0-9]|_(?!_)){1,28}[a-z0-9]$/;
    expect(markerUsername(at, "public")).toMatch(rule);
    expect(markerUsername(at, "private")).toMatch(rule);
  });

  it("round-trip through the profile display name", () => {
    expect(parseMarkerDisplayName(markerDisplayName(at, "private"))).toEqual({
      writtenAt: "2026-12-01T10:15:00.123Z",
      role: "private",
    });
    expect(parseMarkerDisplayName("Recovery marker yesterday public")).toBeNull();
    expect(parseMarkerDisplayName("Ada")).toBeNull();
    expect(parseMarkerDisplayName(null)).toBeNull();
  });
});

describe("batches", () => {
  const complete = { ...MARKER_ROWS };

  it("name every missing row", () => {
    expect(batchGaps(complete)).toEqual([]);
    expect(batchGaps({ ...complete, follows: 1, logs: 0 })).toEqual(["follows: 1 of 2", "logs: 0 of 3"]);
    expect(batchGaps(emptyCounts())).toHaveLength(Object.keys(MARKER_ROWS).length);
  });

  it("report the last found and the last complete marker", () => {
    const batch = (writtenAt: string, gaps: string[] = []): MarkerBatch => ({ writtenAt, counts: complete, gaps });
    expect(
      lastMarkers([
        batch("2026-12-01T10:00:00.000Z"),
        batch("2026-12-01T12:00:00.000Z", ["logs: 2 of 3"]),
        batch("2026-12-01T11:00:00.000Z"),
      ]),
    ).toEqual({ lastFound: "2026-12-01T12:00:00.000Z", lastComplete: "2026-12-01T11:00:00.000Z" });
    expect(lastMarkers([])).toEqual({ lastFound: null, lastComplete: null });
  });
});

describe("describeLoss", () => {
  it("measures the restore point against the last marker written", () => {
    expect(describeLoss("2026-12-01T12:00:00.000Z", "2026-12-01T12:00:00.000Z")).toMatch(/^none/);
    expect(describeLoss("2026-12-01T12:00:00.000Z", "2026-12-01T10:45:30.000Z")).toBe("1 h 14 min 30 s of writes lost");
    expect(describeLoss("2026-12-01T12:00:00.000Z", null)).toBe("no complete marker recovered");
  });

  it("formats durations", () => {
    expect(formatDuration(0)).toBe("0 s");
    expect(formatDuration(120_000)).toBe("2 min");
    expect(formatDuration(3_600_000)).toBe("1 h");
  });
});

describe("migrationGap", () => {
  it("lists missing and newer versions", () => {
    expect(migrationGap(["1", "2", "3"], ["1", "3", "4"])).toEqual({ missing: ["2"], extra: ["4"] });
  });
});

describe("formatReport", () => {
  it("prints markers, totals and checks without member data", () => {
    const lines = formatReport(
      {
        batches: [{ writtenAt: "2026-12-01T10:00:00.000Z", counts: { ...MARKER_ROWS }, gaps: [] }],
        lastFound: "2026-12-01T10:00:00.000Z",
        lastComplete: "2026-12-01T10:00:00.000Z",
        totals: { authUsers: 3, profiles: 3, sessions: 3, logs: 3, follows: 2, socialProfiles: 2 },
        checks: [{ name: "RLS", ok: false, detail: "leak" }],
      },
      "the local stack",
    );
    expect(lines).toContain("  2026-12-01T10:00:00.000Z  complete");
    expect(lines).toContain("✗ RLS: leak");
    expect(lines.join("\n")).not.toMatch(/@/);
  });
});
