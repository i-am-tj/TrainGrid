# Recovery rehearsal

How long a restore takes (RTO) and how much data it loses (RPO) are unknown until someone restores
a backup and measures. This rehearsal does that with synthetic data, and confirms that an older
build can run against the newer schema if a deploy has to be rolled back. It is run by the owner,
from a terminal, a few times a year and after any change to the Supabase plan or backups
([HLD review](architecture/HLD_REVIEW.md), REC-01, R04).

It never touches production. Markers are written to a new **source** project, and its backup is
restored into a second new **target** project. Production keys are not used at any step.

## What only a database backup holds

A checkout of this repository rebuilds the schema and the shared routines. A member's **Download
my data** file holds their own sessions, workouts, routines and posts. Neither can reconstruct:

- **Auth identities**: each member's account, user id and Google or GitHub sign-in link. A new
  project gives every returning member a new user id that matches none of their rows.
- **Memberships**: who is a member, who is revoked, and invitations.
- **The social graph**: who follows whom, pending requests, and other members' likes and comments.

So a lost database is recovered from a Supabase backup or not at all.

## Before you start

- Agree the downtime and data loss you can accept, and write them in the results table.
- Note production's region and plan, and which backups it has: Database → Backups (daily backups
  and their retention, or Point-in-Time Recovery).
- Create a project for the rehearsal source, in production's region, named for example
  `traingrid-rehearsal-source`. Apply the migrations from an up-to-date `main`, by connection
  string, so the checkout's link to production is not changed:

  ```bash
  npx supabase db push --db-url "<source connection string>"
  ```

- Keep each project's keys (Project Settings → API Keys) in your shell only, never in `.env.local`
  or a file in the repository.

## 1. Write markers to the source

A marker is one timestamped set of synthetic rows: an active member with a public social profile,
an active member with a private one, a revoked member, a follow each way (one accepted, one
pending), and a session with a finished workout for each member. All three have Auth users linked
to `profiles`.

```bash
export SUPABASE_SECRET_KEY=<source secret key>
export NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<source publishable key>
npm run recovery:markers -- write --rehearsal-project <source-ref>
npm run recovery:markers -- verify --rehearsal-project <source-ref>
```

`verify` must pass on the source before anything is restored. Write a few markers some minutes
apart. The script refuses anything but the local stack or the project named with
`--rehearsal-project`, refuses the project this checkout is linked to, refuses a project with any
member who is not a marker, and never reads `.env.local` for a named project.

## 2. Back up the source, then write once more

Use the kind of backup production relies on.

- **Supabase backups** (paid plan): wait for the next daily backup, or note the time for a
  Point-in-Time restore.
- **Logical dump** (any plan): dump the source with the Supabase CLI. The last two files keep the
  migration history, which `verify` checks.

  ```bash
  npx supabase db dump --db-url "<source connection string>" -f roles.sql --role-only
  npx supabase db dump --db-url "<source connection string>" -f schema.sql
  npx supabase db dump --db-url "<source connection string>" -f data.sql --use-copy --data-only
  npx supabase db dump --db-url "<source connection string>" -f history_schema.sql --schema supabase_migrations
  npx supabase db dump --db-url "<source connection string>" -f history_data.sql --use-copy --data-only --schema supabase_migrations
  ```

  Keep the files outside the repository and delete them afterwards.

Then write one more marker. It is the stand-in for writes made after the last backup: the **last
marker written**.

## 3. Restore into the target, timed

Start a timer when you begin the restore. It stops when `verify` passes on the target in step 4.
That elapsed time is the RTO.

- **Supabase backups**: in the source project, Database → Backups → **Restore to a New Project**,
  and pick the backup or point in time. Supabase creates the target project.
- **Logical dump**: create the target project, then:

  ```bash
  psql --single-transaction --variable ON_ERROR_STOP=1 \
    --file roles.sql --file schema.sql \
    --command 'SET session_replication_role = replica' \
    --file data.sql --dbname "<target connection string>"
  psql --single-transaction --variable ON_ERROR_STOP=1 \
    --file history_schema.sql --file history_data.sql --dbname "<target connection string>"
  ```

  If the restore stops on an extension such as `pg_cron`, enable it in the target (Database →
  Extensions) and run it again.

Auth settings and API keys are not restored. The target's own keys are used below, and its email
sign-in must stay enabled (the default), because `verify` signs in marker members with one-time
links.

## 4. Verify the target

```bash
export SUPABASE_SECRET_KEY=<target secret key>
export NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<target publishable key>
npm run recovery:markers -- verify --rehearsal-project <target-ref>
```

It lists every marker found and whether each is complete, row totals, and these checks. It exits
non-zero if one fails.

- **Auth identities linked to profiles**: every marker profile has its Auth user, with the
  expected email and a sign-in identity.
- **Complete marker**: the newest marker with every row present. Compare it with the last marker
  written: the difference is the RPO. A marker with missing rows is a gap; record it.
- **RLS**: signed in as a marker member, they read their own session and none of another
  member's sessions or workouts; a revoked member reads none of their own.
- **Migration history**: `release_applied_migrations()` lists every migration in
  `supabase/migrations/`.
- **Totals**: compare the counts of Auth users, profiles, social profiles, follows, sessions and
  workout logs with `verify` on the source after the backup.

Then check the invite-request retention job in the target's SQL editor:

```sql
select jobname, schedule, active from cron.job where jobname = 'purge-expired-invite-requests';
select private.purge_expired_invite_requests();
```

The first returns one active job with schedule `17 3 * * *`; the second runs and returns a count.
If the job is missing, restoring has dropped it: record that, and re-create it with the
`cron.schedule` statement in `supabase/migrations/20261124000000_invite_request_retention.sql`.

## 5. Confirm a compatible prior build

Migrations are expand-only ([RELEASING.md](RELEASING.md#changes-that-need-a-migration)), so the
previous release must keep working on the newer schema. That is what makes rolling back a deploy
safe without touching the database. Check it with the previous release tag, in a separate
worktree:

```bash
git worktree add ../traingrid-prior vX.Y.Z
cd ../traingrid-prior && npm ci
```

- **Against the restored target**: if that release has `npm run release:check`, run it there with
  the target's URL and secret key. It must pass: a database ahead of the build is fine.
- **Against the local stack on the newer schema**: in this checkout run `npm run db:reset` (every
  migration), copy `.env.local` to the prior worktree, and run its `npm run test:integration` and
  `npm run test:e2e` there. They must pass.

In an incident, roll back the app in Vercel (Deployments → the previous production deployment →
Instant Rollback or Promote to Production). Never roll back by reversing a migration. Restoring
data is a separate decision, made with the RPO measured here.

## 6. Clean up

Delete the dump files and the prior worktree (`git worktree remove ../traingrid-prior`), `unset`
the keys, and pause or delete both rehearsal projects. They hold synthetic data only; deleting a
project also deletes its backups.

## Results

Record each rehearsal. No keys, connection strings or member data.

| Date | Backup kind | Source → target (region) | Last marker written | Last complete marker recovered | Data loss (RPO) | Restore started → verify passed (RTO) | Checks failed | Prior build | Gaps and follow-ups |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | | | |

Agreed objectives: downtime ____, data loss ____.
