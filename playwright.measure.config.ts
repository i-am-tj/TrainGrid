import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/**
 * Measures private journeys on the optimized app (REC-10): `npm run build`
 * first, then `npm run measure:journeys`. Needs the local Supabase stack and
 * docker access to its API gateway's access log (e2e/journeys.measure.ts).
 */
export default defineConfig({
  ...base,
  testMatch: "**/*.measure.ts",
  timeout: 900_000,
  retries: 0,
  outputDir: ".next/measure-results",
  use: { ...base.use, trace: "off" },
  webServer: {
    command: "npx next start --hostname 127.0.0.1 --port 3010",
    url: "http://127.0.0.1:3010",
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      ...process.env,
      TRAINGRID_ADMIN_USER_IDS: "e2e00000-0000-4000-8000-00000000ad01",
      TRAINGRID_SITE_URL: "http://127.0.0.1:3010",
    },
  },
});
