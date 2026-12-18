<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/query-wordmark-white.svg">
    <img src="docs/assets/brand/query-wordmark-black.svg" alt="Query" height="72">
  </picture>
</p>

<p align="center"><strong>Ask your data warehouse questions in plain English, and get answers, charts and dashboards you can check.</strong></p>

<p align="center">
  <a href="https://github.com/stackblitz/query-new/actions/workflows/checks.yml"><img src="https://github.com/stackblitz/query-new/actions/workflows/checks.yml/badge.svg" alt="checks"></a>
  <a href="https://github.com/stackblitz/query-new/actions/workflows/typecheck.yml"><img src="https://github.com/stackblitz/query-new/actions/workflows/typecheck.yml/badge.svg" alt="typecheck"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
</p>

---

## What it is

Query is an analytics agent. Connect your warehouse and ask a question
the way you would ask a colleague. The agent finds the right tables, writes
and runs read-only SQL, and answers with numbers, charts and tables. Every
answer shows the query behind it, so you can check it.

It is one web app you run yourself: with Docker Compose on a server, or from
this repository for development.

## Features

- **Answers questions.** Chat with your data. The agent reads your schema,
  runs the queries and explains what it found, over as many steps as the
  question needs.
- **Draws charts and tables.** Line, bar, area, pie and scatter charts, and
  tables, right in the answer. Export them as images or PDF.
- **Builds dashboards.** Ask for a dashboard and the agent builds it. Every
  change is saved as a version, so you can compare versions and restore an
  older one.
- **Writes papers.** Documents several people edit at once, with live charts
  and tables from the warehouse and the agent working alongside you
  ([docs/PAPERS.md](docs/PAPERS.md)).
- **Runs on a schedule.** Scheduled queries rerun on a cron and report their
  results in Slack or by email.
- **Works from Slack and your AI apps.** Ask the agent in Slack. An
  [MCP](https://modelcontextprotocol.io) server at `/mcp` lets Claude and
  other MCP clients run analyses ([docs/MCP_SERVER.md](docs/MCP_SERVER.md)).
  The agent can also use tools from MCP servers an admin adds.
- **Knows your business.** An org config teaches it your metrics, tables,
  glossary and rules, and evals check that its answers stay right (see
  [Org packs](#org-packs) and [Evals](#evals)).
- **Does the extra work.** Python (pandas, numpy, scipy, scikit-learn and
  statsmodels, in a sandbox), your dbt project's models from GitHub, and small
  data apps the agent builds, which run in your browser.
- **Shares with your team.** Share chats, dashboards and papers with
  teammates or by public link, and comment on them.

### Warehouses and models

**Warehouses:** Snowflake, BigQuery, PostgreSQL (including Supabase, Neon,
RDS, Aurora, Cloud SQL and AlloyDB), Amazon Redshift, Databricks SQL,
ClickHouse, MotherDuck, and MySQL / MariaDB (including PlanetScale). Admins add
connections in Settings → Admin → Databases, which has a setup guide for each.
Give the app a read-only role: [Snowflake](docs/SNOWFLAKE_SETUP.md),
[BigQuery](docs/customer/BIGQUERY_SETUP.md).

**LLM providers:** Anthropic, Amazon Bedrock, OpenAI and any OpenAI-compatible
endpoint, OpenRouter, and Bolt (not yet available on bolt.new). An org can set
up several, with fallbacks between models (`llm` in
[docs/ORG_CONFIG.md](docs/ORG_CONFIG.md#llm)).

## Quick start

### Self-host with Docker Compose

Needs Docker with Compose v2.

```bash
git clone https://github.com/stackblitz/query-new.git
cd query-new/selfhost
cp .env.example .env
# Fill in APP_URL, AUTH_SECRET, ENCRYPTION_SECRET and DATABASE_PASSWORD;
# generate each secret with: openssl rand -hex 32
# Then a sign-in method: email (EMAIL_PROVIDER) or OIDC/Google (AUTH_*), see below
docker compose up -d --build                 # app on 127.0.0.1:3000
docker compose logs app | grep setup         # one-time link to become the owner
```

This runs the app and Postgres 16, and migrates the database on start.

The setup link signs you in once. To sign in again, and before Settings →
Admin → Company & sign-in will save (Databases and the other admin pages wait
for that save), the install needs a sign-in method in `.env`: an email sender
(`EMAIL_PROVIDER`, then add **Email link** in Company & sign-in) or OIDC or
Google (`AUTH_OIDC_*`, `AUTH_GOOGLE_*`). Set it before the first start, or
add it and run `docker compose up -d` again:
[Sign-in method](docs/SELF_HOST.md#sign-in-method).

`docker compose --profile tls up -d --build` adds Caddy for HTTPS on
`APP_URL`. Upgrades, backups, sign-in and email:
[docs/SELF_HOST.md](docs/SELF_HOST.md).

### Local development

Needs Node.js 22.19 or later, Docker (or a PostgreSQL 16 of your own) and an LLM
API key.

```bash
git clone https://github.com/stackblitz/query-new.git
cd query-new
npm ci
# The app's database: Postgres 16 in Docker, kept in a volume across restarts
docker run -d --name query-postgres -p 5432:5432 \
  -e POSTGRES_USER=querynew -e POSTGRES_PASSWORD=querynew -e POSTGRES_DB=querynew \
  -v query-postgres:/var/lib/postgresql/data postgres:16
cp .env.local.example .env.local   # its DATABASE_* match that container; set ENCRYPTION_SECRET (openssl rand -hex 32) and ANTHROPIC_API_KEY
npm run db:push                    # creates the tables
npm run dev                        # http://localhost:3000
```

- **Your own Postgres instead** (Postgres.app, Homebrew, a managed one): skip
  `docker run`, create a database, and set `DATABASE_*` in `.env.local` to
  match (`DATABASE_SSL=true` for a managed one).
- **Port 5432 already taken:** publish another (`-p 5433:5432`) and set
  `DATABASE_PORT=5433`.
- **After a reboot:** `docker start query-postgres`.
- **If something is off,** `npm run dev` says so: it won't start without
  `DATABASE_URL` or `DATABASE_HOST`, and a `[db]` line near the top of its
  output says when the database can't be reached or refuses it (and what to
  change), or has no tables yet.

[.env.local.example](.env.local.example) sets `ORG_CONFIG_PACK=acme`, which
seeds the example pack [packs/acme](packs/acme/README.md) into your database.
Sign in with any `@example.com` address: the email-only dev login is on
outside production, and the first user to sign in becomes owner. To query
data, add a connection in Settings → Admin → Databases: load the
[sample data](#try-it-on-sample-data) into Postgres, or build the Acme sample
warehouse in your own Snowflake account
([packs/acme/warehouse/README.md](packs/acme/warehouse/README.md)).

Scripts, the code layout and every environment variable:
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

### Try it on sample data

`scripts/sample-data/postgres.mjs --load` loads Acme Freight, a fictional
freight company's reporting tables (schema `marts`, nine tables), into a
PostgreSQL database in one transaction, and prints its totals and the grants
for a read-only role. It refuses a database that already has a `marts`
schema. `--replace` reloads the sample: it drops only the sample's nine tables
(with anything added to them, such as indexes or grants) and then the schema,
so it refuses, changing nothing, when `marts` isn't the sample's, holds another
table, view or function, or has a table something else (a view, say) depends on.

With [Local development](#local-development)'s `query-postgres` container:

```bash
docker exec query-postgres createdb -U querynew acme
node scripts/sample-data/postgres.mjs --load postgres://querynew:querynew@localhost:5432/acme
docker exec -i query-postgres psql -U querynew -d acme <<'SQL'
CREATE ROLE qn_reader LOGIN PASSWORD 'choose-a-password';
GRANT CONNECT ON DATABASE acme TO qn_reader;
GRANT USAGE ON SCHEMA marts TO qn_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA marts TO qn_reader;
ALTER ROLE qn_reader SET default_transaction_read_only = on;
SQL
```

With Docker Compose, from `selfhost/`: the `db` service has no host port, so
the loader runs in the app's image on the Compose network, with the
checkout's scripts mounted:

```bash
docker compose exec db createdb -U querynew acme
docker compose run --rm --no-deps \
  -v ../scripts/sample-data:/app/scripts/sample-data:ro -v ../scripts/acme:/app/scripts/acme:ro \
  app sh -c 'PGPASSWORD="$DATABASE_PASSWORD" node scripts/sample-data/postgres.mjs --load postgres://querynew@db:5432/acme'
docker compose exec -T db psql -U querynew -d acme <<'SQL'
CREATE ROLE qn_reader LOGIN PASSWORD 'choose-a-password';
GRANT CONNECT ON DATABASE acme TO qn_reader;
GRANT USAGE ON SCHEMA marts TO qn_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA marts TO qn_reader;
ALTER ROLE qn_reader SET default_transaction_read_only = on;
SQL
```

This puts the sample and its role on the app's own PostgreSQL server, which is
fine for trying the app out; put real data on a separate server.

Then add it in Settings → Admin → Databases → PostgreSQL:

| Field | Local development | Docker Compose |
| --- | --- | --- |
| Host | Your machine's LAN address (`ipconfig getifaddr en0` on macOS, the first address of `hostname -I` on Linux): the app refuses `localhost` | `db` |
| Port, Database, User | `5432`, `acme`, `qn_reader` | the same |
| Schemas, TLS | `marts`, Off | the same |
| Password | the role's | the same |

Then ask, for example, "What was recognized revenue by region in Q3 2026?"
The data runs from 2025-01-01 to 2026-09-30.

## How it works

- **One Next.js 16 app** (React 19, TypeScript) serves the UI, the API and the
  MCP server at `/mcp`.
- **Its own data lives in PostgreSQL** (Drizzle ORM, the `app` schema):
  sessions, dashboards, papers, schedules and the org config.
  `scripts/migrate.mjs` migrates it under an advisory lock.
- **Warehouse adapters** (`src/lib/warehouse/adapters`) speak each engine's
  SQL dialect and refuse writes, on top of the read-only role you give them.
- **The agent runs in a loop with tools**: list and describe tables, run SQL,
  draw charts, run Python, read dbt models, call MCP servers. It keeps going
  until it can answer, and the browser follows the run as it streams.
- **Python runs in Pyodide** in a server-side worker thread. **Data apps run in
  a WebContainer** in the viewer's browser, and reach data only through the
  app's saved queries.

## Org packs

An org config tells the agent about your business. A pack is an org config
in a folder, `packs/<name>/`:

| File | What it holds |
| --- | --- |
| `org.yaml` | Warehouse connections, LLM, sign-in, branding, integrations. The only required file. |
| `semantic.yaml` | Metrics, tables, glossary and routing rules. |
| `knowledge.md` | What the agent should know about your business, as free text. |
| `evals.yaml` | The org's eval cases ([docs/EVALS_YAML.md](docs/EVALS_YAML.md)). |
| `roles.yaml` | Optional: the install's first owners and admins. |
| `evals/` | Optional: a repo eval suite for `npm run eval` (see [Evals](#evals)). |
| `connectors/` | Optional: code connectors that add tools (see below). |

`ORG_CONFIG_PACK=<name>` seeds the pack into the database at start while
nothing is saved there; once an admin saves changes in Settings → Admin, the
saved config wins. A bare name resolves under `QN_PACKS_DIR` (absolute, or
relative to the app root; unset, `packs/`), so your packs can live outside
this repository. Every field: [docs/ORG_CONFIG.md](docs/ORG_CONFIG.md).

Pack connectors are code, so they are chosen at build time, not at runtime:
`CONNECTOR_PACK=<name>` compiles in `<packs dir>/<name>/connectors`, and
`CONNECTOR_PACK=none` builds without any, as it does unset.

[packs/acme](packs/acme/README.md) is a complete example: Acme Freight, a
fictional freight forwarder, with a generated sample warehouse and 46 eval
cases. A smaller config is in `examples/org-config/minimal/`.

## Evals

Evals check that the agent's answers stay right as prompts, tools and models
change.

- **`npm test`** runs the deterministic suite: free, no network, run in CI.
- **`npm run eval`** drives the real agent loop against your database,
  warehouse and LLM, and grades each case on its tool calls, its numbers and a
  rubric. It is slow and costs tokens, so start with one case
  ([evals/README.md](evals/README.md)). `EVAL_PACK=acme npm run eval` runs a
  pack's own suite.
- **An org's own cases** live in its `evals.yaml`, edited in Settings
  ([docs/EVALS_YAML.md](docs/EVALS_YAML.md)).

Running evals on a schedule, and overriding repo cases:
[docs/EVALS.md](docs/EVALS.md).

## Security

Give the app read-only warehouse credentials. Its read-only SQL checks are
defence in depth, not the access control. How the app handles sign-in,
secrets, warehouse access and sharing: [docs/SECURITY.md](docs/SECURITY.md).

Please report vulnerabilities privately, not in a public issue or pull
request: [SECURITY.md](SECURITY.md).

## Contributing

Every commit is signed off (`git commit -s`) under the
[Developer Certificate of Origin](https://developercertificate.org/); see
[CONTRIBUTING.md](CONTRIBUTING.md#sign-off-your-commits). Please open an issue
before sending a large change.

Set up as in [Local development](#local-development), then run what CI runs
before opening a pull request:

```bash
npm run typecheck
npm test
npx eslint <files you changed>                   # quick check while editing
node scripts/lint-changed.mjs origin/main HEAD   # what CI's lint runs
```

CI's lint runs `node scripts/lint-changed.mjs origin/main HEAD`. It fails on
errors you add, and also on new findings from the four `react-hooks` rules that
`eslint.config.mjs` sets to warn, which `npx eslint` alone lets pass.

After a schema change, run `npm run db:generate` and `npm run db:check`,
and commit the migration with its snapshot. Commit messages follow
`type(scope): summary`, for example `fix(auth): make identity policy defaults
explicit`, and the body says why. Keep a pull request to one change, and say
how you verified it. Notes on the codebase's patterns and pitfalls are in
[CLAUDE.md](CLAUDE.md). Running CI on your fork, reviews and releases:
[CONTRIBUTING.md](CONTRIBUTING.md).

## Logos

The Query logos, as SVG in black (for light backgrounds) and white (for dark
backgrounds). They are drawn from the app's own logo component,
`src/components/brand/QueryLogo.tsx`.

| Logo | Use | Files |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/query-mark-white.svg"><img src="docs/assets/brand/query-mark-black.svg" alt="Query mark" height="40"></picture> | **Mark**: the Q on its own, for square slots | [`query-mark-black.svg`](docs/assets/brand/query-mark-black.svg), [`query-mark-white.svg`](docs/assets/brand/query-mark-white.svg) |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/query-wordmark-white.svg"><img src="docs/assets/brand/query-wordmark-black.svg" alt="Query wordmark" height="32"></picture> | **Wordmark**: "Query", the app's own header | [`query-wordmark-black.svg`](docs/assets/brand/query-wordmark-black.svg), [`query-wordmark-white.svg`](docs/assets/brand/query-wordmark-white.svg) |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/query-lockup-white.svg"><img src="docs/assets/brand/query-lockup-black.svg" alt="Query by bolt.new lockup" height="32"></picture> | **Lockup**: "Query by bolt.new" on one line, for wide slots | [`query-lockup-black.svg`](docs/assets/brand/query-lockup-black.svg), [`query-lockup-white.svg`](docs/assets/brand/query-lockup-white.svg) |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/query-stacked-white.svg"><img src="docs/assets/brand/query-stacked-black.svg" alt="Query by bolt.new, stacked" height="48"></picture> | **Stacked**: "Query" over "by bolt.new", for narrow centred slots | [`query-stacked-black.svg`](docs/assets/brand/query-stacked-black.svg), [`query-stacked-white.svg`](docs/assets/brand/query-stacked-white.svg) |
| <img src="docs/assets/brand/query-app-icon.svg" alt="Query app icon" height="40"> | **App icon**: the default favicon, white Q on black | [`query-app-icon.svg`](docs/assets/brand/query-app-icon.svg) |

The app's icon set (180 icons drawn from the Q's construction) is in
[design/icons](design/icons/README.md).

## License

[MIT](LICENSE). The chat input's autocomplete model is compiled from
third-party datasets; their credits and licenses are in
[src/lib/ghost-typer/README.md](src/lib/ghost-typer/README.md). Third-party
software with notable license terms is listed in [NOTICE](NOTICE).

Query and the Query logos are trademarks of StackBlitz, Inc. The MIT
License covers the code; it grants no rights to these marks.
