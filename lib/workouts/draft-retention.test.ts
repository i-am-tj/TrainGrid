import { describe, expect, it } from "vitest";
import { listDrafts, removeDrafts, signOutPlan } from "./draft-retention";

function memoryStorage(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries));
  return {
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    removeItem: (key: string) => void map.delete(key),
    keys: () => [...map.keys()],
  };
}

const ME = "user-me";
const draft = (fields: Record<string, unknown>) => JSON.stringify({ unit: "kg", entries: { version: 1, items: [] }, notes: "", savedAt: 1, ...fields });

describe("draft retention at sign-out (REC-09, HLD_REVIEW F10)", () => {
  const storage = () =>
    memoryStorage({
      "traingrid:workout:s1:a": draft({ owner: ME, pending: false, write: null }),
      "traingrid:workout:s2:a": draft({ owner: ME, pending: true, write: null }),
      "traingrid:workout:s3:a": draft({ owner: ME, pending: false, write: { id: "w" } }),
      "traingrid:workout:s4:a": draft({ owner: "someone-else", pending: true }),
      "traingrid:workout:s5:a": draft({ owner: "someone-else", pending: false }),
      "traingrid:workout:s6": draft({ pending: true }),
      "traingrid:workout:s7": draft({ pending: false }),
      "traingrid:workout:s8:a": "{not json",
      theme: "dark",
      "traingrid:weight-unit": "kg",
    });

  it("removes every synced draft and leaves this member to choose about their own unsynced ones", () => {
    const plan = signOutPlan(listDrafts(storage()), ME);
    expect(plan.synced.sort()).toEqual(["traingrid:workout:s1:a", "traingrid:workout:s5:a", "traingrid:workout:s7"]);
    expect(plan.mine.sort()).toEqual(["traingrid:workout:s2:a", "traingrid:workout:s3:a"]);
  });

  it("never offers to discard another member's, an ownerless or an unreadable unsynced draft", () => {
    const plan = signOutPlan(listDrafts(storage()), ME);
    for (const key of ["traingrid:workout:s4:a", "traingrid:workout:s6", "traingrid:workout:s8:a"]) {
      expect(plan.synced).not.toContain(key);
      expect(plan.mine).not.toContain(key);
    }
  });

  it("touches only workout drafts", () => {
    const store = storage();
    removeDrafts(store, signOutPlan(listDrafts(store), ME).synced);
    expect(store.keys()).toContain("theme");
    expect(store.keys()).toContain("traingrid:weight-unit");
    expect(store.keys()).toContain("traingrid:workout:s2:a");
    expect(store.keys()).not.toContain("traingrid:workout:s1:a");
  });

  it("reads blocked storage as empty, so signing out still works", () => {
    const blocked = {
      get length(): number {
        throw new Error("SecurityError");
      },
      key: () => {
        throw new Error("SecurityError");
      },
      getItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(listDrafts(blocked)).toEqual([]);
    expect(listDrafts(null)).toEqual([]);
    expect(() => removeDrafts(blocked, ["traingrid:workout:x"])).not.toThrow();
  });
});
