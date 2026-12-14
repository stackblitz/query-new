# Remote MCP Server

query.new exposes its analysis engine to Claude as a remote [MCP](https://modelcontextprotocol.io)
server, so you can run analyses from a Claude conversation instead of copy-pasting
between Claude and the website.

- **Endpoint:** `https://<your-domain>/mcp`
- **Transport:** Streamable HTTP (stateless)
- **Auth:** OAuth sign-in (Claude web / desktop / mobile), or a personal bearer token (Claude Code, scripts)

## Setup

### 1. Claude web / desktop / mobile: sign in

Settings → Connectors → **Add custom connector** → URL `https://<your-domain>/mcp`,
with **no** header. Select **Connect**: Claude opens query.new, you sign in (if
you aren't already) and approve, and the connector then acts as you.

Each person connects with their own account. Don't share a connector that was
set up with a personal token in an `Authorization` header: every call through it
runs as the token's owner, with their connections, memory and history, and is
audited as them.

How it works: `/mcp`'s 401 names its protected resource metadata (RFC 9728),
which names query.new as the authorization server (RFC 8414). The client
registers itself (RFC 7591), sends you to `/oauth/authorize` with PKCE (S256),
and exchanges the code at `/api/oauth/token`. See [OAuth](#oauth).

### 2. Claude Code and scripts: generate a token

Settings → **Connect to query.new** → name the token → **Generate token**.

The raw token is shown **once**. Copy it before leaving the page — it is stored
as a SHA-256 hash, so it cannot be recovered afterwards. Generate a new one if
you lose it.

### 3. Claude Code

Copy the ready-made command from Settings → **Connect to query.new** — it carries
this domain and your token already. It looks like this:

```bash
claude mcp add --transport http query-new https://<your-domain>/mcp \
  --header "Authorization: Bearer <your token>"
```

No `timeout` to set. Claude Code puts a **60-second timer on the first response
byte** of an HTTP MCP call, and an analysis sends nothing until it is done — but
`MCP_ANALYSIS_TIMEOUT_MS` is 30 seconds, so we always answer inside that timer,
with the analysis itself or with a session id and a link. That is the whole
reason the deadline is short: it buys a setup command with nothing in it to
forget. `-s user` / `-s project` picks a different scope than the default
`local`.

**If you raise `MCP_ANALYSIS_TIMEOUT_MS`** near or past 60 seconds, this command
is no longer sufficient — the client aborts before we can hand back the link,
and you get a bare error instead. `claude mcp add` has no flag for `timeout`, so
the entry has to be written with `claude mcp add-json` (or `MCP_TOOL_TIMEOUT`
set high enough) to raise the first-byte timer above the new deadline.

Entries written by the older `add-json` command still work — they just carry a
`timeout` that is now larger than anything we need.

### 4. Use it

Ask Claude anything about company data:

> What was MRR this month? How has it moved over the last 6 months?

Claude calls `run_analysis`, the engine runs the full analyst workflow against
Snowflake, and the findings come back into the conversation with a link to the
interactive report.

## Tools

### `run_analysis`

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `query` | string (1–4000 chars) | yes | The question in plain English. Don't write SQL. |
| `session_id` | uuid | no | Continue a previous analysis. Returned in `_meta.session_id`. |
| `greenfield` | boolean | no | Answer without the user's memory from earlier analyses (the run gets no `/memories` tool). Always a new session; rejected with `session_id`, and refused if another run (from the web, say) starts in the new session before this one is admitted. A follow-up on a greenfield session (`session_id` without `greenfield`) is an ordinary run with `/memories`, and can save findings from the greenfield answer for later runs: eval and comparison clients should start every run greenfield instead of following up. |

Returns the written analysis plus a deep link. Results longer than
`MCP_MAX_RESULT_CHARS` are truncated to an excerpt plus the link, so one call
can't swallow Claude's context.

Analyses run under **your** account: your connections, memory, and history. The
acting user comes from the token, never from a tool argument — there is no user
parameter in the schema, so a prompt-injected conversation cannot make the tool
act as somebody else.

MCP-initiated analyses appear in your website history, tagged as coming from
Claude.

### `get_analysis_result`

| Parameter | Type | Required | Notes |
| --- | --- | --- | --- |
| `session_id` | uuid | yes | The Session ID from an earlier `run_analysis` result. |

Reads back an analysis that has already been started: its run status plus the
answer once there is one. Pure database reads — it starts nothing and spends no
warehouse time.

This is the exit from the timeout path. `run_analysis` gives up at
`MCP_ANALYSIS_TIMEOUT_MS` and hands back a session id while the run finishes
server-side; the client can also abort the call earlier on its own timer. Either
way the answer lands in the session a minute or two later. Before this tool the
only thing that accepted a session id was `run_analysis`, which *appends a new
question* — so "did that finish?" cost a second full analysis. Now it costs a
row read.

Returns one of:

- the written answer, formatted and truncated exactly as `run_analysis` does;
- a still-running status, with a suggestion to check again in ~30 seconds;
- the failure reason, for a run that failed or was cancelled.

It reaches the same sessions `run_analysis` will continue — your own plain chat
sessions. A session id that is missing, someone else's, or a
dashboard/workflow/builder conversation gets one indistinguishable "does not
exist or belongs to someone else", so the tool cannot be used to probe for ids.

**It reads your own runs, not the session's.** Owning a session is not the same
as being its only author: `session_members` carries editors, and `/api/chat`
auto-admits any signed-in user as an editor on a session marked public. So the
newest run in a shared session can belong to somebody else, and returning it
would report their status and hand their answer back as the reply to *your*
question — putting text they steered into your model's context. The run lookup
is scoped by user id for that reason.

Within your own runs, the answer is resolved from the question the run was
started for (`runs.message_id`), taking the first reply after it — the identical
read `run_analysis` performs, so one run resolves to one answer the same way in
both tools. A run with no triggering message left falls back to a time bound,
which is weaker but still confined to your own runs.

**Limits.** Calls count against `MCP_RATE_LIMIT_PER_MINUTE` like any other, which
is what bounds polling — check every ~30s, not every second. They are exempt
from `MCP_MAX_CONCURRENT_ANALYSES` in both directions: a read neither occupies a
slot nor is refused when the slots are full. That exemption is load-bearing —
"you already have 3 analyses running" is precisely when you need to fetch one of
them, and blocking the fetch would close the exit again.

The exemption is expressed as a list of read-only tools (`READ_ONLY_TOOLS` in
`rate-limit.ts`), not as a list of the tools that count. Both split the current
tools the same way, but only that direction fails closed: a tool added later
and never registered is capped rather than silently uncapped.

### Papers: `list_papers`, `read_paper`, `create_paper`, `edit_paper`, `list_connections`

These tools let a client publish an analysis as a [paper](PAPERS.md): a document people can read, comment on and edit together. Its charts and tables refresh from the warehouse.

| Tool | Parameters | Notes |
| --- | --- | --- |
| `list_papers` | `query?`, `scope?` (`all`, `mine`, `shared`), `labels?` | Papers you can open, newest first, with links. `labels` keeps only papers carrying every label named. |
| `read_paper` | `paper_id` | Markdown. Each block is prefixed with `[#id]`; suggestions and open threads are marked. |
| `list_connections` | none | The org's connections: `id`, `label`, `type`, `dialect`, `default`, `description?`, `scope`, and a top-level `connection_required`. `id` is a block's `connection` in `create_paper` / `edit_paper`: required with two or more connections, optional with one; with none, leave it out (the deployment's default Snowflake warehouse, if one is configured). |
| `create_paper` | `title`, `content?` or `markdown?` + `blocks?`, `view_access?` (`private`, `org`, `public`), `org_can_edit?`, `labels?`, `from_session_id?` | Returns the paper's link to share. `content` is the paper in reading order: `{ markdown }` text items and blocks, so each block sits beside its text. Blocks are charts (generate_chart fields) or story blocks (render_block fields), each with the `sql` behind it, all checked before the paper is created. An item that fails to go in is listed in `content_errors` with the `after_block_id` to retry it at through `edit_paper` (`null`: the start; none: `read_paper` to find where it goes). `markdown` + `blocks` still works: the text, then the blocks after it. `from_session_id` copies a `run_analysis` session's charts and story blocks in, with their SQL, after the text (after all of `content`; before `blocks`). |
| `edit_paper` | `paper_id`, `edits?`, `blocks?`, `as_suggestions?`, `title?`, `view_access?`, `comment?` | `edits` are `insert` / `replace` / `delete` ops, as in the in-app agent's tool. Each block in `blocks` takes `after_block_id?` or `position?` (`start`, `end`); without either it goes after the previous block, the first at the end. |

- **Who they act as:** the token's owner, with the same grants as in the app. Only editors edit, and only the owner changes sharing.
- **Edits apply directly:** you are the author here. Pass `as_suggestions: true` to propose edits for the paper's editors to accept instead. The in-app agent always suggests.
- **Limits:** the tools start no agent run, so like `get_analysis_result` they are exempt from `MCP_MAX_CONCURRENT_ANALYSES` and count against the per-minute limit.
- **Read-only flags:** `create_paper`, `edit_paper` and `run_analysis` are not `readOnlyHint`; an analysis run can mutate application state through its agent tools.

## Managing tokens

- Up to **10** live personal tokens per account. Apps connected with OAuth
  don't count; up to 10 of those per account and org, the oldest disconnected
  past that.
- Settings lists each token's prefix, creation date, and last-used date, and
  each connected app with when it connected.
- **Revoke** (a token) and **Disconnect** (an app) take effect immediately — the
  next request with that credential 401s.
- Tokens work for scripts too: the same `Authorization: Bearer` header against
  the same endpoint.

## OAuth

query.new is its own authorization server: the code is in
`src/lib/mcp-server/oauth/`.

| Endpoint | Purpose |
| --- | --- |
| `GET /.well-known/oauth-protected-resource[/mcp]` | Resource metadata: `/mcp` and its authorization server |
| `GET /.well-known/oauth-authorization-server` | Authorization server metadata |
| `POST /api/oauth/register` | Dynamic client registration |
| `GET /oauth/authorize` | Consent page; signed out, it goes through `/login` and back |
| `POST /api/oauth/token` | `authorization_code` and `refresh_token` grants |
| `POST /api/oauth/revoke` | Token revocation (RFC 7009) |

- **A grant is a token.** Approving creates an `api_tokens` row, so a grant
  gets the same checks as a personal token on every call (revoked, disabled
  user, left the org, suspended org), the same audit rows and rate limits, and a
  Disconnect button in Settings. It acts in the org the consent page showed;
  if you switched org before approving, the approval is refused.
- **Audited by grant id.** A grant's creation is `api_token.create`, its
  revocation `api_token.revoke` (from Settings, by the app, or by the server
  as below), so a restore's access replay re-applies them.
- **Access tokens last 1 hour**, then the client refreshes (an expired one
  writes no `auth_failed` row). **Refresh tokens rotate** on every use and
  expire after 30 days unused. A refresh token works once: any replaced one
  (`oauth_refresh_token_history`) presented again more than a minute later
  means someone else holds the grant, which is revoked. An authorization code works once and lasts 10 minutes, and
  presenting one again revokes the grant it produced.
- **Public clients, PKCE S256 only.** No client secrets: a desktop or mobile
  app can't keep one. Up to 5 redirect URIs, https or http on localhost; a
  localhost one may come back on another port (RFC 8252), any other must match
  exactly.
- **Errors are shown, never redirected.** Anyone can register a client, so an
  invalid request is reported on the consent page rather than sent to the
  client's redirect URI; that URI is only followed after Approve or Cancel.
- **Registration stores nothing.** The `client_id` is the registration (name and
  redirect URIs) signed with a key derived from `AUTH_SECRET`, so the public
  registration endpoint is not an unauthenticated write. Rotating `AUTH_SECRET`
  makes clients register again before their next sign-in; existing grants keep
  refreshing, since they are bound to the client_id's hash, not its signature.
- **The consent page shows where it sends you back.** Any client can register
  as "Claude"; the redirect host is the part it can't fake.
- **URLs come from a trusted host.** The issuer and resource are built from
  `APP_URL` or a `TRUSTED_APP_HOSTS` match, never from a raw `Host` header.
- `MCP_TOKEN_ACCESS` gates approving an app just as it gates creating a token.

## Security

- **Never put a token in a URL.** The endpoint rejects `?token=`-style requests
  with a 400. Credentials in query strings leak through access logs, proxies,
  and browser history — the MCP authorization spec forbids it.
- Tokens are stored as SHA-256 hashes; the raw value exists only in your hands.
- **Every invocation is audited** — user, token, tool, outcome, duration, plus
  the caller's IP and user-agent. The address matters because every row for one
  token otherwise carries the same `user_id`/`token_id`: if a token leaks, it is
  the only field that separates the owner's traffic from an attacker's.
- **Rejected credentials are audited too** (`outcome: 'auth_failed'`), which is
  what makes a leak visible before the token is ever used successfully —
  including a token that keeps being presented after you revoked it, since the
  row names the token even though the request was refused. Only credentials
  shaped like ours (`query_…`) are recorded: `/mcp` bypasses any SSO in front of
  the app and may have no edge rate limit, so a row per unauthenticated request would amount to an
  unauthenticated write endpoint.
- **The trustworthy client address is `X-Real-IP`, or the *last*
  `X-Forwarded-For` entry**, and only with `TRUST_CLIENT_IP_HEADERS=true`
  (without a proxy that overwrites them, the caller writes both, so rows then
  carry no address) — nginx appends the peer, so a caller who sends
  their own `X-Forwarded-For` only prepends a value of their choosing. Reading
  the left end (as `src/lib/request-url.ts` correctly does for *hosts*) would
  log an attacker-supplied address and be believed during an incident. Set
  `MCP_TRUSTED_PROXY_HOPS` if another proxy is added in front of nginx, or if
  the controller runs with `use-forwarded-headers: true` — verify that before
  trusting the field in anger.
- **Auth failures are throttled before they reach the database.** `/mcp`
  bypasses SSO and may have no edge rate limit in front of it, and the `auth_failed` write happens
  before any per-token limit can — the rate limiter only runs inside a tool
  call, which an unauthenticated request never reaches. The `looksLikeApiToken`
  shape check is not sufficient on its own: `query_` plus twenty characters
  satisfies it, which left an unauthenticated `INSERT` behind a regex, against a
  table with no retention policy. `auth-failure-throttle.ts` caps it at
  `MCP_AUTH_FAILURE_MAX_PER_IP` rows per address per
  `MCP_AUTH_FAILURE_WINDOW_MS`, in process, so a throttled probe costs no query
  at all — a dedupe that read a table first would keep the amplification it was
  meant to remove. Volume was not the worst of it: the value of these rows is
  that they expose a leaked token, and anyone holding one could otherwise bury
  their successful calls under a flood of failures. The budget is per pod, so N
  replicas admit N times as many rows; that is a bounded multiple of a small
  number, and detection needs a few rows per source rather than all of them.
- **Still worth doing at the edge.** The throttle bounds the write, not the
  request. A rate limit on `/mcp` at your edge (with ingress-nginx,
  `nginx.ingress.kubernetes.io/limit-rps` on the `/mcp` Ingress) is the
  missing outer layer.
- **No retention policy yet.** `mcp_audit_log` grows without bound and now holds
  IP addresses, i.e. personal data. A documented window plus a cleanup job is
  outstanding work, tracked as the next step on this table.
- **Error text returned to the model is capped.** `runs.error` is an unbounded
  column and the failure branches skip `formatResult`, so `errorExcerpt` bounds
  them separately — otherwise a failure could return more into a context window
  than a successful answer is allowed to.
- `run_analysis` advertises `readOnlyHint: false` and `destructiveHint: true`: a
  warehouse read-only role does not restrict the agent's application tools.
  These are client approval hints, not server-side authorization.
  `get_analysis_result` stays read-only: it writes nothing beyond its audit
  row and touches no warehouse.
- Claude calls from Anthropic's cloud (egress range `160.79.104.0/21`), so the
  endpoint must be publicly reachable over HTTPS. Optionally allowlist that
  range at the WAF — but note it blocks users' own scripts.

## Reaching /mcp past SSO

If the rest of the host sits behind an auth proxy (oauth2-proxy at an nginx
ingress, say), an MCP client cannot satisfy it: the redirect to the login page
hands it HTML where it expects JSON-RPC. So `/mcp` is exempted at **both**
layers, and it needs both to work. So are the OAuth endpoints a client calls
itself: the two `/.well-known/oauth-*` documents and `/api/oauth/register`,
`/api/oauth/token` and `/api/oauth/revoke`. The consent page
(`/oauth/authorize`) and its submit (`/api/oauth/authorize`) stay behind SSO: a
person signs in there.

| Layer | Where | Mechanism |
| --- | --- | --- |
| App | `src/proxy.ts` | `/mcp` and the OAuth client endpoints skip the session-cookie check |
| Edge | your ingress or reverse proxy | the same paths are routed without the auth check |

With ingress-nginx the auth annotations are per Ingress object, so the
carve-out is a second Ingress for `/mcp` on the same host, with no
`auth-url`/`auth-signin`, rather than an annotation on the first. It is
not an unauthenticated hole — `/mcp` authenticates every request with a
bearer token and 401s without one. Committing that Ingress is not the same as
deploying it: if MCP clients still get the login redirect, check that it
exists in the target namespace (`kubectl -n <ns> get ing`) before debugging
app-side.

Two things to keep in mind when writing that Ingress:

- **Repeat the long timeouts.** `proxy-read-timeout` does not carry over between
  Ingress objects, and an analysis holds one request open for minutes. Without
  it, nginx cuts the connection at its 60s default.
- **Don't duplicate TLS.** The main Ingress provisions the host's certificate;
  nginx serves one TLS config per host no matter how many Ingresses contribute
  paths. A second `tls:` block plus `cert-manager.io/cluster-issuer` would put
  two Certificate resources in contention over one secret.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `MCP_TOKEN_ACCESS` | `all` | Who can mint tokens: `off`, `admin`, `all`. Set it to `admin` or `off` to narrow access; `all` is the GA default. |
| `MCP_ANALYSIS_TIMEOUT_MS` | `30000` | How long a request waits for an analysis before returning "still running" + link. A grace wait for fast analyses, not a maximum. Keep it under 60s or the setup command needs a client `timeout` — see setup. |
| `MCP_MAX_RESULT_CHARS` | `12000` | Result size above which the answer is truncated to an excerpt + link. |
| `MCP_RATE_LIMIT_PER_MINUTE` | `20` | Tool calls allowed per user per org per minute, across all their tokens and replicas. |
| `MCP_MAX_CONCURRENT_ANALYSES` | `3` | Analyses one user may have in flight at once. |
| `MCP_AUTH_FAILURE_WINDOW_MS` | `300000` | Window over which auth-failure audit rows are budgeted per client address. |
| `MCP_AUTH_FAILURE_MAX_PER_IP` | `5` | Auth-failure rows one address may write per window, per pod. |
| `TRUST_CLIENT_IP_HEADERS` | unset | `true` reads the caller's address from `X-Real-IP` / `X-Forwarded-For`. Set it only behind a proxy that overwrites both (ingress-nginx does); unset, audit rows carry no address. |
| `MCP_TRUSTED_PROXY_HOPS` | `1` | How many `X-Forwarded-For` entries our own proxies append, counted from the right. Raise it if a load balancer sits in front of nginx. |
| `APP_URL` | (deployed host) | *Fallback* base for the deep links in tool results. `/mcp` derives them from the request's `Host`/`X-Forwarded-Host` instead, so this only applies where there is no request to read. It also decides the OAuth issuer and resource: a request whose host is neither `APP_URL`'s nor a `TRUSTED_APP_HOSTS` match gets `APP_URL`'s (else `QN_DEFAULT_APP_URL`'s), so set one of them to the public host clients reach, or discovery advertises the wrong issuer. |

Every numeric variable above must be a positive integer. A value that is not —
blank, malformed, zero, negative — is logged and ignored in favour of the
default, so a bad deploy value cannot silently switch a limit off.

Narrowing `MCP_TOKEN_ACCESS` only blocks *new* tokens; existing ones keep
working. Revoke a token to cut off access.

## Testing

```bash
# Interactive
npx @modelcontextprotocol/inspector

# Or by hand
curl -X POST https://<your-domain>/mcp \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Known limitations (v1)

- **No artifacts from `run_analysis`.** Its charts and tables live in the linked
  report, and the tool returns text. To publish charts, use `create_paper`.
- **Anything past the grace wait is handed back as a link, not an answer.** At
  `MCP_ANALYSIS_TIMEOUT_MS` (default 30 seconds) the tool returns "still
  running" plus the session id and deep link; the run finishes server-side and
  lands in your history regardless. `get_analysis_result` turns that link into
  a fetchable answer without re-running anything, so the conversation can
  collect the result instead of ending at the link. Most analyses take longer
  than 30 seconds, so **the link is the normal path, not the exception** — a
  client that never calls `get_analysis_result` will usually end at the link.
  The deadline is sized this way on purpose: holding the request open longer
  spends a connection and a blocked tool slot to learn what one row read
  reports, and staying under Claude Code's **60s first-byte timer** is what
  keeps setup to a plain `claude mcp add`. The other client limit, the **idle
  window** (5 minutes by default, `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`), is far
  above us either way.
- **No progress notifications.** Progress notifications are what reset a
  client's idle window, and the transport is configured for JSON responses
  rather than SSE (`src/app/mcp/route.ts`), so none are sent. Supporting
  in-call analyses longer than the idle window needs SSE plus periodic
  progress. The "fetch the result" half of the start/fetch split now exists as
  `get_analysis_result`; the remaining gap is a non-blocking *start*, so no
  single call has to stay open at all.
