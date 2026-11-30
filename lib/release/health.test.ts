import { afterEach, beforeEach, expect, it, vi } from "vitest";
import manifest from "./schema-manifest.json";
import * as schema from "./schema";
import { GET } from "@/app/api/health/route";

const health = () => GET(new Request("http://localhost/api/health"));
const readiness = () => GET(new Request("http://localhost/api/health?ready"));

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "local-test");
  vi.stubEnv("SUPABASE_SECRET_KEY", "local-test");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("shares a cold schema read, retries a failure and refreshes after expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Past any result an earlier test cached in this module.
  vi.setSystemTime(Date.now() + 60 * 60_000);
  const auth = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", auth);
  const read = vi.spyOn(schema, "fetchSchemaShape").mockRejectedValue(new Error("temporary outage"));

  const concurrent = await Promise.all([health(), health(), health(), health()]);
  for (const response of concurrent) {
    expect(await response.json()).toEqual({ supabase: "ok", schema: "unknown" });
  }
  expect(read).toHaveBeenCalledTimes(1);

  read.mockResolvedValue(manifest);
  const recovered = await health();
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toEqual({ supabase: "ok", schema: "ok" });
  await health();
  expect(read).toHaveBeenCalledTimes(2);

  vi.setSystemTime(Date.now() + 5 * 60_000);
  await Promise.all([health(), health()]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(auth).toHaveBeenCalledTimes(8);
});

it("fails readiness, but not liveness, when the schema could not be confirmed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
  const read = vi.spyOn(schema, "fetchSchemaShape").mockRejectedValue(new Error("history answered 500"));

  const live = await health();
  expect(live.status).toBe(200);
  expect(await live.json()).toEqual({ supabase: "ok", schema: "unknown" });
  const notReady = await readiness();
  expect(notReady.status).toBe(503);
  expect(await notReady.json()).toEqual({ supabase: "ok", schema: "unknown" });

  read.mockResolvedValue(manifest);
  expect((await readiness()).status).toBe(200);
});

it("fails readiness without a secret key, since the schema cannot be checked", async () => {
  vi.stubEnv("SUPABASE_SECRET_KEY", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
  expect((await health()).status).toBe(200);
  expect((await readiness()).status).toBe(503);
});

it("fails both when the schema is behind", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
  const { migrations, ...rest } = manifest as schema.SchemaShape;
  vi.spyOn(schema, "fetchSchemaShape").mockResolvedValue({ ...rest, migrations: migrations!.slice(0, -1) });
  expect((await health()).status).toBe(503);
  // Cached for five minutes, and still behind for readiness.
  expect((await readiness()).status).toBe(503);
});
