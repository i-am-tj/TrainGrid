/**
 * Production schema gate for one pull request (docs/RELEASING.md).
 *
 *   NEXT_PUBLIC_SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SECRET_KEY=<secret> \
 *     npm run release:gate -- <PR number>
 *   ... npm run release:gate -- <PR number> --no-status   check only, post nothing
 *
 * Run by the owner, after `npx supabase db push --remote` and before merging,
 * from a separate checkout of `main`, never from the PR's branch: this code
 * receives the production secret key (docs/RELEASING.md, step 4). It refuses
 * to run unless HEAD is `origin/main` with no tracked file changed, and unless
 * the URL is the pinned production project (lib/release/production.ts).
 *
 * It reads the schema manifest of the PR's current head commit as data,
 * through Git, so none of the PR's code runs. It reads production's schema and
 * migration history, and posts the `release/production-schema` commit status
 * on that exact commit with `gh`. Exits 1, and posts a failure, when
 * production lacks anything the commit needs or could not be read.
 *
 * The secret key is taken from the environment only, never from .env.local,
 * and is sent nowhere but the production project.
 */
import { execFileSync } from "node:child_process";
import { GATE_CONTEXT, gateDecision, untrustedCheckoutReason } from "../lib/release/gate";
import { PRODUCTION_SUPABASE_URL, isProductionSupabaseUrl } from "../lib/release/production";
import { fetchSchemaShape, type SchemaShape } from "../lib/release/schema";

const MANIFEST = "lib/release/schema-manifest.json";

const args = process.argv.slice(2);
const pr = args.find((arg) => !arg.startsWith("--"));
const postStatus = !args.includes("--no-status");

async function main() {
  if (!pr || !/^\d+$/.test(pr)) fail("Usage: npm run release:gate -- <PR number> [--no-status]");

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!url || !secretKey) {
    fail("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY for the production project in this command.");
  }
  if (!isProductionSupabaseUrl(url)) {
    fail(`The gate checks production only: NEXT_PUBLIC_SUPABASE_URL must be ${PRODUCTION_SUPABASE_URL}.`);
  }
  assertTrustedCheckout();

  const view = JSON.parse(run("gh", ["pr", "view", pr, "--json", "headRefOid,state,baseRefName"])) as {
    headRefOid: string;
    state: string;
    baseRefName: string;
  };
  if (view.state !== "OPEN") fail(`PR ${pr} is ${view.state.toLowerCase()}, not open.`);
  if (view.baseRefName !== "main") fail(`PR ${pr} targets ${view.baseRefName}, not main.`);

  // The PR's head as Git objects only: nothing from it is executed.
  run("git", ["fetch", "--quiet", "origin", `refs/pull/${pr}/head`]);
  const sha = run("git", ["rev-parse", "FETCH_HEAD"]).trim();
  if (sha !== view.headRefOid) fail(`PR ${pr} changed while it was being fetched. Run the gate again.`);

  let expected: SchemaShape;
  try {
    expected = JSON.parse(run("git", ["show", `${sha}:${MANIFEST}`])) as SchemaShape;
  } catch {
    fail(`Could not read ${MANIFEST} at ${sha.slice(0, 7)}.`);
  }

  const host = new URL(url).host;
  const actual = await fetchSchemaShape(url, secretKey, { timeoutMs: 15_000 }).catch((error: unknown) =>
    error instanceof Error ? error : new Error(String(error)),
  );
  const decision = gateDecision(expected, actual);

  console.log(`PR ${pr} at ${sha.slice(0, 7)} against ${host}:`);
  for (const line of decision.details) console.log(`  ${line}`);
  console.log(`${decision.state === "success" ? "✓" : "✗"} ${decision.description}`);

  if (postStatus) {
    run("gh", [
      "api",
      "--method",
      "POST",
      `repos/{owner}/{repo}/statuses/${sha}`,
      "--silent",
      "-f",
      `state=${decision.state}`,
      "-f",
      `context=${GATE_CONTEXT}`,
      "-f",
      `description=${decision.description}`,
    ]);
    console.log(`Posted ${GATE_CONTEXT}: ${decision.state} on ${sha.slice(0, 7)}.`);
  } else {
    console.log("Nothing posted (--no-status).");
  }
  if (decision.state !== "success") process.exit(1);
}

/** Before the key is sent anywhere: this must be a clean checkout of origin/main. */
function assertTrustedCheckout() {
  run("git", ["fetch", "--quiet", "origin", "main"]);
  const reason = untrustedCheckoutReason({
    head: run("git", ["rev-parse", "HEAD"]).trim(),
    main: run("git", ["rev-parse", "FETCH_HEAD"]).trim(),
    changedFiles: run("git", ["status", "--porcelain", "--untracked-files=no"])
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3)),
  });
  if (reason) {
    fail(
      `${reason}\nRun the gate from the release worktree at origin/main, never the PR's branch ` +
        "(docs/RELEASING.md, step 4).",
    );
  }
}

function run(command: string, commandArgs: string[]): string {
  try {
    return execFileSync(command, commandArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    fail(`${command} ${commandArgs[0]} failed${stderr ? `: ${stderr}` : "."}`);
  }
}

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

void main();
