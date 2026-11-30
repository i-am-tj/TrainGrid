import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_CONTEXT, MAX_DESCRIPTION, gateDecision, isSchemaPath, untrustedCheckoutReason } from "./gate";
import { PRODUCTION_PROJECT_REF, isProductionSupabaseUrl } from "./production";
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

describe("where the gate may run and what it may check", () => {
  const main = "a".repeat(40);

  it("runs only from a clean checkout of origin/main", () => {
    expect(untrustedCheckoutReason({ head: main, main, changedFiles: [] })).toBeNull();
    expect(untrustedCheckoutReason({ head: "b".repeat(40), main, changedFiles: [] })).toContain("not origin/main");
    expect(untrustedCheckoutReason({ head: main, main, changedFiles: ["scripts/release-gate.ts"] })).toContain(
      "scripts/release-gate.ts",
    );
  });

  it("accepts only the pinned production project", () => {
    expect(isProductionSupabaseUrl(`https://${PRODUCTION_PROJECT_REF}.supabase.co`)).toBe(true);
    expect(isProductionSupabaseUrl(`https://${PRODUCTION_PROJECT_REF}.supabase.co/`)).toBe(true);
    for (const other of [
      "https://abcdefghijklmnopqrst.supabase.co",
      `http://${PRODUCTION_PROJECT_REF}.supabase.co`,
      `https://${PRODUCTION_PROJECT_REF}.supabase.co.example.com`,
      `https://${PRODUCTION_PROJECT_REF}.supabase.co/rest/v1`,
      `https://user@${PRODUCTION_PROJECT_REF}.supabase.co`,
      "http://127.0.0.1:54321",
      "not a url",
    ]) {
      expect(isProductionSupabaseUrl(other), other).toBe(false);
    }
  });
});

/**
 * Runs the workflow's own shell step with a stand-in `gh` that serves the PR
 * state and file list and records what would be posted.
 */
describe("the Release gate workflow", () => {
  const sha = "c".repeat(40);
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function runStep(block: string): string {
    const lines = block.split("\n");
    const start = lines.findIndex((line) => /^\s+run: \|\s*$/.test(line));
    const indent = lines[start].search(/\S/);
    const body: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (line.trim() && line.search(/\S/) <= indent) break;
      body.push(line);
    }
    const strip = Math.min(...body.filter((line) => line.trim()).map((line) => line.search(/\S/)));
    return body.map((line) => line.slice(strip)).join("\n");
  }

  function simulate({
    files,
    states = [`${sha}\t${files.length}`, `${sha}\t${files.length}`],
    existing = "",
  }: {
    files: string[];
    states?: string[];
    existing?: string;
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), "release-gate-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "files.tsv"), files.length ? `${files.join("\n")}\n` : "");
    states.forEach((state, i) => writeFileSync(path.join(dir, `state${i + 1}`), `${state}\n`));
    writeFileSync(path.join(dir, "existing"), existing ? `${existing}\n` : "\n");
    writeFileSync(
      path.join(dir, "gh"),
      [
        "#!/usr/bin/env bash",
        "set -eu",
        'd="$FAKE_GH_DIR"',
        'case "$*" in',
        '  *"--method POST"*) printf "%s\\n" "$*" >> "$d/posts" ;;',
        '  *"/files"*) cat "$d/files.tsv" ;;',
        '  *"/statuses"*) cat "$d/existing" ;;',
        '  *"/pulls/"*) n=$(( $(cat "$d/calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$d/calls"; cat "$d/state$n" ;;',
        '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
        "esac",
      ].join("\n"),
    );
    chmodSync(path.join(dir, "gh"), 0o755);
    writeFileSync(path.join(dir, "step.sh"), runStep(workflow));
    const output = execFileSync("bash", [path.join(dir, "step.sh")], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_GH_DIR: dir,
        RUNNER_TEMP: dir,
        GH_TOKEN: "test",
        REPO: "owner/repo",
        PR: "42",
        SHA: sha,
        CONTEXT: GATE_CONTEXT,
      },
    });
    let posts = "";
    try {
      posts = readFileSync(path.join(dir, "posts"), "utf8");
    } catch {
      // Nothing posted.
    }
    return { output, posts };
  }

  it("passes a PR that touches no schema file", () => {
    const { posts } = simulate({ files: ["docs/README.md\t", "lib/release/schema.ts\t", "supabase/seed.sql\t"] });
    expect(posts).toContain("state=success");
    expect(posts).toContain(`statuses/${sha}`);
    expect(posts).toContain(`context=${GATE_CONTEXT}`);
  });

  it("holds a migration, a manifest change, or a rename out of either", () => {
    for (const file of [
      "supabase/migrations/20261201000000_example.sql\t",
      "lib/release/schema-manifest.json\t",
      "docs/old-manifest.json\tlib/release/schema-manifest.json",
    ]) {
      expect(simulate({ files: ["README.md\t", file] }).posts, file).toContain("state=pending");
    }
  });

  it("holds a long list whose first file is a migration", () => {
    const files = ["supabase/migrations/20261201000000_example.sql\t"];
    for (let i = 0; i < 2999; i++) files.push(`docs/generated/page-${i}-${"x".repeat(200)}.md\t`);
    expect(simulate({ files }).posts).toContain("state=pending");
  });

  it("holds an incomplete file list instead of passing it", () => {
    const listed = ["docs/a.md\t", "docs/b.md\t"];
    const { posts } = simulate({ files: listed, states: [`${sha}\t3001`, `${sha}\t3001`] });
    expect(posts).toContain("state=pending");
    expect(posts).toContain("2 of 3001");
  });

  it("marks nothing when the PR has moved on from the commit", () => {
    const other = "d".repeat(40);
    expect(simulate({ files: ["docs/a.md\t"], states: [`${other}\t1`] }).posts).toBe("");
    expect(simulate({ files: ["docs/a.md\t"], states: [`${sha}\t1`, `${other}\t1`] }).posts).toBe("");
  });

  it("keeps a result the owner already posted on the commit", () => {
    const { posts, output } = simulate({
      files: ["supabase/migrations/20261201000000_example.sql\t"],
      existing: "success",
    });
    expect(posts).toBe("");
    expect(output).toContain("already success");
  });

  it("agrees with isSchemaPath and never checks out the PR", () => {
    const awk = /index\(path, "([^"]+)"\) == 1 \|\| path == "([^"]+)"/.exec(workflow)!;
    for (const file of ["supabase/migrations/x.sql", "lib/release/schema-manifest.json", "supabase/seed.sql"]) {
      expect(file.startsWith(awk[1]) || file === awk[2], file).toBe(isSchemaPath(file));
    }
    expect(workflow).toContain(`CONTEXT: ${GATE_CONTEXT}`);
    expect(workflow).toContain("pull_request_target");
    expect(workflow).not.toMatch(/actions\/checkout|secrets\./);
  });
});
