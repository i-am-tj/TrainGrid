import { describe, expect, it } from "vitest";
import { isReadableLog } from "@/lib/workouts/model";
import { logFromRow, readEntries } from "./workouts";

const row = (entries: unknown) => ({
  id: "10000000-0000-4000-8000-000000000001",
  session_id: "10000000-0000-4000-8000-000000000002",
  status: "completed",
  started_at: "2026-11-09T08:00:00+00:00",
  finished_at: "2026-11-09T09:00:00+00:00",
  unit: "kg",
  entries: entries as never,
  notes: "",
  updated_at: "2026-11-09T09:00:00.123456+00:00",
});

describe("logFromRow (REC-04)", () => {
  it("reads a stored document", () => {
    const entries = {
      version: 1,
      items: [{ item_id: "10000000-0000-4000-8000-000000000003", name: "Squat", sets: [{ weight: 100, reps: 5, done: true }] }],
    };
    const log = logFromRow(row(entries));
    expect(log.entries).toEqual(entries);
    expect(isReadableLog(log)).toBe(true);
  });

  it("reads a document it can't parse as unreadable (null), never as a workout with no sets", () => {
    // Passes the database's envelope checks; the item id and weight do not pass the app's.
    const stored = { version: 1, items: [{ item_id: "legacy", name: "Squat", sets: [{ weight: 9999, reps: 5, done: true }] }] };
    expect(readEntries(stored)).toBeNull();
    const log = logFromRow(row(stored));
    expect(log).toMatchObject({ status: "completed", entries: null });
    expect(isReadableLog(log)).toBe(false);
  });

  it("still reads a genuinely empty workout as empty", () => {
    expect(logFromRow(row({ version: 1, items: [] })).entries).toEqual({ version: 1, items: [] });
  });
});
