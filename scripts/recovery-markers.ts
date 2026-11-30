/**
 * Recovery markers for the restore rehearsal (docs/RECOVERY.md, REC-01).
 *
 *   npm run recovery:markers -- write          the local stack (.env.local)
 *   npm run recovery:markers -- verify
 *
 *   SUPABASE_SECRET_KEY=<secret> NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<publishable> \
 *     npm run recovery:markers -- write --rehearsal-project <ref>
 *                                              a rehearsal project, never production
 *
 * `write` adds one timestamped marker: three synthetic members (active with a
 * public profile, active with a private profile, revoked), two follows, and
 * a session with a finished workout log each. `verify` lists every marker
 * found, the last complete one, row totals, and checks identity links, RLS
 * and the migration history. It exits 1 when a check fails.
 *
 * Refuses anything but the local stack or the project named with
 * --rehearsal-project, refuses the project this checkout is linked to, and
 * refuses a project with any member who is not a marker. With
 * --rehearsal-project it never reads .env.local: the keys come from the
 * environment and are the rehearsal project's own.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  adminClient,
  assertOnlyMarkers,
  formatReport,
  parseArgs,
  resolveTarget,
  shouldReadEnvFile,
  verifyMarkers,
  writeMarker,
} from "../lib/recovery/markers";
import type { SchemaShape } from "../lib/release/schema";

const root = path.resolve(__dirname, "..");

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if ("error" in args) fail(args.error);

  if (shouldReadEnvFile(args, process.env.NEXT_PUBLIC_SUPABASE_URL) && existsSync(path.join(root, ".env.local"))) {
    process.loadEnvFile(path.join(root, ".env.local"));
  }

  const linkedRefFile = path.join(root, "supabase/.temp/project-ref");
  const linkedRef = existsSync(linkedRefFile) ? readFileSync(linkedRefFile, "utf8").trim() || null : null;
  const target = resolveTarget(args, { envUrl: process.env.NEXT_PUBLIC_SUPABASE_URL, linkedRef });
  if ("error" in target) fail(target.error);

  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!secretKey || !publishableKey) {
    fail(`Set SUPABASE_SECRET_KEY and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY for ${target.label}.`);
  }
  const keys = { url: target.url, secretKey, publishableKey };
  const admin = adminClient(keys);

  try {
    if (target.kind === "rehearsal") await assertOnlyMarkers(admin);

    if (args.mode === "write") {
      const { writtenAt } = await writeMarker(admin, new Date());
      console.log(`✓ Wrote recovery marker ${writtenAt} to ${target.label}.`);
      return;
    }

    const manifest = JSON.parse(
      readFileSync(path.join(root, "lib/release/schema-manifest.json"), "utf8"),
    ) as SchemaShape;
    const report = await verifyMarkers(admin, keys, manifest.migrations ?? []);
    console.log(formatReport(report, target.label).join("\n"));
    console.log("Check the invite-request retention job in the SQL editor (docs/RECOVERY.md).");
    if (report.checks.some((check) => !check.ok)) process.exit(1);
  } catch (error) {
    fail(`${target.label}: ${(error as Error).message}`);
  }
}

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

void main();
