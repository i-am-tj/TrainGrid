import { expect, test } from "@playwright/test";
import { seedLongHistory, signInAsNewLocalMember, supabaseState } from "./local-supabase";

/**
 * REC-11 (HLD_REVIEW R03, H08): the hosting platform refuses a function's
 * response over 4.5 MB unless it is streamed (Vercel: 500
 * FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE). Two years of a five-day training week
 * makes a download bigger than that (6.8 MB). The app already sends it
 * chunked, with no declared size; this keeps it so, complete, and in the
 * same pretty-printed format. Whether the platform counts that as streamed
 * is checked on a deployment: docs/architecture/EXPORT_CAPACITY.md.
 */

const PLATFORM_LIMIT = 4.5 * 1024 * 1024;

test.beforeEach(async ({ baseURL }) => {
  test.skip((await supabaseState(baseURL!)) !== "ok", "needs the local Supabase stack");
});

test("a download past the platform's response limit streams, complete and unchanged", async ({ page, context, baseURL }) => {
  test.setTimeout(180_000);
  const { userId } = await signInAsNewLocalMember(context, baseURL!);
  const workouts = await seedLongHistory(userId, 104, "2026-11-30");

  // As the function itself answers: `next start` gzips on its own (and so chunks), the platform does not.
  const started = Date.now();
  const response = await page.request.get("/api/export", { headers: { "Accept-Encoding": "identity" }, timeout: 120_000 });
  expect(response.status()).toBe(200);
  const headers = response.headers();
  expect(headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(headers["content-disposition"]).toBe(`attachment; filename="traingrid-export.json"`);
  expect(headers["cache-control"]).toBe("no-store");

  const body = await response.body();
  test.info().annotations.push({
    type: "download",
    description: `${workouts} workouts, ${body.byteLength} bytes in ${Date.now() - started} ms; transfer-encoding ${headers["transfer-encoding"]}, content-length ${headers["content-length"] ?? "none"}`,
  });
  // The fixture really is past the limit…
  expect(body.byteLength).toBeGreaterThan(PLATFORM_LIMIT);
  // …so it must not go out as one sized body.
  expect(headers["content-length"]).toBeUndefined();
  expect(headers["transfer-encoding"]).toBe("chunked");

  // Complete, and byte for byte the format it always had.
  const text = body.toString("utf8");
  const data = JSON.parse(text);
  expect(text).toBe(`${JSON.stringify(data, null, 2)}\n`);
  expect(data).toMatchObject({ format: "traingrid-export", version: 7, complete: true });
  expect(data.sessions).toHaveLength(workouts);
  expect(data.workoutLogs).toHaveLength(workouts);
  expect(new Set(data.workoutLogs.map((log: { sessionId: string }) => log.sessionId)).size).toBe(workouts);
});
