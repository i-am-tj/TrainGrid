/**
 * The production Supabase project: the only project `npm run release:gate`
 * checks (docs/RELEASING.md, HLD_REVIEW REC-01).
 *
 * Without a pin, a staging URL with its matching key could earn the
 * production status while production is behind. The gate runs from a trusted
 * checkout of `main` (`assertTrustedCheckout` in scripts/release-gate.ts), so
 * changing this value takes a reviewed, merged PR.
 *
 * A project reference is not a secret: it is the host of every Data API call.
 * The secret key is never stored here.
 */
export const PRODUCTION_PROJECT_REF = "rsraldryjpursttduays";

export const PRODUCTION_SUPABASE_URL = `https://${PRODUCTION_PROJECT_REF}.supabase.co`;

/** True only for the production project's own URL: https, that host, nothing else. */
export function isProductionSupabaseUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.host === `${PRODUCTION_PROJECT_REF}.supabase.co` &&
    url.pathname === "/" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}
