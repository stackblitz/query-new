# Security model

How Query protects the data it reaches: who is trusted with what, how
secrets are stored, who can sign in, and which hosts the server connects to.
To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Who is trusted

- **The operator** runs the deployment and holds its deploy-level secrets:
  `AUTH_SECRET` (signs sessions), `ENCRYPTION_SECRET` (the org secrets
  store key), the app database credentials (`DATABASE_*`). Fully trusted.
- **Org-config admins** (the owner and admin roles, managed in Settings →
  Users) import and edit the org config and store org secrets. **Treat admin
  as a trusted role**; see the next section. Who may sign in, and how, and
  the email sender that delivers sign-in links, are the owner's alone (see
  [Sign-in settings are the owner's](#sign-in-settings-are-the-owners)).
- **Members** ask questions and see the sessions and dashboards shared with
  them. Every run queries Snowflake as the one service user
  (`warehouse.runAs: service`), so every member can reach whatever that role
  can read. There is no per-user warehouse access.

## PR previews

PR-head images must not receive production credentials or access an unsanitized
production app-database restore. A deployment that runs PR previews needs a
preview database that is scrubbed and rebuilt from repository migrations before
any preview app or migration container connects, and preview database
passwords, `ENCRYPTION_SECRET`, `AUTH_SECRET` and warehouse service identity
separate from production. Use distinct values, not just distinct secret names.

## Paper agent runs

Paper runs consume comments from viewers as well as editors. Every paper run
(including comment-started, queued and side-panel runs) can read personal
memory but cannot write it or extract session memory. Paper tools can read,
suggest edits, insert blocks and reply only on the current paper; listing or
creating other papers is refused in the tool handlers. Ordinary chat and MCP
paper tools keep their existing access checks.

Comment threads are JSON records with server-owned author id, author role
(user or agent) and `is_request`. Only the editor's just-posted comment id and
user id select the request; missing requests never fall back to another
comment. Ambient threads and tool reads mark no comment as a request. Text
and quoted selections cannot inject record fields or close the data fence.
These controls do not restrict the run's existing warehouse/connector reads
or prevent an editor from requesting disclosure into the current paper.

## Sharing while acting as another user

Support sessions and org-admin impersonation cannot make dashboards or papers
public, or confirm dashboard certification (which also publishes). Nor can they
grant access: inviting members to a chat or paper, making a member an editor,
sharing a deck or app with someone, or opening a dashboard, paper, deck or app
to the org. These operations return 403: the grant would remain usable after
the session ends, so the admin could invite themselves into the member's
private work. Restoring a dashboard version while acting as another user does
not re-certify or republish it. Ordinary edits, removing members and making
content private remain allowed. Existing grants and public links are unchanged.

## The org-config admin trust boundary

An admin chooses both where the app sends things and which secret each field
references:

- `llm.baseUrl`: every prompt, question and query result goes to the LLM.
- `auth.providers[].issuer` (OIDC): the client secret is sent to that
  issuer's token endpoint.
- `warehouse.account`: the warehouse key, token or password signs in to that
  Snowflake account.
- Integration API URLs where the config has them (`apiUrl`).
- `email.smtp.host` (and `port`), an owner's choice only (see
  [Sign-in settings are the owner's](#sign-in-settings-are-the-owners)): the
  SMTP password (`email.smtp.passwordRef`) logs in to that server, which also
  receives every email the app sends. A Resend key only goes to
  `api.resend.com`.

A secret field holds a reference, `env:NAME` or `secret:NAME`, never the
value; the schema rejects inline secrets. What a reference may name:

- **Deploy-level secrets are refused.** `env:` refs may not name
  `ENCRYPTION_SECRET`, `ENCRYPTION_SECRET_SECONDARY`, `APP_ENCRYPTION_KEY`,
  `AUTH_SECRET`, `NEXTAUTH_SECRET`, `AUTH_RESEND_KEY`, `SMTP_PASSWORD`, `SMTP_URL`,
  `PGPASSWORD`, `DATABASE_*` or `AUTH_SECRET_*`
  (`DENIED_ENV_SECRET_REFS`, `src/lib/org-config/secret-ref.ts`). An admin
  can't read the session-signing key, the secrets-store key or the app
  database, so admin can't be turned into operator.
- **Everything else is allowed:** integration tokens (`SNOWFLAKE_TOKEN`,
  `LINEAR_API_KEY`, ...), login client secrets, and every stored org secret.
- An `llm.baseUrl` off `api.anthropic.com`, `api.openai.com`,
  `openrouter.ai` and the Bedrock endpoints
  (`bedrock-runtime.<region>.amazonaws.com`, `bedrock-mantle.<region>.api.aws`;
  no other AWS host) needs an explicit `secret:NAME` key
  (`FIRST_PARTY_LLM_HOSTS`), so the deployment's own env key is never sent
  to another host. The `bolt` provider always needs one. Any stored org
  secret can still be named for it. The
  same holds for an integration's `apiUrl` off its vendor's host (Sentry,
  incident.io).
- An OIDC `clientSecretRef` must be a `secret:NAME` ref or
  `env:AUTH_OIDC_SECRET`, since it reaches an issuer the admin picks, and
  `env:AUTH_OIDC_SECRET` is sent only when that issuer is the deployment's
  `AUTH_OIDC_ISSUER` (`configLoginProviders`). A pack's own
  integrations can add rules of their own to the schema.
- Email credentials (`email.resend.apiKeyRef`, `email.smtp.passwordRef`)
  must be `secret:NAME` refs, never `env:`. The deployment's own sender
  (`AUTH_RESEND_KEY`, `SMTP_PASSWORD`, `SMTP_URL`) is used only while the
  org config has no `email` section, and is never combined with one, so its
  credentials never reach an SMTP host the org config picks. Any stored org
  secret can still be named as the SMTP password, by an owner, and so reach
  that host. With a
  username set, the password is sent only over TLS (`secure: true`, or
  STARTTLS required).

So an admin can send any allowed secret to a host of their choosing, and send
the data the agent reads to an LLM endpoint of their choosing. Grant admin
only to people you would trust with those secrets and that data.

### Sign-in settings are the owner's

A save that changes `org.allowedEmailDomains`, anything under `auth` or
anything under `email` (provider, sender, SMTP host, port, username, the
secrets it names) is refused (403) unless the saving admin is an owner of the
org (`signInOwnerRefusal`, `src/lib/org-config/org-yaml-checks.ts`): the
import, the Config files editor, a version restore, Company & sign-in, Email
and applying an onboarding draft all check it; an admin may still save the
rest of `org.yaml`, and the `email` section as stored. Every save over a
stored version is checked again where it is written (`src/lib/org-config/store.ts`,
against the version it replaces, under the save lock; a refusal is an
`org.yaml` issue there), whatever page made it: a page that edits only its
own section, such as Branding, edits it in place, and an `auth`, `org` or
`email` value aliased to a node there (a YAML anchor) would change with it.
The pack (`bootstrap:pack`) is the deployment's own config and isn't checked. The sign-in methods
decide whose word an email is taken on: an admin who could add an OIDC issuer
of their own, asserting any verified email, could sign in as the owner. The
`email` sender delivers email-link sign-in links: an admin who could point
it at a mail server or Resend account of their own could read the links it
sends, the owner's included. Multi-tenant, the deployment org's methods and
sender sign in every account, and its domains decide who is in that org, so
whom its admins may disable deployment-wide.

For the same reason, setting or deleting an org secret that the stored
`email` section names (`email.resend.apiKeyRef`, `email.smtp.passwordRef`)
is an owner's (`emailSecretOwnerRefusal`, `PUT`/`DELETE
/api/admin/org-secrets/<name>`): a Resend key of the admin's own account,
stored under the name the section uses, would send through that account,
which logs each message. Sending a test email (Settings → Admin → Email,
`POST /api/admin/test-email`) changes nothing and stays an admin's; it goes
to the admin asking.

## Warehouse access

- **The read-only role is the access control.** Create it with
  [SNOWFLAKE_SETUP.md](SNOWFLAKE_SETUP.md). Settings → Admin → Databases → Test
  connection judges from the role's grants whether it is read-only; the
  result is advice, not a gate.
- **The SQL guard is defence in depth.** `validateReadOnlyQuery`
  (`src/lib/warehouse/adapters/snowflake/queries.ts`) runs the shared guard
  (`src/lib/warehouse/read-only.ts`, Snowflake dialect): it accepts one
  statement only, rejects write and admin keywords outside literals and
  comments, rejects Snowflake's `->>` statement chaining and anonymous
  procedures, rejects `SYSTEM$` functions and `IDENTIFIER(...)`, and, when the
  SQL parses, requires a `SELECT` without `INTO` (`SHOW`, `DESCRIBE` and
  `EXPLAIN` skip the parser, and SQL it can't parse falls back to the other
  checks). It runs on the
  agent's queries, dashboard widget SQL and refreshes, and workflow app
  queries. A bypass against a role that can write would write: hence the role.
- **Postgres SQL from strings.** The shared guard refuses
  `query_to_xml*`, `cursor_to_xml*`, `ts_stat`, `ts_rewrite` and tablefunc's
  `crosstab*`, `crosstab_hash` and `connectby`: their query
  arguments cannot be checked after string literals are masked. All overloads
  of those names are refused, including the non-SQL `ts_rewrite` overload.
  Ordinary full-text search (`to_tsvector`, `to_tsquery`, `ts_rank`, `@@`)
  remains allowed. This is defence in depth, not a substitute for a read-only role.
- **Uploaded spreadsheets.** An admin selects a CSV or an Excel tab in the browser. The reader doesn't run formulas or follow links. It includes hidden rows and columns of the selected tab. Testing and saving send its values (not the workbook) to the server. The saved copy is an encrypted org secret; only its reference goes into config history. The 2 MB snapshot allowance is restricted to validated spreadsheet saves, not general secret writes. Queries use a disposable in-memory SQLite WebAssembly worker with bound values, the shared read-only guard, SQLite authorization and query-only mode, row/byte limits and a termination deadline. They never run on the app's own Postgres. Normal source access, AI provider, answer-sharing, logging and backup policies apply to results. Remove the saved copy as well as the connection when deleting a source. See [first answer](GET_STARTED.md#csv-or-excel-no-database-needed).
- **Connection hosts.** The database adapters beyond Snowflake
  (`src/lib/warehouse/adapters/`: Postgres, Redshift, MotherDuck, MySQL,
  ClickHouse, Databricks) connect to a host an org admin types in, so
  "Test connection" could otherwise probe the network Query runs in. The
  policy (`src/lib/net/host-policy.ts`):
  - **Always refused, in every install and org:** loopback (127.0.0.0/8,
    `::1`), link-local (169.254.0.0/16, which includes the cloud metadata
    address 169.254.169.254, and `fe80::/10`), unspecified (0.0.0.0/8, `::`),
    multicast, and reserved/broadcast (240.0.0.0/4). The cloud metadata
    endpoints outside link-local are refused ahead of the private ranges they
    sit in: Alibaba Cloud `100.100.100.200`, Azure WireServer `168.63.129.16`,
    Oracle Cloud Classic `192.0.0.192`, AWS `fd00:ec2::254` (IMDS) and
    `fd00:ec2::23` (EKS Pod Identity), GCP `fd20:ce::254`, Oracle
    `fd00:c1::a9fe:a9fe` and Akamai `fd00:a9fe:a9fe::1`. The same goes for the
    IPv6 forms that embed one of these IPv4 addresses (IPv4-mapped
    `::ffff:a.b.c.d`, IPv4-compatible, NAT64, 6to4) and for Teredo. Names
    such as `localhost`, `*.localhost`, `metadata.google.internal`,
    `metadata.tencentyun.com` and `api.metadata.cloud.ibm.com` are
    refused too, as are socket paths (a Postgres host starting with `/`).
  - **Private ranges, refused for tenant orgs when `MULTI_TENANT=true`:**
    10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 (CGNAT),
    192.0.0.0/24, 198.18.0.0/15, `fc00::/7` and `fec0::/10`, plus
    private-use names (`*.internal`, `*.local`, `*.lan`, `*.home.arpa`,
    `*.corp`, and single-label names, which resolve through the server's
    search domains). These are allowed in a single-tenant install and for the
    deployment's own org (`hostPolicyForOrg`, `src/lib/orgs/platform.ts`).
  - **Checked on the resolved addresses, not only the name.** Every A/AAAA
    answer must pass. IP literals in any form (`2130706433`, `0x7f.1`,
    `0177.0.0.1`) are decided without DNS. The check runs before the driver is
    created, and runs again inside the socket's own DNS lookup, so the socket
    connects only to an address that passed (pg and mysql2 through a socket
    factory, ClickHouse through its HTTP agent). Databricks goes through global
    `fetch`, which takes no lookup, so it checks before every request and
    refuses redirects. ClickHouse follows no redirects.
  - BigQuery and Snowflake take no host. BigQuery's client talks only to
    Google's endpoints. Snowflake's driver builds
    `<account>[.<region>].snowflakecomputing.com` from the account identifier.
  - The refusal names the host and never the address it resolved to. For
    tenants (`allowPrivate: false`), a failed DNS lookup and a refused
    private/internal resolution return the same message, both before a
    connection and in the socket lookup. Only server logs retain the reason,
    so connection tests cannot reveal whether an internal DNS name exists.
    Single-tenant installs and the deployment's own org still get the
    specific reason.
- **Other hosts an admin picks.** The same policy, with the
  org's `hostPolicyForOrg`, covers every other org-config field that names a
  host Query sends requests to. A save is refused when the name alone is
  (`parseOrgConfigForSave`, naming the field), and every request checks the
  resolved addresses:
  - `llm.baseUrl` (Anthropic, Bedrock and Bolt clients): checked when a
    client is built. The SDK client used by helper calls and "Test" checks
    before every request and refuses redirects. So does the agent's zidane
    client: zidane's `anthropic()` takes no `fetch`, so its calls
    run in an async scope (`src/lib/net/scoped-fetch.ts`) in which the global
    fetch sends requests to `llm.baseUrl`'s origin through the same checked
    fetch, retries included; other requests pass through unchanged. The first-party endpoints
    (`api.anthropic.com`, `bedrock-runtime.<region>.amazonaws.com`,
    `bedrock-mantle.<region>.api.aws`, `bolt.new`) skip the address check: no
    admin picks what they resolve to, and an AWS VPC endpoint answers
    Bedrock's names with private addresses. Both clients still refuse
    their redirects, which could point anywhere. The env fallback (`BEDROCK_BASE_URL`) is
    the operator's and isn't checked either.
  - `auth.providers[].issuer` (oidc): Auth.js sends discovery, the token
    request and userinfo through a checked `fetch` that refuses redirects, so
    the endpoints the discovery document names are checked too. Auth.js
    fetches no JWKS. The deployment's `AUTH_OIDC_ISSUER` isn't checked.
  - Sentry's and incident.io's `apiUrl`: before every request, redirects
    refused. The vendors' own hosts (`*.sentry.io`, `api.incident.io`) skip
    the address check only: their redirects are refused too, since a vendor
    host can redirect anywhere. The env's URLs aren't checked.
  - A pack connector's URL held in a secret (its integration's `secretUrl`,
    `src/lib/agent/connectors/pack.ts`), so checked only when used. An HTTP
    one sent through `connectorFetch` (`src/lib/agent/connectors/settings.ts`)
    is checked before every request, redirects refused; a vendor host the
    connector names skips the address check only. The env fallback
    (no stored config) goes through plain `fetch`, unchecked.
  - A Postgres URL held in a secret (`secretUrl.host: 'postgres'`):
    `pgHostToCheck` and `pgConfigFromUrl`
    (`src/lib/net/pg-connection-host.ts`) give the host pg dials, as
    `pg-connection-string`'s own `parse` reads it (a `host` query parameter
    wins over the URL's host, and the last of repeated parameters wins; a
    socket path or no host is refused). A connector whose sockets resolve
    through the guard (`guardedSocket`, `src/lib/net/host-policy.ts`)
    connects only to checked addresses. Tenants
    may not set `sslcert`, `sslkey` or `sslrootcert`, which pg reads as files
    on Query's own disk. pg gets only the URL's host, port, user,
    password, database, TLS (`ssl`, `sslmode`, `sslnegotiation`, read as pg
    reads them), `application_name` and `options`, never the URL itself; a
    URL setting anything else (a nested `connectionString` would be parsed
    again over the checked host) is refused, for every org. So is a value pg
    would throw on: a last `ssl` other than `true`, `1`, `0`, `no-verify` or
    empty (pg 8 throws on it in a socket handler, which crashes the process),
    unless a non-empty `sslmode`, `sslcert`, `sslkey` or `sslrootcert` is
    also set, since `parse` then replaces `ssl` (so `ssl=require` is refused,
    while `ssl=require&sslmode=require` is accepted and verifies the
    certificate, and `ssl=` is accepted and means no TLS); a `sslnegotiation`
    other than `postgres`/`direct` or `direct` with TLS off; and a port
    outside 1-65535. The `ssl` refusal points to `ssl=no-verify` (TLS without
    verifying the certificate), `sslmode=verify-full` (TLS, verified; in
    node-postgres `sslmode=require` verifies too) and `ssl=0` or
    `sslmode=disable` (no TLS). A connector's env fallback is the
    operator's and isn't checked.
  - Credentials for these hosts are never filled from Query's server:
    pg sends `PGPASSWORD`, or a match from `~/.pgpass`, when a
    connection has no password. `pgConfigFromUrl` and the Postgres, Redshift
    and MotherDuck adapters always give pg an explicit password (empty when
    there is none), which skips both. Nor are the user and database:
    pg fills a missing one from `PGUSER` / `PGDATABASE` or the OS
    user name. A secret-held Postgres URL without a user or a database is
    refused, on save and at connect, for every org; the adapters' user and
    database are required settings, and `pgClientConfig` refuses them empty.
    A connector's env fallback keeps pg's defaults.
  - Secret-held URLs (`secretUrl`) are checked by name when Settings →
    Connectors saves the integration (`secretUrlHostIssues`,
    `src/lib/org-config/outbound-hosts.ts`), if the secret is set by then
    (a Postgres URL's TLS file parameters, missing user or database and
    values pg would throw on too, by the same rules).
    A secret saved or rotated later, or a config imported as a file, is
    checked only when used.
  - `email.smtp.host`: resolved and checked before nodemailer opens a
    socket, and nodemailer is handed the checked address (TLS still verifies
    the name), so it connects to what was checked. The env's `SMTP_HOST` /
    `SMTP_URL` aren't checked.
- **Workflow apps** run untrusted, editor- or LLM-authored code in a
  WebContainer in the viewer's browser. Direct query requests run only
  *saved* queries through the host bridge; there is no raw SQL bridge path.
  Each app-initiated agent question requires the viewer to click **Allow
  once** in a host-rendered dialog showing the question. Cancel starts no
  run, and concurrent asks are refused. Approval runs as the viewer and
  shares the streamed and final answer with the app, potentially including
  saved memories; the dialog warns about this. Workflow runs can read but
  cannot write the viewer's agent memories, including through sub-agents,
  and do not extract session memory. This restriction applies to workflow
  chat too. Pending approval is cancelled on iframe load, workflow change
  or unmount.

## Git-hook reviewer

Both commit-time and push-time security reviews use the same confined zidane
SDK runner (`scripts/security-audit-reviewer.mjs`). The model has only a
`read_file` tool: resolved paths must stay inside the throwaway snapshot,
including through symlinks. No shell, writes, spawn, MCP, extensions or
project/user config are loaded. The prompt still treats diffs as untrusted;
tool registration and path checks, not that prompt, enforce the boundary.

The reviewer gets an empty disposable HOME/XDG tree, separate from the
snapshot, and only an explicit `ANTHROPIC_API_KEY` for model authentication.
Ambient sign-in, cloud credentials and other provider keys are not forwarded.
The SDK can contact Anthropic; this is not an OS/network sandbox. A trusted
`SECURITY_AUDIT_ZIDANE_BIN` override replaces this runner and its tool boundary.
Review failures still warn and continue unless `SECURITY_AUDIT_STRICT=1`.
The hooks review only with `SECURITY_AUDIT_ENABLED=1` in the environment, so
a contributor's `ANTHROPIC_API_KEY` never sends a diff to Anthropic on its
own; without it they skip with a one-line notice. Enabled, with no key and no
runner override, they skip the same way unless `SECURITY_AUDIT_STRICT=1`.
See [CLAUDE.md](../CLAUDE.md#git-hook-security-audit) for operation and limits.

## Front inbox scope

`integrations.front.inboxIds` limits which conversations the Front tools read.
Conversation-by-id tools check membership before returning metadata or fetching
messages or internal comments. At least one conversation inbox must match;
missing membership or a failed lookup refuses the read. With no configured
inboxes, the tools refuse rather than use every inbox the token can access.
The deployment fallback uses the declared pack's inboxes.

## Images in agent output

Assistant messages, sub-agent reports (including persisted tool activities),
eval answers and the rendered `knowledge.md` in Config files turn remote markdown images into links, using
`linkRemoteImages` (`src/lib/markdown/message-markdown.ts`). They contact the
remote host only if a viewer follows the link; app-served image paths stay
images. Sub-agent and eval markdown do not enable raw HTML.

The host page has no image CSP: org-configured HTTPS logos and favicons must
continue to load. Apply the markdown control at each renderer; the WebContainer
template has its own `img-src` policy for generated apps.

## Python worker admission

`execute_python` passes the run's org ID to both the normal and paper
plotting runners (`src/lib/python/runner.ts`). Each runner has one worker
per server process, admits at most 2 queued or running jobs per org and 32
overall, and dispatches waiting orgs round-robin (FIFO within an org).
Calls without an org share one bounded bucket. Capacity refusals return a
Python result with an error rather than executing code.

A job expires after `PYTHON_TIMEOUT_MS` (30 seconds by default) of waiting,
including time spent waiting for interpreter boot, and returns a queue-wait
error; expired code is not executed. The worker itself keeps a 120-second boot
cap, and execution gets its own `PYTHON_TIMEOUT_MS` budget once it starts. A
job whose deadline passes during boot keeps its slot until boot finishes,
since the runner is still busy. This bounds admission and queue wait, not total
latency or cross-pod usage; an active script is not preempted for another org.
The normal and plotting runners have independent limits.

The interpreter's wasm heap is capped at `PYTHON_MEMORY_LIMIT_MB` (1024 by
default; Pyodide would grow it to 4 GiB): an allocation past it raises
`MemoryError`, and the run fails with a "used too much memory" error. What
Python makes JavaScript allocate outside that heap (`pyodide.ffi.to_js`
copies, typed arrays) has no cap; a watchdog polls the process's RSS every
100 ms and terminates the worker once it has grown more than the cap plus
1 GiB since the run started. RSS is process-wide, so the watchdog bounds
gradual growth only: one large JavaScript allocation can still exceed it
before the next poll.

## Queued runs

Before a queued run reads session history or connects to the warehouse,
`startNextQueuedRun` rechecks the sender's org membership, session role and dashboard, workflow
and paper target access. Missing or viewer-only session access, a sender who is
disabled or no longer in the org, or a denied target, fails the queued run with an access-revoked error, ends its stream,
discards its steers and advances the queue. Queued Slack replies skip the
session-role requirement: Slack never grants repliers a session membership, and
its admission (domain checks) was enforced when the reply was
accepted, so a queued reply behaves like one on an idle thread. The org-member
and disabled checks still apply to them. No membership is auto-restored at
dequeue. These checks do not revoke a run that has already started.

## Font uploads

`POST /api/fonts` limits uploads to 5 MB. Before reading WOFF metadata,
`src/lib/fonts/parse.ts` validates the complete table directory: table ranges
must be in bounds, outside the directory and non-overlapping, tags must be
unique, and compressed lengths may not exceed original lengths. Only `name`,
`OS/2` and `fvar` are inflated, each with an output limit of its declared
original length and an exact-length check. The sum of declared original
lengths of those tables is capped at four times the upload size and at 20 MB
(four times `MAX_FONT_BYTES`); other tables are never inflated and do not
count, so highly compressible fonts with large untouched tables are accepted. Invalid WOFF directories
or compressed metadata tables return HTTP 400 with `{ error: "Invalid WOFF font" }`
and are not stored. Unreadable metadata still falls back to the filename;
WOFF2 is not decompressed by the server.

## Workflow memory access

Saved workflow prompts are controlled by their authors, not necessarily the
runner. A workflow receives the runner's private memory tool only when its
`allowed_tools` includes `memory`, and that tool is always read-only. Workflow
runs also skip session-memory extraction (`surfaceWritesMemories` in
`src/lib/agent/run-surface.ts`). Opting into memory still lets a workflow read
the runner's memories; it does not isolate those reads from other allowed tools.

## Paper text colours

Paper sync refuses unsafe `textStyle.color` and `highlight.color` values,
including extra CSS declarations and `url(...)`, using the same CSS-safety
check as chart colours. The shared editor/viewer schema checks again when
parsing HTML and rendering stored marks, so legacy unsafe values draw without
the colour. Palette names and safe CSS colours keep working.

## Paper read capacity

Paper state and JSON reads share a per-process cache keyed by org, paper, latest
update seq and snapshot seq. Appends invalidate it; reads verify the seqs in
Postgres, including changes on other replicas. It retains at most 16 papers
and 64 MB of encoded state plus serialised JSON, not decoded Y.Docs.
Compaction housekeeping folds uncompacted updates after 300 rows **or 4 MB**, within its
20-second scheduling window.

Every append checks the merged document under the append advisory lock and
paper row lock before insert: at most **200,000 Yjs structs**, including
pending dependencies, with each delete-set-only client charged one, and at most
**2,000 new client ids in one append**. Client ids never leave a document (every
tab and server write adds one), so the total is bounded through the struct
budget, not counted against a cap of its own. Every caller refuses excess as it
refuses the byte limit (`/sync` with 413). A deterministic 5,000-paragraph
fixture has 20,000 structs. These are structural
bounds, not time or heap guarantees; old documents are not scanned or rejected
on reads.

Signed-out and other-org public exports use the existing sliding-window
helper before materialisation: 30 per paper and 300 in total per minute per
process, then 429 with `Retry-After: 60`. With N replicas the limits allow
N times those budgets. Streams keep their existing reader and output budgets.

## Public session links

A public share link is a bearer credential for the session’s live conversation.
It works only while active and unexpired, in an active org, with an active
creator who still owns that session. Both anonymous reads and link-based
comment/reaction access enforce this.
Removing or disabling an account, or deleting it, revokes all links it created
in the same transaction. Removing a member from another org revokes only their
links on that org’s sessions. Re-adding or enabling them does not restore those
revoked links. Creators revoke their own links with DELETE /api/share.

## Browser responses and uploaded assets

- `next.config.ts` sends `nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, and
  `Permissions-Policy: camera=(), microphone=(self), geolocation=()` on all paths.
  Cross-origin requests retain the origin but not a page path or share token.
  Camera and geolocation are unavailable; same-origin microphone access remains
  available for chat's speech input (`src/hooks/useSpeechInput.ts`). WebContainer
  isolation features are not disabled. Existing COOP/COEP headers are unchanged.
- Non-API paths outside the `/share/[id]`, `/dashboard/[id]` and `/paper/[id]`
  view pages (and descendants) get CSP `frame-ancestors 'self'` and
  `X-Frame-Options: SAMEORIGIN`. The `/dashboard` list remains protected.
  Those view pages are deliberately exempt to preserve embedding;
  this does not relax authentication or visibility checks. These headers do
  not restrict the host's child WebContainer frames or resource loading.
- The app sends no `Strict-Transport-Security` header: set HSTS where TLS
  terminates, with the max-age and subdomain scope you choose.
- **Font filenames:** the font binary route renders inline, with private
  immutable caching and its sniffed media type, and sends an ASCII `filename`
  fallback plus UTF-8 percent-encoded RFC 6266 `filename*`, so Unicode
  filenames never become invalid HTTP header values.

## Python execution

`execute_python` uses a single-use Pyodide worker for every script, including
paper runs with plot capture (`src/lib/python/runner.ts`). After
success or failure the worker is terminated: Python module mutations and
writable in-memory package files cannot reach another run, even in the same
org. A pristine replacement boots ahead of the next call; package loading is
paid per worker, and the paper runner releases its warm worker after 10 idle
minutes.

## Public dashboards

Public dashboard links expose rendered data to signed-out viewers, without SQL,
connection ids, owner or session ids, label owners, or the certifier's user id.
Signed-in viewers from another org also get no connection ids or private
identities, but keep widget SQL and certification staleness. Same-org signed-in
viewers keep the full response. Redacted certifier ids remain truthy so the
certified badge still displays (`src/lib/dashboards/public-dto.ts`).

## Secrets

- **Demo provisioning:** deployment secrets declared by a demo pack
  are copied only into an org whose durable `organizations.demo_pack` matches
  that pack. Bootstrap sets this marker when creating the org, in the same
  transaction. An existing unmarked org is taken, even with `created_by NULL`
  (a creator FK may have been cleared by deletion); it receives no pack
  membership, config or secret updates.

- **Org secrets store:** values are encrypted with AES-256-GCM, a random
  12-byte IV per value and a 16-byte auth tag, bound to their name (and, from
  v2, their org) as associated data (`src/lib/org-config/secret-crypto.ts`).
  Every org secret goes through it: warehouse, LLM, email, Slack, GitHub and
  connector credentials. Without `ENCRYPTION_SECRET` nothing can be stored or
  read. The active `ENCRYPTION_SECRET` must be at least 32 characters; v1
  derivation and the local v2 master-key provider refuse shorter values with
  an `OrgSecretsKeyError` on use, not at process startup. Generate it with
  `openssl rand -hex 32` (64 hex characters from 32 random bytes). Length is
  a configuration floor, not an entropy test: use a cryptographic generator,
  not a passphrase or repeated characters. Losing it makes every stored
  secret unreadable, so back it up with the database. Two key versions, in
  `org_secrets.key_version`:
  - **v1:** one key for every org, derived with HKDF-SHA256 from
    `ENCRYPTION_SECRET`.
  - **v2, per-org data keys (envelope encryption):** each org has a random
    256-bit data key in `app.org_data_keys`, stored only wrapped by the
    master key (`src/lib/org-config/org-data-keys.ts`). The ciphertext starts
    with the version byte and the data key's id. The master key sits behind
    `MasterKeyProvider` (`src/lib/org-config/master-key.ts`); the only mode
    today is local, where it is derived from `ENCRYPTION_SECRET` (a different
    derivation from v1's), so a KMS can replace it later. Unwrapped data keys
    are cached in memory for up to 5 minutes (at most 256), never logged;
    the wrapped row is still read on every use, so a destroyed key stops
    working everywhere at once.

  **Where to run `scripts/backfill-org-data-keys.ts`.** Not in the app
  container: the runtime image has neither `src/` nor `tsx`. It needs the
  source and devDependencies of the version you run, plus the app's database
  and `ENCRYPTION_SECRET*` settings:
  - Kubernetes: a one-off container from the `Dockerfile`'s `eval` target
    with the app's environment; run the command there.
  - Self-host: the database has no host port, so from `selfhost/` in a
    checkout of the version you run, start a one-off container of the `app`
    service with the checkout mounted:
    `docker compose run --rm --no-deps --user "$(id -u):$(id -g)" -v "$PWD/..":/src -w /src app sh -c 'npm ci --include=dev && npx tsx scripts/backfill-org-data-keys.ts <args>'`
    It gets the app's environment exactly as the app does, `ENCRYPTION_SECRET`
    included. Don't pass `selfhost/.env` to `docker run --env-file` instead:
    that takes values literally, while Compose interpolates them (`$`,
    quotes), so a secret with a `$` would differ from the app's and a rewrap
    would wrap every key under a master the app doesn't have.

  **Turning v2 on.** The code default is `off`. Inventory all
  readers, including previews and maintenance jobs sharing the database,
  before enabling writes. Every build reads v1 and v2, but builds from before v2
  throw on `key_version` 2. So writing v2 is opt-in: set `ORG_DATA_KEYS=on`
  only once every build reading the database reads v2. From then on, saving a
  secret stores it as v2, under the org's data key (created on first use). To move
  the rest, run the backfill, which is idempotent and moves only v1 rows:
  `ORG_DATA_KEYS=on npx tsx scripts/backfill-org-data-keys.ts` (all orgs, or
  `--org=<id>`). It refuses to run with `ORG_DATA_KEYS` off. After the backfill, verify no
  v1 rows remain before retiring a legacy key. Turning the flag off stops
  new v2 writes; it does not convert existing v2 rows for older readers.

  **v1 secret names are unique across orgs.** A v1 value is bound only to its
  name, so `drizzle/0119_org_secrets_v1_name_key.sql` adds a partial unique
  index on v1 names: one org's v1 ciphertext can't sit under another org's
  secret of the same name. If duplicate v1 names already exist, the migration
  warns and skips the index; run the v2 backfill, then run that migration's
  SQL again (it is safe to re-run). v2 values are bound to their org too.

  **Rotating an org's data key:** `--rotate-org=<id>` replaces the key and
  re-encrypts the org's secrets in one transaction. Saving a secret meanwhile
  waits for it; reads see the old key or the new one, never a mix.

  **Rotating the master key (`ENCRYPTION_SECRET`),** without downtime, once
  the backfill has run and no build from before v2 reads the database (those
  read v1 with `ENCRYPTION_SECRET` alone):
  1. On every instance, add the new secret as `ENCRYPTION_SECRET_SECONDARY`
     (unwrap-only, never used to encrypt) and roll out.
  2. Swap them: `ENCRYPTION_SECRET` the new one, `ENCRYPTION_SECRET_SECONDARY`
     the old one. Roll out.
  3. Rewrap: `npx tsx scripts/backfill-org-data-keys.ts --rewrap` (idempotent;
     it reports the keys left, which should be 0). The script's own
     environment must match step 2: the new secret as `ENCRYPTION_SECRET`,
     the old one as `ENCRYPTION_SECRET_SECONDARY`. It rewraps only keys not
     under its `ENCRYPTION_SECRET`, so run with the old one there it finds
     nothing, reports 0, and step 4 would then strand every key.
  4. If any v1 secret is left, run the backfill (v1 decrypts with either
     secret). Then remove `ENCRYPTION_SECRET_SECONDARY`.

  **Upgrading an existing short master key.** Do not simply
  replace it or pad it: that changes the derived key. Before deploying this
  minimum, use the current v2-capable release to complete the v2 rollout and
  backfill above, then follow rotation steps 1–4 with a newly generated
  strong key. If already upgraded, configure the strong key as
  `ENCRYPTION_SECRET` and the exact old value as `ENCRYPTION_SECRET_SECONDARY`
  on every reader and the backfill job; backfill remaining v1 rows and
  rewrap v2 keys before removing the secondary. Short secondary values are
  deliberately accepted only for decrypt/unwrap, never encrypt/wrap.
  Keep them only for this migration. For a rolling, no-downtime upgrade,
  rotate on the previous release first so old and new readers overlap.

  **Deleting an org's secrets for good:** `destroyOrgDataKey(orgId)` deletes
  the org's data key, which makes its v2 secrets unreadable, and deletes its
  v1 secrets, which its key never covered. Org deletion calls it.
  Deleting the org also deletes its key (`ON DELETE CASCADE`).
- **Write-only API:** `/api/admin/org-secrets` is admin-only, stores and
  deletes values, and lists names, never values.
- **Errors name the reference, not the value:** a secret that can't be
  resolved is reported as its `env:`/`secret:` reference.
- **Remote MCP tokens** are personal bearer tokens stored as SHA-256 hashes.
- **Backup restores undo access revocations.** Keep traffic blocked until
  `scripts/reapply-deletions.ts` has re-applied deletions, disables, removals,
  role changes and token/share-link revocations from pre-restore audit exports
  of every org. Include later enables and accepted re-adds for last-event-wins.
  See [DATA_DELETION.md](DATA_DELETION.md#backups-and-point-in-time-recovery).

## Backup copies

Backups belong in operator-restricted storage outside the app database, kept
at most 35 days, with deletions replayed before restored data is served. See
[DATA_DELETION.md](DATA_DELETION.md#ad-hoc-copies-and-backup-ownership)
for access, expiry and isolated restore-drill requirements.

Generated Playwright reports can contain tenant data. `/playwright-report/`
is ignored; do not force-add reports.

## Pending organization adds

- Removing an issuer or demoting them to member revokes their pending adds in
  that org. Deployment-wide removal or disabling revokes their issued pending
  adds across every org. Re-enabling or promoting them does not restore adds.
- Acceptance rechecks under the role lock that the issuer still exists, is
  neither disabled nor removed, and is an admin or owner of the add’s org;
  an owner-role add needs an issuer who is still an owner. A demoted owner’s
  pending owner adds stay pending but cannot be accepted.
  This also covers legacy adds without an expiry or an issuer: adds without
  an authorized issuer cannot grant membership. An active admin must cancel
  and recreate such an add; resending only extends its expiry.

## Sign-in

- Who may sign in is `org.allowedEmailDomains`; every provider (Google,
  Microsoft Entra ID, OIDC, trusted header, dev) admits only those domains,
  but for the two exceptions below. A stored config with no domains admits
  nobody. With nothing stored, sign-in
  falls back to the `AUTH_*` env and the domains of the pack
  `ORG_CONFIG_PACK` names; with no pack, no domain.
- Exact addresses (`allowedEmails`) are admitted whatever their domain. Only
  a first-run install (nothing stored, `ORG_CONFIG_PACK` unset or empty) has any: its
  active owners, or `BOOTSTRAP_ADMIN_EMAIL` while it has none. Until it has an
  owner, the setup link printed at start also signs in.
- With `MULTI_TENANT=true`, sign-in also admits people outside the domains
  (`admission()`, `src/lib/auth/sign-up.ts`): members of another org and
  people with an open invitation, or, with `SIGN_UP=open`, anyone. Each of
  them needs an email their sign-in method verifies. Signing in this way joins
  no org; the domains still decide who is in the deployment's org.
- OAuth and OIDC sign-ins need a verified email when the identity provider
  reports `email_verified`. Entra ID always needs proof, as sign-up does:
  `email_verified`, or the `xms_edov` optional claim (add it to the app
  registration), since a tenant admin can set any `email`. Entra ID must be
  single-tenant: the `/common/` and `/organizations/` issuers are refused.
- No method admits a `+tag` address (`bob+x@`): most mail systems deliver
  it to `bob@`, but it is another profile, so a disabled or removed person
  could come back through it with a fresh one.
- An address in `PLATFORM_ADMIN_EMAILS` signs in only with a method the
  deployment vouches for (`refusesPlatformAdmin`,
  `src/lib/auth/providers.ts`): Google, an OIDC or Entra ID issuer that is
  the deployment's `AUTH_OIDC_ISSUER` or `AUTH_MICROSOFT_ENTRA_ID_ISSUER`,
  the trusted header or dev login. Never an issuer the org config picks, nor
  an email link, whose sender the org config names.
- **Trusted header:** sign-in as the email in a request header. Only behind a
  proxy that overwrites that header on every request, and only with
  `AUTH_TRUSTED_HEADER` set to the same header. Direct access to the app must
  be restricted: the provider itself does not authenticate the proxy. On
  Kubernetes, a NetworkPolicy that admits the app port (3000) only from the
  proxy's namespace (e.g. `ingress-nginx`, plus node-local traffic for
  kubelet probes) does this, given a CNI that enforces NetworkPolicy.
- **The desktop app** (`desktop/`) signs its one user in this way, with
  itself as the proxy. It asks for a name, not an email: the address it signs
  in as is made from the name under `desktop.localhost`, the only domain it
  allows, so no real address is ever admitted. The server listens on `127.0.0.1` only, but nothing
  keeps other programs on the computer from that port, so the header's name
  is the secret: 32 random bytes made at every start, given to the server as
  `AUTH_TRUSTED_HEADER`, and sent only by the app itself: when it signs in,
  and on requests from its own window to its own origin
  (`desktop/main/request-policy.js`), and only once its own server process
  has said it holds the port (`desktop/main/server-process.js`): a program
  that took the port first gets neither the name nor the cookie. The page never sees the name. Another program, or another user of the computer, gets the
  sign-in page and no further. A program running as the same OS user is not
  kept out: it can read the app's files and processes, as with any desktop
  app. What the app installs, and how it verifies an update:
  [desktop/README.md](../desktop/README.md#what-you-are-trusting).
- **Dev login** checks no identity. It is automatic only with
  `NODE_ENV=development`; unset, test and unknown modes fail closed on both
  env and stored-config paths. The existing operator override
  `AUTH_DEV_LOGIN=true` still permits it, including in production; never set
  that on an install anyone else can reach. A stored production config must
  also list the dev provider. This interlock applies when providers are
  resolved, not only at build time.
- A disabled user can't sign in, and their session ends at its next request
  once the access cache expires (30 seconds, with NOTIFY invalidation). The
  JWT callback preserves the cookie on a database error; this alone is not
  permission to serve a protected request. See the request-path policy below.
- If the stored sign-in settings can't be read, the app keeps the last ones it
  loaded, else refuses sign-in; it never falls back to the defaults.
- The first owner is `BOOTSTRAP_ADMIN_EMAIL` or, failing that, the first
  person to sign in: set it before the sign-in page is reachable.
- A signed-in person is the profile whose email equals theirs trimmed and
  lowercased, exactly. Profiles written before this rule may hold a
  mixed-case email nobody can sign in as; see below.

Removing a member revokes their explicit deck shares, workflow memberships and
chat/paper invitations in the org after transferring owned content to the
chosen successor. Removing a deployment-org member revokes these grants
everywhere, since that removal disables the account and ends all its org
memberships. Re-adding the same profile does not restore these grants; owners
must share private content again.

Org-scoped browser state (queued follow-up text and cached org fonts) is
cleared before sign-out, org-switch reloads, support-session entry and exit,
and successful impersonation start, switch and exit (`clearOrgScopedStorage`).
A queued prompt is discarded rather than restored or sent as the next account
on these paths. Other browser preferences are kept; unavailable storage does not block
sign-out or navigation.

Details: [SELF_HOST.md](SELF_HOST.md#sign-in).

### Authentication audit events

`src/auth.ts` records `sign_in.success` from the Auth.js success event, not
from admission alone. `sign_in.failure` covers admission denials (including
sign-up redirects and email-link rate limits), credentials rejected before that callback (dev, trusted
header and setup), and Auth.js errors on sign-in/callback requests (including
OAuth and invalid/expired email links). Requesting an email link is not a
successful sign-in. Rejected requests that never reach Auth.js, IdP failures
that never return to the app, and ingress denials require edge/IdP logs.

Rows belong to the deployment sign-in org (`SIGN_IN_ORG_ID`), not an org
claimed by the request. Success actors are `sha256:` plus the SHA-256 of the
trimmed, lowercase authenticated email, permitting correlation without storing
the address. This is pseudonymization, not anonymization: known addresses can
be guessed and hashed. Account deletion replaces it with `deleted-user:<profile id>`,
as it does the email (`docs/DATA_DELETION.md`). Failure actors are `system:auth`; success without an email uses
`system:auth:unavailable` rather than conflating it with failure. Unverified
claimed addresses are not retained. Metadata contains only an allowlisted provider ID;
no tokens, credentials, raw provider errors, IPs or profile payloads.

**Delivery:** awaited callback/event writes use the existing audit helper
and explicit RLS org scope. A committed Postgres insert is the durable record;
there is no durable retry queue. Failure does not block authentication: it emits
`[audit] authentication_delivery_failed` with the minimized event, never the
DB error. Auth.js has no failure event; its synchronous error logger starts
that write but cannot await it, so process termination can lose that row. The
logger also emits `[auth] Authentication error` synchronously, without details.
These signals are not themselves durable delivery or configured alerts. Other
callers of `recordAuditEventBestEffort` remain best-effort.

**Integrity and retention are the operator's.** The app database is not
immutable evidence against its writer or operator. The audit table has no
REVOKE or trigger against DELETE: org deletion purges every org-scoped table
and retention purges audit rows (`docs/DATA_DELETION.md`). For tamper-evident
records, collect the app's authentication signals and audit inserts in an
external append-only sink whose retention is managed apart from the app's
database credentials.

### Session cookies and request origins

- **Privileged cookies:** impersonation and support cookies
  take Secure from `AUTH_URL` (or `NEXTAUTH_URL`) and the request scheme,
  including the first `X-Forwarded-Proto` value: either HTTPS signal keeps
  Secure, even if the other says HTTP. Unknown schemes are Secure, never a
  downgrade. HTTPS gets Secure even outside production;
  explicit local HTTP works in production images. These remain HttpOnly,
  SameSite=Lax and time-limited. The deployment operator must set the
  correct public auth URL, serve HTTPS and overwrite forwarded headers at
  ingress; direct client access to the app must be blocked.
- **Dev login:** only `NODE_ENV=development` enables it automatically.
  `AUTH_DEV_LOGIN=true` is an explicit operator override, not an IdP control.
  Compose passes the whole `.env` to the app, so leave it out on reachable
  installs.
- **Public routes and origins:** Auth, share and
  dashboard-share API exemptions match whole path segments. The dashboard
  exemption matches only `/api/dashboards/<id>` and its `/widgets` list, not
  all descendants; public reads still reach the handler, which checks
  visibility, while private descendants require a cookie before their own authorization. The proxy is
  only a cookie-presence gate, never the resource authorization control.
  The default production URL used for display links is not trusted as a
  CSRF origin: only an explicitly set `APP_URL` adds a second trusted origin.
  The self-host Compose requires `APP_URL` and pins `AUTH_URL` to it; other
  deployments must set both explicitly before exposing the service.

### Deployment-wide disabling and sole-owner tenants

The deployment org's access managers may disable an account across every org
(`src/lib/roles/manage.ts`). An owner can disable any other deployment member;
an admin cannot disable an owner. Nobody may disable themselves or remove
the deployment's last active owner. A tenant admin's membership changes are
org-local, not this deployment-wide authority. Multi-tenant, the deployment
org's `org.allowedEmailDomains` decide who is a deployment member, and only
an owner can change them, so an admin can't add another tenant's domain to
reach its people.

Disabling deliberately proceeds even if the account is another tenant's sole
active owner: emergency containment takes priority over tenant availability.
Those orgs are recorded as `orgsNeedingOwner` in the access-change audit; no
replacement owner is appointed automatically. Existing tenant members do not
become owners. The deployment operator should review that audit and arrange
recovery with the tenant (restore the account only if safe, or arrange an
authorized replacement owner). Re-enabling does not resurrect revoked MCP
tokens.

### Legacy mixed-case profiles

`scripts/merge-mixed-case-profiles.ts` finds profiles whose email
isn't lowercase (or has surrounding whitespace) and fixes them. Run it where
you would run `scripts/backfill-org-data-keys.ts` (see "Where to run" above),
against the build whose migrations the database has: it refuses when the
database's foreign keys to `app.profiles` differ from the schema's.

- `npx tsx scripts/merge-mixed-case-profiles.ts`: dry run. Lists each such
  profile, oldest first, with whether a profile with its normalized email (its
  "twin") exists, the rows it owns per referencing column, the rows that would
  collide with the twin's, and what `--apply` would do. Changes nothing.
- `npx tsx scripts/merge-mixed-case-profiles.ts --apply`: does it, one
  transaction per profile under the role lock, deciding again on the rows as
  they are then. Idempotent: a rerun finds only what was skipped or failed.

What `--apply` does with each profile:

- **No twin:** its email is normalized in place; nothing else changes. A
  disabled profile stays disabled, and now blocks its owner's sign-in (before,
  signing in created a fresh profile instead).
- **Several legacy profiles of one email, no twin:** the oldest is normalized
  in place, and the others merge into it.
- **An active twin:** every row naming the legacy profile moves to the twin,
  then the legacy profile is deleted. The columns moved are every foreign key
  to `profiles` in the schema plus `page_views.user_id` (a plain uuid). On the
  profile itself, the twin keeps the higher `role` (the deployment org's role)
  and the earlier `created_at`, the later `signed_in_at` (so a twin made by an
  invite keeps the legacy sign-in), and takes the legacy `active_org_id` if it
  has none.
- **Either side disabled, removed or deleted:** skipped and reported, as
  someone decided something about that account. To merge them, re-enable the
  inactive one and run it again; left alone, nobody can sign in as the legacy
  profile.

Where both profiles have a row under one unique key, the twin's row stays and
the legacy one is deleted, after the twin's takes these values from it:

| Table (key) | The twin's row keeps |
| --- | --- |
| `org_memberships` (org) | the higher role, the earliest `created_at` |
| `session_members` (session) | the higher role, the earliest `invited_at` and `accepted_at` |
| `workflow_members` (workflow) | the higher role, the earliest `invited_at` |
| `deck_shares` (deck) | the higher role, the earliest `created_at` |
| `session_reads` (session) | the latest `last_viewed_at` |
| `session_pins` (session) | the earliest `created_at` |
| `dashboard_bookmarks` (dashboard) | the earliest `created_at` |
| `workflow_bookmarks` (app) | the earliest `created_at` |
| `artifact_reactions` (artifact or message, emoji) | its own reaction |
| `message_feedback` (message) | its own feedback |
| `notifications` (mention of one comment) | its own notification |
| `agent_memories` (org, path) | its own memory; the legacy one is dropped |
| `deck_themes` (org, name) | its own theme; the legacy one is dropped |

The dry run counts these collisions per table, so dropped memories and
themes can be copied out first. When several legacy profiles merge into one
twin, each is counted against the twin as the earlier merges leave it, and
the dry run shows the twin's `profiles.role` after each merge (the higher of
the two). The rules live in
`src/lib/roles/legacy-profiles-core.ts` (`CONFLICT_RULES`); a test fails when a
new unique key on a profile column has none.

Each change is audited in every org the profile has rows in (the deployment's
own org when none, or when its role changed), with actor
`system:merge-mixed-case-profiles` and action `profile.legacy_merged` or
`profile.legacy_email_normalized`; a merge's row lists that org's moved and
dropped rows. Columns that name a person by email text (`audit_events`,
`org_config_versions.created_by` and the like) are history and stay as
written.

## Scheduled check capacity

Scheduled ticks and Run now share PostgreSQL advisory admission slots: at
most 3 executing checks per org, 4 per schedule owner across all their orgs,
and 12 across the deployment, including threshold-enabled checks. The owner
cap keeps one user, who may create several orgs, from holding more than a
third of the deployment's slots. Each pod also bounds pending admission
attempts to 3 per org, 4 per owner and 12 total before checking out a connection. Slots cover warehouse execution and
Slack delivery; session exit releases them after a crash. As with other
advisory locks, a lost database connection can release a slot before its
warehouse operation finishes.

Due checks are interleaved by org (oldest first within each org), rather
than one global oldest-first backlog. An org at capacity is skipped, not a
reason to stop the tick. Deferred checks remain due. Execution uses a
separate 12-connection lock pool; it cannot take connections from the
maintenance/export lock pool (20 connections unless `DB_LOCK_POOL_MAX` says otherwise).

Creation through the API and agent is serialized per org and limited to
100 schedules per owner per org and 500 per org, including paused schedules.
Existing schedules above the quota are not deleted; further creation is
refused until below it. Run now skips checks run within the past minute
(including scheduled runs); the database claim enforces that cooldown
atomically across replicas. If every check is cooling down it returns 429;
if every admission is busy it returns 409 without queueing execution.
A started response still means work was launched, not that it succeeded.

## Slack posts from scheduled queries

The org's bot can post to any channel it is in, so a schedule posts only to
channels its owner is in: the owner's Slack account (found by their email)
must be a member, as `users.conversations` shows it to the bot.

- **On save:** creating a schedule with channels, or an edit that
  adds channels, is refused (403) for a channel the owner isn't in, or when no
  Slack account uses their email; 502 when Slack can't be asked.
- **On each post:** `sendRunToSlack` checks again, after it
  claims the run and before the AI summary, with one user lookup and one
  channel listing per owner a minute: runs of the same owner
  within a minute of the first check share its answer, so a membership
  change applies within a minute of that check. The minute starts at the
  check, after the run's warehouse query, not at the scheduler tick, so a
  run of the next tick may still reuse it. A failed check is not shared:
  the next run asks Slack again. This covers schedules
  saved before the save-time check existed and owners who left a channel
  since. A channel the owner isn't in is skipped;
  with none left, nothing is posted, no summary is made, and the run's
  `slack_thread_ts` is `'skipped'`. The owner gets a notice (the bell, and
  email if they turned it on), at most one per schedule a day, naming the
  channels.
- **When Slack can't be asked for now** (`isTransientSlackError` in
  `src/lib/slack/client.ts`: `ratelimited`, `internal_error`,
  `fatal_error`, `service_unavailable`, `request_timeout`, an HTTP 429 or
  5xx, a timeout, a network error or a body that isn't JSON): the run posts
  to every channel, with a warning in the log (fail open). A lookup answered
  429 with a Retry-After of at most 5 seconds is retried once first, so a
  rate limit fails open only when it lasts past that. Every channel
  passed the save-time check or predates it, and a Slack outage would
  otherwise drop alerts silently.
- **When Slack refuses the check** (any other error code: `missing_scope`,
  `invalid_auth`, `not_authed`, `account_inactive`, `token_revoked`, ...):
  these fail every run the same way, so retrying or failing open would mean
  the check never applies. Every channel is skipped, as above, and the
  owner's notice
  names the Slack error. A profile with no email has no Slack identity, so
  its schedule posts nowhere.

## Dependency scanning

- `.github/dependabot.yml` requests weekly grouped minor/patch version updates
  for the root npm lockfile, GitHub Actions and the digest-pinned Docker base
  images (`Dockerfile`, `selfhost/docker-compose.yml`), capped at three open
  version-update PRs per entry; major bumps arrive as separate PRs, except node
  and postgres majors, which Dependabot does not propose and are moved by hand.
  `webcontainer-template` is excluded: its `package.json` and lockfile are
  embedded in `src/lib/webcontainer/template.generated.ts` (a Dependabot PR
  could not pass `template.test.ts` without `npm run template:build`), and its
  React 18 / Recharts 2 / Tailwind 3 majors are the scaffold contract. Update
  it by hand, then run `npm run template:build`.
- `.github/workflows/security.yml` runs
  `npm audit --omit=dev --audit-level=high` on pull requests and pushes to
  main, using Node 22, with SHA-pinned actions, read-only repository permissions and no
  persisted checkout credentials. It covers the root production
  dependencies, not dev dependencies, the template or images.

## Request and admission bounds

- Chat, Slack webhooks (both URLs) and dashboard import use `readCapped`
  before decoding or JSON parsing. Excess bodies cancel the stream and return 413 regardless of Content-Length.
  Chat/import authenticate first, so unauthenticated callers cannot make the
  app buffer their bodies; Slack caps before org/secret lookup and HMAC.
- Chat accepts at most 100,000 UTF-16 units of message text, five 5MiB
  images, and five files (5MiB UTF-8 text/CSV or 20MiB decoded PDF each),
  matching InputArea's attachment limits. Invalid shapes or field limits
  return 400 before model/config/warehouse work or writes. The 200MiB wire
  ceiling accommodates base64 and worst-case JSON escaping; it is not a
  recommended ingress limit. Buffering and parsing still multiply memory
  below that ceiling. Attachment names/ids are bounded to 1024/128 units.
- Slack has a 1MiB wire limit; dashboard manifests 25MiB, measured in bytes
  while streaming.
- `GET /api/sessions` defaults to and caps `limit` at 100 rows (`offset` pages).
  The panel's first page (no `search`, no `limit`, `offset=0`) also returns up
  to 100 of the caller's pinned sessions beyond a full page, so at most 200 rows.
  Detail reads (`id`) return the latest 500 messages and 500 artifacts in
  chronological order; `offset` and `artifactOffset` independently page
  backward through newest-first database windows. Ties have no stable order
  (ids are random), so a page boundary inside a tie can repeat or skip a row. The response
  supplies `nextOffset` (list) or `pagination.nextOffset` and
  `pagination.nextArtifactOffset` (detail); null means no further page is
  indicated. A full final page can be followed by an empty page. Nonnegative
  safe-integer offsets can shift during concurrent inserts. The current UI
  displays only the first page, so large histories need API pagination.
- The history sidebar's status poll accepts at most 200 visible session IDs
  and checks for a newer list head with a separate one-row query, rather than
  returning every session status on each poll.
- Usage `range` is an integer clamped to 1–365 (non-finite: 30); `period`
  is day/week/month (unknown: day). Existing dashboard ranges still fit.
- **MCP rate limit:** the database-backed minute
  window counts each user within the token's org, across all their tokens
  and replicas, under the existing per-user advisory lock. The default is
  20 calls/minute; different users/orgs have independent budgets. The
  existing concurrent-run cap is per user across orgs. Reservation failures
  fail closed, not to a weaker process-local fallback.

## Slack replies to scheduled queries

A reply acts as an existing member matched by email only after its Slack
identity is bound to the configured bot token's workspace (`auth.test`). The
HMAC-verified event payload's `team_id` and a present `event.user_team` must match
that workspace; the app signing secret alone does not identify an installation.
Before looking up membership, both new and mapped threads require
`users.info` to return the same `user.team_id` and no true `is_stranger`.
Missing home-team information or a failed lookup refuses the reply. Slack
Connect users from other workspaces receive no answer, even if their email
matches a member. Enterprise Grid is out of scope: members of a sibling
workspace in the same Grid org, and Slack Connect users, are not admitted
(their team differs from the bot's `auth.test` team), and a reply with no single
team, such as when `auth.test` returns none, is refused. Disabled-account and
membership/sign-in checks still apply.
This trusts Slack's workspace-local identity; it does not establish a persistent
Slack-user-to-profile link or independently verify email ownership.

## Workload hardening

The `Dockerfile`'s runner and eval images run as `nextjs` (uid/gid 1001).
App, migration and eval containers need no root, no privilege escalation, no
Linux capabilities and no service-account token: their source has no
Kubernetes API client. Run them that way (`runAsNonRoot`, `RuntimeDefault`
seccomp) where the orchestrator allows. Migration containers need only the
database settings (`scripts/migrate.mjs:resolveConnectionConfig`).

## Interrupted LLM requests

Cancelled and failed agent streams retain provider-reported input and cache
tokens in `claude_calls`, including sub-agent requests, retries and fallbacks.
Output uses the last provider count plus any subsequent streamed text and
thinking characters divided by four (rounded up); without a count, all
streamed characters are estimated. Successful turns use their
final usage as before. These rows count toward org daily and monthly token
budgets; cancellation does not refund already observed usage. This is partial
accounting, not a provider billing reconciliation: unreported prompt usage and
output generated after the client disconnects cannot be measured here.

## LLM connection tests and prompt routing

Settings → Admin → LLM tests return a fixed status, model and host verdict,
not the provider's error body (`src/lib/agent/test-llm-connection.ts`).
Local configuration refusals name missing refs, not values.
`/api/route-prompt` falls back to chat with a fixed debug reason when the
classifier fails or throws; provider details stay server-side.

## MCP tool annotations

`run_analysis` is annotated as potentially mutating and destructive, not
read-only (`src/lib/mcp-server/server.ts`): a run can change application
state even though warehouse SQL is read-only. Client approval hints do not
replace server tool authorization. Fetching a stored result
(`get_analysis_result`) is read-only.

## Run event streams

Owning a run is not enough to stream it. Opening its event stream requires
session view access, and the stream rechecks session view and org, account
and impersonation access every 30 seconds (cached). A failed, missing or
timed-out check (10-second deadline) refuses the open or closes the stream
before the next event read. See `src/app/api/runs/[runId]/events/route.ts`
and `src/lib/orgs/stream-access.ts`.

## Prompt classification budgets

`POST /api/route-prompt` checks the authenticated org's daily and monthly LLM
token budgets before calling the classifier. A budget refusal returns the safe
`chat` default without an LLM call or usage record; the subsequent chat run
has its own admission check. This uses `checkOrgRunLimits`' existing budget
semantics, not a per-user rate limit or an atomic token reservation.
