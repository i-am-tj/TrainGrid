/**
 * What TrainGrid keeps on this browser, and what signing out does with it
 * (REC-09, HLD_REVIEW F10).
 *
 * The workout screen keeps a draft of each open workout in localStorage
 * (`traingrid:workout:<session>[:<screen>]`: sets, notes, the version it
 * builds on, the rest timer) so a lost signal never loses a set
 * (components/workout/hooks.ts). Server-side sign-out cannot reach it, so
 * signing out sorts the drafts here:
 *
 *   synced     TrainGrid already has everything in it: removed, whoever's it is
 *   unsynced   changes TrainGrid doesn't have yet. The member signing out
 *              chooses to keep theirs on this browser (they are sent the next
 *              time that workout is opened) or to discard them. Another
 *              member's, or one from before drafts named their owner, is
 *              never touched: it may be someone's only copy.
 *
 * Pure apart from the Storage passed in; storage that is blocked or throws
 * reads as empty, so signing out always works.
 */

export const DRAFT_PREFIX = "traingrid:workout:";

/** What a kept draft says about itself (the rest of WorkoutDraft does not matter here). */
type DraftHead = { pending?: boolean; write?: unknown; owner?: string };

export type DraftEntry = { key: string; owner: string | null; unsynced: boolean };

type StorageLike = Pick<Storage, "length" | "key" | "getItem" | "removeItem">;

/** Every workout draft kept on this browser. */
export function listDrafts(storage: StorageLike | null | undefined): DraftEntry[] {
  if (!storage) return [];
  try {
    const entries: DraftEntry[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(DRAFT_PREFIX)) continue;
      let draft: DraftHead | null = null;
      try {
        draft = JSON.parse(storage.getItem(key) ?? "null") as DraftHead | null;
      } catch {
        draft = null;
      }
      // Unreadable: it can't be told apart from unsynced work, so it is treated as such.
      const unsynced = !draft || typeof draft !== "object" || draft.pending === true || (draft.write !== null && draft.write !== undefined);
      const owner = draft && typeof draft === "object" && typeof draft.owner === "string" ? draft.owner : null;
      entries.push({ key, owner, unsynced });
    }
    return entries;
  } catch {
    return [];
  }
}

export type SignOutPlan = {
  /** Drafts TrainGrid already has: removed on sign-out. */
  synced: string[];
  /** The signing-out member's unsynced drafts: theirs to keep or discard. */
  mine: string[];
};

export function signOutPlan(drafts: readonly DraftEntry[], userId: string): SignOutPlan {
  return {
    synced: drafts.filter((draft) => !draft.unsynced).map((draft) => draft.key),
    mine: drafts.filter((draft) => draft.unsynced && draft.owner === userId).map((draft) => draft.key),
  };
}

/** Removes drafts; a key that can't be removed (blocked storage) is skipped. */
export function removeDrafts(storage: StorageLike | null | undefined, keys: readonly string[]): void {
  if (!storage) return;
  for (const key of keys) {
    try {
      storage.removeItem(key);
    } catch {
      // Nothing more can be done from here.
    }
  }
}

/** This browser's localStorage, or null where it is blocked. */
export function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
