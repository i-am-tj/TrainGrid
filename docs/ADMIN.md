# TrainGrid admin guide

For the owner and any admin. Members don’t see any of this. Admins are the Supabase user ids
listed in `TRAINGRID_ADMIN_USER_IDS` (Vercel → Settings → Environment Variables).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/v1/invitations-desktop-dark.png" />
    <img src="images/v1/invitations-desktop-light.png" alt="The invitations page" width="820" />
  </picture>
</p>

## Invite someone

1. **Invitations** in the header → enter their email → leave **Email the invitation to this
   address** ticked → **Invite**.
2. They sign in with the Google or GitHub account whose **verified** email matches. Their first
   sign-in accepts the invitation and creates their membership.
3. Prefer to send it yourself? Untick the box and share the sign-in link shown on the page.

### What the email status means

| Status | Meaning |
| --- | --- |
| Email not sent | No send was requested. Use **Send email**, or share the link yourself. |
| Email sending… | A send is in progress; a second one is refused. |
| Email accepted by provider · time | Resend accepted it. This is **not** proof it reached the inbox. |
| Email may have been sent · time · no answer from the provider | The provider never answered. **Resend email** checks first and won’t send it twice. |
| Email failed · time · invitation still valid | The provider answered with an error; nothing was sent. The invitation is untouched. Retry. |
| Email history unavailable | The send history couldn’t be read; statuses and sending are hidden until it can. |

Sends are limited by the database: one at a time per invitation, none within a minute of an
accepted one, at most five per invitation per 24 hours. Email setup: [EMAIL_SETUP.md](EMAIL_SETUP.md).

## Revoke access

**Revoke** on a pending invitation withdraws it. **Revoke access** on a member signs them out of
TrainGrid at their next request and hides everything; **their data is kept**, and inviting the same
email again restores it. Admins can’t be revoked from the page. Every revoke asks for confirmation
in a dialog first.

**All invitations** lists 100 to a page, newest first, revoked ones included. To reach someone
quickly, type part of their address in **Find an invitation**; otherwise **Older invitations**
pages back to the very first one. Every invitation can be found and revoked, however many there are.

To delete a member and all their data for good (for example, on request): first **Revoke access**
here, so their email can’t sign in again, then delete the user in Supabase → Authentication →
Users. Their profile, routines, sessions and feedback are removed with them; the revoked invitation
stays as a record that the address was once invited.

## Review invite requests

Visitors without an invitation can ask for one: **Request an invite** on the sign-in page (the
landing page's "No invitation yet?" links open it too). They give an email address and, if they
like, a name and a short note.

- Each new request is emailed to `TRAINGRID_INVITE_REQUESTS_TO` (or, if unset,
  `TRAINGRID_FEEDBACK_TO`) from **TrainGrid Requests**, with a link to the Invitations page.
  Reply to the email to answer the person directly.
- On **Invitations → Requests**, oldest first: **Invite and email** creates the invitation and
  sends it (just **Invite** when email is not set up); **Dismiss** declines quietly. Nothing is
  sent to the person when you dismiss. Inviting the same address from the form above also clears
  its request.
- Once invited, they come back to `/login` and continue with the Google or GitHub account that
  uses that address.
- Limits: one pending request per address, three per network per hour, 50 a day in total (then
  requests pause until the next day). The visitor is never told whether an address is already
  invited. Requests are deleted after 180 days by a daily database job (`pg_cron`,
  `purge-expired-invite-requests`), even when nobody new asks; check it in Supabase →
  Integrations → Cron.
- If the list can't be read, the page says **Requests couldn’t be loaded** with **Try again**
  instead of “No requests waiting”, and the header badge shows no count.
- A notice at the top asks you to set `TRAINGRID_CONTACT_EMAIL` while it is missing: without it,
  someone whose access you revoke cannot ask for their data to be deleted.

## Read feedback

Members’ feedback is stored in the `member_feedback` table: Supabase → Table Editor →
`member_feedback` (newest first by `created_at`). Each row has the kind, the message, the page and
the member’s user id. Nobody can read it through the app.

To also get each message by email, set `TRAINGRID_FEEDBACK_TO` (needs the email settings). The
email’s Reply-To is the member, so you can answer directly.

## Know when something breaks

- **Uptime**: point a monitor (for example UptimeRobot, free) at `https://<your-domain>/api/health?ready`.
  It answers `200` when the app can reach Supabase and its database is confirmed up to date. It
  answers `503` when it can’t reach Supabase, a migration is missing (`"schema":"behind"`), or the
  schema could not be checked (`"schema":"unknown"`).
- **Errors**: every server error appears in Vercel → Logs as `"event":"server_error"`, without any
  member data. Set `TRAINGRID_ALERT_WEBHOOK_URL` to a Slack or Discord incoming webhook to be
  alerted, at most once per distinct error per 10 minutes. Details: [SECURITY.md](SECURITY.md#error-reports-and-alerts).
- **Handled failures**: membership checks and workout saves that fail are logged as
  `"event":"operation_outcome"` with a class: `denied`, `dependency_failure`, `invalid` or
  `conflict`. A run of `dependency_failure` lines means members can't use TrainGrid even though
  pages answer normally (they see "Can’t reach TrainGrid right now").

## Contact details on the legal pages

`/privacy` and `/terms` show `TRAINGRID_CONTACT_EMAIL` as the contact address. Without it, they
point members to the Feedback button. These pages describe what TrainGrid does today; have them
reviewed if you need legal certainty for your situation, and update them when what is stored or
who processes it changes.

## Releases

How versions and releases work, and the production checklist for each one: [RELEASING.md](RELEASING.md).
