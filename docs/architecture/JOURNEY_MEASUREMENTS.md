# Journey measurements (REC-10)

[HLD_REVIEW.md](HLD_REVIEW.md) REC-10 asks to measure the private journeys before reducing reads, and to keep only
changes with a measurable gain and identical output (R01, R02, R05, H01/H05/H09). This is how they are measured, what
the first measurement found, and what changed because of it.

## How to measure

```bash
npm run build
```

```bash
MEASURE_LABEL=baseline MEASURE_OUT=baseline.json npm run measure:journeys
```

Build and measure the other version the same way, then compare the two files:

```bash
npx tsx scripts/compare-journeys.ts baseline.json candidate.json
```

`e2e/journeys.measure.ts` (config `playwright.measure.config.ts`) runs a production build against the local Supabase
stack. It seeds one member with a realistic amount of data:

- a week of ten sessions with six exercises each, plus today's workout already under way;
- forty finished workouts;
- fifteen followed members with two posts each;
- three follow requests waiting.

It then measures five journeys: the planner (`/week/current`), Home, the feed, the workout player and one save. Each
journey gets a warm-up, then nine measured runs. For every run it records:

- **Requests and bytes.** Every request the app server made to Supabase (user agent `node`) and its response bytes,
  read from the local API gateway's access log through docker. The number of component calls is not a measurement of
  requests; this is.
- **Latency.** The browser's timing of the final response (time to first byte, end) and of the whole navigation,
  redirects included. A save is timed on its action call.
- **Output.** The page's accessibility tree. `compare-journeys` masks what differs between seeds (ids, usernames,
  relative times, the workout clock, the feed's cursor) and reports whether the rest is identical.

Run it with nothing else using the local stack, or other sessions' requests are counted too. Request counts that are
the same in every run (as they are below) show that nothing else was counted.

## Findings on `main` (`646af2c`, 8 December 2026)

Medians of nine runs; the raw results are in [audit-evidence/rec-10](../audit-evidence/rec-10/).

| Journey | Requests to Supabase | Response bytes | Navigation ms (range) | Largest read |
| --- | --- | --- | --- | --- |
| Planner (`/week/current`) | 5 | 31,654 | 152 (143–247) | the week's sessions, 31,460 B |
| Home | 4 | 31,559 | 113 (76–154) | the week's sessions |
| Feed | 4 | 11,939 | 168 (133–194) | `social_posts`, about 11,650 B |
| Workout player | 5 | 70,958 | 105 (63–123) | 40 finished workouts for "last time", 67,982 B |
| Save | 3 | 3,826 | 104 (41–137) | `save_workout` |

- **The planner rendered the app twice.** Its nav link, `/week/current`, redirected from inside the page. So the first
  request built the whole app shell, including the membership read and the follow-request count, only to throw it
  away. That was 2 of the planner's 5 requests and half of its navigation time.
- **The header badge is read once per page, not twice.** The desktop and phone menus share one count request.
  Request-local badge sharing has nothing to remove.
- **The planner read whole sessions.** It fetched every session's notes, routine link and version, which the grid never
  shows. It does need each session's snapshot, to tell whether its exercises can be read (REC-04).
- **The feed is not slow** at this size: one RPC, under 12 kB. R02 needs a denser graph and an RLS-role query plan
  before any change; nothing here calls for one.
- **The player's history read is the largest by far.** For "last time", it fetches up to 40 finished workouts in
  full. Changing it needs a product decision on how far back "last time" looks, so it is left for later.

## What changed, and what it measured

Both changes are in the same PR, so the table below shows them together. The per-endpoint breakdown separates them:
the profile and badge reads are the redirect, and the sessions bytes are the thinner read.

| Journey | Requests | Response bytes | Navigation ms (range) | Output |
| --- | --- | --- | --- | --- |
| Planner | 5 → 3 | 31,654 → 26,738 (−15.5%) | 152 (143–247) → 73 (61–138) | identical |
| Home, feed, player, save | unchanged | unchanged | within run-to-run variation | identical |

1. **`/week/current` redirects in the proxy** (`lib/supabase/proxy.ts`, `currentWeekPath`). It goes to the same week and
   day, worked out from the same time-zone cookie, before anything renders. The page keeps its own redirect for any
   request the proxy did not handle.
   - **Gain:** the duplicate membership read and badge count are gone (2 requests), and the navigation takes half the
     time. Every measured run was faster than every baseline run.
2. **The planner reads only what it shows** (`listPlannerWeek`). It reads the session details and the snapshot, but
   not the notes, routine or version.
   - **Gain:** 4,819 B less per week view (31,460 → 26,641 B for the sessions). Any latency change is within run-to-run
     variation, so the gain kept is bytes only.
   - `tests/integration/planner-read.test.ts` shows the planner gets exactly what the full read gave it, including
     finished and unreadable sessions.

Not changed: request-local badge sharing (nothing duplicated), the feed (not slow at this size) and the player's
history read (needs a product decision).
