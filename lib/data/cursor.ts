import { z } from "zod";

/**
 * Keyset paging for lists ordered newest first by (created_at, id): a cursor
 * names the last row shown, and the next page is what comes strictly before
 * it in that order. `id` breaks ties between rows created at the same
 * moment, so no row repeats or goes missing between pages (REC-06, H05).
 * The feed, a post's comments and the admin invitation list all use it.
 *
 * Opaque to the URL (`?before=`), and validated on the way back in: anything
 * that is not one of ours reads as "the newest page".
 */

export type Cursor = { createdAt: string; id: string };

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.createdAt}|${cursor.id}`, "utf8").toString("base64url");
}

/** A cursor from the URL, or null when it is missing or not one of ours. */
export function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 200) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const [createdAt, id, ...rest] = decoded.split("|");
  if (rest.length > 0 || !createdAt || !id) return null;
  if (!z.uuid().safeParse(id).success) return null;
  if (!z.iso.datetime({ offset: true }).safeParse(createdAt).success) return null;
  return { createdAt, id };
}

/** The cursor naming a row as the Data API returns it. */
export function cursorFor(row: { created_at: string; id: string }): string {
  return encodeCursor({ createdAt: row.created_at, id: row.id });
}

/**
 * The PostgREST `or` filter for rows before `cursor` in (created_at desc,
 * id desc) order. Values are quoted: a timestamp holds `:` and `.`, which
 * the filter syntax would otherwise read as its own.
 */
export function beforeFilter(cursor: Cursor): string {
  const at = `"${cursor.createdAt}"`;
  return `created_at.lt.${at},and(created_at.eq.${at},id.lt.${cursor.id})`;
}
