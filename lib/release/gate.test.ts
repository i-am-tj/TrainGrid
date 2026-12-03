import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_CONTEXT, MAX_DESCRIPTION, gateDecision, isSchemaPath, untrustedCheckoutReason } from "./gate";
import { PRODUCTION_PROJECT_REF, isProductionSupabaseUrl } from "./production";
import type { SchemaShape } from "./schema";
import manifest from "./schema-manifest.json";

const expected = manifest as SchemaShape;
const workflows = path.join(__dirname, "../../.github/workflows");
const workflow = readFileSync(path.join(workflows, "release-gate.yml"), "utf8");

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
 * Runs the workflow's own shell step with a stand-in `gh` that serves the open
 * PRs, the PR state and file list, and records what would be posted.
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
    open = [`${"e".repeat(40)}\t41`, `${sha}\t42`],
    failing = "",
  }: {
    files: string[];
    states?: string[];
    /** The gate's statuses already on the commit, newest first, one per line. */
    existing?: string;
    /** Open PRs to main, as "head sha<TAB>number". */
    open?: string[];
    /** Fails every `gh` call whose arguments contain this. */
    failing?: string;
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), "release-gate-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "files.tsv"), files.length ? `${files.join("\n")}\n` : "");
    states.forEach((state, i) => writeFileSync(path.join(dir, `state${i + 1}`), `${state}\n`));
    writeFileSync(path.join(dir, "open.tsv"), open.map((line) => `${line}\n`).join(""));
    writeFileSync(path.join(dir, "existing"), existing ? `${existing}\n` : "");
    writeFileSync(
      path.join(dir, "gh"),
      [
        "#!/usr/bin/env bash",
        "set -eu",
        'd="$FAKE_GH_DIR"',
        'if [ -n "$FAKE_GH_FAILS" ]; then case "$*" in *"$FAKE_GH_FAILS"*) echo "HTTP 502" >&2; exit 1 ;; esac; fi',
        'case "$*" in',
        '  *"--method POST"*) printf "%s\\n" "$*" >> "$d/posts" ;;',
        '  *"/files"*) cat "$d/files.tsv" ;;',
        '  *"/statuses"*) cat "$d/existing" ;;',
        '  *"/pulls?state=open&base=main&per_page=100"*) cat "$d/open.tsv" ;;',
        '  *"/pulls/42"*) n=$(( $(cat "$d/calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$d/calls"; cat "$d/state$n" ;;',
        '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
        "esac",
      ].join("\n"),
    );
    chmodSync(path.join(dir, "gh"), 0o755);
    writeFileSync(path.join(dir, "step.sh"), runStep(workflow));
    const result = spawnSync("bash", [path.join(dir, "step.sh")], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_GH_DIR: dir,
        FAKE_GH_FAILS: failing,
        RUNNER_TEMP: dir,
        GH_TOKEN: "test",
        REPO: "owner/repo",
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
    if (!failing) expect(result.status, result.stderr).toBe(0);
    return { output: result.stdout, posts, status: result.status };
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

  it("never replaces a result already on the commit, except pending with success", () => {
    const plain = ["docs/a.md\t"];
    const schema = ["supabase/migrations/20261201000000_example.sql\t"];
    for (const [files, existing] of [
      [plain, "failure"],
      [plain, "error"],
      [plain, "success"],
      [schema, "failure"],
      [schema, "error"],
      [schema, "success"],
      [schema, "pending"],
    ] as const) {
      const { posts, output } = simulate({ files: [...files], existing });
      expect(posts, `${files[0]} over ${existing}`).toBe("");
      expect(output).toContain(`already ${existing}`);
    }
    expect(simulate({ files: plain, existing: "pending" }).posts).toContain("state=success");
  });

  it("goes by the newest result on the commit", () => {
    const files = ["docs/a.md\t"];
    expect(simulate({ files, existing: "failure\npending" }).posts).toBe("");
    expect(simulate({ files, existing: "pending\nfailure" }).posts).toContain("state=success");
  });

  it("marks only a commit that is the head of an open PR to main", () => {
    const { posts, output } = simulate({ files: ["docs/a.md\t"], open: [`${"e".repeat(40)}\t41`] });
    expect(posts).toBe("");
    expect(output).toContain("nothing to mark");
    expect(simulate({ files: ["docs/a.md\t"], open: [] }).posts).toBe("");
  });

  it("holds a commit that several open PRs share", () => {
    const { posts } = simulate({ files: ["docs/a.md\t"], open: [`${sha}\t42`, `${sha}\t43`] });
    expect(posts).toContain("state=pending");
    expect(posts).toContain("release:gate -- 42");
  });

  it("posts nothing, and fails, when GitHub cannot be read", () => {
    for (const file of ["docs/a.md\t", "supabase/migrations/20261201000000_example.sql\t"]) {
      for (const failing of ["/pulls?state=open", "/pulls/42 ", "/pulls/42/files", `/commits/${sha}/statuses`]) {
        const { posts, status } = simulate({ files: [file], failing });
        expect(posts, failing).toBe("");
        expect(status, failing).not.toBe(0);
      }
    }
  });

  it("is triggered by the CI workflow's PR runs, from main's copy of the file", () => {
    const trigger = /^on:\n((?:[ ].*\n)+)/m.exec(workflow)![1].replace(/^\s*#.*\n/gm, "");
    expect(trigger).toBe("  workflow_run:\n    workflows: [CI]\n    types: [requested, completed]\n");
    expect(workflow).toContain("if: github.event.workflow_run.event == 'pull_request'");
    // If CI is renamed, or no longer runs on PRs to main, this gate stops.
    const named = readdirSync(workflows).filter((file) =>
      /^name: CI$/m.test(readFileSync(path.join(workflows, file), "utf8")),
    );
    expect(named).toEqual(["ci.yml"]);
    expect(readFileSync(path.join(workflows, "ci.yml"), "utf8")).toMatch(/^ {2}pull_request:\n {4}branches: \[main\]$/m);
  });

  it("takes only the commit from the CI run, and has only the permissions it needs", () => {
    const expressions = [...workflow.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)].map((match) => match[1]);
    expect([...new Set(expressions)].sort()).toEqual([
      "github.event.workflow_run.head_sha",
      "github.repository",
      "github.token",
    ]);
    expect(runStep(workflow)).not.toContain("${{");
    expect(/^permissions:\n((?:[ ].*\n)+)/m.exec(workflow)![1]).toBe("  pull-requests: read\n  statuses: write\n");
    expect(workflow.match(/permissions:/g)).toHaveLength(1);
  });

  it("agrees with isSchemaPath and never checks out the PR", () => {
    const awk = /index\(path, "([^"]+)"\) == 1 \|\| path == "([^"]+)"/.exec(workflow)!;
    for (const file of ["supabase/migrations/x.sql", "lib/release/schema-manifest.json", "supabase/seed.sql"]) {
      expect(file.startsWith(awk[1]) || file === awk[2], file).toBe(isSchemaPath(file));
    }
    expect(workflow).toContain(`CONTEXT: ${GATE_CONTEXT}`);
    expect(workflow).not.toMatch(/\buses:|secrets\.|git (fetch|clone|checkout)|download-artifact|gh run download/);
  });
});
