# Self-hosting

`selfhost/` runs Query with Docker Compose: the app, Postgres 16, and
optionally Caddy for HTTPS. The app image is the `runner` target of the root
`Dockerfile`, built locally.

| File | Purpose |
| --- | --- |
| `selfhost/docker-compose.yml` | Services `db` (Postgres 16, no host port), `app`, and `caddy` (profile `tls`) |
| `selfhost/.env.example` | Deploy-level settings; copy to `selfhost/.env` |
| `selfhost/Caddyfile` | HTTPS for `APP_URL`, proxying to the app |
| `scripts/selfhost-entrypoint.sh` | Container start: `node scripts/migrate.mjs`, then `node server.js` |

A Kubernetes deployment can skip the entrypoint: migrate in an init container
(`node scripts/migrate.mjs`, same image and env) and start the image's default
`node server.js`.

## Install

Needs Docker with Compose v2 and a clone of this repository.

```sh
cd selfhost
cp .env.example .env
# Fill in APP_URL, AUTH_SECRET, ENCRYPTION_SECRET and DATABASE_PASSWORD;
# generate each secret with: openssl rand -hex 32
docker compose up -d --build                 # app on 127.0.0.1:3000
docker compose --profile tls up -d --build   # or: Caddy on :80/:443 for APP_URL
curl -s http://127.0.0.1:3000/api/health     # {"status":"ok",...}
```

On start the app applies every pending migration (`Applied N migrations.` in
`docker compose logs app`), then serves. A fresh database is migrated from
scratch; later starts print `Database migrations are already up to date.`

- **Upgrade:** `git pull`, then the same `up -d --build`. Migrations run on start.
- **Backup:** `docker compose exec -T db pg_dump -U querynew -d querynew --clean --if-exists > ~/querynew-backup.sql`
  (`-T`: no TTY, which would mangle the dump), and keep `ENCRYPTION_SECRET`:
  without it the org secrets in the dump cannot be decrypted. Write the dump
  outside the checkout: the image build copies the whole repository.
- **Restore:** export audit history from every org before restoring, as described in
  [DATA_DELETION.md](DATA_DELETION.md#backups-and-point-in-time-recovery).
  First check the dump is complete:
  `tail -n 10 ~/querynew-backup.sql | grep -q '^-- PostgreSQL database dump complete$' && echo complete`.
  A dump cut short can restore without any error yet leave tables partly
  filled, for example when it ends between rows of a `COPY`. Keep the app
  stopped until access revocations are re-applied (pausing purge is not enough). Then
  `docker compose stop app`,
  `docker compose exec -T db psql -U querynew -d querynew -v ON_ERROR_STOP=1 --single-transaction < ~/querynew-backup.sql`.
  Run `npx tsx scripts/reapply-deletions.ts <export files>` and then the same
  command with `--apply` against the restored database. Inspect all outcomes;
  start with `docker compose start app` only after replay succeeds. `--clean` makes the dump drop and recreate
  what it contains; `--single-transaction` rolls all of it back if any
  statement fails, leaving the database as it was.
- **Remove:** `docker compose down` keeps the data volume; `down -v` deletes it.
- **First sign-in:** the first start prints a one-time setup link
  (`docker compose logs app | grep setup`). Open it to become the install's
  owner ([First owner](#first-owner)), then follow [Set up](#set-up). Set up
  a [sign-in method](#sign-in-method) first, or right after.
- **Snowflake:** the app needs a read-only role and a service user:
  [SNOWFLAKE_SETUP.md](SNOWFLAKE_SETUP.md). Security model, including what
  org-config admins can do: [SECURITY.md](SECURITY.md).

### Sign-in method

The setup link signs the first owner in once. Until Company & sign-in is
saved, the install then admits only the owner, by exact address, with the
`AUTH_*` methods in `selfhost/.env`, and there are none by default: sign
out, or let the session lapse, and nobody can sign in. Company & sign-in also
refuses to save without a method that works for you ("No sign-in method would
be available after saving"), and Databases, LLM and the other admin pages
refuse until it is saved. Before the first start or right after setup, set
one up in `selfhost/.env` and apply it with `docker compose up -d` (a
`restart` doesn't reread `.env`):

- **Email link:** `EMAIL_PROVIDER=smtp` with `SMTP_URL` (or `SMTP_HOST`
  and the rest), or `EMAIL_PROVIDER=resend` with `AUTH_RESEND_KEY`, and
  `EMAIL_FROM` ([Email](#email)). Then, still in the setup link's session,
  open Company & sign-in, **Add sign-in method**, pick **Email link**, and
  save. It counts only once saved: with nothing saved, an email sender alone
  signs nobody in.
- **OIDC or Google:** register `<APP_URL>/api/auth/callback/oidc` (or
  `/google`) as the redirect URI with the identity provider, and set
  `AUTH_OIDC_ISSUER`, `AUTH_OIDC_ID` and `AUTH_OIDC_SECRET` (or
  `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`). The owner can sign in with it
  at once, and Company & sign-in saves with no method listed: a stored config
  that lists none uses these.

Locked out anyway: [Locked out before sign-in is saved](#first-owner).

### Environment

`selfhost/.env` holds what the deployment needs. Sign-in comes from the org
config (see [Sign-in](#sign-in)); the `AUTH_*` provider variables listed in
`.env.local.example` only apply while nothing is stored, or when the config
lists domains but no providers. Integration credentials are env too, while the
LLM provider and the warehouse can come from either (see the last section).

Compose interpolates `$` in `.env` values, so a secret containing `$` is
silently changed: write `$$` or single-quote the value. `openssl rand -hex 32`
never produces one.

| Variable | Required | Purpose |
| --- | --- | --- |
| `APP_URL` | yes | Public base URL, no trailing slash. Links in Slack messages; sign-in callbacks (`AUTH_URL`); Caddy's site address with `--profile tls`. MCP results link to the host the request arrived on (`X-Forwarded-Host`/`Host`, see [Forward the host](#reverse-proxy)), and use `APP_URL` only when there is none. |
| `TRUSTED_APP_HOSTS` | no | Comma-separated hosts, besides `APP_URL`'s, that links other people receive (mention DMs, the agent's links in papers and chat) may be built from. `*.example.com` matches any subdomain. Any other request host is treated as forged and replaced with `APP_URL`. |
| `AUTH_SECRET` | yes | Signs session cookies. `openssl rand -hex 32`. A production start refuses the example values; under 32 characters logs a warning. |
| `ENCRYPTION_SECRET` | yes | Key material for the org secrets store, at least 32 characters (enforced on use). Generate: `openssl rand -hex 32`. Do not replace an existing short key without the [upgrade/rotation procedure](SECURITY.md#secrets); keep the old value as the decrypt-only secondary until backfill and rewrap complete. |
| `ORG_DATA_KEYS` | no | `on` encrypts each org's secrets under a data key of its own, wrapped by `ENCRYPTION_SECRET`. Default `off`, since older versions can't read them; see [SECURITY.md](SECURITY.md#secrets) for turning it on, the backfill and key rotation. |
| `ENCRYPTION_SECRET_SECONDARY` | no | Only while rotating `ENCRYPTION_SECRET`: the other secret, accepted for decrypting, never for encrypting ([SECURITY.md](SECURITY.md#secrets)). |
| `DATABASE_PASSWORD` | yes | Password of the bundled Postgres, applied when its volume is first created. |
| `BOOTSTRAP_ADMIN_EMAIL` | no | Email that becomes the first owner, on any domain; the setup link signs in as it (see [First owner](#first-owner)). Unset: the setup link asks for the owner's email. |
| `ORG_CONFIG_PACK` | no | Seed the org config, and optionally roles, from the pack `<name>` under the packs directory or from a mounted path (see [Org configuration](#org-configuration)). Unset, nothing is seeded: a fresh install, which admits nobody until its first owner uses the setup link printed at start (see [First owner](#first-owner)). |
| `QN_PACKS_DIR` | no | The packs directory: where a bare pack name in `ORG_CONFIG_PACK`, `DEMO_ORG_PACKS` and `EVAL_PACK` resolves. Absolute, or relative to `/app`. Default `/app/packs`, the packs built into the image. Deployment config only; no request can change it (see [Org configuration](#org-configuration)). |
| `EMAIL_PROVIDER`, `EMAIL_FROM` | no | The deployment's email sender (see [Email](#email)). Unset: no email. |
| `ORG_DELETION_PURGE` | no | `paused` stops the hourly purge of deleted orgs. Only while recovering a backup: set it before starting the app on the recovered database, unset it once `scripts/reapply-deletions.ts` has run ([DATA_DELETION.md](DATA_DELETION.md#backups-and-point-in-time-recovery)). Any non-blank value pauses, so a typo pauses rather than purges. Unset or blank: the purge runs. |
| `QN_MODE` | no | Runtime mode. `server`, the default (unset or blank), is this install. `desktop` is reserved for a desktop shell: it will turn off the Slack bot, email, public sharing and multi-tenant features, and change sign-in, the host policy and the scheduler (`src/lib/mode/capabilities.ts`; not wired yet, so today it changes nothing but the start check). Any other value fails the start. Leave it unset. |
| `DB_POOL_MAX`, `DB_LOCK_POOL_MAX` | no | Postgres connections the app opens at most: the app pool (default `10`) and the advisory-lock pool that scheduler jobs and org exports hold for their whole run (default `20`). With a fixed 12 for scheduled checks that is 42 by default, against the bundled Postgres's `max_connections` of 100. A value that is not an integer, or is below 2, fails the start: the error is logged and every request, `/api/health` included, gets 500. Size `DB_LOCK_POOL_MAX` for everything that shares it: up to 3 org exports at once each hold a lock connection while they stream, the scheduler's periodic passes each hold one for their whole run (5 start together on the first tick of every hour and after every start, 6 at 03:00 and 14:00 UTC, and all 7 on the first tick after a start at or after 14:00 UTC), and the org-deletion pass takes a second one per org. A job that waits 10 s for one fails until a later tick. |
| `APP_PORT`, `APP_BIND` | no | Host port and address of the app (default `127.0.0.1:3000`). Keep `APP_BIND` on loopback; see [Reverse proxy](#reverse-proxy). |
| `TRUST_CLIENT_IP_HEADERS` | no | `true` (the compose file's default) reads the client IP from `X-Real-IP`, else `X-Forwarded-For`, for the per-IP sign-in limits and the MCP audit log. Only behind a proxy that overwrites both on every request; see [Reverse proxy](#reverse-proxy). Anything else: no client IP is read, so per-IP limits are off (the per-address ones stay), and the app warns once when it ignores an `X-Real-IP`. |

The compose file sets the database connection (`DATABASE_HOST=db`, no TLS
inside the compose network), `AUTH_TRUST_HOST=true` and `AUTH_URL` to
`APP_URL`. The whole `.env` is passed to the app, so variables named by
`env:` secret refs can be added there. Keep `AUTH_DEV_LOGIN` unset on reachable
installs: `true` explicitly enables identity-free login even in this production
image. Dev login is otherwise automatic only with `NODE_ENV=development`,
never with an unset or unknown mode.

`APP_URL` is required by Compose before startup; custom deployments must also
set it and `AUTH_URL` explicitly to their public origin. Do not rely on the
production display-link fallback as a self-host origin. Privileged support
and impersonation cookies use the auth URL and trusted forwarded request
schemes; either HTTPS signal keeps Secure, not the image's `NODE_ENV`. Use HTTPS
except for local testing. See
[session cookies and request origins](SECURITY.md#session-cookies-and-request-origins).

`AUTH_URL` makes next-auth rewrite every auth request's origin to `APP_URL`,
so sign-in callbacks and redirects never follow a client-sent `Host`. It also
means sign-in only completes on `APP_URL`: opened at `http://127.0.0.1:3000`,
pages and `/api/health` work, but signing in redirects to `APP_URL`, where
the session cookie set on `127.0.0.1` does not apply. To try the bundle
locally without a domain, set `APP_URL=http://localhost:3000` and open that.

## Reverse proxy

Caddy (`--profile tls`) already meets these. With your own proxy:

- **Keep the app port on loopback.** `APP_BIND` stays `127.0.0.1` unless the
  app sits behind a proxy that overwrites, on every request, `Host`,
  `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-For`, `X-Real-IP` and the header
  named by `AUTH_TRUSTED_HEADER` if set. A client that reaches the app directly
  can send any of them.
- **`TRUST_CLIENT_IP_HEADERS` vouches for the client IP.** The compose file
  sets it to `true`, since Caddy sets `X-Real-IP` to the peer and the loopback
  `APP_BIND` keeps clients from going around it. Keep it only while that holds:
  set it to `false` in `selfhost/.env` if clients can reach the app without a
  proxy that overwrites `X-Real-IP` and `X-Forwarded-For`, or a client could
  pick a fresh address for every request. A deployment outside this compose
  file must set it itself.
- **`AUTH_TRUSTED_HEADER` hands identity to the proxy.** With a
  `trusted-header` provider (in `auth.providers`, naming the same header), the
  app signs in whoever that header (e.g. `X-Auth-Request-Email`) says, on an
  allowed domain, with no other check (`src/lib/auth/providers.ts:197`).
  Setting the variable is the deployment vouching for the proxy: a configured
  `trusted-header` is ignored without it. Use it only behind an auth
  proxy (oauth2-proxy, ingress-nginx `auth-response-headers`) that sets the
  header itself and drops any copy from the client; a header that arrives twice
  is refused. The bundled Caddy is not an auth proxy: it drops
  `X-Auth-Request-Email`, `X-Auth-Request-User`, `X-Forwarded-Email`,
  `X-Forwarded-User` and the header `AUTH_TRUSTED_HEADER` names from every
  request, so trusted-header sign-in never works through it. Don't set it with
  `--profile tls`.
- **Serve HTTPS.** The workbench runs code in the browser with WebContainers,
  which need `SharedArrayBuffer`, which browsers only allow on a secure
  (HTTPS or localhost), cross-origin-isolated page.
- **Pass the isolation headers through.** The app sets
  `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: credentialless` on every non-`/api/` page
  (`next.config.ts:37`). Don't strip or override them, and don't put the app
  in a frame or behind a login page on another origin that would break
  isolation. Without them the workbench reports that the page is not
  cross-origin isolated (`src/lib/webcontainer/runtime.ts:141`); chat still
  works.
- **`/mcp` must not sit behind SSO.** MCP clients (Claude) authenticate with
  a bearer token and cannot follow a login redirect. If an auth proxy guards
  the host, exempt `/mcp`; the route checks its own tokens and returns 401
  without one (`src/proxy.ts:70`, `docs/MCP_SERVER.md`).
- **`/api/health` is unauthenticated** (`src/proxy.ts:75`); exempt it too if
  external monitors should reach it. `?probe=live` checks the process,
  `?probe=ready` the database.
- **Don't buffer or time out long requests.** Chat, run events and
  notifications are server-sent event streams, and an analysis can hold a
  request open for up to 15 minutes. Disable response buffering and allow at
  least 900s read timeouts (nginx: `proxy_http_version 1.1`,
  `proxy_buffering off`, `proxy_read_timeout 3600`).
- **Forward the host.** Keep `Host` (or set `X-Forwarded-Host` and
  `X-Forwarded-Proto`): links shown in the app and in MCP results use it.
  Sign-in uses `APP_URL` (`AUTH_URL` in compose) instead.

## Org configuration

A new install starts with an empty org config; a feature driven by it stays
hidden until its section is set (see the last section for what is not yet
driven by it). Field reference:
[ORG_CONFIG.md](ORG_CONFIG.md); a complete example:
`examples/org-config/minimal/`.

Database connections other than Snowflake may reach private networks
(10.x, 172.16–31.x, 192.168.x, `*.internal`, a Compose service name such as
`db`) in a single-tenant install. Loopback is refused in every install,
`localhost` included: reach a database on the Docker host through its
network address or `host.docker.internal`, not `localhost`. The same holds
for the other hosts set in Settings or org config: `llm.baseUrl`, an OIDC
issuer, Sentry's and incident.io's `apiUrl`, a pack connector's URL held
in a secret and the SMTP host (a mail relay on the Docker host too). Hosts set in the deployment's env
(`SMTP_HOST`, `AUTH_OIDC_ISSUER`, `BEDROCK_BASE_URL`, …) aren't checked. See
[SECURITY.md](SECURITY.md) (Connection hosts, Other hosts an admin picks).

### Set up

Everything below can be done in Settings; no pack or import is needed. After
the setup link ([First owner](#first-owner)) signs you in, you land in
Settings → Admin → Company & sign-in, and the home page lists what is left
under **Finish setup** until each step is done:

1. **Company & sign-in**: your company name, the email domains that may sign
   in, and how (see [Sign-in](#sign-in)). Saving stores the install's first
   org config version; the other settings pages refuse until it exists. It
   refuses a save that would lock you out, so add a sign-in method that works
   for you first. A consumer email domain (gmail.com, outlook.com, ...; the
   list is `src/lib/auth/consumer-email-domains.ts`) is never prefilled and
   saves only with **Allow anyone with an address on ... to sign in** ticked
   (`allowConsumerDomain: true`), since it admits everyone there. A stored
   config admits by domain only, so an owner on a personal address keeps
   signing in only by allowing that whole domain: use a company address for
   the setup link (or `BOOTSTRAP_ADMIN_EMAIL`) to avoid it.
2. **Databases** (Settings → Admin → Databases): the connections queries run
   on, Snowflake's in [SNOWFLAKE_SETUP.md](SNOWFLAKE_SETUP.md).
3. **LLM** (Settings → Admin → LLM): provider, key and models. Before the
   draft: without an LLM it has no descriptions, routing rules, knowledge or
   starter questions. Already done when the deployment env provides one.
4. **Draft org config** (Settings → Draft org config): drafts the catalog,
   semantic layer and knowledge from the warehouse for you to review and apply.
   Its company details treat a consumer email domain as step 1 does: not
   prefilled, and applied only with the same box ticked. Once a config is
   saved, **Check for new tables** proposes only what it lacks; what you leave
   out when saving is remembered (`onboarding.dismissedChanges` in org.yaml)
   and not proposed again until you bring it back under **Dismissed proposals**.
   A build from before this feature refuses to save an org.yaml holding that
   section, so before rolling back to one, bring every proposal back there.

Importing a config through the API, or seeding one from a pack, does the same
in one step.

The config is four files (`org.yaml`, `semantic.yaml`, `knowledge.md`, and
`evals.yaml`, the org's eval cases: [EVALS_YAML.md](EVALS_YAML.md)) stored as versions in the database. Admin APIs (admin session required):

| Call | Effect |
| --- | --- |
| `GET /api/admin/org-config` | Export the current version |
| `PUT /api/admin/org-config` | Import `{orgYaml, semanticYaml, knowledgeMd, evalsYaml, note}` as a new version; validated, 400 with the issues if invalid; 409 if someone saved while it was checked. Omitted files are stored empty, except `evalsYaml`: omitted, the current one is kept. 400 if org.yaml newly names `asset:logo` or `asset:favicon` before one is uploaded (one the current version already names isn't checked). |
| `GET /api/admin/org-config/versions` | List versions |
| `PUT /api/admin/org-knowledge` | Replace only `knowledge.md`: `{knowledgeMd, version}`. Saved like `PUT /api/admin/org-config/files/knowledge.md` (audited as `org_config.file_save`; saved over versions since `version` that left `knowledge.md` alone, with `rebasedFrom` set; 409 with `reason: "conflict"` if one changed it). Text already the latest returns that version with `unchanged: true`, but a 409 conflict takes precedence over `unchanged`: replaying a save that succeeded with its original `version` gets a 409. |
| `GET /api/admin/org-config/files` | The current version's files, for Settings → Admin → Config files |
| `PUT /api/admin/org-config/files/<org.yaml\|semantic.yaml\|knowledge.md\|evals.yaml>` | Replace that one file: `{content, expectedVersion, note?}`. The others are kept as the latest version has them. If versions landed since `expectedVersion` without changing this file, it is saved over the latest; if one changed it, 409 with `reason: "conflict"` and both texts. org.yaml gets the import's sign-in, LLM and uploaded-image checks (confirm with `allowSelfLockout`, `allowConsumerDomain`, `allowOffHostKey`). Audited as `org_config.file_save`. |
| `POST /api/admin/org-config/validate` | `{file, content}`: the issues (file, path, line, message) saving that file would raise; saves nothing |
| `GET /api/admin/org-config/versions/<n>?against=previous\|current` | Per-file diff of version `n` against the one before it or the current one, whether it can be restored, and the consumer email domains a restore would need confirmed |
| `POST /api/admin/org-config/versions/<n>/restore` | Save version `n`'s files again as a new version (`{"expectedVersion": <current>}`; 409 if someone saved since). Refused if they no longer validate or were saved under a newer schema. When its `org.yaml` differs from the current one, it runs the checks a save of `org.yaml` runs, against the current version, with the same refusals and the same confirmations (`"allowSelfLockout"`, `"allowConsumerDomain"`, `"allowOffHostKey"`). Settings → Admin → Config history does the same. |
| `GET /api/admin/org-secrets` | List secret names (never values) |
| `PUT /api/admin/org-secrets/<name>` | Store `{"value": "..."}`, encrypted with `ENCRYPTION_SECRET` |
| `DELETE /api/admin/org-secrets/<name>` | Remove a secret |

Secrets never go into the YAML: a field such as `clientSecretRef` holds
`secret:NAME` (from the secrets API) or `env:NAME` (a variable in
`selfhost/.env`). Example import:

```sh
curl -X PUT https://query.example.com/api/admin/org-secrets/oidc-client-secret \
  -H 'Content-Type: application/json' -H 'Cookie: <your session cookie>' \
  -d '{"value": "..."}'
jq -n --rawfile orgYaml org.yaml --rawfile semanticYaml semantic.yaml \
      --rawfile knowledgeMd knowledge.md --arg note "initial config" \
      '{orgYaml: $orgYaml, semanticYaml: $semanticYaml, knowledgeMd: $knowledgeMd, note: $note}' \
  | curl -X PUT https://query.example.com/api/admin/org-config \
      -H 'Content-Type: application/json' -H 'Cookie: <your session cookie>' --data @-
```

Alternatively mount a pack (a directory with `org.yaml` and optionally
`semantic.yaml`, `knowledge.md` and `evals.yaml`) and name it in `ORG_CONFIG_PACK`.
A bare name such as `acme` means `<name>` under the packs directory:
`QN_PACKS_DIR` (absolute, or relative to `/app`), by default `packs/` in the
image (`src/lib/org-config/pack.ts:22`). Anything else is a path, relative to
`/app`, the app's working directory in the container.

[PACKS.md](PACKS.md) describes what a pack holds and how to check one.

The packs directory is the way to go: mount yours and name the pack. With the
pack at `selfhost/packs/my-org`, in `selfhost/docker-compose.yml`, under `app`:

```yaml
    volumes:
      - ./packs:/packs:ro
```

and in `selfhost/.env`:

```sh
QN_PACKS_DIR=/packs
ORG_CONFIG_PACK=my-org
```

Version notes and logs then name the pack by its directory
(`Seeded org config version 1 from /packs/my-org`). A pack named this way is
also what the prompts render from until the config is seeded (below), and
`DEMO_ORG_PACKS` names its packs the same way. Unset `QN_PACKS_DIR` reads the
packs in the image, as before it existed.

To build your packs into the image instead, put the directory in the build
context and pass `--build-arg PACKS_DIR=my-packs`. The build compiles in no
pack's connectors unless `--build-arg CONNECTOR_PACK=<pack>` names one there
(default `none`, right for a directory of YAML-only packs).

A path pack works too, under `app`:

```yaml
    volumes:
      - ./my-pack:/app/my-pack:ro
```

and in `selfhost/.env`: `ORG_CONFIG_PACK=./my-pack`. On every start the
app writes the pack into an empty store (`Seeded org config version 1 from
./my-pack`), and again whenever the pack's files have changed while the latest
version is still the pack's own (`Updated org config to version N from
./my-pack`). It never replaces a version an admin saved
(`src/lib/org-config/bootstrap.ts:37`). So editing a mounted pack and
restarting replaces the stored config, until an admin saves over it.

A failed write (missing directory or `org.yaml`, invalid config, database
down) is logged as `[org-config] Pack bootstrap failed:` in
`docker compose logs app` (`src/instrumentation.ts:28`), and the app keeps
serving with the store as it was. The path form also logs
`ORG_CONFIG_PACK="./my-pack" is not a pack name under the packs directory; the prompts ignore it`
on every start: expected, since the prompts only render from a named pack,
never an arbitrary path, and so from the stored config
(`src/lib/org-config/pack.ts:94`). A bare name such as `acme` is
also read at start for the prompts, so a missing or invalid pack under the packs directory
stops the app from starting (`src/instrumentation.ts:6`).

A pack may also hold `roles.yaml` (`owners:` and `admins:` email lists) to
seed roles; see below.

### Sign-in

Who may sign in and how is `org.yaml`'s `org.allowedEmailDomains` and
`auth.providers` (field reference: [ORG_CONFIG.md](ORG_CONFIG.md)):

```yaml
org:
  displayName: Acme
  allowedEmailDomains: [acme.com]
auth:
  providers:
    - type: oidc
      name: Okta
      issuer: https://acme.okta.com
      clientId: 0oa...
      clientSecretRef: secret:OKTA_CLIENT_SECRET   # before any is stored: env:AUTH_OIDC_SECRET, with AUTH_OIDC_ISSUER set to this issuer
```

Provider types are `google`, `microsoft-entra-id` (single-tenant only),
`oidc`, `trusted-header` (also needs `AUTH_TRUSTED_HEADER`, see
[Reverse proxy](#reverse-proxy)), `email-link` and `dev`. Every method admits only the
allowed domains, and a stored config with no domains admits nobody: the import
refuses a config that would lock out the admin saving it (their domain left
out, or no sign-in method that would work, as Company & sign-in checks) unless
the body sets `"allowSelfLockout": true`. It also refuses a consumer email
domain the stored config doesn't already allow unless the body sets
`"allowConsumerDomain": true`. Restoring a version whose `org.yaml` differs
from the current one runs the same checks against the current version, and
Config history offers the same confirmations as Config files. With domains but no
`auth.providers`, the `AUTH_*` providers from `.env` are used. Changes apply
without a restart.

Once a config is stored, owners edit these fields in Settings → Admin →
Company & sign-in (`GET`/`PUT /api/admin/company`), picking client secrets
from Settings → Admin → Secrets. It changes only those fields of `org.yaml`,
keeping its comments and every other section, and refuses a save that would
lock out the admin saving it: their domain must stay allowed and at least one
sign-in method must still work (`src/lib/auth/lockout.ts`). Restoring a
version and applying a reviewed onboarding draft (Settings → Draft org config,
`POST /api/admin/onboarding/drafts/<id>/apply`) refuse the same. Saving over the
pack's version makes the config admin-owned, so the pack no longer updates it.

**Before anything is stored**, no domain may sign in: only the install's
owner, by exact address ([First owner](#first-owner)), with the `AUTH_*`
methods from `.env` (`src/lib/auth/config.ts`). With `ORG_CONFIG_PACK` set,
the pack's domains apply instead until the pack is seeded.

If the stored sign-in settings can't be read (database down, or `org`/`auth`
no longer valid for this build), the app keeps serving the last settings it
loaded and otherwise refuses sign-in requests until they load; it never falls
back to the env fallback (the `AUTH_*` env and the declared pack's domains) for
a stored config.

`email-link` (`- type: email-link`, no other fields) emails a sign-in link
through the [Email](#email) sender, and is offered only while one is
configured (otherwise it is left out, logged as `[auth] email-link sign-in
disabled: ...`). A link works once and for 15 minutes. The login page answers
every request the same way and sends a link only to an address on the allowed
domains that has no `+tag` (`bob+x@` would reach `bob@`'s inbox as a separate
profile) and whose profile isn't disabled, or was removed and has since been
added again (signing in is how they come back), so it never tells whether an
address may sign in. Requests are limited to 5 per mailbox and 30 per client IP per 15
minutes, counted per app process (with N replicas, up to N times that). A
mailbox counts every spelling that reaches it as one: a `+tag` is ignored on
every domain, and dots too on `gmail.com` / `googlemail.com` (the link still
goes to the address as typed). The client IP is `X-Real-IP`, else
`X-Forwarded-For` as written by your proxies, read only with
`TRUST_CLIENT_IP_HEADERS=true` (see [Reverse proxy](#reverse-proxy); the
compose file sets it, and the bundled Caddy sets `X-Real-IP`); without it
there is no per-IP limit.
Pending links are stored hashed in `app.auth_verification_tokens`; sessions
stay signed cookies (JWT), as for every method. It signs in people on the
allowed domains; it doesn't let anyone else sign up.

`email-link` also needs `AUTH_URL` set to the app's public URL (the compose
file sets it to `APP_URL`). Without it next-auth builds each link from the
request's `Host`/`X-Forwarded-Host`, which a client can choose, so an
emailed link and its token could point at another host. With no `AUTH_URL`
(or `NEXTAUTH_URL`, which next-auth reads when `AUTH_URL` is unset) the
method is left out, logged as `[auth] email-link sign-in disabled: the
deployment must set AUTH_URL ...`, and Company & sign-in, the org config
import, restoring a version and applying an onboarding draft refuse a config
where it is the only method. A link whose origin isn't that fixed one is never
sent (`src/lib/auth/email-link.ts`).

`dev` is an email-only login for local development; a production build only
offers it with `AUTH_DEV_LOGIN=true` (`src/lib/auth/providers.ts:145`).
**Never set `AUTH_DEV_LOGIN=true` on an install anyone else can reach:** that
login checks no identity, so anyone who can open the page signs in as any
allowed email they type, including an admin's.

With `MULTI_TENANT=true` (many orgs on one install), sign-up stays closed
unless `SIGN_UP=open` is also set (`src/lib/orgs/platform.ts`
`isSignUpOpen`). Closed, the sign-in page admits only what the policy above
admits, members of another org, and addresses another org has an open
invitation for (an account in no org can't); nobody else gets an account by signing in, and there is no "Create an
account" link (`/signup` sends you to `/login`). `SIGN_UP=open` lets anyone
create an account with a method that proves their address (Google, Microsoft,
OIDC with a verified email, or an email link; `src/lib/auth/sign-up.ts`).
`SIGN_UP` does nothing on a single-org install. Both are read per request.

Open sign-up refuses a new account on a disposable (throwaway) email domain,
or a subdomain of one, with every method: the sign-up page says why, no
account is created and no sign-in link is sent (`src/lib/auth/disposable-email.ts`;
the bundled list is `src/lib/auth/disposable-email-domains.ts`, never fetched at
runtime). Existing accounts, addresses another org has invited, and what the
sign-in policy admits are not checked. `SIGN_UP_BLOCKED_DOMAINS` adds domains
to the list and `SIGN_UP_ALLOWED_DOMAINS` takes them off (comma-separated, any
case; the most specific domain wins, and one in both is allowed), read per
request like `SIGN_UP`. Neither admits anyone or limits sign-up to a domain:
`SIGN_UP_ALLOWED_DOMAINS` only takes domains off the disposable list, unlike
the sign-in policy's allowed email domains above.

### Email

Transactional email goes out through one sender (`src/lib/email/`): the org
config's `email` section when one is stored, otherwise, for the deployment's
own org only, the deployment's from `selfhost/.env`. Any other org
(`MULTI_TENANT=true`) gets nothing from env: it sends email only once an owner
sets up a sender in Settings → Admin → Email. With neither, nothing sends
email and features that need it stay hidden. Sign-in links are the exception
for now: they go out through the deployment org's sender until the org is
known before sign-in. The org sender replaces the deployment's whole, never merged; if
that section stops validating, email fails with the reason instead of falling
back. Sign-in reads its own sections, so a bad `email` section doesn't
affect it.

| Variable | Purpose |
| --- | --- |
| `EMAIL_PROVIDER` | `resend` or `smtp`. Unset: no deployment sender. |
| `EMAIL_FROM` | Bare sender address, e.g. `noreply@example.com`. The product name (`branding.productName`) is the sender name. |
| `AUTH_RESEND_KEY` | Resend API key (`resend`). |
| `SMTP_URL` | `smtp://` or `smtps://user:password@host:port` (`smtp`). Wins over the variables below. An `smtp://` URL with a password requires STARTTLS, like the variables below. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` | `smtp` without a URL. Port 587 by default; `SMTP_SECURE=true` is TLS on connect (465). With a user and without `SMTP_SECURE`, STARTTLS is required, so the password is never sent in clear. |

An org sender, set in Settings → Admin → Email (with a test send) or in
`org.yaml` (fields: [ORG_CONFIG.md](ORG_CONFIG.md#email)), takes credentials
only as `secret:NAME` refs, stored in Settings → Secrets. It delivers
email-link sign-in links, so only an owner of the org can change it or the
secrets it names; an admin can still send a test email
([SECURITY.md](SECURITY.md#sign-in-settings-are-the-owners)):

```yaml
email:
  provider: smtp
  from: analytics@acme.com
  replyTo: data-team@acme.com
  smtp:
    host: smtp.acme.com
    port: 587
    username: analytics
    passwordRef: secret:SMTP_PASSWORD
```

**Authenticate the sending domain**, or mail lands in spam or is rejected:

- **SPF:** the TXT record that authorizes the provider's servers. Resend
  generates it (for its return-path subdomain) when you add the domain; for an
  SMTP relay, add its `include:` to the `EMAIL_FROM` domain's SPF record. One
  SPF record per name: merge into an existing one.
- **DKIM:** the TXT/CNAME records the provider generates for the domain
  (Resend: Domains → add domain; an SMTP service: its DKIM settings). Resend
  refuses to send from a domain until they verify.
- **DMARC** (recommended): `_dmarc.<domain>` TXT, starting with
  `v=DMARC1; p=none; rua=mailto:...` and tightening once reports are clean.

Settings → Admin → Email shows which sender is in use and sends a test email
to you. Failures show there and are logged as `[email] ...`, never with a
credential.

### First owner

Roles (owner, admin, member) live in the database and are managed in
Settings → Admin → Users. An install gets its first owner once, while it has
none.

**A fresh install** (nothing stored, `ORG_CONFIG_PACK` unset) allows no
sign-in domain, and nobody can claim it by signing in first. While it has no
owner, every start prints a one-time setup link (`src/lib/auth/setup.ts`):

```text
[setup] This install has no owner yet. Open this link within 24 hours to sign in as its first owner:
[setup]   https://query.example.com/setup?token=...
```

Find it with `docker compose logs app | grep setup`. Opening it asks for your
email, signs you in with it and makes you owner. With `BOOTSTRAP_ADMIN_EMAIL`
set, the link signs in as that address instead, and is also emailed to it when
a sender is configured ([Email](#email)). `BOOTSTRAP_ADMIN_EMAIL` may also
sign in with any `AUTH_*` method from `.env` and becomes owner when it does.
That includes dev login, which asks for no proof: with `AUTH_DEV_LOGIN=true`
anyone who reaches /login can sign in as `BOOTSTRAP_ADMIN_EMAIL` and become
owner without the link.
A link works once and only while there is no owner; restart for a new one. Until
an admin saves Company & sign-in, only the owner (by exact address) may sign
in, with the `AUTH_*` methods; on a production build with none set, that is
the session the link started, so save sign-in before it ends. A disabled
owner doesn't count as one: the link is printed while every owner is disabled.
The link refuses an address whose profile is disabled, before using itself up.

**Locked out before sign-in is saved** (the link's session ended, or signing
in failed after the link made you owner): with an owner, no link is printed.
Demote the first-run owner and restart; the next start prints a new link, and
using it with the same address makes it owner again:

```bash
docker compose exec db psql -U querynew -d querynew \
  -c "UPDATE app.profiles SET role = 'member', updated_at = now() WHERE role = 'owner'"
docker compose restart app
```

Only do this while nothing is stored (no Company & sign-in save yet): it
removes every owner.

**A pack install** (`ORG_CONFIG_PACK` set) seeds from
`src/lib/roles/bootstrap.ts`:

- `BOOTSTRAP_ADMIN_EMAIL`, which becomes owner, combined with the pack's
  `roles.yaml` (owner wins for the same email);
- with neither naming an owner, **the first user to sign in becomes owner**.
  The pack's domains limit who that can be.

Every seeded email must be able to sign in (an allowed domain, or on a fresh
install the bootstrap address), or seeding fails loudly rather than handing
owner to whoever signs in first. Once an owner exists the seeds are never read
again; change roles in Settings.

### Demo orgs

`DEMO_ORG_PACKS` (comma-separated pack names, resolved like `ORG_CONFIG_PACK`)
hosts a demo org beside the deployment's own for each pack, declared in the
pack's `demo/` directory (`src/lib/orgs/demo-orgs.ts`). Ignored without
`MULTI_TENANT=true`. `packs/acme` declares one: **Acme Freight**, at the
slug `acme-freight`, on the fictional Acme warehouse.

At every start, after the deployment org's own pack and roles, one replica
(an advisory lock; the others skip):

- creates the org if it doesn't exist, with no creator and durable
  `organizations.demo_pack` set to the pack name, so it counts against nobody's
  limit. Nobody can create an org on its slug while it's declared. An existing
  org is used only when its marker matches that pack; otherwise bootstrap
  reports `taken` and changes no members, config or secrets, even if its
  creator is NULL. This includes demo orgs created before the marker: there is
  no automatic backfill from creator or audit history. Verify such an org's
  origin and ownership independently before setting its
  `organizations.demo_pack` to the pack name and restarting; do not mark an
  org merely because its slug matches. A suspended demo org is left alone, and
  a deleted one until it's purged (30 days): after that, the next start
  creates it again.
- adds the owners and admins in `demo/roles.yaml` while the org has no owner
  at all, so roles changed in the app stay. Each must be able to sign in to the
  deployment. The owner adds everyone else in Settings → Admin → Users, and
  they accept from the org switcher. No email is sent: tenant orgs have no
  email sender.
- syncs its config from the pack (`demo/org.yaml`, plus the pack's
  `semantic.yaml` and `knowledge.md`) by the deployment pack's rules: seeded
  when empty, updated while nobody has saved over it (Config history shows
  `bootstrap:pack`).
- copies each secret in `demo/demo.yaml` from its env var when missing or
  changed, unless an admin has saved over it in Settings → Secrets (that value
  stays). An unset var only logs a warning: the org still appears, with no
  warehouse or LLM until it's set. Give a demo org keys of its own: its admins
  can change `llm.baseUrl`, and the key goes wherever it points.

Check a start in the log: `[demo-orgs] Created the demo org "acme-freight"
from packs/acme/demo` (first start only), `[org-config] Seeded org config
version N from packs/acme/demo`, and `[demo-orgs] packs/acme/demo: set the org
secret …` per secret. Removing the variable stops the syncing but keeps the org;
a platform admin can suspend or delete it (`/platform`). To retire it, remove it
from `DEMO_ORG_PACKS` before deleting it, or it comes back after the purge.

## Not yet self-hostable on main

The bundle builds, migrates and serves, but these are still read from the
deployment's environment and are being moved to org config in other GA plan
items:

- Integration credentials (Linear, Sentry, Front, Mintlify, incident.io) are read from environment variables: add them to `selfhost/.env`. Settings that have moved to the org config fall
  back to env in different ways:
  - **When their section is unset:** the LLM provider and key (`llm`;
    `LLM_PROVIDER`, `ANTHROPIC_API_KEY` or `AWS_BEARER_TOKEN_BEDROCK`,
    `BEDROCK_BASE_URL`, `BEDROCK_INFERENCE_PROFILE`), the warehouse connection
    (`warehouse`; `SNOWFLAKE_*`) and the catalog scope
    (`catalog.answerSurface`; `ANSWER_SURFACE_DATABASE`, `ANSWER_SURFACE_SCHEMAS`).
    These can be set through the admin import or `.env`; once a config is
    stored, admins also edit `llm` in Settings → Admin → LLM, whose Test
    button sends one request to the default model before saving. A base URL
    other than api.anthropic.com or a Bedrock endpoint receives the API key,
    so that page only keeps the stored one with its key; set a new one through
    the import, whose body must also set `"allowOffHostKey": true`. The import
    refuses the same `llm` settings the page does (a model the provider can't
    serve, a base URL every client build rejects, a key that isn't set). It
    also refuses a config without an `llm` section when one is stored and the
    deployment's own key (`ANTHROPIC_API_KEY` or `AWS_BEARER_TOKEN_BEDROCK`)
    isn't set, since every run would then fall back to that missing key.
    All of these fall back to env for the deployment's own org only. Any
    other org gets nothing from env, the LLM key included: until an admin
    saves an `llm` section with a `secret:` `apiKeyRef` in Settings → Admin →
    LLM, its chat and every other LLM feature are off and say where to set
    one up, and saving an `llm` section without an `apiKeyRef` is refused.
    `AGENT_MODEL` and `CLASSIFIER_MODEL` override the deployment org's models
    only.
  - **Only while no org config is saved:** the dbt repo and its GitHub
    credentials (`GITHUB_DBT_REPO`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`,
    `GITHUB_APP_INSTALLATION_ID`, `GITHUB_PERSONAL_ACCESS_TOKEN`). Once a
    config is saved, set `integrations.dbt` (`enabled`, `repo`, and `tokenRef`
    or `appId` + `privateKeyRef`) or the dbt tools are off
    (`src/lib/org-config/dbt.ts:20`). The metrics doc (`metricsDocPath`) has no
    env fallback: with nothing saved it comes from the pack `ORG_CONFIG_PACK`
    names, else `get_metrics_docs` reports it is not configured.
  - **No env fallback:** the prompts' semantic layer (cubes, metrics,
    routing) comes from the saved `semantic.yaml`, else from the pack when
    `ORG_CONFIG_PACK` is a bare name (a path pack counts once it is seeded),
    else is empty (`src/lib/org-config/current.ts:236`).
