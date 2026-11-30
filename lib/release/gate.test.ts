import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GATE_CONTEXT, MAX_DESCRIPTION, gateDecision, isSchemaPath } from "./gate";
import type { SchemaShape } from "./schema";
import manifest from "./schema-manifest.json";

const expected = manifest as SchemaShape;
const workflow = readFileSync(path.join(__dirname, "../../.github/workflows/release-gate.yml"), "utf8");

describe("gateDecision", () => {
  it("passes a production that has everything, or more", () => {
    expect(gateDecision(expected, expected)).toMatchObject({ state: "success", details: [] });
    const ahead = { ...expected, migrations: [...(expected.migrations ?? []), "20991231000000"] };
    expect(gateDecision(expected, ahead).state).toBe("success");
  });

  it("names the missing migration, including one that changes no table or function", () => {
    const missing = expected.migrations!.at(-1)!;
    const behind = { ...expected, migrations: expected.migrations!.slice(0, -1) };
    const decision = gateDecision(expected, behind);
    expect(decision.state).toBe("failure");
    expect(decision.description).toContain(missing);
    expect(decision.details).toEqual([`missing migration: ${missing}`]);
  });

  it("blocks when production cannot be read or cannot report its history", () => {
    expect(gateDecision(expected, new Error("The Data API answered 401.")).state).toBe("failure");
    const noHistory = { tables: expected.tables, functions: expected.functions };
    expect(gateDecision(expected, noHistory)).toMatchObject({ state: "failure" });
  });

  it("keeps every description within GitHub's limit", () => {
    const many = Array.from({ length: 40 }, (_, i) => `2099010100${String(i).padStart(4, "0")}`);
    const decision = gateDecision({ ...expected, migrations: [...expected.migrations!, ...many] }, expected);
    expect(decision.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION);
    expect(decision.details).toHaveLength(40);
  });
});

describe("the Release gate workflow", () => {
  const pattern = new RegExp(/grep -Eq '([^']+)'/.exec(workflow)![1]);
  const paths = [
    "supabase/migrations/20261201000000_example.sql",
    "lib/release/schema-manifest.json",
    "lib/release/schema-manifest.json.bak",
    "supabase/seed.sql",
    "supabase/tests/database/01_example.test.sql",
    "lib/release/schema.ts",
    "docs/supabase/migrations/notes.md",
  ];

  it("treats the same files as a schema change as the gate does", () => {
    for (const file of paths) expect(pattern.test(file), file).toBe(isSchemaPath(file));
    expect(paths.filter(isSchemaPath)).toEqual(paths.slice(0, 2));
  });

  it("posts the context the gate script posts, and never checks out the PR", () => {
    expect(workflow).toContain(`CONTEXT: ${GATE_CONTEXT}`);
    expect(workflow).toContain("pull_request_target");
    expect(workflow).not.toMatch(/actions\/checkout|secrets\./);
  });
});
