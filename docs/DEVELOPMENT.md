# Development

Working on Query itself: local setup, scripts, environment variables and
how the code is laid out. This was the README until the README became the
open-source front page; checks to run before a PR are in the README's
[Contributing](../README.md#contributing) section, agent-facing notes in
[CLAUDE.md](../CLAUDE.md).

## Tech Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16, React 19, TypeScript |
| Styling | Tailwind CSS 4, Radix UI |
| AI | Configurable LLM provider (Anthropic, Amazon Bedrock, Bolt, OpenAI-compatible, OpenRouter), MCP tool orchestration |
| Database | PostgreSQL + Drizzle ORM |
| Auth | NextAuth (Auth.js) with Credentials provider |
| Data | Snowflake SDK |
| Charting | Recharts |
| Python | Pyodide (server-side, worker thread) |

## Getting Started

### Prerequisites

- Node.js 22.19+
- Docker, for the app's PostgreSQL 16 (or a PostgreSQL 16 database of your own)
- An Anthropic API key (or an Amazon Bedrock API key — see [AI Provider](#ai-provider))
- A Snowflake account (for data queries)

### Setup

1. **Clone the repository**

   ```bash
   git clone https://github.com/stackblitz/query-new.git
   cd query-new
   ```

2. **Install dependencies**

   ```bash
   npm install
   ```

3. **Start PostgreSQL**

   ```bash
   docker run -d --name query-postgres -p 5432:5432 \
     -e POSTGRES_USER=querynew -e POSTGRES_PASSWORD=querynew -e POSTGRES_DB=querynew \
     -v query-postgres:/var/lib/postgresql/data postgres:16
   ```

   After a reboot, `docker start query-postgres`. With a Postgres of your own, skip this and set `DATABASE_*` in step 4 to match it.

4. **Configure environment variables**

   ```bash
   cp .env.local.example .env.local
   ```

   Its `DATABASE_*` already match the container from step 3. Fill in the rest of your credentials; the example file describes each variable.

5. **Create the tables**

   ```bash
   npm run db:push
   ```

6. **Start the development server**

   ```bash
   npm run dev
   ```

   Open [http://localhost:3000](http://localhost:3000) in your browser.

### Docker

To run the app in Docker, use `selfhost/` (Docker Compose: the app,
Postgres 16, migrations on start, optional HTTPS), as described in
[docs/SELF_HOST.md](SELF_HOST.md). A bare `docker run --env-file .env.local`
of the image does not work: `DATABASE_HOST=localhost` points at the
container itself, and the image's default command does not migrate.

To debug a preview environment or production (logs, health checks, common
failures), see [docs/DEBUGGING.md](DEBUGGING.md).

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start development server |
| `npm run build` | Production build |
| `npm run start` | Start production server |
| `npm run lint` | Run ESLint |
| `npm run db:generate` | Generate Drizzle migrations |
| `npm run db:migrate` | Run database migrations |
| `npm run db:check` | Validate migration files, ordering, and the latest snapshot |
| `npm run db:push` | Push schema directly to database |
| `npm run db:studio` | Open Drizzle Studio (database GUI) |

`db:migrate` serializes deployments with a PostgreSQL advisory lock and applies
each journaled migration that has not been recorded yet. Keep every SQL file in
`drizzle/meta/_journal.json` and commit the snapshot produced by
`db:generate`; `db:check` enforces both requirements.

## Architecture

```
src/
├── app/                  # Next.js app router (pages + API routes)
│   ├── api/chat/         # Streaming chat API with agentic loop
│   ├── api/sessions/     # Session management
│   ├── api/slack/        # Slack webhook & interaction handlers
│   ├── api/scheduled-queries/ # Scheduled query management
│   └── share/            # Public share pages
├── components/           # React components
│   ├── ui/               # Radix-based design system
│   ├── chat/             # Chat interface components
│   ├── document/         # Document/table/chart renderers
│   ├── history/          # Session history sidebar
│   ├── notifications/    # In-app notifications
│   ├── scheduled-queries/ # Scheduled query UI
│   └── settings/         # Connection & account settings
├── hooks/                # Custom React hooks
├── lib/
│   ├── agent/            # MCP tool definitions (Snowflake, charts, dbt, Python)
│   ├── auth/             # Auth validation (email domain restriction)
│   ├── db/               # Drizzle schema & queries
│   ├── charts/           # Chart configuration & PDF export
│   ├── python/           # Server-side Pyodide runner
│   ├── scheduler/        # Cron-based query scheduler
│   ├── slack/            # Slack bot client & message formatting
│   ├── warehouse/        # Warehouse adapters (Snowflake, BigQuery, Postgres, ...) & connections
│   └── utils.ts          # Shared utilities
└── types/                # Shared TypeScript types
```

### How It Works

1. The user sends a natural language question through the chat interface
2. The question is routed to the configured model via the streaming API (`/api/chat`)
3. The model uses MCP tools to explore data: list tables, describe schemas, run SQL queries
4. Results are returned as artifacts -- charts, tables, or documents -- displayed alongside the chat
5. The agentic loop continues until the model produces a final response, allowing multi-step analysis

### AI Provider

The model can be served through the direct Anthropic API, Amazon Bedrock, Bolt's inference API, any OpenAI-compatible endpoint, or OpenRouter. The stored org config's `llm` section picks the provider, endpoint and key (see [docs/ORG_CONFIG.md](ORG_CONFIG.md)); the environment variables below are the fallback when no stored `llm` section exists, for the deployment's own org only: any other org sets its provider and key in Settings → Admin → LLM, and has no LLM until it does. In the fallback, `LLM_PROVIDER` selects:

- **`anthropic`** (default) — calls the Anthropic API directly using `ANTHROPIC_API_KEY`.
- **`bedrock`** — calls Amazon Bedrock's Mantle endpoint, which speaks the standard Anthropic Messages wire format (no extra SDK required). Set `AWS_BEARER_TOKEN_BEDROCK` to your Bedrock API key and optionally override `BEDROCK_BASE_URL` (defaults to `https://bedrock-mantle.us-east-1.api.aws/anthropic`). Model IDs are automatically resolved to Bedrock's `anthropic.`-prefixed form. Set `BEDROCK_INFERENCE_PROFILE=global` (or a geo such as `us`) to use cross-region inference instead: requests then go to the `bedrock-runtime` Messages endpoint (`https://bedrock-runtime.us-east-1.amazonaws.com/anthropic` by default) with `<profile>.anthropic.`-prefixed IDs, which draws on capacity from every region rather than Mantle's single in-region pool.
- **`openai`** — calls an OpenAI-compatible Chat Completions endpoint (`OPENAI_BASE_URL`, default `https://api.openai.com/v1`; `/chat/completions` is appended) with `OPENAI_API_KEY` as a Bearer token. `OPENAI_MODEL` names the model every run and helper call uses. On `api.openai.com` itself, agent runs use the Responses API (Chat Completions refuses tools on OpenAI's reasoning models), and helper calls send `max_completion_tokens` with the lightest reasoning effort the model takes. Structured outputs are off on this provider, so JSON helper calls use the prompt-driven path, as on Bedrock.
- **`openrouter`** — calls OpenRouter (`https://openrouter.ai/api/v1`, or `OPENROUTER_BASE_URL`) with `OPENROUTER_API_KEY`, as the `openai` provider does, plus OpenRouter's prompt-cache markers and reasoning round-trip. Helper calls ask OpenRouter for no reasoning (`reasoning: { effort: "none" }`), or `low` on models that require it, so reasoning doesn't use up their small output caps. `OPENROUTER_MODEL` names the model slug (e.g. `anthropic/claude-opus-5.5`).

Bolt is set in org config only (`llm.provider: bolt`, Settings → Admin → LLM); there is no `LLM_PROVIDER=bolt`. Calls go to Bolt's Anthropic Messages-compatible inference API (`https://bolt.new/api/inference` by default) with a Bolt API token sent as a bearer token. The token is an org secret: mint it in Bolt under Settings → General → API tokens with the `inference` scope. It expires after 30 days, so save a new one to the same secret before then. Bolt takes a tier alias as the model (`standard`, `max` or `forge`), not a model id; the fast and judge models default to `standard`. Structured outputs are off on Bolt. For now Bolt serves this API only on staging and local deployments, not on bolt.new.

## Environment Variables

Copy `.env.local.example` to `.env.local` and configure:

| Variable | Required | Description |
|---|---|---|
| `AUTH_SECRET` | Yes | NextAuth secret (generate with `openssl rand -base64 32`). A production start refuses the example values; under 32 characters logs a warning |
| `ENCRYPTION_SECRET` | Yes | Key for the org secrets store (connection passwords, connector tokens), at least 32 characters. Generate: `openssl rand -hex 32`. Unset, saving a connection is refused; changing it makes stored secrets unreadable ([docs/SECURITY.md](SECURITY.md#secrets)) |
| `AUTH_RESEND_KEY` | No | Resend API key, used when `EMAIL_PROVIDER=resend` |
| `EMAIL_PROVIDER` | No | Email sender of the deployment's own org: `resend` or `smtp`. Unset = no email unless the org config has an `email` section ([docs/SELF_HOST.md](SELF_HOST.md#email)). Other orgs set theirs in Settings → Admin → Email |
| `EMAIL_FROM` | Conditional | Sender address (bare, e.g. `noreply@example.com`), required with `EMAIL_PROVIDER` |
| `SMTP_URL` | Conditional | SMTP connection URL (`smtp://` or `smtps://user:password@host:port`); wins over `SMTP_HOST` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` | Conditional | SMTP server without `SMTP_URL`. Port defaults to 587; `SMTP_SECURE=true` for TLS on connect (465); with a user and no `SMTP_SECURE`, STARTTLS is required |
| `BOOTSTRAP_ADMIN_EMAIL` | No | Becomes owner on an install with no owner yet, alongside any owners and admins in the pack's `roles.yaml`. Must be an allowed sign-in address. If neither names an owner, the first user to sign in becomes owner. Without `ORG_CONFIG_PACK` (a fresh install) it may be on any domain, nobody else can claim owner, and a one-time setup link is printed at start (docs/SELF_HOST.md#first-owner). Roles are then managed in Settings |
| `LLM_PROVIDER` | No | AI provider: `anthropic` (default), `bedrock`, `openai` or `openrouter` |
| `ANTHROPIC_API_KEY` | Conditional | Anthropic API key (required when `LLM_PROVIDER=anthropic`) |
| `AWS_BEARER_TOKEN_BEDROCK` | Conditional | Amazon Bedrock API key (required when `LLM_PROVIDER=bedrock`) |
| `BEDROCK_BASE_URL` | No | Bedrock Mantle endpoint (defaults to `https://bedrock-mantle.us-east-1.api.aws/anthropic`) |
| `BEDROCK_INFERENCE_PROFILE` | No | Cross-region inference profile (`global`, `us`, …); switches to the `bedrock-runtime` endpoint. Unset = in-region Mantle |
| `OPENAI_BASE_URL` | No | OpenAI-compatible base URL without `/chat/completions` (defaults to `https://api.openai.com/v1`) |
| `OPENAI_API_KEY` | Conditional | API key of the OpenAI-compatible endpoint (required when `LLM_PROVIDER=openai`) |
| `OPENAI_MODEL` | Conditional | Model id for runs and helper calls (required when `LLM_PROVIDER=openai`) |
| `OPENROUTER_API_KEY` | Conditional | OpenRouter API key (required when `LLM_PROVIDER=openrouter`) |
| `OPENROUTER_MODEL` | Conditional | OpenRouter model slug for runs and helper calls (required when `LLM_PROVIDER=openrouter`) |
| `OPENROUTER_BASE_URL` | No | OpenRouter base URL (defaults to `https://openrouter.ai/api/v1`) |
| `SNOWFLAKE_ACCOUNT` | Conditional | Snowflake account. All `SNOWFLAKE_*` are a fallback, used only when the org config has no `warehouse` section ([docs/ORG_CONFIG.md](ORG_CONFIG.md)) |
| `SNOWFLAKE_USERNAME` | Conditional | Snowflake username |
| `SNOWFLAKE_TOKEN` | Conditional | Snowflake access token (or `SNOWFLAKE_PASSWORD`). Key-pair auth has no env fallback: set `warehouse.auth.mode: keypair` in the org config |
| `SNOWFLAKE_WAREHOUSE` | No | Default warehouse |
| `SNOWFLAKE_DATABASE` | No | Default database |
| `SNOWFLAKE_SCHEMA` | No | Default schema |
| `DATABASE_HOST` | Yes | PostgreSQL host |
| `DATABASE_PORT` | Yes | PostgreSQL port |
| `DATABASE_USER` | Yes | PostgreSQL user |
| `DATABASE_PASSWORD` | Yes | PostgreSQL password |
| `DATABASE_NAME` | Yes | PostgreSQL database name |
| `DATABASE_SSL` | Yes | Enable SSL for database connection |
| `GITHUB_PERSONAL_ACCESS_TOKEN` | No | GitHub PAT for dbt integration |
| `GITHUB_DBT_REPO` | No | GitHub repo path for dbt models |
| `SLACK_BOT_TOKEN` | No | Slack bot token of the deployment's own org, while it has no `slack` connector saved. Other orgs set theirs in Settings → Admin → Connectors. A saved but disabled `slack` connector turns Slack off for the deployment's org too, with no env fallback |
| `SLACK_SIGNING_SECRET` | No | Slack signing secret for `/api/slack/webhook`, the deployment's own org's webhook (other orgs: `/api/slack/webhook/<org id>`). Whoever holds an org's signing secret can act as any of its members through Slack; guard it like an admin credential |

The Snowflake role behind these credentials MUST be read-only: `validateReadOnlyQuery` (`src/lib/warehouse/adapters/snowflake/queries.ts`) is defence in depth, not the access control. [docs/SNOWFLAKE_SETUP.md](SNOWFLAKE_SETUP.md) has the SQL for the role, user and grants; [docs/SECURITY.md](SECURITY.md) describes the security model.
