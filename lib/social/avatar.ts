/**
 * Where a member's picture may be loaded from.
 *
 * A picture is the member's own sign-in picture (ADR 002), so it can only come
 * from the image host of a sign-in provider TrainGrid offers
 * (lib/auth/providers.ts). Anything else, including values stored before this
 * rule, is never handed to the browser: the member's initials are shown and no
 * request is made to that host.
 *
 * The database enforces the same rule (private.is_allowed_avatar_url in
 * supabase/migrations/20261202000000_avatar_origins.sql); avatar.test.ts checks
 * that both lists match.
 */

/** One image origin per offered sign-in provider. */
export const AVATAR_ORIGINS = [
  // Google: the `picture` claim.
  "https://lh3.googleusercontent.com",
  // GitHub: the user's `avatar_url`.
  "https://avatars.githubusercontent.com",
] as const;

/**
 * The Content-Security-Policy every page is served with (next.config.ts).
 * It covers only images: the app's own, inline data and blob images, and the
 * provider origins. The browser re-checks it on every redirect, so an
 * approved picture URL that redirected to another host could not reach it.
 */
export const IMAGE_CONTENT_SECURITY_POLICY = `img-src 'self' data: blob: ${AVATAR_ORIGINS.join(" ")}`;

/** Same limit as the database columns. */
export const AVATAR_URL_MAX = 2048;

/** Whitespace, control characters and backslashes, which a URL parser would rewrite or drop. */
const REWRITTEN_CHARACTERS = /[\s\\\u0000-\u001f\u007f]/;

/**
 * The URL to load when `raw` is a picture on an approved provider origin,
 * otherwise null. The text must start with the exact origin and a slash, so
 * look-alike hosts, user info, ports, other schemes and upper-case variants
 * are all refused rather than normalised.
 */
export function allowedAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > AVATAR_URL_MAX) return null;
  if (REWRITTEN_CHARACTERS.test(raw)) return null;
  const origin = AVATAR_ORIGINS.find((candidate) => raw.startsWith(`${candidate}/`));
  if (!origin) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== origin || url.username || url.password || url.port) return null;
  return url.href;
}
