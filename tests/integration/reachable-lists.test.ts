import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryInvitations } from "@/lib/admin/invitation-list";
import { INVITATION_PAGE } from "@/lib/admin/invitation-model";
import { decodeCursor } from "@/lib/data/cursor";
import { createAdhocSession } from "@/lib/data/sessions";
import { COMMENT_PAGE, createPost, getPost, listComments, saveSocialProfile } from "@/lib/data/social";
import { createTestUser, deleteTestUsers, integrationReady, service, type TestUser } from "./helpers";

/**
 * REC-06 (HLD_REVIEW F07): the admin invitation list and a post's comments
 * reach every row, however many there are, in a stable order: paging back
 * from the newest returns each row exactly once, rows created at the same
 * moment included.
 */

const prefix = `it-reach-${crypto.randomUUID().slice(0, 8)}`;

/** `count` timestamps, newest last, every third one shared with the one before it (ties). */
function timestamps(count: number): string[] {
  const start = Date.now() - count * 60_000;
  let minute = 0;
  return Array.from({ length: count }, (_, i) => {
    if (i % 3 !== 2) minute += 1;
    return new Date(start + minute * 60_000).toISOString();
  });
}

describe.skipIf(!integrationReady)("reachable lists (local Supabase)", () => {
  afterAll(async () => {
    if (!integrationReady) return;
    await service().from("invitations").delete().like("email", `${prefix}-%`);
    await deleteTestUsers();
  });

  describe("admin invitations", () => {
    const COUNT = INVITATION_PAGE * 2 + 51;
    const emails = Array.from({ length: COUNT }, (_, i) => `${prefix}-${String(i).padStart(4, "0")}@example.test`);

    beforeAll(async () => {
      const at = timestamps(COUNT);
      const { error } = await service()
        .from("invitations")
        .insert(emails.map((email, i) => ({ email, created_at: at[i]! })));
      if (error) throw new Error(error.message);
    });

    it("pages back from the newest to the oldest, each invitation once", async () => {
      const seen: string[] = [];
      let before = null;
      for (let pages = 0; pages < 10; pages += 1) {
        const page = await queryInvitations(service(), { query: prefix, before });
        expect(page.invitations.length).toBeLessThanOrEqual(INVITATION_PAGE);
        seen.push(...page.invitations.map((row) => row.email));
        if (!page.older) break;
        before = decodeCursor(page.older);
        expect(before).not.toBeNull();
      }
      expect(seen).toHaveLength(COUNT);
      expect(new Set(seen).size).toBe(COUNT);
      // Newest first; created at the same moment, the greater id first.
      const all = await service()
        .from("invitations")
        .select("email")
        .like("email", `${prefix}-%`)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });
      expect(seen).toEqual((all.data ?? []).map((row) => row.email));
    });

    it("finds the oldest by part of its address, wherever it is", async () => {
      const page = await queryInvitations(service(), { query: `${prefix}-0000@`, before: null });
      expect(page.invitations.map((row) => row.email)).toEqual([emails[0]]);
      expect(page.older).toBeNull();
    });

    it("takes the search literally: % and _ match only themselves", async () => {
      expect((await queryInvitations(service(), { query: `${prefix}-%`, before: null })).invitations).toEqual([]);
      expect((await queryInvitations(service(), { query: `${prefix}-000_@`, before: null })).invitations).toEqual([]);
    });
  });

  describe("comments", () => {
    let author: TestUser;
    let reader: TestUser;
    let postId: string;
    const COUNT = COMMENT_PAGE * 4 + 1;
    /** Every comment, newest first in the paging order: (created_at, id) descending. */
    let ordered: string[];

    beforeAll(async () => {
      author = await createTestUser("reach-author");
      reader = await createTestUser("reach-reader");
      for (const [user, username] of [[author, `ra_${prefix.slice(-8)}`], [reader, `rr_${prefix.slice(-8)}`]] as const) {
        await saveSocialProfile(user.db, user.id, { username, displayName: username, bio: "", visibility: "public", useIdentityAvatar: false });
      }
      const session = await createAdhocSession(author.db, author.id, { name: "Long run", category: "running", date: "2026-11-09", items: [] });
      postId = await createPost(author.db, author.id, { sessionId: session.id, caption: "Ask me anything", showsDuration: false, showsSets: false, showsVolume: false });
      const at = timestamps(COUNT);
      // The service role may date comments; members' are always now().
      const { error } = await service()
        .from("post_comments")
        .insert(at.map((created_at, i) => ({ post_id: postId, author_id: author.id, body: `c${i + 1}`, created_at })) as never);
      if (error) throw new Error(error.message);
      const all = await service().from("post_comments").select("body").eq("post_id", postId).order("created_at", { ascending: false }).order("id", { ascending: false });
      ordered = (all.data ?? []).map((row) => row.body);
      expect(ordered).toHaveLength(COUNT);
    });

    it("shows the newest comment first time, and counts them all", async () => {
      const page = await listComments(reader.db, postId);
      expect(page.comments).toHaveLength(COMMENT_PAGE);
      // The newest, newest first: the latest comment is at the top.
      expect(page.comments.map((c) => c.body)).toEqual(ordered.slice(0, COMMENT_PAGE));
      expect([`c${COUNT}`, `c${COUNT - 1}`]).toContain(page.comments[0]?.body);
      expect((await getPost(reader.db, postId))?.commentCount).toBe(COUNT);
    });

    it("pages back to the first comment, each comment once", async () => {
      const seen: string[] = [];
      let before: string | undefined;
      for (let pages = 0; pages < 10; pages += 1) {
        const page = await listComments(reader.db, postId, before);
        seen.push(...page.comments.map((c) => c.body));
        if (!page.older) break;
        before = page.older;
      }
      expect(seen).toEqual(ordered);
      expect(seen.at(-1)).toBe("c1");
      expect(new Set(seen).size).toBe(COUNT);
    });

    it("reads a cursor that is not one of ours as the latest page", async () => {
      const page = await listComments(reader.db, postId, "not-a-cursor");
      expect(page.comments.map((c) => c.body)).toEqual(ordered.slice(0, COMMENT_PAGE));
    });
  });
});
