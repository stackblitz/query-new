# Deleting an org or an account

How an org is deleted, how a person deletes their account, and how long deleted data can survive in
backups. Exporting an org's data first is a separate page, Settings → Admin → Export data.

## Deleting an org

**Who:** an owner of the org, from Settings → Admin → Delete organization, typing the org's slug
(`POST /api/admin/org-deletion`). The owner check is repeated under the org row's lock. The
deployment's own org (`SINGLE_ORG_ID`) can never be deleted. Code: `src/lib/orgs/deletion.ts`.

**At once:** the org's status becomes `deleted` with `deleted_at`. Every entry point admits only
`active` orgs, so from that request on nobody acts in it: members fall back to their other
orgs, its API tokens, Slack replies, share links and scheduled queries stop. Audited as `org.delete`
in the org and in the deployment org.

**Restore, for 30 days** (`ORG_DELETION_RETENTION_DAYS`): the org's owners can't sign in to a deleted
org, so restoring is a platform admin's action. A platform admin is an email listed in
`PLATFORM_ADMIN_EMAILS` (comma-separated, any case, real session email, unset means nobody; checked by
`src/lib/platform/admins.ts`, and anyone else, signed out included, gets a 404):

- `GET /api/platform/orgs/deleted`: the orgs waiting for their purge, with `purgeAfter`.
- `POST /api/platform/orgs/<id>/restore`: the org is `active` again with everything it had. Audited
  as `org.restore`. Refused (409) once its 30 days have passed, since the purge may have started (it
  destroys the data key first and removes the org row last, so a purge that failed part way leaves an
  org that looks restorable but isn't whole); refused while a purge of it is running; and refused when
  no active owner is left (its last owner deleted their account). It takes the role lock that account
  deletion holds, so the two can't interleave, and reads the time from the database after its locks.

**Purge, after 30 days:** the scheduler's hourly pass (`runOrgDeletionPurge`, one replica at a time,
each org under its own lock and in its own `DB_RLS` scope):

1. destroys the org's data key (`destroyOrgDataKey`) and its deployment-key secrets, so its
   secrets are unreadable even if a later step fails;
2. deletes the org's rows from **every table with an `org_id` column**, read from the database catalog
   at run time, so a table added later is included without being listed. Tables go in foreign-key
   order (a table before the tables it references), in batches; rows in tables without `org_id`
   (messages, widgets, versions, run events…) go with their parents through `ON DELETE CASCADE`;
3. deletes the org row (memberships, domains, invites cascade; people's `active_org_id` is cleared);
4. drops what every process caches about it (org config, access, warehouse usage; `NOTIFY` for the
   other replicas) and records `org.purge` with the counts in the deployment org's audit log, which
   outlives the org's own.

A pass that fails part way is finished by the next one. People keep their accounts and other orgs.

## Deleting an account

**Who:** the person themselves, from Settings → Account → Delete account, typing their email
(`DELETE /api/account`). Not while impersonating. Code: `src/lib/roles/account-deletion.ts`.

**Refused** while they are the only active owner of any org, the deployment's org included; the
message names those orgs. They make someone else owner, or delete the org, first. An org already
deleted (waiting for its purge) doesn't count. Their content there moves to its other owner if it
has one, so a restore brings it back owned; with no other owner the content is left to the purge, and
the org can no longer be restored.

**What happens to what:**

| Data | Outcome |
| --- | --- |
| Sessions, dashboards, apps (workflows), decks, papers, scheduled queries, labels they own, in every org | **Moved** to an active owner of that org (the earliest), as when an admin removes someone. The org's work stays the org's. |
| Chat monitors they own, in every org | **Ended** (`status_reason` `access_lost`), not moved: a monitor runs as its owner, and the new owner never agreed to it. Its slot records stay with the chat. The same happens when an admin removes someone. |
| Public share links they created | **Revoked**, in every org, before the deletion commits. |
| Agent memories, notifications, API tokens, page views, read markers, deck themes, dashboard and app bookmarks, data-team request drafts, share grants to them, memberships, invites to their email, pending sign-in links | **Deleted**, in every org. |
| What they wrote in an org: messages, comments, reactions, feedback, runs, dashboard and deck versions, query history | **Kept**, attributed to their profile row, which is kept without an email (removed, disabled, `deleted_at` set) and shown as no one. Deleting the row would cascade into the org's history. |
| Their email where it was stored as text: audit events (actor, including a sign-in's `sha256:` actor, target, and metadata values that are exactly their email, in every org), config versions, secrets, brand assets, config drafts and proposals, in any case (rows from before sign-in lowercased emails may spell it in mixed case) | **Replaced** by `deleted-user:<profile id>`, so one person's rows stay together without saying who. |
| Their email inside an org's Bolt connection, which stores it encrypted: who connected it (shown under Settings → Admin → Connectors) and the Bolt authorizations they started, in every org that has one | Who connected it is **replaced** by the pseudonym; their authorizations in progress are **deleted**. After the deletion commits, with the audit log (below). The connection itself stays. |

Audited as `user.delete_account` by that pseudonym, in the deployment org and in every org they were
in. Signing in again with the same email starts a new, empty account. Text they typed into a message
or config file is the org's content and is not rewritten.

Every session of the account ends, on every device: a session carries the profile id it signed in as
and ends once that profile no longer holds its email. A session from before that stamp
takes its email's profile the next time the browser refreshes it (`/api/auth/session`); one not
refreshed between the deploy and the deletion stays valid, and its next request starts a new, empty
account, as a new sign-in would.

A request of the account's own still in flight when the deletion commits can't give the deleted
profile access or anything to own: joining a chat, creating a chat, app, dashboard, deck,
scheduled query, label, API token or org, accepting an invite. A trigger on each table that grants or
owns (memberships, the content in the first row above, share grants, API tokens; `drizzle/0095`)
refuses a row for a deleted profile (Postgres error 23503, so the request fails), whoever writes it,
an UPDATE moving ownership to one included; it locks the profile as the deletion does, so a write that commits first is moved
or deleted with the rest. Nor can it leave the personal rows the deletion deletes, or start a run
(`drizzle/0096`): a memory, pin, deck theme, bookmark, data-team request draft or run is
refused the same way; a page view, read marker or notification is skipped instead (not written, the
request goes on), since failing would fail a page load or someone else's request (a mention). A run
admitted before the deletion is refused at its claim. Their follow-ups sent into a run still going
aren't queued as runs once it ends: they are marked not sent. A message such a request writes is
kept, as above.

The audit log (actor, target and metadata) is rewritten after the deletion commits, in batches over
the whole log, so the deletion doesn't hold its lock through that scan. It rewrites only rows created
by the end of the deletion's transaction: the same email invited or signed up again meanwhile is a
new person, whose rows keep their email (an audit row's `created_at` is when it was written, so an
invite that waited on the deletion's lock is later). If an earlier deletion of the same email is
still waiting to be rewritten, the rows up to its bound are left for its own pseudonym, and so are
its account's own late requests and the shares that looked it up, until this account took the email. The
account's own requests still in flight when it was deleted (writers that don't take the role lock,
such as deleting an org secret) can write rows after that bound, and so can someone else's share of
a session, deck or workflow that looked the account up before the deletion: rows with the email as
their actor, or as the `member` of such a share, written in the 15 minutes after it, or until the
same email signs up again if sooner, are rewritten too (an invite of the email then is a new
person's, and keeps it). "Signs up again" is stamped on the record by a trigger on profiles when a new profile
takes the email, at the moment it is written, and read again by each batch: the new account's rows
keep its email even if it signed up during the scan, joined by an invite that waited on the
deletion's lock, or was itself deleted since. The deletion's transaction records the rewrite (profile
id, email, that bound) in `pending_audit_rewrites`; the deletion's own pass runs at once, and the
hourly sweep's first run after those 15 minutes runs it again and deletes the record. Each pass also
erases the email from every org's Bolt connection, through the connection's own
compare-and-swap write so a token refresh meanwhile isn't lost; what the same email connected or
started after it signed up again is the new account's, and keeps it. If a pass fails, or the server stops before it ends, the server logs
`[account-deletion] Audit log rewrite failed for deleted-user:<profile id>` and the hourly sweep
retries it, 15 minutes after the first failure and doubling up to a day between tries, until it
completes. Until then the audit log, and that record, still hold the email. The record is
deployment-level: no org's admins can read it, only the deletion and the sweep.

## Ad-hoc copies and backup ownership

**No new in-schema backups:** `scripts/backup-all-tables.ts` now fails before loading env or
connecting to Postgres, and the old SQL copy script (`scripts/backup_before_0015.sql`) is
removed. Use the managed backup system or the `pg_dump` procedure in [SELF_HOST.md](SELF_HOST.md),
not `CREATE TABLE AS SELECT`. This intentionally breaks the old backup commands:
`scripts/backup-all-tables.ts` throws, and `psql -f scripts/backup_before_0015.sql` now fails
because the file is gone. Neither error means a backup was taken.

**Owner: the deployment operator** (hosted: platform engineering; self-hosted: the install's
operator). Before taking a dump, configure encrypted storage outside the checkout and app
container, operator-only read/restore access (no app runtime or tenant access), and automatic
expiry within 35 days, including replicas and versioned objects. For a local dump, use a private
directory and `umask 077` before the documented command. Keep encryption keys separately under
operator-only access. Record backup location, creation time, expiry, access policy and restore
drill result in the operator's inventory. These are required operational controls, not
controls this repository can verify or provision. Do not take a dump until they are in place.

### Existing copies: inventory before removal

No live database was inspected for this change, and it drops no table. Known
producer names are `app.<table>_backup_20260421`, `app.dashboards_copy` and
`app.dashboard_widgets_copy`. `scripts/verify-backup.ts` still reads the last two; its row
counts are historical migration checks, not a backup restore test. Do not assume copies are unused.

The operator must run this read-only inventory in each deployment, then inspect dependencies,
owner, ACLs, inherited role access and any out-of-repo consumers before approving changes:

```sql
SELECT n.nspname AS schema_name, c.relname AS table_name,
       pg_get_userbyid(c.relowner) AS owner, c.relacl
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')
  AND (position('_backup_' in c.relname) > 0 OR c.relname LIKE '%\_copy' ESCAPE '\')
ORDER BY c.relname;
```

Names are only leads: also inventory manually named copies, other schemas, dumps and snapshots.
For each copy, record source tables, tenant/secret contents, creation time (unknown means not
proven within retention), business need, consumers, access and expiry. Treat it as sensitive as
its source, including copied wrapped keys. Restrict access through an operator-approved change;
a revoke alone does not remove access through ownership, role membership or superuser. If the
app owns the copy, ownership/access isolation needs a DBA-reviewed change, not just a revoke.

Copies older than 35 days must not be retained as backups. After proving they are unused,
remove them with explicit operator approval; if still needed, migrate the dependency to live
data or an approved expiring external backup first. Do not blindly drop by suffix. Until
resolved, existing copies remain an **open remediation**, not an accepted retention exception
or evidence that deployed controls already cover them. The operator owns collecting evidence
and closing this inventory; this PR cannot certify the 35/65-day windows for existing copies.

### Deletion replay and restore drills

Never restore an ad-hoc table directly over a live table. Such copies can lack foreign keys,
triggers and RLS, and account deletion and parent cascades do not reliably reach them. Even
org purge's catalog-based `org_id` sweep does not cover copies without that column.

Restore an approved external backup into an isolated database with no tenant traffic, app
workers or outbound integrations. Follow the pause/export/replay procedure below before
reopening access. Export deletion history from the current deployment, not just the backup.
If a recovered database contains old in-schema copies, resolve them under the inventory
procedure before use: replay on live tables is not proof that those copies were sanitized.
Do not claim cryptographic deletion while backups still contain decryptable wrapped keys.

For each backup mechanism, and after changing it, the operator must record an isolated restore
drill: restore completes with schema/constraints intact, a retained org's data is readable,
post-backup org and account deletions are replayed, their data/secrets are inaccessible, and
a second replay is idempotent. Confirm restored copies are absent or separately resolved,
then destroy the drill database and expire its artifacts within the same retention window.
The existing `src/lib/orgs/reapply-deletions.db.test.ts` tests replay against Postgres
(opt-in `ORG_DELETION_DB_TESTS=1`); it does not validate storage ACLs, expiry or a real pg_dump
restore. No live restore drill or configuration change was performed for this fix.

## Backups and point-in-time recovery

Deleting data in the database doesn't delete it from backups taken before. The stated window:

- **An org's data is gone from the live database 30 days after its deletion, and from every backup
  35 days after that: at most 65 days in all.** An account's personal data: at most 35 days after
  its deletion.
- That holds only if backups and point-in-time recovery keep **at most 35 days**. Hosted (RDS):
  the automated backup retention period, which is also the point-in-time recovery window, must be
  35 days or less (35 is RDS's maximum), and manual snapshots must be deleted within 35 days or not
  taken. Self-hosted (`pg_dump`, docs/SELF_HOST.md): keep dumps no longer than 35 days.
- A backup holds an org's wrapped data key, which the current master key can still unwrap: destroying
  the key protects deleted secrets in backups only once the master key (`ENCRYPTION_SECRET`) is
  rotated and the old one discarded.

**After restoring a backup or recovering to a point in time,** deletions and access revocations
made after that point are undone in the restored database. Keep user traffic and sign-ins blocked
until the re-apply completes; pausing the purge alone does not stop restored credentials working.
An org whose deletion was already in the restored database is purged
on the next pass, since its `deleted_at` is kept. The rest are re-applied with
`scripts/reapply-deletions.ts`, from every org's audit log exported **before** the
restore:

1. **Pause the purge before anything starts against the recovered database,** in this order: set
   `ORG_DELETION_PURGE=paused` in the environment of the app and of any worker, restart them (still
   on the old database), confirm the pause on every process (below), and only then point them at
   the recovered database and confirm again. On Kubernetes, keep that order (pause → rollout →
   per-pod check → database cutover → tool → unpause), and put the pause in the deployment's
   committed config, or turn GitOps auto-sync off before setting it by hand: a sync can roll the pods
   at any moment and drop a hand-set variable. With Docker Compose, set it in `selfhost/.env`
   (docs/SELF_HOST.md). Any non-blank value
   pauses. The recovered database can hold orgs deleted before
   its point and restored after it; their windows may have passed, and the hourly purge, which runs in
   every app process, would destroy them, data keys first and irreversibly, before the tool restores
   them. It runs on a process's first scheduler tick, about a minute after it starts, so a check made
   once a process is on the recovered database finds the loss rather than preventing it. While
   paused, each pass logs `[org-purge] paused` and purges nothing: confirm that line (or the
   variable) on every process before it connects to the recovered database, and again before
   running the tool. The tool can't see the
   app's environment: it prints a reminder when the variable isn't set in its own, and reports every
   `org.purge` in the database newer than the export's last event, saying which ones the export
   didn't call for (that org's data is gone; the step for it then finds nothing to do).
2. **Before restoring**, export from **every org**, including the deployment org: Settings →
   Admin → Audit log → Export, once per action: `org.delete`, `org.restore`, `org.purge`,
   `user.delete_account`, `user.disable`, `user.enable`, `user.remove`, `user.role_change`,
   `user.add_accept`, `user.add_revoke`, `api_token.revoke`, `share_link.revoke`. An export holds
   at most 100,000 rows, newest first; split by date when needed. The deployment log is required
   for org lifecycle events (UUID targets); token/share revocations live in the acting/session org.
   Include restores, enables and accepted re-adds for last-event-wins. Bind each CSV to its org
   with `<org-id>=<file.csv>` (the UI export has no org column); an unbound CSV holding access actions is refused. Unprefixed files still serve the org lifecycle actions, which default to the deployment org. JSON lines with
   `org_id`, `created_at`, `actor_email`, `action`, `target`, `metadata` also work, with no row cap,
   e.g. from `psql` against the old database (not `\copy`, whose text format doubles backslashes):
   `psql -At -c "SELECT row_to_json(e) FROM (SELECT org_id, created_at, actor_email, action, target, metadata FROM app.audit_events WHERE action IN ('org.delete','org.restore','org.purge','user.delete_account','user.disable','user.enable','user.remove','user.role_change','user.add_accept','user.add_revoke','api_token.revoke','share_link.revoke')) e" > deletions.jsonl`.
   A CSV with 100,000 rows is refused, since the export may have cut it short: narrow it by date.
3. **After restoring, and once every process is paused and on the restored database**, against it
   (the `DATABASE_*` vars, and `ENCRYPTION_SECRET`):

   ```sh
   npx tsx scripts/reapply-deletions.ts deletions.jsonl # all orgs and actions above
   npx tsx scripts/reapply-deletions.ts <the same files> --apply
   ```

   Without `--apply` it only prints what it would do. It prints org and profile ids, never an email.
   The tool's own purges (past-window deletions) run whether or not the hourly purge is paused.
4. **Once `--apply` has run with no failed step** (or each failure has been dealt with), unset
   `ORG_DELETION_PURGE` and restart: deleted orgs past their window are purged on the next pass. On
   Kubernetes, if the pause and the recovered database host were set by hand, first commit the
   recovered host (and no pause) to the deployment's config and let the live config pick it up, then
   remove the hand-set variables (a sync doesn't remove them). Removing the hand-set host before
   that would move every pod back to the old database, unpaused. Then check every pod shows the
   recovered host and no pause.

What it does, reading the files as one history, oldest first:

- **Each org ends as its last event left it.** Last deleted: its status is set back to `deleted` with
  its **original** `deleted_at` (from the event's `purgeAfter`), so its 30 days run from the first
  deletion; if they have passed, it is purged at once, as the hourly pass would (data key destroyed
  first, under the org's purge lock). Purged: deleted with the `deleted_at` the purge recorded, and
  purged now. Restored: if the restored database still has it deleted (deleted before the restore
  point, restored after it), it is restored again, or the purge would destroy it. restoreOrg's checks
  apply except its 30-day window, since the restore being re-applied was made within it: an active
  owner must exist, and past the window its data key must still be there (the restored database's own
  purge may have started on it, and destroys the key first). If either check fails, the step fails
  (in the dry run too) with the date the purge will take it from: restore it by hand, or let it go. An
  org not in the restored database (purged before the restore point, or created after it) needs
  nothing.
- **Each deleted account is deleted again, by profile id.** Its email is gone from the audit trail,
  but every `user.delete_account` event names the account by the pseudonym
  `deleted-user:<profile id>` (actor and target), which has been so since account deletion shipped:
  no past event lacks it. The tool runs `deleteOwnAccount`'s steps for that profile id
  (`reapplyAccountDeletion`), reading the email from the restored row: content moved to an owner,
  personal rows deleted, the email replaced by the pseudonym. As in the person's own deletion, the
  checks and writes commit under the role lock, with the audit log rewrite recorded in
  `pending_audit_rewrites`, and the rewrite runs after commit, outside the lock: the app stays live
  (only the purge is paused) and nothing waits for the scan. If the rewrite fails, the step still
  succeeds (the account is deleted) and the hourly sweep retries the rewrite as above; the email stays
  in the audit log, and the record, until it completes. An account whose deletion committed before
  the restore point but whose rewrite hadn't finished is already deleted in the restored database,
  and its record is restored with it: the sweep finishes it. The same refusal applies: if the restored
  database has the account as the only owner of an active org (its ownership change was after the
  restore point too), that step fails and names the org; make someone else owner there and rerun. A
  dry run doesn't evaluate refusals. Orgs are re-applied before accounts, so an org deleted again no
  longer counts.
- **Access changes** run oldest first before account deletion. Disables block the account
  and conservatively revoke all its restored tokens (including ones issued after an enable) and
  deactivate the share links it created. Removals do the same in their scope, drop memberships and
  mark the profile removed.
  Tenant removals and role changes affect only that org; deployment removals affect every org.
  Later enables/re-adds restore access but never un-revoke tokens. Issue replacements only after
  replay finishes, and do not rerun against live traffic. The last role wins.
  Token revocations match token id and org; share revocations match the truncated SHA-256
  `linkDigest` of link ids in the target session and org, never the raw credential in the export.
  Pending-invite revocations/acceptances prevent an old invite undoing a demotion at sign-in.
  Missing rows are harmless; malformed access events abort planning rather than silently skipping
  a revocation. Access steps are transactional under the role lock, notify access-cache listeners,
  and audit `access.reapply` in their source org. They do not reassign removed users' content.
  Replaying historical state is operator-authorized, not subject to interactive actor/last-owner
  checks: verify active owners before reopening traffic.
- **Deletions are audited** in the deployment org (and an org's own log) by `system:deletion-reapply`, with
  `reapplied: true` in the metadata; a purge is audited as `org.purge`, as always.
- **Idempotent:** what the database already shows (deleted at that time, account already deleted, org
  gone) is left alone. Access steps replay the same state and append recovery audit records;
  rerunning while traffic is blocked, or after a cut-short run, finishes the rest. A failed step does not stop
  the others; the script exits non-zero.
