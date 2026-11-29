# TrainGrid high-level design review

**30 November 2026 · Reviewed revision [fb227cb][revision] · Decision: keep the architecture and improve specific boundaries.**

## Executive summary

TrainGrid's HLD fits its invite-only product. A workout belongs to one member, a scheduled routine must survive later edits, and a social post shares only what its author selected. One Next.js deployment and one PostgreSQL database express those rules directly. The database enforces ownership even when a caller goes directly to the Data API. Splitting the planner, workout player and social features into services would make several of those guarantees harder to maintain. [Original architecture decision][adr1] · [Social decision][adr2] · [Workout decision][adr3]

**The greatest availability risk is releasing application code against the wrong database revision.** On 25 November the project recorded about 27 minutes when workouts could not start, save or finish. The current manifest checks migration history as well as public shape. CI checks a fresh local database, production migration ordering still depends on the release owner, and the health endpoint can return HTTP 200 when it cannot establish schema readiness. Confirm the candidate revision against the target before merge and rehearse recovery on an isolated copy. [Release incident and procedure][release] · [CI workflow][ci] · [Health handler][health]

**The most important product risks are privacy at the browser boundary and loss of workout edits.** The social avatar design promises a provider picture, while the implementation permits other HTTPS image origins. Two tabs can independently replace the same workout through a guard intended for retries from one device. A separate local fixture showed that an export can report success after silently dropping unreadable workout entries. All three can be addressed inside the existing application and schema. [Avatar grants][core] · [Avatar display][avatar] · [Workout saves][workdata] · [Export][export]

Keep cookie-based OAuth with independent membership checks, RLS, owner-scoped queries, snapshot scheduling, transactional quick workouts, a feed assembled on read, and optional mail. No production traffic curve, cost trend or authenticated load measurement supports buying capacity or adding a cache, queue or replica today. The measurements and decision triggers below specify what would change that judgment. [Member client][member] · [Quick-workout transaction][quick] · [Feed SQL][reactions] · [Previous measurement scope][quality]

## Evidence and scope

The starting worktree was clean. The checked-out commit matched GitHub's `main`. The review followed route → action → data function → **last applicable migration**, including grants, triggers and tests. The release manifest lists 14 public tables, 13 RPC names and 19 migration versions. The installed `system-design-advisor` scan and `architecture-review` checklist guided the review. Scanner matches on workout volume as currency and SQL policy clauses as locks were discarded after reading the implementation. Capacity and failure predictions below are engineering inferences. [Revision][revision] · [Manifest][manifest] · [Migration chain][migrations]

| Evidence | What it establishes |
|---|---|
| Fresh local checks | All **384 unit tests in 42 files** passed. Additional read-only runs exercised the real export mapper with synthetic rows, the workout input validator at its upper size bounds, and the snapshot encoder against all 18 checked-in templates. Results appear below. [Unit configuration][unit] · [Models][workmodel] · [Seed loader][seedloader] |
| Same-revision CI | All three jobs succeeded on the reviewed SHA. Checks covered lint, types, units, secret patterns, dependency audit, asset budget and build. The database job checked the exact manifest, pgTAP and signed-in integration suite. The browser job ran production-build E2E, UI and audit steps. Database/browser results here are from CI. [Run and individual jobs][cirun] · [Job definitions][ci] |
| Historical evidence | The release incident is a dated maintainer report. The earlier warm loopback test at concurrency 16 reported p95 of 19.4 ms for health, 61.4 ms for login and 6.9 ms for anonymous export. Those endpoints do not exercise an authenticated week, feed, autosave or full export. [Incident][release] · [Original workload and conditions][quality] |
| Limits of the review | Hosted config, traffic, plan headroom, provider delivery, actual affected rows, regional failover and restore times are unverified. No production systems or data were accessed. CI success establishes tested behavior on its own stack. [Environment separation][security] · [Open operational checks][quality] |

## Current system, responsibilities and trust boundaries

```mermaid
flowchart LR
  B["Browser · forms, cookies, local workout draft"]
  subgraph V["Vercel · Next.js App Router · syd1 configured"]
    P["Proxy · claims and cookie refresh"]
    A["Pages, Server Actions and route handlers"]
    M["Member data functions · caller credentials"]
    S["Admin, invite request and readiness paths · server secret"]
    P --> A
    A --> M
    A --> S
  end
  subgraph D["Supabase project"]
    AUTH["Auth · session and provider identity"]
    API["Data API · PostgREST"]
    DB[("PostgreSQL · grants, RLS, RPCs, triggers")]
    JOB["pg_cron · request retention"]
    API --> DB
    JOB --> DB
  end
  B --> P
  B -.->|user token and granted API surface| API
  P --> AUTH
  A --> AUTH
  AUTH <-->|OAuth redirects via browser| IDP["Google or GitHub"]
  M --> API
  S --> API
  A -->|optional mail| MAIL["Resend"]
  A -->|redacted errors| LOG["Vercel logs and optional alert webhook"]
  B -.->|opt-in image load| IMG["Remote avatar origin"]
```

The arrows identify trust crossings. A claims check may complete using cached verification material. The diagram does not imply a network call to Auth on every request. The browser is an untrusted client even where the UI lacks a control. Its session can exercise the grants the Data API gives that role. Ordinary product paths call the API through Next.js. A browser Supabase client factory exists, with no product callers found. The app uses HTTP to reach PostgREST, so adding Vercel instances increases concurrent API work without creating an application-owned SQL pool per request. [Proxy][proxy] · [Member SSR client][ssr] · [Browser factory][browserclient] · [Admin client][adminclient] · [Region][vercel]

| Component and entry points | Responsibility and boundary |
|---|---|
| Public and identity | Landing, login, privacy, terms, What's new, install manifest, OAuth callback and health have explicit public paths. The landing content works without member data. Proxy matches most non-asset requests. Private pages and actions check identity again. App routes use the member navigation shell, the live workout has its own focus layout. Changelog content is packaged with the build. [Public route list][publicpaths] · [Route tree][routes] · [Next config][nextconfig] |
| Member application | Home streams week and recent routines independently, shares one week read across sections and conditionally checks onboarding. Profile reads account statistics, offers export, social settings and member feedback. Device time zone influences “today”, appearance is browser-local, and the first-session prompt uses a cookie. The profile links to notices and release notes. [Home][home] · [Profile][profilepage] · [Time zone][today] · [Onboarding][onboard] |
| Library, calendar and workouts | Global template seed, searchable/filterable library, personal copy/CRUD, add or customize an occurrence, weekly grid/agenda, detail/edit/delete, live sets, timers, prior performance, quick start, resume, finish and discard. Browser handles interactive editing and drafts. Server Actions validate and persist under member credentials. Exercise videos are validated outbound YouTube links. Week duplication exists in the data layer and tests. No shipped page/action caller was found. [Routines][routines] · [Sessions][sessions] · [Player route][playerroute] · [Workout actions][workactions] · [YouTube links][youtube] |
| Social | Optional private-by-default identity, search/discovery, profile and connection lists, request/approve/remove, feed and timelines, post composer/review/edit/delete, opt-in totals, likes and comments. Basic directory identity is visible to active members. Post audience depends on profile visibility and accepted follows. The followed profile governs third-party visibility of relationships. A user's own reactions remain accessible for removal under the policies. [Social pages and actions][socialactions] · [Social data functions][socialdata] · [Visibility policies][socialsql] · [Reaction policies][reactions] |
| Privileged application operations | Active member plus server-side UUID allowlist for the invitations page and mutations. The service key bypasses RLS. Other paths with that authority include the public invite-request adapter and schema-health read. These paths depend on server code limiting inputs, recipients and operations. Local administration, content seeding and legacy import are separate from hosted member writes. [Admin guard][adminguard] · [Invitation service][invites] · [Public request action][requestaction] · [Health][health] · [Maintenance scripts][scripts] |
| Providers and operations | Supabase Auth/Postgres are shared dependencies of private features. Google/GitHub participate in sign-in. Resend sends invitations and optional owner notifications for feedback/requests. No live mail or provider login is required by CI. `pg_cron` enforces the invite-request retention window. GitHub Actions validates changes, Vercel's Git integration deploys main, the owner migrates production, and the tag workflow publishes release notes. [Mail adapter][resend] · [Retention job][retention] · [Local test mail][mockmail] · [Release procedure][release] · [Tag workflow][tags] |

**Environment and secret boundaries.** The documented setup puts hosted Supabase credentials in Vercel Production. Preview has deployment protection and no Supabase configuration. Local development and CI use a disposable/local project, and the CI environment exporter requires a loopback URL. This keeps production keys away from pull requests, at the cost of authenticated preview testing. The public env reader rejects recognizable secret keys, the privileged client is server-only, and CI scans for known credential patterns. Actual dashboard scopes, enabled sign-in methods, callback allowlists and key rotation were outside this review. Next's installed Server Actions guide documents same-origin and body-size checks. The app keeps the defaults and also verifies identity and validates inputs inside its actions. [Environment policy][security] · [Public key validation][publicenv] · [Admin client][adminclient] · [CI guard][cienv] · [Next config][nextconfig] · [Action validation][planactions]

### Data ownership and lifetime

```mermaid
erDiagram
  AUTH_USER ||--o| PROFILE : membership
  PROFILE o|--o{ ROUTINE : owns_personal
  ROUTINE ||--o{ WORKOUT_ITEM : contains
  PROFILE ||--o{ SCHEDULED_SESSION : owns
  ROUTINE o|--o{ SCHEDULED_SESSION : optional_source
  SCHEDULED_SESSION ||--o| WORKOUT_LOG : records
  PROFILE ||--o| SOCIAL_PROFILE : opts_in
  SOCIAL_PROFILE ||--o{ FOLLOW : follower
  SOCIAL_PROFILE ||--o{ FOLLOW : followee
  SOCIAL_PROFILE ||--o{ SESSION_POST : publishes
  SCHEDULED_SESSION o|--o{ SESSION_POST : optional_source
  SESSION_POST ||--o{ POST_LIKE : receives
  SESSION_POST ||--o{ POST_COMMENT : receives
  INVITATION ||--o{ EMAIL_DELIVERY : attempts
```

The isolation unit is the individual member. There is no organization hierarchy or implicit team sharing. An active `profiles` row tied to `auth.users.id` represents membership. GLOBAL routines have no owner and are read-only to members. Ordered items belong to a routine. A planned session copies the items to versioned JSONB with fresh item IDs. Its routine FK is optional and clears on deletion. One unique workout log per session records actual sets. Deleting a session cascades to its log, while its published summary retains its snapshot. Removing a social profile cascades through its social content and relationships. Revocation blocks member access while retaining records for reinvitation. [Core schema][core] · [Membership policies][revokesql] · [Workout log][logsql] · [Social schema][socialsql] · [Deletion contract][deletion]

Outside the training graph, `invitations` tracks normalized addresses and acceptance, `invite_requests` holds applications with keyed network hashes, `invitation_email_deliveries` tracks send attempts, and `member_feedback` accepts member inserts. The owner reads feedback administratively. The database purges requests older than 180 days daily and also cleans up on intake. Account deletion is an owner-operated workflow. The member export is a versioned product download and omits admissions, support records and credentials. [Request SQL][requestsql] · [Retention][retention] · [Delivery SQL][deliverysql] · [Feedback schema][feedbacksql] · [Admin procedure][adminops] · [Export format][format]

## Four request and data flows

| Flow | What happens on the normal path | Failure, consistency and cost |
|---|---|---|
| **1. Sign-in and subsequent authorization** | The login action restricts the provider to Google/GitHub, normalizes the same-site return path and starts Supabase OAuth with a callback URL. The SSR client uses PKCE. The provider returns through Supabase to `/auth/callback`. Next exchanges the one-time code for cookie credentials and invokes `accept_invitation()` as the caller. For a new admission, the definer function checks the confirmed normalized Auth email and matching provider identity, locks a live unused invitation, activates the profile and marks acceptance in one transaction. An existing active member takes a fast path. [Sign-in action][authactions] · [Return path][redirects] · [Callback][callback] · [Admission SQL][auditmigration] | Refusal signs out locally and returns a neutral error. On subsequent matched requests the proxy verifies/refreshes claims and forwards rotated cookies. Protected APIs return 401 for anonymous requests. Page/action `getViewer` uses request-scoped React memoization, checks claims and reads the caller's active profile under RLS. Revocation is enforced again in the database. Host forwarding and the hosted OAuth redirect allowlist are deployment trust assumptions. [Proxy][proxy] · [Viewer][viewer] · [Provider setup][setup] |
| **2. Schedule from a routine** | The library's Schedule link opens the week/add form with a routine selection. The action resolves calendar date and fields, obtains the verified member and calls `scheduleRoutine`. One caller-scoped read gets the visible routine and ordered items. The server copies them, then inserts the dated snapshot, owner and provenance and requests the new row. It revalidates the root layout and redirects to the actual ISO week/day. Ad hoc scheduling skips the routine read. [Add page][addpage] · [Action][planactions] · [Data path][sessions] · [Snapshot mapper][mappers] | Two serial Data API operations for the routine path, excluding authentication and the destination render. The insert is atomic. The read and insert span separate transactions. A later routine edit leaves the copy intact. Concurrent deletion before insertion can fail its FK. Ordinary creates allocate a new ID on each submit. Quick start already carries a stable intent ID and atomically creates both session and log. [Core FKs][core] · [Quick start][quick] · [Release journey test][journey] |
| **3. Read the feed** | `/feed` obtains `memberData` and the own social profile. A missing profile gets setup. With a profile, the streamed section decodes the cursor and calls `social_posts` once for 21 rows, displays up to 20 and uses the last displayed time/UUID for the next page. SQL selects own or accepted-follow posts, joins directory identity, applies current RLS and calculates visible reaction counts and viewer-like state. A direct post link uses the same function by post ID, then reads comments and own profile in parallel. [Feed page][feedpage] · [Post page][postpage] · [Cursor and limits][socialmodel] · [Feed SQL][reactions] | No per-card HTTP query or persistent feed cache. Membership, own profile and feed are sequential dependencies. Header badges can add reads outside that chain. Missing schema has a dedicated fallback at the page boundary, and a failed streamed list shows a retry. A busy post still costs more database work per read. Removing access changes the answer on the next database read. [Feed data][socialdata] · [Header][header] · [Unavailable handling][socialfail] |
| **4. Invite and send email** | An allowlisted active member creates an invitation, optionally requests mail, or resends an existing invitation. The server validates config and uses a trusted login origin. The service-only `begin_invitation_email` locks the invitation, checks liveness, records a preparing attempt and returns its stored recipient. Next calls Resend with that attempt ID as the idempotency key and a 10 s timeout. A second RPC records acceptance or a fixed failure code. The email links to normal sign-in. [Admin action][adminactions] · [Invitation service][invites] · [Delivery coordinator][mailflow] · [Transport][resend] | One preparing attempt per invitation, one-minute pause after acceptance, five attempts per rolling day. A later begin closes a preparing row older than two minutes. No DB transaction spans provider I/O. Mail outage leaves the invitation usable and the link shareable by hand. Acceptance records the provider's response. Inbox receipt and the outcome after a lost response can remain unknown. [Delivery SQL][deliverysql] · [Admin status model][mailmodel] · [Mail integration tests][mailtest] |

Public invitation **requests** have a separate path. The public action validates input and a honeypot, derives a daily keyed network hash, then calls one service-only RPC. Its global advisory lock protects the daily limit, network limit and deduplication. Only a newly stored request triggers an optional email to the owner. Approving an address creates an invitation and a trigger resolves the pending row. Member feedback writes under RLS first, then awaits best-effort owner mail. In both flows a slow provider can delay the user's response after the database succeeds. [Public request action][requestaction] · [Admission limits][requestsql] · [Feedback action][feedback]

## Scorecard

Scores are judgments for the documented invite-only workload. On this scale 5 means a usable design with material unresolved failure modes, 8 means the important invariants have direct tests, and 10 would require operating evidence against agreed targets. A green build alone cannot establish a field latency, availability or cost score.

| Dimension | /10 | Basis |
|---|---:|---|
| System architecture | 8 | One deployable and one authority for shared invariants. Server Actions and SQL RPCs match the product's workflows. [Member boundary][member] · [Quick transactions][quick] |
| Data integrity | 7 | Strong ownership, uniqueness and atomic compound writes. Ordinary create retries, same-browser writers and unreadable documents have weaker guarantees. [Sessions][sessions] · [Save conditions][workdata] |
| Security and privacy | 7 | RLS, column grants, admission and revocation have direct role tests. Avatar origins and retained device drafts need tighter boundaries. [Role tests][dbtests] · [Avatar][avatar] · [Draft handling][hooks] |
| Performance | 7 | Parallel sections and keyset feed pages. Planner transfers whole snapshots, player reads up to 40 full history documents, and authenticated field timings are absent. [Planner][weekpage] · [History][workdata] · [Prior timings][quality] |
| Scalability | 7 | Owner/date, author/cursor and relationship indexes cover common access patterns. Hard list caps, reaction counts and buffered export expose distinct growth limits. [Core indexes][core] · [Feed indexes][socialsql] · [Export route][exportroute] |
| Reliability and recovery | 6 | Local drafts, transactional finish, graceful partial home and optional mail. Release mismatch has occurred, recovery objectives remain unmeasured, and some failures look like missing membership. [Release][release] · [Viewer][viewer] · [Recovery evidence][quality] |
| External integrations | 7 | Login and notification delivery have explicit boundaries, a timeout and a manual mail fallback. Finalization can disagree with provider acceptance. [Callback][callback] · [Delivery coordinator][mailflow] |
| Operations and observability | 6 | Exact local schema gate, public health, redacted route-template errors and optional alerts. Per-instance suppression and handled failures limit what an operator sees. [CI][ci] · [Instrumentation][instrument] · [Health][health] |
| Cost sustainability | 8 | No dedicated worker, storage service or paid intermediary required by the design. Read amplification and full-document transfers remain unpriced without provider usage. [Hosting decision][adr1] · [Runtime config][vercel] · [Export][export] |
| Maintainability and evolution | 7 | Domain-specific data modules and migrations are navigable. Save semantics span the client, two server write paths and SQL. Social totals have a TypeScript and SQL representation. [Workout model][workmodel] · [Autosave][hooks] · [Totals trigger][reactions] |
| Documentation | 8 | Three ADRs and dated incident analyses explain decisions. Avatar provenance and migration ordering diverge from sources elsewhere in the same repository. [Social ADR][adr2] · [DB runbook][dbrunbook] · [Release runbook][release] |
| Testing | 8 | Unit, role, integration, multi-device, accessibility and production-build browser coverage on the reviewed SHA. Provider handoffs, restore time, same-browser concurrency and sustained member load need different evidence. [CI results][cirun] · [Two-device E2E][twodev] · [Prior audit limits][quality] |

## Findings

**Verified** identifies a property established by the current implementation, a local fixture or a dated incident. **Conditional** describes the circumstances under which that property matters. An observed code path or a reproducible fixture does not establish that a member experienced the consequence.

| ID | Verified property and evidence | Consequence and scope |
|---|---|---|
| F01 · Release ordering and readiness | Vercel deploys merged code. CI compares the manifest to its own migrated stack. The owner applies the production migration separately. The DB runbook requires pre-merge application near its start but later also permits immediately after merge. Health returns 200 for reachable Auth plus unknown schema, including a failed Data API/history read. Confirmed schema results are cached per instance for five minutes. [Release incident][release] · [Conflicting runbook][dbrunbook] · [Readiness predicate][health] · [Schema comparison][schema] | This boundary has already interrupted core workouts. An HTTP-status-only monitor misses an unknown schema. History/version checks detect skipped migrations but do not attest individual grants, triggers or installed function bodies against manual drift. Current production revision is unverified. |
| F02 · Avatar origin exceeds the documented trust boundary | ADR 002 describes a provider-only image. The base profile permits an active owner to update its avatar column. The social trigger copies the base value, the SQL shape and rendering helper accept HTTPS, and the browser loads the image directly. The existing SQL test checks direct writes to the social avatar column. [ADR claim][adr2] · [Base grants][core] · [Profile policy][revokesql] · [Copy trigger][socialsql] · [URL check][socialmodel] · [Image rendering][avatar] · [Role test][socialtestsql] | A member viewing a social page can make an image request to a destination outside the intended providers. No-referrer suppresses the page referrer, while the image host still receives a network request. This concerns browser privacy. There is no evidence of third-party tracking or disclosure of stored workouts in production. |
| F03 · Two tabs can overwrite a workout | The random device ID is shared through local storage. A stale version is accepted when `saved_by` equals that ID, both on a plain save and on finish. The in-flight write guard belongs to one mounted player. The two-device test deliberately uses different browser storage. [Device ID and write loop][hooks] · [Save predicate][workdata] · [Finish predicate][conflictsql] · [E2E setup][twodev] | Two tabs can open the same version, separately edit it, and both pass the writer check after the first saves. The later whole-document write can discard the earlier edit without showing a conflict. This is a code-derived same-member interleaving. The existing cross-device protection remains valuable. |
| F04 · An unreadable log can be reported as a complete export | The DB checks JSON envelope, version, array and size. The app checks nested fields. `entriesFromJson` substitutes an empty document on parse failure, and export uses that mapper. In a local in-memory exercise of `exportUserData`, a synthetic row with one unreadable item produced **zero items**, `workoutLogs: included`, `complete: true`. Feeding an unreadable item to the session snapshot mapper instead raised an error. [Envelope checks][auditmigration] · [Log constraints][logsql] · [Log reader][workdata] · [Session reader][mappers] · [Export marking][export] | Legacy or incompatible documents can look like intentionally empty workouts. One unreadable session can also prevent a week or export from rendering. No count of such records in any hosted environment was obtained. Preserve the original row and make a read failure explicit before enabling a resave. |
| F05 · Some permanent save failures are retried as offline | The workout validator accepts 200 exercises with 30 sets each. The DB caps `octet_length(entries::text)` at 200,000. That measures PostgreSQL's `jsonb` text output, which adds a space after every comma and colon. A schema-valid fixture of 200 exercises named `E0`–`E199`, each with 30 `{weight: 0, reps: 0, done: false}` sets, is **224,713 bytes** as compact JSON and **261,715 bytes** as the DB measures it, confirmed on the local stack. Under the DB measure 152 such exercises fit, while compact JSON would suggest 178. Autosave labels non-conflict failures offline and retries dirty data every 15 s as well as on reconnect. [Model limits][workmodel] · [DB cap][logsql] · [Action error mapping][workactions] · [Autosave][hooks] | The upper-bound fixture establishes incompatible acceptance limits. It does not describe a typical session. An application-side size check must measure the same text form as the DB, or it will still accept payloads the DB rejects. Retrying a permanently invalid payload cannot make it persist. Even typical drafts need a truthful distinction between validation, missing record and temporary network failure. |
| F06 · Regular scheduling has no retry identity | `createScheduledSession` sends routine-derived or ad hoc values to an insert with a generated primary key. The form does not supply an intent ID. Session details update by owner/ID, and customization reads then replaces a snapshot with no expected-version condition. [Create action][planactions] · [Inserts and updates][sessions] · [ID default][core] | A lost acknowledgment followed by a resubmit can create two appointments. Two stale edits can replace the same fields. Multiple intentional sessions on the same date are valid, so uniqueness on date, routine or time would break product behavior. Frequency is unknown. |
| F07 · Bounded lists lose reachability | The admin “All invitations” screen renders the most recent 500, including revoked history, with no older page. Its revoke controls are generated only for returned rows. Comments fetch the **oldest** 200 and the detail heading uses the length of that array. The library searches at most 500 visible routines and reports truncation. The add picker uses a separate unpaged routine list under the configured API row cap of 1,000. Incoming/outgoing follow requests each take the latest 200. [Admin list][invites] · [Admin screen][adminpage] · [Comments and requests][socialdata] · [Comment count display][commentui] · [Library query][routines] · [Picker][addpage] · [Local cap][dbconfig] | Once 500 newer invitations exist, an older active invitation falls off the in-app revocation list. With 201 visible comments, a new comment can be saved yet absent from the thread. Search and scheduling can disagree about which routines are reachable. These thresholds come from the implementation. Current cohort sizes are unknown. Prioritize administrative access controls. |
| F08 · Mail acceptance can disagree with the ledger | Every begin creates a new attempt ID. A timeout or server interruption after provider acceptance can leave the attempt failed or preparing. A later send uses a new provider key. `complete_invitation_email` returns `not_preparing` for an already-closed row, but the coordinator checks only the transport-level RPC error. The admin list also falls back to an empty delivery list on **any** embed error. [Delivery state machine][deliverysql] · [Coordinator][mailflow] · [List fallback][invites] · [Status labels][mailmodel] | An ambiguous outcome can display as failed, unsent or accepted without a matching ledger update. A manual retry can duplicate courtesy mail. Actual duplicate delivery was not observed. Resend deduplicates the same request/key within its documented 24-hour window. A fresh key expresses a separate attempt. [Provider idempotency contract][resendkeys] |
| F09 · Authorization fails closed but conceals outages | `viewerForRequest` treats a profile query error, a missing record and a revoked record as non-membership. The member guard redirects to login in each case. Home catches section failures into values, the follow badge suppresses errors, and the feed list handles failure inside the page. Framework exception reporting cannot see every such outcome. [Viewer][viewer] · [Home][home] · [Badge][badge] · [Feed][feedpage] · [Error hook][instrument] | An authenticated member can be directed to sign in or request access during a transient database failure. An operator may see normal responses while members cannot use the product. Preserve denial of reads/writes and give dependency failures a retryable, observable outcome. |
| F10 · Offline drafts outlive authentication | In-progress sets, notes, version and rest state are stored on the browser under a session ID. Finish/discard paths clear the draft. The sign-out form invokes server-side local sign-out without a corresponding browser draft cleanup. The browser-storage section of the privacy notice describes theme and cookies. [Draft storage][hooks] · [Player cleanup][player] · [Sign-out][signoutui] · [Notice][privacy] | A browser profile shared by several people can retain private training data on disk. Server revocation protects future reads and cannot erase an offline browser copy. No cross-account display through an authenticated route was established. Distinguish unsynced work from disposable state when designing cleanup. |

### Growth and recovery risks that need measurements

| ID | Mechanism visible in the implementation | Evidence needed before changing infrastructure |
|---|---|---|
| R01 · Read amplification | The week query fetches notes and whole snapshots, validates/maps every item, then the planner projects just grid fields. Home needs today's exercise summary but fetches the whole week. The focused player reads up to 40 completed entry documents for “last time”. Profile uses exact HEAD counts. Desktop/mobile header branches both instantiate badge components. Shared viewer memoization does not, by itself, memoize count results. [Week projection][weekpage] · [Session query][sessions] · [Home preparation][dashboardprep] · [Workout history][workdata] · [Profile reads][profiledata] · [Header][header] | Measure authenticated route latency, actual downstream requests and bytes. The number of component calls is not a measurement of distinct HTTP requests. Try the grid projection first. Preserve Home detail and the independent failure fallback for history. |
| R02 · Read-time feed cost depends on graph shape | Feed SQL filters author/follows and visibility, sorts by time/ID and computes two counts plus one viewer-like check per selected post. Indexes cover author/time/ID, both follow directions, post/user likes and post/time comments. A page limit bounds output, while candidate scanning, sorting and reaction work depend on selectivity. Going public also resolves pending relationships in one transaction under a per-followee lock. [Feed and indexes][reactions] · [Graph and post indexes][socialsql] · [Visibility serialization][vislock] | Compare sparse/dense follows and quiet/busy posts using an authenticated RLS role. Inspect actual versus returned rows, buffers, lock waits and p95 while membership/privacy changes. No current evidence of a slow query, saturation or need for fan-out storage. |
| R03 · Export consistency, memory and egress | Collections use ordered 500-row offset pages, with core and social reads in parallel. The handler retains arrays and pretty-prints the entire JSON response. Stable-data tests cover reads beyond a page. A concurrent insert/delete/reorder can shift offsets, and different collections can reflect different times. The `complete` flag describes section reads, not a point-in-time snapshot. [Paging][paging] · [Export][export] · [Social export][socialdata] · [Response construction][exportroute] · [Prior boundary tests][quality] | Measure largest per-member download, serialized bytes, function memory/duration and completion under concurrent edits. Keysets improve traversal. A point-in-time guarantee requires a database snapshot or equivalent consistent source. Streaming alone only bounds app memory and time to first byte. [PostgreSQL isolation][pgiso] |
| R04 · Recovery and capacity are unknown | One configured app region and one project supply all authoritative member data. An Auth outage can prevent sign-in/refresh, a Data API or DB outage can interrupt every private workflow, and loss of committed data requires a recoverable backup. Optional mail, history and social fallbacks cover narrower failures. The prior audit explicitly leaves RPO, RTO, alert receipt, quotas and hosted configuration open. [Region][vercel] · [Deployment guidance][setup] · [Fallbacks][socialfail] · [Recovery limits][quality] | Confirm actual project/region alignment and retention. Restore into an isolated target, time recovery and compare last recovered vs last committed synthetic marker. A source-code checkout and a member export do not reconstruct Auth identities, memberships and the social graph. |
| R05 · Deadlines and retry load | Email has a 10 s deadline, alert posting 3 s, health's Auth/OpenAPI/history fetches 5 s each. Member SSR client config sets no application-level DB timeout. The locked PostgREST client retries eligible GET/HEAD/OPTIONS requests on selected transient failures, up to three retries. Mutating POSTs and regular RPC POSTs have different semantics. Each dirty workout player can also retry during a dependency failure. [Transport][resend] · [Instrumentation][instrument] · [Health][health] · [Schema fetch][schema] · [Member client][ssr] · [Lockfile][lockfile] · [Autosave][hooks] | Measure tail duration, retry count and upstream error class by operation, plus cold and warm behavior. Choose deadlines from observed service times and the function budget. Avoid adding a second blanket retry layer. App duration, memory, API caps and database pool headroom in production require provider evidence. |

## Growth scenarios and cost

These are **conditional workload shapes** for choosing tests. The project documents friends-only, zero-cost intent. It provides no measured DAU, peak concurrent writers, fan-out distribution, plan utilization or private-route SLO. Member count alone is a poor predictor here. A single long history can stress export, and one popular post can dominate reaction reads. [Accepted scope][adr1] · [Known measurement limits][quality]

| Assumed scenario | Likely first constraint and user effect | Decision and useful measurement |
|---|---|---|
| **Small** · invited group, short histories, occasional sharing | Fixed per-request Auth/profile/Data API latency matters even for one member. Release compatibility, correctness of an offline retry and provider availability matter before throughput. | Keep one region and one DB. Establish cold/warm p50/p95 for sign-in callback, first week, autosave, feed and export. Count successful **persisted** saves alongside errors. |
| **Medium** · recurring workouts overlap, members develop long histories, regular comments and membership turnover | Full-document saves and history reads raise bytes per active player. Private SSR increases requests to the same project. The 500-invitation and 200-comment limits affect reachable records independently of hardware. | Prioritize admin lookup and navigable pages. Compare a thin planner row with the present projection. Track bytes per route, retry/conflict rate, occupied database connections, DB time and function duration under concurrent member traffic. |
| **Larger** · mixed sparse/dense follow graphs, concentrated reaction activity, multiple long exports alongside workouts | Candidate posts and RLS-visible reaction counts can dominate feed reads. Buffered exports compete for function memory, egress and DB capacity. A popular profile's visibility transition can hold locks longer. Which resource saturates first is unknown. | Run the mix on an isolated stack with representative skew. Protect autosave p95 while varying export concurrency and social fan-out. Tune the demonstrated query or response shape first. Reconsider a service/plan change only if this still misses a defined objective or verified limit. |

**One measured cost driver.** Using `loadSeedRoutines()`, `snapshotFromRoutineItems()` and UTF-8 byte length of compact JSON, the 18 shipped templates produced snapshots from **857 to 1,763 bytes**. Lower A measured **1,702 bytes**. These are seed payloads, not member averages. The advisor size calculator returned the following sensitivity curve for identical Lower A copies, one logical copy per row. It excludes row overhead, JSONB representation, compression, indexes, logs, backups and traffic. [Template loader][seedloader] · [Snapshot encoder][mappers] · [Source templates][templates]

| Hypothetical stored copies | Calculator output for snapshot payload only |
|---:|---:|
| 1,000 | 1.7 MB |
| 10,000 | 17 MB |
| 100,000 | 170 MB |

Reproduce with the installed advisor's `scripts/estimate.py size --count 1000 --bytes-each 1702B --replication 1`, then change only the count. The practical experiment is to drop these bytes from a grid read and compare the result, while retaining them on the occurrence itself. A hosting upgrade needs evidence of exhausted headroom after cheaper changes. Useful denominators are DB time per feed page, bytes per completed workout, egress per export and function duration per successful save. Existing provider usage and sanitized route metrics suffice for the first comparison. [Planner projection][plannerprojection] · [Workout storage cap][logsql] · [Region and cost intent][adr1]

## Decision records and target architecture

These are **proposed review decisions**, alongside the project's accepted ADRs 001–003. Each records the current choice, its cost, the alternatives considered and the evidence that would warrant revisiting it. The target keeps the same deployment and database topology.

| ADR and decision | Current design and trade-off | Alternatives considered and recommendation |
|---|---|---|
| H01 · **Keep** one Next.js application in one region | Rendering, typed actions and data modules can change together. Cold starts and regional outages affect private pages together. HTTP Data API calls avoid an application connection pool but add network round trips. [Runtime manifest][package] · [Vercel config][vercel] · [SSR client][ssr] | A separate API duplicates auth/deployment work for one web client. Direct SQL requires new connection and identity handling. Keep route/domain boundaries in-process. Revisit only for a real independent client, scaling constraint or failure domain. |
| H02 · **Keep** Supabase identity, member RLS and narrowly used service authority · **Improve** avatar and device privacy | `auth.uid()` is shared by Auth and Postgres. Policies, column grants, service-only RPCs and private helper functions enforce ownership and revocation. App-layer guards improve UX, but the service secret itself is project-wide. A browser-local draft remains outside server access control. [Member policies][revokesql] · [Definer exposure tests][exposure] · [Admin guard][adminguard] · [Draft storage][hooks] | App-only tenancy would put all data behind a single privileged client. Per-member databases complicate global routines and the social graph. Keep the shared schema. Enforce approved image origins at display and write time, fall back to initials, remove unused write grants after checking callers, and make private draft retention visible. Use scoped authority if privileged paths expand. F02, F10. |
| H03 · **Keep** independent snapshots and relational ownership · **Improve** document boundaries | Copying planned content costs bytes but preserves exactly what was scheduled. Posting creates a separate DB-derived disclosure snapshot. Mutable sets fit one workout aggregate; whole-document replacement couples validation, conflicts and export. [Core model][core] · [Post snapshot][reactions] · [Mapper][workdata] | A live link would rewrite history. Normalizing every set now adds joins and migrations without a demonstrated analytics requirement. Keep JSONB plus stable IDs. Align size and parse contracts, report unreadable data and preserve old versions for repair. A thin planner read can improve latency independently. F04, F05, R01. |
| H04 · **Replace** browser identity as a stale-write exception · **Improve** retryable scheduling | The device exception supports lost replies and cross-device conflict UX but cannot distinguish separate edits in one browser. The ordinary schedule insert lacks the replay protection that quick start has. [Workout save][workdata] · [Finish SQL][conflictsql] · [Quick start][quick] · [Scheduling][sessions] | A per-tab ID reduces collisions but does not establish that a replay is the same operation. Per-set merge semantics introduce new product choices. Prefer a strict expected version on every distinct save/finish, and recognize an exact replay via stable operation identity and payload or reconciliation with the acknowledged state. Persist pending intent with the draft. Use one ID per ordinary scheduling intent and allow separate intentional duplicates. Preserve the existing conflict choice. F03, F06. |
| H05 · **Keep** feed assembly on read · **Improve** pagination · **Defer** precalculated timelines | Keyset pages and invoker SQL preserve current visibility. Embedded identity and counts cut HTTP trips. RLS-dependent counts, search and filters still consume DB time. Fixed unpageable lists already have predictable correctness boundaries. [Feed SQL][reactions] · [Social reads][socialdata] · [Admin list][invites] | First add authorized paging or exact admin lookup, with stable tie-breakers. For a measured slow feed, compare indexing/query shape against the current plan. Cached counts or fan-out on write incur update and revocation work, especially for pending follows and hidden reactions. Consider them only if a measured latency target is missed after query tuning and equivalent visibility can be proven. F07, R02. |
| H06 · **Keep** synchronous optional email · **Improve** uncertain outcomes | The invitation is durable before the send. DB coordination and an explicit timeout are inexpensive for admin-triggered mail. One request crosses a non-atomic provider boundary, and operator notifications hold open their request. [Delivery coordinator][mailflow] · [Feedback][feedback] · [Request notification][requestaction] | A background worker adds leasing, retry, secret and monitoring costs. Fire-and-forget risks losing a send when a function ends. Keep the ledger and manual link. Distinguish an ambiguous send from a definitive rejection, check the completion RPC result, and reconcile the existing attempt before a fresh resend. Retry with the same key only within provider semantics and with the same mail payload. Add a worker only if backlog, failed recovery or a delivery-time objective demands it. F08. |
| H07 · **Improve** release readiness and recovery on the existing platform | Local clean replay, exact manifest and role tests give good build evidence. Manual production migration protects credentials and permits deliberate rollout, but candidate app/DB compatibility needs evidence before merge. [CI][ci] · [Schema checker][releasecheck] · [Runbooks][release] | Automatic migrations on app startup race deployments and expand privileges. Giving ordinary PR code a production key breaks environment separation. Keep owner-applied expand/contract migrations. Require a candidate-SHA-bound pass from the trusted release context, keep credentials out of PR jobs, consume both health fields, and rehearse restore/rollback. F01, R04. |
| H08 · **Keep** the v6 member download · **Defer** a point-in-time or asynchronous export service | Paging over RLS-protected collections addresses the row cap on stable histories. Full buffering uses memory proportional to member history. Several transactions cannot promise one consistent instant. [Download route][exportroute] · [v6 format][format] · [Pagination][paging] | Make completeness truthful first. Cursor traversal and a streamed versioned response are candidates if measured bytes or memory threaten downloads. Streaming has late-error/partial-file implications. A consistent DB snapshot costs transaction lifetime and would need a defined product guarantee. An async file job adds a new private-data store, expiry, delivery and deletion responsibilities. F04, R03. |
| H09 · **Improve** dependency failure signals within existing logs | Request-scoped member checks fail closed. Section-level fallbacks keep some pages usable, but redirects and handled failures obscure broken member journeys. The HTTPS alert hook is optional, uses a 3 s timeout and throttles per warm instance. [Viewer][viewer] · [Instrumentation][instrument] · [Throttle][alerts] | Blanket retries amplify load. Global error deduplication introduces another dependency. Keep redacted route/class/outcome logs. Separate access denial, temporary dependency failure, invalid data and conflict. Measure first, then set operation-specific deadlines and an alert on sustained failed member operations. F05, F09, R05. |

The feed alternatives draw on Alex Xu, *System Design Interview*, vol. 1 ch. 11 (fan-out on read/write). The mail comparison draws on vol. 1 ch. 10 (notification delivery), and the write-conflict comparison on vol. 2 ch. 7 (optimistic concurrency and retries). Their example traffic and infrastructure are not TrainGrid inputs. The decisions above use the implementation evidence and workload assumptions in this review.

### What should stay

- **Keep the database as the last authority for visibility.** Revocation, changing a private profile's audience and deleting a relationship must take effect on the next read. Invoker queries and RLS make this property testable from outside the UI. [Social ADR][adr2] · [Role and visibility tests][dbtests]
- **Keep the distinction between a routine, an occurrence, a performance and a post.** They have different owners, lifetimes and disclosure rules. A user's edit to Tuesday or deletion of its plan must retain the documented meaning for an already-published post. [Snapshot tests][datatest] · [Deletion contract][deletion]
- **Keep the small operational footprint and graceful fallbacks.** Home sections can fail independently, workouts can open without history, local drafts bridge intermittent connections, and an invitation works during a mail outage. Preserve these behaviors through every change below. [Home][home] · [Workout route][playerroute] · [Email workflow][mailflow]
- **Keep local-stack role tests and production-build browser CI.** A mocked repository cannot establish SQL grants, transaction atomicity or RLS behavior. The existing local gate and disposable identities also protect production credentials. [CI][ci] · [Loopback guard][cienv] · [Integration journey][journey]

## Priorities and incremental delivery

P0 denotes an active emergency, P1 a correction or assurance gap to address before expanding access, P2 a bounded follow-up, and P3 a change requiring measurement or a new product requirement. Effort is relative: **S** is a local change or operator exercise, **M** crosses application/database or browser/test boundaries, **L** introduces a new lifecycle. Migration risk describes compatibility and data impact.

| Priority / recommendation | Impact and acceptance criterion | Effort | Migration risk |
|---|---|---|---|
| **P0 · None established** | The evidence shows a past outage and current defects. It does not establish an active outage, exposure of stored workouts, or ongoing corruption. Treat a confirmed active disclosure or failing production workout path as an incident. [Release record][release] · [Reviewed run][cirun] | — | — |
| **P1 · REC-01** Gate schema-dependent releases and validate recovery (F01, R04, H07) | Associate a pre-merge, read-only target-schema check with the exact candidate. A missing version or unknown result blocks promotion of that candidate. Align the two runbooks. Confirm a compatible prior build and measured restore point/time with synthetic markers. | M | Low for gate, medium for rehearsal. Use an isolated restore target. |
| **P1 · REC-02** Restrict avatar fetch origins (F02, H02) | Preserve legitimate provider images and initials. An unapproved or legacy image URL must cause zero outbound browser requests to its origin. Validate any provider redirects and include the database-to-render path in the check. | S–M | Low with display fallback first. Tighten grants after verifying callers. |
| **P1 · REC-03** Enforce distinct-write conflicts in save and finish (F03, H04) | Same-browser tabs and separate devices must preserve the first committed edit or present a conflict. An exact replay after a lost reply must converge without a duplicate effect. | M | Medium. Coordinate UI, local draft compatibility and both database write paths. |
| **P1 · REC-04** Preserve unreadable records on display, save and download (F04, H03/H08) | A malformed fixture never yields a complete export with silently empty sets. Surface a recoverable read error or a clearly marked/versioned partial section, and block accidental overwrite of the original. | M | Medium. Maintain the download contract or version an incompatible change. Avoid bulk historical rewrites. |
| **P2 · REC-05** Classify save and membership failures (F05, F09, R05, H09) | Align application and database byte limits, measured on the same `jsonb` text form. A permanent rejection stops automatic retries and preserves the draft. Temporary failures remain retryable. A profile read error denies private access and offers recovery without implying loss of membership. Emit sanitized operational outcomes. | M | Low–medium. Verify old drafts and signed-out/revoked paths. |
| **P2 · REC-06** Make admin revocation and later comments reachable (F07, H05) | With 501 invitations an admin can find/revoke the oldest eligible member. With 201 visible comments, members can reach the newest and the count has clear semantics. Add paging/search for library, picker and follow requests as their limits approach. Advance the admin item to P1 if the live list is near its limit. | S–M | Low. Preserve access predicates, URL navigation and ordering. |
| **P2 · REC-07** Give ordinary scheduling a retry identity (F06, H04) | A replay after commit produces the same occurrence. A second deliberate schedule on the same day produces a second occurrence. Add a stale-edit check where a whole occurrence is replaced. | M | Medium. Preserve existing UUIDs, ownership and pre-change forms. |
| **P2 · REC-08** Reconcile mail outcomes (F08, H06) | Demonstrate accepted-but-response-lost, completion no-op, failure to read delivery history, explicit new resend and provider outage with a fake transport. The admin can distinguish uncertain, accepted, failed and unavailable history. | S–M | Low for UI, medium if new ledger states need compatibility. |
| **P2 · REC-09** Make draft retention explicit (F10, H02) | Describe what lives on this browser and let a member signing out preserve or discard unsynced work knowingly. Clear eligible synced drafts and test shared-browser account switching and blocked local storage. | S–M | Medium if cleanup could erase the only unsynced copy. |
| **P2 · REC-10** Measure private journeys and reduce proven excess reads (R01, R02, R05, H01/H05/H09) | Baseline week, feed, player and save. Compare a thin grid projection and request-local badge sharing using actual request counts, transferred bytes and latency. Retain only improvements with a measurable gain and identical output. | S–M | Low. Read-path changes can be reverted independently. |
| **P3 · REC-11** Revisit export consistency and capacity only on a trigger (R02–R04, H05/H08) | Prototype the smallest change when a realistic fixture misses the agreed objective or approaches the verified platform limit. Compare plans, bytes, memory, privacy behavior and operating cost. No infrastructure purchase is justified by current evidence. | S to measure, M–L to change | Low for experiments, higher for new persistent copies. |

### Migration, verification and rollback

1. **Establish the release and recovery baseline.** The owner records the target project and region, environment scopes, enforced checks, configured monitor, backup availability/retention and the member journey to restore. Agree on tolerable downtime and data loss. Seed an isolated source with synthetic active/revoked accounts, public/private profiles, follows and timestamped workout markers. Back it up and restore into a separate target. Measure elapsed recovery time and the last marker recovered. Verify identity links, log/session counts, RLS, migrations and the invite-request retention job. Confirm that a schema read failure produces a failed readiness decision even if liveness still answers. Capture non-sensitive evidence for the candidate, with a new check after any candidate change. [Release procedure][release] · [Schema history RPC][historysql] · [Existing readiness tests][healthtest] · [Environment policy][security]
2. **Ship read-side privacy and integrity fixes first.** Rendering safe initials for out-of-policy avatars works with existing data. Inspect counts of invalid origins/documents in an approved environment without copying URLs, workout contents or identifiers into logs. Exercise current, legacy and malformed JSON with the actual export mapper. Keep original rows available for deliberate recovery. Introduce visible unreadable states before tightening any database constraint, and preserve valid v6 downloads. A rollback must retain the privacy filter and avoid re-enabling silent replacement. [Image renderer][avatar] · [Data format][format] · [Mapper][workdata] · [Historical-state guidance][dbaudit]
3. **Expand writer contracts, then switch the client.** Introduce a backward-compatible save/finish contract and deploy it before a client depends on it. Test two tabs sharing storage, two devices, reload mid-save, duplicate delivery of the same intent, offline finish, blocked storage, stale conflict resolution, and distinct members using the same client-generated identifier. Keep order within a writer, preserve the first finish time, and prove the quick session and log commit together. Add the ordinary schedule retry key separately. During rollout, track calls through the legacy contract. Retire it in a later migration once old clients are accounted for. Roll back to a compatible reader/writer and retain new rows and columns. [Conflict SQL][conflictsql] · [Quick-start regression][quicktest] · [Two-device E2E][twodev] · [Scheduled journey][journey]
4. **Repair bounded lists and delivery states independently.** Test the first page, exact boundary, first omitted row, tied timestamps and changed visibility between requests. Confirm admin protection at the data entry point. Use an isolated fake mail transport for lost responses and interruption; preserve the ability to share the generic sign-in link. Ship operable admin lookup ahead of broadening access. A former list view or mail renderer can read additive schema while the correction is investigated. [Admin guard][adminguard] · [Invite email E2E][maile2e] · [Social integration][socialtest] · [List queries][socialdata]
5. **Measure before changing capacity.** On a release-matched disposable stack, run an authenticated mixed workload with small and large histories, concurrent dirty workouts, sparse/dense feeds and slow/failed dependencies. Compare cold/warm p50/p95, successful commits, bytes per response, query plans/buffers under member RLS, DB/lock waits, memory and retry counts. Compare the same fixtures after each projection, index or pagination change. Agree workload and targets with the owner before treating results as a capacity claim. Validate real provider login, mail acceptance/inbox receipt and alert delivery only in separately authorized provider environments. [Existing local measurements and open checks][quality] · [CI isolation][cienv] · [Mail setup][emailsetup]

The proposed target keeps the existing deployment footprint. Promotion requires evidence for the candidate schema. Browsers fetch approved avatar origins, distinct workout edits use version checks, and exports disclose unreadable content. Each improvement has a test that can fail on the current behavior and pass on the target.

[revision]: https://github.com/i-am-tj/TrainGrid/commit/fb227cbe6d3d1b8a087303ee16c0ffd67f4e6645
[cirun]: https://github.com/i-am-tj/TrainGrid/actions/runs/46295621106
[resendkeys]: https://resend.com/docs/dashboard/emails/idempotency-keys
[pgiso]: https://www.postgresql.org/docs/17/transaction-iso.html
[adr1]: ../adr/001-multi-user-supabase-architecture.md
[adr2]: ../adr/002-members-only-social-layer.md
[adr3]: ../adr/003-quick-workouts-likes-comments.md
[release]: ../RELEASING.md#changes-that-need-a-migration
[quality]: ../SYSTEM_QUALITY_AUDIT.md
[dbaudit]: ../DATABASE_AUDIT.md
[security]: ../SECURITY.md
[setup]: ../SUPABASE_SETUP.md
[emailsetup]: ../EMAIL_SETUP.md
[adminops]: ../ADMIN.md
[format]: ../DATA_FORMAT.md
[package]: ../../package.json
[lockfile]: ../../package-lock.json
[vercel]: ../../vercel.json
[nextconfig]: ../../next.config.ts
[unit]: ../../vitest.config.ts
[ci]: ../../.github/workflows/ci.yml
[tags]: ../../.github/workflows/release.yml
[scripts]: ../../scripts/
[cienv]: ../../scripts/ci-supabase-env.sh
[releasecheck]: ../../scripts/release-check.ts
[dbrunbook]: ../../supabase/README.md#applying-migrations-to-production
[dbconfig]: ../../supabase/config.toml
[migrations]: ../../supabase/migrations/
[core]: ../../supabase/migrations/20261112000000_core_schema.sql
[revokesql]: ../../supabase/migrations/20261112040000_revoke_members.sql
[deliverysql]: ../../supabase/migrations/20261117000000_invitation_email_deliveries.sql
[feedbacksql]: ../../supabase/migrations/20261118000000_member_feedback.sql
[requestsql]: ../../supabase/migrations/20261120000000_invite_requests.sql
[logsql]: ../../supabase/migrations/20261120020000_workout_logs.sql
[socialsql]: ../../supabase/migrations/20261122000000_social.sql
[reactions]: ../../supabase/migrations/20261123000000_quick_workouts_likes_comments.sql
[retention]: ../../supabase/migrations/20261124000000_invite_request_retention.sql
[quick]: ../../supabase/migrations/20261125000000_atomic_quick_workouts.sql
[auditmigration]: ../../supabase/migrations/20261125010000_database_audit.sql
[vislock]: ../../supabase/migrations/20261125020000_follow_visibility.sql
[conflictsql]: ../../supabase/migrations/20261126000000_workout_save_conflicts.sql
[historysql]: ../../supabase/migrations/20261127000000_release_migration_history.sql
[dbtests]: ../../supabase/tests/database/
[exposure]: ../../supabase/tests/database/07_function_exposure.test.sql
[socialtestsql]: ../../supabase/tests/database/12_social.test.sql
[datatest]: ../../tests/integration/data-layer.test.ts
[journey]: ../../tests/integration/release-journey.test.ts
[mailtest]: ../../tests/integration/invitation-email.test.ts
[socialtest]: ../../tests/integration/social.test.ts
[twodev]: ../../e2e/workout-two-devices.spec.ts
[quicktest]: ../../e2e/quick-start-retry.spec.ts
[maile2e]: ../../e2e/invitation-email.spec.ts
[mockmail]: ../../e2e/mock-resend.mjs
[templates]: ../../data/templates/
[seedloader]: ../../lib/seed/templates.ts
[routes]: ../../app/
[home]: <../../app/(app)/home/page.tsx>
[weekpage]: <../../app/(app)/week/%5BweekId%5D/page.tsx>
[addpage]: <../../app/(app)/week/%5BweekId%5D/add/page.tsx>
[playerroute]: <../../app/(focus)/workout/%5Bid%5D/page.tsx>
[feedpage]: <../../app/(app)/feed/page.tsx>
[postpage]: <../../app/(app)/posts/%5Bid%5D/page.tsx>
[profilepage]: <../../app/(app)/profile/page.tsx>
[adminpage]: <../../app/(app)/admin/invitations/page.tsx>
[privacy]: <../../app/(info)/privacy/page.tsx>
[callback]: ../../app/auth/callback/route.ts
[exportroute]: ../../app/api/export/route.ts
[health]: ../../app/api/health/route.ts
[instrument]: ../../instrumentation.ts
[alerts]: ../../lib/observability/alerts.ts
[schema]: ../../lib/release/schema.ts
[manifest]: ../../lib/release/schema-manifest.json
[healthtest]: ../../lib/release/health.test.ts
[proxy]: ../../lib/supabase/proxy.ts
[ssr]: ../../lib/supabase/server.ts
[publicenv]: ../../lib/supabase/env.ts
[browserclient]: ../../lib/supabase/client.ts
[adminclient]: ../../lib/supabase/admin.ts
[publicpaths]: ../../lib/auth/routes.ts
[authactions]: ../../lib/auth/actions.ts
[redirects]: ../../lib/auth/redirect.ts
[viewer]: ../../lib/auth/session.ts
[adminguard]: ../../lib/admin/guard.ts
[adminactions]: ../../lib/admin/actions.ts
[invites]: ../../lib/admin/invitations.ts
[mailflow]: ../../lib/admin/invitation-email.ts
[mailmodel]: ../../lib/admin/invitation-model.ts
[resend]: ../../lib/email/resend.ts
[requestaction]: ../../lib/invite-requests/actions.ts
[feedback]: ../../lib/feedback/actions.ts
[member]: ../../lib/data/server.ts
[planactions]: ../../lib/actions.ts
[sessions]: ../../lib/data/sessions.ts
[routines]: ../../lib/data/routines.ts
[mappers]: ../../lib/data/mappers.ts
[plannerprojection]: ../../lib/data/planner.ts
[dashboardprep]: ../../lib/dashboard/prepare.ts
[today]: ../../lib/today.ts
[onboard]: ../../lib/data/onboarding.ts
[profiledata]: ../../lib/data/profile.ts
[paging]: ../../lib/data/paging.ts
[export]: ../../lib/data/export.ts
[workdata]: ../../lib/data/workouts.ts
[workactions]: ../../lib/workouts/actions.ts
[workmodel]: ../../lib/workouts/model.ts
[deletion]: ../../lib/workouts/deletion.ts
[youtube]: ../../lib/youtube.ts
[socialactions]: ../../lib/social/actions.ts
[socialdata]: ../../lib/data/social.ts
[socialmodel]: ../../lib/social/model.ts
[socialfail]: ../../lib/social/availability.ts
[header]: ../../components/AppHeader.tsx
[badge]: ../../components/social/FollowRequestsBadge.tsx
[avatar]: ../../components/social/SocialAvatar.tsx
[commentui]: ../../components/social/Comments.tsx
[hooks]: ../../components/workout/hooks.ts
[player]: ../../components/workout/WorkoutPlayer.tsx
[signoutui]: ../../components/auth/SignOutButton.tsx
