/**
 * Compares two journey measurements (e2e/journeys.measure.ts, REC-10):
 *
 *   npx tsx scripts/compare-journeys.ts baseline.json candidate.json
 *
 * Prints, per journey, the median requests the app server made to Supabase,
 * their response bytes, time to first byte and total time, the change, the
 * requests by endpoint, and whether the page's accessibility tree is
 * identical. A change is worth keeping only where the output is identical
 * and the gain shows in every run, not just the median.
 */

import { readFileSync } from "node:fs";

type GatewayRequest = { method: string; endpoint: string; status: number; bytes: number };
type Run = { requests: GatewayRequest[]; ttfbMs: number; totalMs: number; navigationMs?: number };
type Journey = { name: string; runs: Run[]; output: string };
type Measurement = { label: string; runs: number; journeys: Journey[] };

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

function summary(journey: Journey) {
  const counts = journey.runs.map((run) => run.requests.length);
  const bytes = journey.runs.map((run) => run.requests.reduce((sum, request) => sum + request.bytes, 0));
  const endpoints = new Map<string, number[]>();
  journey.runs.forEach((run, index) => {
    for (const request of run.requests) {
      const key = `${request.method} ${request.endpoint}`;
      const list = endpoints.get(key) ?? Array<number>(journey.runs.length).fill(0);
      list[index]! += 1;
      endpoints.set(key, list);
    }
  });
  return {
    requests: median(counts),
    requestRange: [Math.min(...counts), Math.max(...counts)] as const,
    bytes: median(bytes),
    bytesRange: [Math.min(...bytes), Math.max(...bytes)] as const,
    ttfb: median(journey.runs.map((run) => run.ttfbMs)),
    total: median(journey.runs.map((run) => run.totalMs)),
    navigation: median(journey.runs.map((run) => run.navigationMs ?? run.totalMs)),
    navigationRange: [
      Math.min(...journey.runs.map((run) => run.navigationMs ?? run.totalMs)),
      Math.max(...journey.runs.map((run) => run.navigationMs ?? run.totalMs)),
    ] as const,
    endpoints: new Map([...endpoints].map(([key, list]) => [key, median(list)])),
  };
}

function change(before: number, after: number) {
  if (before === 0) return after === 0 ? "±0" : `+${after}`;
  const pct = ((after - before) / before) * 100;
  return `${after - before >= 0 ? "+" : ""}${Math.round(after - before)} (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)`;
}

/**
 * Each measurement seeds its own member, so ids, usernames, relative times and
 * the workout clock differ between files: those are masked before comparing.
 */
export function normalizeOutput(output: string): string {
  return output
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b([a-z]\d*_)[0-9a-f]{6,8}\b/g, "$1<id>")
    .replace(/\b\d+ (min|h|d) ago\b/g, "<ago>")
    .replace(/([?&]before=)[A-Za-z0-9_-]+/g, "$1<cursor>")
    .replace(/(Time elapsed"?\]?:?\s*)\d+:\d{2}/g, "$1<clock>")
    // The workout screen's elapsed time, beside its save state.
    .replace(/\b\d+:\d{2}(:\d{2})? (Saved|Saving…|Not saved|Saved on this phone)/g, "<clock> $2");
}

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error("Usage: tsx scripts/compare-journeys.ts <baseline.json> <candidate.json>");
  process.exit(2);
}
const before = JSON.parse(readFileSync(beforePath, "utf8")) as Measurement;
const after = JSON.parse(readFileSync(afterPath, "utf8")) as Measurement;

console.log(`| Journey | Requests (${before.label} → ${after.label}) | Response bytes | TTFB ms | Total ms | Navigation ms [range] | Output |`);
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const journey of before.journeys) {
  const other = after.journeys.find((candidate) => candidate.name === journey.name);
  if (!other) continue;
  const a = summary(journey);
  const b = summary(other);
  console.log(
    `| ${journey.name} | ${a.requests} → ${b.requests} ${change(a.requests, b.requests)} [${b.requestRange.join("–")}] | ${a.bytes} → ${b.bytes} ${change(a.bytes, b.bytes)} | ${a.ttfb.toFixed(0)} → ${b.ttfb.toFixed(0)} | ${a.total.toFixed(0)} → ${b.total.toFixed(0)} | ${a.navigation.toFixed(0)} [${a.navigationRange.map((v) => v.toFixed(0)).join("–")}] → ${b.navigation.toFixed(0)} [${b.navigationRange.map((v) => v.toFixed(0)).join("–")}] | ${normalizeOutput(journey.output) === normalizeOutput(other.output) ? "identical" : "**differs**"} |`,
  );
}

console.log("\nRequests by endpoint (median per run):\n");
for (const journey of before.journeys) {
  const other = after.journeys.find((candidate) => candidate.name === journey.name);
  if (!other) continue;
  const a = summary(journey).endpoints;
  const b = summary(other).endpoints;
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  const rows = keys.filter((key) => (a.get(key) ?? 0) !== (b.get(key) ?? 0));
  console.log(`${journey.name}: ${rows.length === 0 ? "no change" : rows.map((key) => `${key} ${a.get(key) ?? 0} → ${b.get(key) ?? 0}`).join("; ")}`);
}
