# Debugging a deployment

Where to look when a query.new deployment misbehaves, what the usual causes
are, and how to reproduce them locally. Commands are given for Docker Compose
([SELF_HOST.md](SELF_HOST.md)) and Kubernetes; any setup that shows the app's
stdout and lets you reach its port and database works the same way.

## 1. Logs

The server logs to stdout only, and lines are tagged by subsystem:
`[health]`, `[org-config]`, `[roles]`, `[setup]`, `[scheduler]`, `[zidane-run]`,
`[slack]`, `[mcp]`, `[provider]`, `[pg-notify]`. Grep for the tag of the
feature that broke.

```bash
docker compose logs app --since 1h                        # Docker Compose
kubectl -n <ns> logs deploy/<app> --since=1h              # Kubernetes: the app
kubectl -n <ns> logs <pod> -c <migrate-container>         # a migration init container
kubectl -n <ns> logs <pod> --previous                     # the run before a crash/restart
```

Bootstrap lines such as `[org-config]` print once at start, so read them from
the history (`--since`) rather than following new output with `-f`.

### Triage on Kubernetes

| Pod status | Usually means | Go to |
|---|---|---|
| `Init:Error` / `Init:CrashLoopBackOff` | A migration init container (`npm run db:migrate`) failed | [Migrations](#migrations-on-deploy) |
| `CreateContainerConfigError` | A ConfigMap or Secret the pod names is missing | [Secrets](#missing-secret-or-env-var) |
| `ImagePullBackOff` / `ErrImagePull` | No image for the tag: the build failed or hasn't finished | Your image build |
| `CrashLoopBackOff` (app container) | The server exits at start, e.g. an invalid `ORG_CONFIG_PACK` | `logs --previous`, [Org config](#org-config-bootstrap-and-pack-sync) |
| `Running` but `0/1` ready | Readiness (`/api/health?probe=ready`) fails: Postgres is unreachable | [Health endpoint](#2-health-endpoint) |

A failed rollout does not take the site down: the Deployment keeps the previous
ReplicaSet's pod serving until the new one comes up clean. So a deployment that
"works" can still be running the old code, with the new pod stuck behind it in
`Init:CrashLoopBackOff`. Check `kubectl get pods` for a second, newer pod.

## 2. Health endpoint

`src/app/api/health/route.ts`. It is unauthenticated in the app
(`src/proxy.ts`). If an auth proxy guards the whole host, a browser already
signed in through it can open `https://<host>/api/health`, or exempt the path
([SELF_HOST.md](SELF_HOST.md#reverse-proxy)); from a terminal, go straight to
the app:

```bash
curl -s http://127.0.0.1:3000/api/health                  # Docker Compose
kubectl -n <ns> port-forward deploy/<app> 3000:3000       # Kubernetes, then the same curl
```

| Request | Checks | Status code |
|---|---|---|
| `?probe=live` | Nothing: the process answers | Always 200 (liveness, startup) |
| `?probe=ready` | Postgres `SELECT 1`, 2 s timeout | 503 when Postgres is down (readiness) |
| no query | Postgres, plus the warehouse when one is configured | 503 only when Postgres is down. A warehouse failure returns 200 `"status":"degraded"` |

The body is `{"status":"ok"|"degraded"|"error","checks":{"db":{"ok":…,"latencyMs":…},"warehouse":…}}`,
where `warehouse` is `{"skipped":true}` when no warehouse is configured, or
when checking the default would start billed compute (MotherDuck, ClickHouse
Cloud, Redshift Serverless, Neon), or when an admin turned the default's
health check off (Settings → Databases → the connection → "Include in the
health check", `healthCheck: false` in org.yaml). Turn it off where the host
doesn't give the engine away: Aurora Serverless v2 with auto-pause (an
`*.rds.amazonaws.com` host, resumed by any connection), or a custom domain or
PrivateLink name in front of one of the engines above. A skipped warehouse says
nothing about whether it works. A default with a `controlPlane` in org.yaml
(Neon: an API key ref, project id and compute endpoint id; ClickHouse Cloud:
key ID and key secret refs, organization id and service id; Redshift
Serverless: AWS access key ID and secret access key refs, region and workgroup
name; Aurora, on a Postgres or MySQL connection: the same AWS refs, region and
DB cluster identifier, read with RDS DescribeDBClusters and then
DescribeDBInstances for its writer instance, or with no writer (a global
database's secondary cluster) for any available instance, where an auto-paused Serverless v2
cluster and instance still report `available`) is not skipped: its compute state is read from the provider's API
instead, and never through a connection. MotherDuck has no `controlPlane` and
stays skipped for good: its REST API (`api.motherduck.com`) only
tells how big a Duckling would be (`GET /v1/users/{username}/instances`), not
whether the account, its database or the Postgres endpoint answers, and it
documents read/write tokens only, which can write data and change Duckling
sizes. A read-scaling token, the connection's default, is not one of them.
Reading which Ducklings run (`GET /v1/active_accounts`) needs an Admin token.
Check a MotherDuck default with the connection test in Settings → Databases,
which runs a query on a Duckling. The check never starts compute: Databricks is
checked through the SQL Warehouses API and BigQuery with a dry run; the
per-engine choices are at the top of the route. It never carries the error itself. That is in the pod log as
`[health] db check failed: …`, `[health] warehouse check failed: …`,
`[health] warehouse control plane check failed: …` or
`[health] warehouse config unusable: …`. The warehouse result, failures included, is
cached for 30 s, so wait 30 s before re-checking after a fix outside the app
(a warehouse settings change bypasses the cache).

## 3. Sentry

query.new does **not** report its own errors to Sentry: `package.json` has no
`@sentry/*` SDK, and the server log is the only record of a server error. The
`SENTRY_PAT`, `SENTRY_ORG_SLUG` and `SENTRY_API_URL` settings belong to the
agent's `search_sentry` tool (`src/lib/agent/tools/sentry.ts`), which
searches your Sentry org for users' questions; it is not monitoring for this
app. The env settings apply only while the stored org config has no
`integrations.sentry` section: that section wins. When the tool fails, check
it first.

## 4. Common failure modes

### Migrations on deploy

Run `npm run db:migrate` (`scripts/migrate.mjs`) before the app starts: the
self-host entrypoint does it in the app container; on Kubernetes, an init
container with the same image and env as the app does. The script:

- serializes concurrent deploys with an advisory lock (waits up to 5 min, in
  practice for the other migrator's whole migration). It polls for the lock
  outside any transaction, so a waiting migrator holds no snapshot that a
  concurrent index build would have to wait for. Older builds
  still wait inside a transaction, so while one of them starts during a build,
  a `deadlock, retrying` warning is expected: the build is retried;
- applies consecutive ordinary migrations in **one transaction** and rolls them
  back on any error, with `lock_timeout = 10s` and `statement_timeout = 120s`.
  DDL on a busy table fails fast rather than queueing behind live traffic. A
  lock timeout in the log means retry, or split the migration;
- runs a migration whose first line is `-- migrate:per-statement` one statement
  at a time, each committed on its own (`lock_timeout = 900ms`, retried on lock
  timeouts and deadlocks), so it never holds several tables' locks. Each of its
  statements must be safe to re-run, even after later ones: never drop and
  recreate the same object. `VALIDATE CONSTRAINT` gets `10s` / `30min`;
- runs `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY` (allowed only in a
  per-statement migration, alone in its chunk, schema-qualified) outside a
  transaction, with `lock_timeout = 5min` and `statement_timeout = 30min`.
  Before a build it drops an `INVALID` index of the same name that an
  interrupted build left behind, since `IF NOT EXISTS` would keep it. A build
  that always needs over 30 min never finishes: build that index by hand, and
  first take the migrator lock in the same psql session with
  `SELECT pg_advisory_lock(hashtext('query-new:database-migrations'));`.
  Restarting migrators then wait instead of dropping the build as `INVALID`. The
  session lock adds no snapshot for the build to wait on. Release it with
  `pg_advisory_unlock` (or end the session) once the index is valid.

CI runs `node scripts/migrate.mjs --check` (same as `npm run db:check`), which
validates the journal and snapshots without a database, and then migrates an
empty Postgres as a non-superuser (next section). Neither has your production
data, so a migration can still fail against real rows. To see what a database
has applied, compare it with the `when` values in
`drizzle/meta/_journal.json`:

```sql
SELECT id, hash, to_timestamp(created_at / 1000) AS applied_at
FROM drizzle.__drizzle_migrations ORDER BY created_at;
```

#### Migrating as a non-superuser

A production deployment should migrate and serve as a role that is not a
superuser, as on RDS, whose master user isn't one. Local checks, and every
database built with `createdb -U postgres`, migrate as the `postgres`
superuser. A migration that needs superuser passes those and fails only in
production: a `SET "app.org_bypass"` clause on a function, for example, fails
there with `permission denied to set parameter "app.org_bypass"` (42501).

`scripts/db/non-superuser-roles.sql` creates `query_owner` as a stand-in for
such a role, modelled on the RDS master user: `NOSUPERUSER CREATEROLE
CREATEDB NOBYPASSRLS`, member of `query_rds_superuser` (`pg_checkpoint`,
`pg_monitor`, `pg_signal_backend`, `pg_use_reserved_connections`, as RDS
grants `rds_superuser`), and owner of the database. To compare with your
real role, on production:

```sql
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls,
  ARRAY(SELECT b.rolname FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid WHERE m.member = r.oid) AS member_of
FROM pg_roles r WHERE rolname = current_user;
```

`scripts/db/non-superuser-check.mjs` drops and creates a scratch database as
the superuser, applies the roles script, checks that `query_owner` has neither
`SUPERUSER` nor `BYPASSRLS`, then runs `scripts/migrate.mjs` as `query_owner`:
fresh, again (a no-op), and `--check`. With `--suites` it also runs every
`*.db.test.ts` suite (all `*_DB_TESTS` flags set) as `query_owner`, the way the
app connects in production. CI's `migrations-check` job runs it without `--suites`.

```sh
ADMIN_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
  node scripts/db/non-superuser-check.mjs query_nonsuper --suites
```

The RLS suite (`src/lib/db/rls-enforce.test.ts`) still needs a superuser: it
seeds rows after `FORCE ROW LEVEL SECURITY`, which applies to the table owner
too, so as `query_owner` its seeding fails with `new row violates row-level
security policy`. Run it as in
[Row-level security](#row-level-security).

A failure prints the migration it stopped at and the error. Fix the migration
so it needs no more than the owner has: for example `set_config(…, true)` in
the function body instead of a `SET` clause on a custom parameter.

#### Renumbering a migration

When a PR's migration number is taken on main, `drizzle-kit generate` gives the
renumbered migration a new `when`. A database shared by several builds (a
staging or preview database) may already have applied the PR's version under
its old `when`, and then runs it again.

- Keep the original `when` in the new journal entry if it still sorts after
  main's last entry: that database then sees it as applied.
- Otherwise make the migration safe to re-run: `CREATE TABLE IF NOT EXISTS`,
  `CREATE INDEX IF NOT EXISTS`, and each `ADD CONSTRAINT` in a
  `DO $$ BEGIN … EXCEPTION WHEN duplicate_object THEN null; END $$;` block
  (`0071_session_plans.sql`). A production database that runs only
  main applies the migration once either way.

### Missing secret or env var

On Kubernetes, a ConfigMap or Secret the pod names but that doesn't exist
stops it at `CreateContainerConfigError`. If secrets come from an external
store (External Secrets Operator), check the ExternalSecret's status, not just
whether the Secret exists:

```bash
kubectl -n <ns> get externalsecret                     # STATUS should be SecretSynced
kubectl -n <ns> describe externalsecret <name>
```

A key listed in the manifest but missing in the store fails the sync: a new
Secret is never created, and an existing Secret usually keeps its old values.
With Docker Compose, the whole `selfhost/.env` is the app's environment; see
[SELF_HOST.md](SELF_HOST.md#environment).

### Org config bootstrap and pack sync

At start, `src/instrumentation.ts` validates the pack named by
`ORG_CONFIG_PACK` (a pack under the packs directory, `QN_PACKS_DIR`). A
missing or invalid pack fails the start (`CrashLoopBackOff` on Kubernetes).
After that check, start-up runs
`bootstrapOrgConfigPack()` (`src/lib/org-config/bootstrap.ts`) in the
background. That writes the pack into `app.org_config_versions` when the store
is empty, or when the latest version was written by the pack
(`created_by = 'bootstrap:pack'`) and the files have changed since.

A value that is not a pack name (a path, or one with `..`) is not checked at
start: it logs `[org-config] ORG_CONFIG_PACK="…"
is not a pack name under the packs directory; the prompts ignore it`, but the pack bootstrap
still reads it as a path, so a missing or invalid one shows up as
`Pack bootstrap failed` (below) instead of failing the start. Once an admin
has saved, or a newer build's pack is stored, the pack bootstrap never reads
the path. The role seeding that runs after it still reads the path while no
owner exists, so a missing directory also logs `[roles] Bootstrap failed`
(`…no pack directory at …`).

Look for:

| Log line | Meaning |
|---|---|
| `[org-config] Seeded org config version N from …` | Empty store, pack written |
| `[org-config] Updated org config to version N from …` | A pack change shipped and was applied |
| `[org-config] Not updating org config version N from the pack: …newer…` | A newer build's pack is stored; this build leaves it alone |
| `[org-config] Pack bootstrap failed: …` | Database or pack error. The app still runs on whatever is stored |
| `[roles] Bootstrap failed: …` | Owner/admin seeding from the pack's `roles.yaml` failed |

**No line at all** means nothing changed (the pack files match the latest
version, the common case), `ORG_CONFIG_PACK` is unset, or an admin saved the
latest version. In the last case pack changes are never applied: the "my
pack change didn't show up" case. Check `created_by` of the
latest version in **Settings → Admin → Config history**, or:

```sql
SELECT version, created_by, note, schema_version, created_at
FROM app.org_config_versions ORDER BY version DESC LIMIT 5;
```

Then make the change in Settings instead, or import the pack files as a new
version with `PUT /api/admin/org-config` (example in
[SELF_HOST.md](SELF_HOST.md#set-up)). A production store has to be fixed by an
admin. The rules for adding, renaming or reinterpreting config keys are in
`CLAUDE.md` and [ORG_CONFIG.md](ORG_CONFIG.md).

Builds that share one database (previews of several branches, say) share its
org config too: a version written by a newer build is read leniently by older
ones (`[org-config] version N was saved by a newer build…`), two builds
shipping different pack files overwrite each other's config on every start,
and an admin save on any of them stops pack sync for all.

### Warehouse connectivity

1. `GET /api/health` (section 2): `warehouse.ok: false` plus the matching
   `[health]` log line.
2. **Settings → Admin → Databases → Edit → Test connection** checks each step
   separately: the secret resolves, sign-in, `SELECT 1`, the warehouse,
   database and schema, and whether the role is read-only
   ([SNOWFLAKE_SETUP.md](SNOWFLAKE_SETUP.md#what-the-connection-test-checks)).
3. A stored `warehouse` section wins and **never falls back** to the
   `SNOWFLAKE_*` env (`src/lib/warehouse/adapters/snowflake/resolve.ts`). An unresolvable
   `secretRef` raises a `WarehouseConnectionError` that names the reference.
   With no stored section, the env needs `SNOWFLAKE_ACCOUNT`,
   `SNOWFLAKE_USERNAME` and `SNOWFLAKE_TOKEN` or
   `SNOWFLAKE_PASSWORD`; without them the warehouse check is skipped.
4. Sign-in refused from the server but fine from your laptop (or the reverse):
   check the Snowflake network policy
   ([SNOWFLAKE_SETUP.md](SNOWFLAKE_SETUP.md#4-network-policy)) and whether the
   token has expired.

### `EMFILE` in local dev

On macOS, `next dev --webpack` can exhaust file watchers:
`Watchpack Error (watcher): Error: EMFILE: too many open files, watch`, and
then edits stop reloading. Switch the watcher to polling:

```bash
WATCHPACK_POLLING=true npm run dev
```

## 5. Reproducing locally

Point local writes at a local database, never at a shared or production one.

```bash
cp .env.local.example .env.local        # DATABASE_* match the README's local Docker Postgres; migrate a fresh database, not one db:push built
npm install
npm run db:migrate                      # what a deploy runs (not db:push)
npm run dev                             # add WATCHPACK_POLLING=true on EMFILE
curl -s localhost:3000/api/health
```

- **Clean-database migration or pack bootstrap**: create an empty database and
  point one run at it. Shell env beats `.env.local`, and `DATABASE_URL` beats
  the discrete `DATABASE_*` variables: if `.env.local` sets `DATABASE_URL`,
  comment it out for these steps (and the Docker one below), or the
  `DATABASE_NAME` / `DATABASE_HOST` overrides are silently ignored.

  ```bash
  createdb querynew_repro   # the README's Docker Postgres: docker exec query-postgres createdb -U querynew querynew_repro
  DATABASE_NAME=querynew_repro npm run db:migrate
  DATABASE_NAME=querynew_repro ORG_CONFIG_PACK=acme npm run dev
  ```

  With `.env.local.example`'s `ORG_CONFIG_PACK=acme`, the local database
  gets the example pack in `packs/acme`: its sign-in domains (dev login as an
  `@example.com` address), its warehouse connection (with your
  `SNOWFLAKE_ACME_TOKEN`) and no `llm` section, so runs use `LLM_PROVIDER`.
  To reproduce your deployment instead, name your pack, with `QN_PACKS_DIR`
  pointing at your packs directory.
- **The production image**: `npm run build` catches build errors, but only the
  Docker image has the standalone layout, the RDS CA bundle and the prefetched
  Pyodide wheels that production runs with:

  ```bash
  docker build -t query-new .
  docker run --rm -p 127.0.0.1:3000:3000 --env-file .env.local -e DATABASE_HOST=host.docker.internal query-new
  ```

  The image starts `node server.js` with `NODE_ENV=production` and does not
  migrate, so run `npm run db:migrate` first. Keep the port on `127.0.0.1`: the
  dev login below checks no identity ([SELF_HOST.md](SELF_HOST.md#sign-in)).

  Signing in: once a stored config lists sign-in methods, a production build
  offers the email-only dev login only when `AUTH_DEV_LOGIN=true` **and** that
  config lists it (`packs/acme` does). A pack that lists only
  `trusted-header`, as one behind an auth proxy would, shows no way in with
  `AUTH_DEV_LOGIN=true` alone. First run `npm run dev` on the same database
  (outside production dev login is always offered), sign in as an admin, and
  add **Email only (development)** under **Settings → Admin → Company &
  sign-in**. Then add `-e AUTH_DEV_LOGIN=true` to the `docker run`. That save is
  an admin save, so the pack stops syncing into that database
  ([Org config](#org-config-bootstrap-and-pack-sync)).
- **Something only the deployment has** (its database's data, its env): reach
  the app directly (`kubectl port-forward`, or the host port), and send
  `X-Forwarded-Host` and `X-Forwarded-Proto` for host-dependent output.
  That skips the reverse proxy, any auth proxy and TLS, so it can't reproduce a
  proxy, certificate or sign-in header problem: check those on the real host.

### Row-level security

Migration `0075_rls_policies` adds an `org_isolation` policy to the 24 root
tables with `org_id` (`warehouse_query_log`, `session_plans`, `org_config_proposals` and `session_reads` included), but does not enable RLS,
so deployments are unaffected.
`DB_RLS=enforce` (the default is `off`) makes the app pool scope every
transaction to the current org (`src/lib/db/rls.ts`, `src/lib/db/org-context.ts`).
Only the opt-in test suite runs that way. Point it at a migrated, throwaway
database as a superuser:

```sh
RLS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/query_1375 \
  npx vitest run src/lib/db/rls-enforce.test.ts
```

It creates the role `query_app_rls`, enables and forces RLS, and seeds two
orgs. The app connects as that role; if the server connects it as a superuser
or a `BYPASSRLS` role instead (PGlite always connects as its superuser), every
test fails, naming the cause. When it finishes it undoes all of that. A run
that crashes can leave RLS enabled. Rerun the suite to clean up. Without the
variable it is skipped.
