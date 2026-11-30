import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assertOnlyMarkers, verifyMarkers, writeMarker } from "@/lib/recovery/markers";
import type { SchemaShape } from "@/lib/release/schema";
import { createTestUser, deleteTestUsers, integrationReady, service } from "./helpers";

/**
 * The restore rehearsal's markers (docs/RECOVERY.md) against the local
 * stack: written, read back complete, and a missing row reported as a gap.
 */

const keys = {
  url: process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
  secretKey: process.env.SUPABASE_SECRET_KEY ?? "",
  publishableKey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
};

const manifest = JSON.parse(
  readFileSync(path.join(__dirname, "../../lib/release/schema-manifest.json"), "utf8"),
) as SchemaShape;

describe.skipIf(!integrationReady)("recovery markers (local Supabase)", () => {
  const created: string[] = [];

  afterAll(async () => {
    for (const id of created) await service().auth.admin.deleteUser(id);
    await deleteTestUsers();
  });

  it("writes a marker that verify reads back complete, with every check passing", async () => {
    const admin = service();
    const { writtenAt, userIds } = await writeMarker(admin, new Date());
    created.push(...userIds);

    const report = await verifyMarkers(admin, keys, manifest.migrations ?? []);
    const batch = report.batches.find((b) => b.writtenAt === writtenAt);
    expect(batch?.gaps).toEqual([]);
    expect(report.lastFound! >= writtenAt).toBe(true);
    expect(report.lastComplete! >= writtenAt).toBe(true);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining(["Auth identities linked to profiles", "RLS", "Migration history"]),
    );
  });

  it("reports a marker with a lost row as incomplete", async () => {
    const admin = service();
    const { writtenAt, userIds } = await writeMarker(admin, new Date(Date.now() + 1000));
    created.push(...userIds);
    const deleted = await admin.from("workout_logs").delete().eq("user_id", userIds[0]);
    expect(deleted.error).toBeNull();

    const report = await verifyMarkers(admin, keys, manifest.migrations ?? []);
    const batch = report.batches.find((b) => b.writtenAt === writtenAt);
    expect(batch?.gaps).toEqual(["logs: 2 of 3"]);
    expect(report.lastFound).toBe(writtenAt);
    expect(report.lastComplete! < writtenAt).toBe(true);
  });

  it("refuses a project with members who are not markers", async () => {
    await createTestUser("recovery-real-member");
    await expect(assertOnlyMarkers(service())).rejects.toThrow(/not recovery markers/);
  });
});
