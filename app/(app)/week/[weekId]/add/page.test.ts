import { beforeEach, describe, expect, it, vi } from "vitest";

// Next's redirect() and notFound() throw to stop rendering; so do these.
vi.mock("next/navigation", () => ({
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect:${to}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
}));
vi.mock("@/lib/data/server", () => ({
  memberData: vi.fn(async () => ({ db: {}, userId: "member-1" })),
}));
vi.mock("@/lib/data/routines", () => ({
  listRoutines: vi.fn(async () => [{ id: "routine-1" }]),
  findGlobalRoutineIdBySlug: vi.fn(async () => "routine-1"),
}));
vi.mock("@/lib/today", () => ({
  getRequestToday: vi.fn(async () => ({ date: "2026-11-23", weekId: "2026-W48", day: 1 })),
}));
vi.mock("@/components/session/AddSessionForm", () => ({ AddSessionForm: () => null }));

const { listRoutines, findGlobalRoutineIdBySlug } = await import("@/lib/data/routines");
const { memberData } = await import("@/lib/data/server");
const { default: AddSessionPage, generateMetadata } = await import("./page");

const routineQuery = { routine: "routine-1", template: "easy-run" };

function render(weekId: string, query: Record<string, string> = routineQuery) {
  return AddSessionPage({ params: Promise.resolve({ weekId }), searchParams: Promise.resolve(query) });
}
function title(weekId: string, query: Record<string, string> = routineQuery) {
  return generateMetadata({ params: Promise.resolve({ weekId }), searchParams: Promise.resolve(query) });
}
function routineLookups() {
  return vi.mocked(listRoutines).mock.calls.length + vi.mocked(findGlobalRoutineIdBySlug).mock.calls.length;
}

beforeEach(() => vi.clearAllMocks());

describe("Add session page", () => {
  it("redirects /week/current before looking up routines", async () => {
    await expect(render("current")).rejects.toThrow("redirect:/week/2026-W48/add?routine=routine-1&template=easy-run");
    expect(memberData).toHaveBeenCalled();
    expect(routineLookups()).toBe(0);
  });

  it("404s an impossible week before looking up routines", async () => {
    await expect(render("2026-W54")).rejects.toThrow("notFound");
    await expect(render("not-a-week")).rejects.toThrow("notFound");
    expect(routineLookups()).toBe(0);
  });

  it("looks up routines for a real week", async () => {
    await render("2026-W47");
    expect(listRoutines).toHaveBeenCalledWith({}, "member-1");
  });
});

describe("Add session metadata", () => {
  it("doesn't sign in or look up routines for /week/current or an impossible week", async () => {
    for (const weekId of ["current", "2026-W54", "not-a-week"]) {
      expect((await title(weekId)).title).toBe("Add session · TrainGrid");
    }
    expect(memberData).not.toHaveBeenCalled();
    expect(routineLookups()).toBe(0);
  });

  it("names a real week's schedulable routine", async () => {
    expect((await title("2026-W47")).title).toBe("Schedule routine · TrainGrid");
    expect((await title("2026-W47", { routine: "someone-elses" })).title).toBe("Add session · TrainGrid");
    expect((await title("2026-W47", {})).title).toBe("Add session · TrainGrid");
  });
});
