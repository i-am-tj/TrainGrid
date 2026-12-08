# Test plan

Current as of TrainGrid 1.0 (November 2026). The original release-blocking security matrix, with a
result for every check, is archived in `agents/archive/TEST_PLAN.md`; every check now runs in CI
([CI.md](CI.md)). This page explains the strategy.

## Strategy

Behaviour is tested at the lowest layer that can prove it, and security is tested at every layer,
because each layer is meant to hold even if another one fails.

| Layer | Tool | Runs against | What it covers |
| --- | --- | --- | --- |
| Unit | Vitest (`npm test`) | Pure functions | ISO weeks and dates, Zod schemas, snapshot copying, route rules, redirects, invite results, admin list parsing, seed conversion of every template, legacy import |
| Database | pgTAP (`npm run db:test`) | Local Postgres, as the `anon` and `authenticated` roles | Constraints, Row Level Security for every table, invitations and `accept_invitation()`, member revocation, `save_personal_routine()`, seeded content, which functions the API can call |
| Integration | Vitest (`npm run test:integration`) | Local Supabase API, real signed-in users | The data layer end to end: routine and session CRUD, snapshots, Duplicate Week, export scope, every cross-user case both through the data layer and by direct queries |
| End to end | Playwright (`npm run test:e2e`) | `next dev` + local Supabase, a fresh member per test | Planner journeys, library, sign-in pages, route protection, admin page, revocation, and forged requests to the real server actions |
| Static | ESLint, TypeScript, `npm run scan:secrets` | Source and Git history | Lint, types, credentials in files or history |
| Production | Read-only checks and manual sign-in | `train-grid.vercel.app` | Schema and RLS state, auth providers, signed-out routes, shipped JavaScript; Google and GitHub sign-in by the owner |

`npm run test:all` runs lint, typecheck, unit, database, integration, E2E and build in order. It
needs Docker and the local Supabase stack (`npm run supabase:start`) with its keys in `.env.local`;
tests that need the stack skip themselves without it.

Test users exist only in the local stack. Helpers refuse to create users or use the secret key
against anything but a local URL.

Some UI and E2E tests can also save the screenshots kept under `docs/images/epic-3` and
`docs/images/live-workouts`. They do so only with `UI_SHOTS=1` (`tests/helpers/doc-images.ts`), so
an ordinary run never changes committed files; the assertions run either way. To refresh them,
for example `UI_SHOTS=1 npm run test:ui`. The guide and README images come from
`npm run screenshots` instead. Use a dedicated local stack with an empty social directory for
social screenshots. The capture checks the directory before seeding and cleans up its own users
after each case. A populated directory stops the capture.

## Coverage map

1. **Access** — sign-in page offers only Google and GitHub; the OAuth hand-off carries PKCE and a
   same-site callback; failures show fixed messages; uninvited and unverified users are refused in
   the database; sign-out removes access. Real Google and GitHub sign-in is checked manually on
   production.
2. **Route protection** — every private page redirects anonymous visitors, the export answers 401,
   a deployment without Supabase settings fails closed, signed-in non-members are turned away.
3. **Isolation** — member A cannot read, change, delete, duplicate or plant data for member B:
   in the database (RLS), through the data layer, and with forged form input to the app.
4. **Admin** — invite, duplicate refused, invalid refused, revoke pending, revoke accepted member;
   non-admins get 404; admin requests replayed by a member or an anonymous visitor change nothing.
5. **Planner** — seven days, week navigation, timed and untimed sessions, several per day,
   reschedule, delete, mobile layout without horizontal scrolling; “today” follows the member's
   time zone, including the first request around midnight (`e2e/time-zone.spec.ts`).
6. **Library** — GLOBAL routines read-only, personal routine create/edit/delete, structured fields,
   legacy slug links; All / TrainGrid / Mine views; search and filters (every-word match, item
   names, equipment, combined, malformed URLs, refresh and back); one bounded list request; card
   summaries; Schedule from card and detail; copy to My Library (exact content, new ids, source
   unchanged, other members' and own routines refused, atomic, no double copy); phone and desktop
   layout, keyboard use.
7. **Snapshots** — scheduling copies; editing or deleting the routine never changes a session;
   customising one session changes only that session.
8. **Validation** — dates, times, weeks, durations, names, equipment, YouTube links and item counts
   are rejected on the server when invalid.
9. **Export** — contains only the member’s own data; there is no import.
10. **Seed** — every template converts with nothing lost; the seed file and the item id lock match
    the templates; re-seeding is idempotent; an item id never moves to a different exercise.
11. **Secrets** — no credentials in files or Git history; the secret key is absent from browser
    bundles.
12. **Member features** — home sections stream and fail on their own; the first-session invitation; feedback
    (insert-only, rate limited, no native dialogs); profile (numbers, data download, appearance,
    About TrainGrid); information pages public; slow loaders retry once.
13. **Social** — profiles (create, edit, unique and valid usernames, private by default, avatar
    only from the sign-in picture, no emails); follow, request, approve, decline, cancel, unfollow,
    remove; public/private visibility of posts and lists, including after switching to private and
    after removing a follower; posts (snapshot from the author's own session only, duration only
    when chosen, never notes or exercises, session id unreadable, snapshot kept after the session
    is edited or deleted, author-only edit and delete); feed (own and followed posts, newest first,
    keyset pages, empty and error states); revoked members and non-members see nothing and vanish;
    search limits; rate limits; definer helpers unreachable; 404s for other members' sessions and
    private posts; `noindex` headers; phone layouts and axe checks in light and dark; keyboard
    dialogs. In `supabase/tests/database/12_social.test.sql`, `tests/integration/social.test.ts`,
    `lib/social/model.test.ts` and `e2e/social.spec.ts`.
14. **Quick workouts and reactions** — start from Home, add exercises during the workout (modes,
    rest), reload keeps them, finish and name, discard removes the session; posts copy only the
    ticked workout totals from the author's own completed log and never change; likes (once, own
    only, counts, viewer state) and comments (validation, visibility, author and post-author
    delete, no edits, 100 a day) follow the post's visibility, including after removal and
    revocation; export v7; phone layout and axe checks. Starting and finishing are each one
    transaction: a start or finish that fails part-way leaves nothing half-done, the same start
    sent again (in the browser: a lost response retried from the error page) returns the same
    workout, and another member's or a planned session's id is never adopted. In
    `supabase/tests/database/13_reactions_and_quick_workouts.test.sql`,
    `supabase/tests/database/15_atomic_quick_workouts.test.sql`,
    `tests/integration/reactions-and-quick-workouts.test.ts`, `lib/workouts/model.test.ts`,
    `lib/social/model.test.ts`, `e2e/quick-workout-social.spec.ts` and
    `e2e/quick-start-retry.spec.ts`.
15. **Failure classes (REC-05)** — the app and the database agree on a workout's size limit to the
    byte, measured on the same `jsonb` text form, with escapes, multi-byte names and the review's
    200 × 30 fixture; a write the database refuses for good is invalid, not temporary; a save
    refused for good (too large, workout gone) keeps the draft, stops automatic retries and says
    what to do, and the next change saves; a temporary failure is still retried; a membership
    check that times out shows "Can’t reach TrainGrid right now" (export: 503) and keeps a workout
    save on the phone, while signed-out visitors and revoked members still go to sign-in; outcome
    log lines carry no data. In `tests/integration/save-failure-classes.test.ts`,
    `lib/workouts/model.test.ts`, `lib/workouts/writes.test.ts`, `lib/auth/membership.test.ts`,
    `lib/auth/routes.test.ts`, `lib/observability/outcomes.test.ts` and
    `e2e/save-failure-classes.spec.ts`.
16. **Reachable lists (REC-06)** — the admin invitation list pages back from the newest to the
    very first invitation, each once (ties in `created_at` included), and finds any by part of its
    address with `%` and `_` taken literally; the oldest member behind 500 newer invitations is
    found and revoked in the browser. A post's comments show the newest 50, newest at the top, under a
    count of every visible comment, page back to the first one (last) each once, and a new comment
    appears at the top at once. In
    `tests/integration/reachable-lists.test.ts`, `lib/data/cursor.test.ts`,
    `lib/admin/invitation-model.test.ts` and `e2e/reachable-lists.spec.ts`.
17. **Scheduling retries and stale edits (REC-07)** — the same scheduling request sent again
    (routine or one-off) gives the same session, with the request id as its id; a second,
    deliberate schedule on the same day gives a second one; the same id with other details is
    refused, and another member's session id is never adopted; a form without a request id still
    schedules. Editing details or customising a session on an old version is refused and keeps
    the newer one, and the form opens again on it; a form without a version still saves. In
    `tests/integration/scheduling-retry.test.ts` and `e2e/scheduling-retry.spec.ts`.
18. **Invitation email outcomes (REC-08)** — with a provider that keeps idempotency keys: an
    accepted send whose answer is lost is uncertain, and the next send reuses its key, so one
    email is delivered; a send that got no answer is sent once on the next try, same key; an
    attempt closed as interrupted before its answer is recorded takes the provider's answer; a
    provider outage is a definite failure and the next send uses a new key; Resend after an
    accepted send is a new email with a new key; a key over 23 hours old is not reused; an
    unreadable history is "unavailable", never "not sent", with no send offered. In
    `tests/integration/mail-outcomes.test.ts`, `lib/admin/invitation-list.test.ts`,
    `lib/admin/invitation-model.test.ts` and `e2e/mail-outcomes.spec.ts` (the local mock provider
    drops the answer for a "lost" address and keeps idempotency keys).
19. **Drafts on this browser (REC-09)** — signing out removes synced workout drafts and keeps
    preferences; with unsynced sets the member keeps them (another member then using the browser
    is not offered them, and they save when the first member opens the workout again) or discards
    them, or cancels; another member's, ownerless and unreadable unsynced drafts are never
    discarded; blocked storage never stops a sign-out. In `lib/workouts/draft-retention.test.ts`
    and `e2e/draft-retention.spec.ts`.
20. **Journey measurements (REC-10)** — `npm run measure:journeys` (after `npm run build`)
    records each private journey's requests to Supabase, response bytes, latency and output;
    `scripts/compare-journeys.ts` compares two builds. The planner's thin read gives exactly what
    the full read did (`tests/integration/planner-read.test.ts`); `/week/current` still lands on
    the member's own week and day (`e2e/time-zone.spec.ts`, `lib/time-zone.test.ts`). Results:
    [JOURNEY_MEASUREMENTS.md](architecture/JOURNEY_MEASUREMENTS.md).
21. **Download size (REC-11)** — two years of a five-day training week (1,040 workouts, 6.8 MB)
    downloads complete, in the same pretty-printed format, sent chunked with no declared size.
    In `e2e/export-size.spec.ts`. Limits and results:
    [EXPORT_CAPACITY.md](architecture/EXPORT_CAPACITY.md).

Several suites were confirmed able to fail: with RLS disabled, with the admin check removed, and
against a simulated exposed function, the relevant tests failed.

## Out of scope for automation

- Real Google and GitHub sign-in (needs real accounts; checked manually on production)
- Exhaustive screen-reader pass and visual regression screenshots
- Browsers other than Chromium
- Load and free-tier quota testing
