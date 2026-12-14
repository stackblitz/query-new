# Evals

Regression protection for the agent. They answer three questions as the prompts,
tools, models, and runtime change:

1. **Do tool calls happen?** — the agent picks/sequences the right tools.
2. **Is data quality there?** — the numbers/answers are correct.
3. **Did functionality drop?** — a scored suite compared against a baseline.

Two tiers live here (deterministic unit tests + heavy agent evals). A third,
full-stack browser tier (Playwright) is documented separately in
[`e2e/README.md`](../e2e/README.md).

## TL;DR

```bash
npm test                                   # Tier 1: deterministic, free (CI)
npm run eval                               # Tier 2: full agent suite, Opus, $$ (local only)

# Smoke-test the harness on one case and a cheap model before the full Opus run:
EVAL_PACK=acme AGENT_MODEL=claude-haiku-5-5 AGENT_MAX_TOKENS=8000 \
  npx vitest run --config vitest.eval.config.ts -t "acme-current-mrr"
```

Start small. `npm run eval` runs **every** case as a full Opus run (minutes, real
token cost) — don't make it your first command. Use the ladder below.

## How evals are executed

- **CI — GitHub Actions, Tier 1 only** (`.github/workflows/evals.yml`): runs
  `npm test` (deterministic, free) and collects `packs/acme`'s cases without
  running them. Triggers: nightly cron at `07:00 UTC`, any PR touching
  agent/db/warehouse/dashboard/scripts/drizzle/evals paths or `packs/acme`, and
  manual `workflow_dispatch`. There is no CI trigger for the heavy Tier 2 agent
  suite.
- **Tier 2, wherever you run it**: locally (the ladder below), or as a
  scheduled job of your own from the `Dockerfile`'s `eval` target (full source
  and devDependencies), with the app's env. Nothing in this repo schedules it.

  `SLACK_EVAL_CHANNEL` switches `evals/harness/slack-report.ts` from silent
  (local runs) to posting a pass/fail + regression summary to that channel; a
  Slack failure is best-effort and never fails the run itself. The header names
  the pack that ran: `query.new evals (acme) — <model>`. It adds one line per mode and
  caps the failed-case list at 25 lines; a run that records no cases, or whose teardown
  throws, posts a red `no results` alert instead. `EVAL_ENVIRONMENT=preview`
  and `EVAL_PR_NUMBER` add a `[preview PR #187]` header prefix and a `*PR:*`
  line, so a run of a PR's code can't be misread as a regression on `main`.
  When the run fails before the harness can report (a config that won't load, a
  crash at startup), `evals/run.mjs` posts the exit code and the output's tail.
- **PRs**: no *automatic* eval run. Check the branch out and use the ladder below.

## Tier 1 — deterministic tool-contract tests (light, free)

Pure unit tests over tool logic — no LLM, no Snowflake, no Postgres. They run in
milliseconds and gate CI.

```bash
npm test
```

Files: `src/lib/agent/tools/charts.test.ts`, `src/lib/agent/tools/python.test.ts`,
`src/lib/warehouse/adapters/snowflake/queries.test.ts`, `src/lib/agent/mcp-server.test.ts`
(routing: chart dispatch, matplotlib rejection, "no connection" errors,
SELECT-only guard).

**This is what nightly CI runs** (`.github/workflows/evals.yml`). Deterministic and
cheap, so it's safe to gate on.

## Tier 2 — end-to-end agent evals (heavy, local / on-demand)

Drive the **real** agent loop (`executeRun`) against the dev Postgres + a read-only
Snowflake connection + the Anthropic API, reconstruct the tool/text trace from
`run_events`, and grade it. Slow (minutes per case) and costs API tokens, so it is
**run locally / on demand — never in CI.**

### Setup

`.env.local` must have (the harness loads it automatically):

- `ANTHROPIC_API_KEY` — drives the agent and the judge
- `DATABASE_*` — the dev Postgres the harness seeds and reads (each case's rows are
  owned by a throwaway `eval+<uuid>@<domain>` profile (the eval org's first allowed email domain) created for that run and
  deleted afterwards — per-case so the agent's `memory` files can't carry an answer
  over to the next run)
- `SNOWFLAKE_*` — a **least-privilege read-only** connection (optional; cases
  needing data fall back to facts/judge-only grading without it)
- `ANSWER_SURFACE_DATABASE` / `ANSWER_SURFACE_SCHEMAS` — the scoping cases that exercise
  `check_data_availability` need them unless the org config sets `catalog.answerSurface`
  (`packs/acme` does). There is no default database. See `.env.local.example`.
- `LINEAR_API_KEY` / `LINEAR_DATA_TEAM_KEY` — with no config saved in the dev database,
  `create_data_team_request` only reaches the agent when both are set, so a case that
  files a request needs them. Filing is a dry run in evals, so no ticket is created.
- `ORG_CONFIG_PACK=<pack>` — the agent prompts take the semantic layer (cubes,
  required filters, snapshot flags, metrics, routing) and the catalog (marts
  schemas, dbt-only layers, joins, upstream sources) from the org config. With no
  config saved in the dev database and no `ORG_CONFIG_PACK`, they get none, and
  a pack's cases lose that guidance. Set it unless the database has a saved config.
  It also picks the eval pack the run collects (see [Eval packs](#eval-packs)).

#### Local Postgres (recommended)

A shared dev database is real, shared, mutable state — not something you
want a test run seeding rows into or one you can always reach (e.g. from a
sandboxed/offline environment). A local Postgres avoids both problems and is
the same `npm run db:push` schema either way.

```bash
# 1. Install and start Postgres (macOS/Homebrew; use your platform's equivalent)
brew update
brew install postgresql@17
brew services start postgresql@17

# 2. Point .env.local's DATABASE_* block at it. Local Homebrew Postgres uses
#    "trust" auth for 127.0.0.1, so no real password is needed — any non-empty
#    string satisfies drizzle-kit's required-field check.
#      DATABASE_HOST=127.0.0.1
#      DATABASE_PORT=5432
#      DATABASE_USER=<your macOS username>   # the role Homebrew's initdb creates
#      DATABASE_PASSWORD=localdev
#      DATABASE_NAME=postgres                # the default db initdb creates
#      DATABASE_SSL=false

# 3. Create the `app` schema/tables (reads DATABASE_* from .env.local)
npm run db:push
```

Optional env overrides:

| Var | Default | Purpose |
| --- | --- | --- |
| `AGENT_MODEL` | `claude-opus-5-5` | model under test |
| `AGENT_MAX_TOKENS` | `128000` | output cap — **lower this for cheap models** (Haiku 4.5 tops out at 64000; Haiku 5.5 takes 128000) |
| `JUDGE_MODEL` | `claude-haiku-4-5` | the grader model; set `standard` when the org's `llm.provider` is `bolt`, which takes only its tier aliases |
| `ANSWER_JUDGE_MODEL` | `claude-sonnet-5-5` | judge for the reference-SQL answer check (on by default, `ROUTING_VERIFY_ANSWER=0` turns it off); set `claude-opus-5-5` where Sonnet isn't served (Bedrock), and `max` on Bolt |

### Running — cheapest to most expensive

The examples run `packs/acme`; set it up first ([Self-contained packs](#self-contained-packs)).
Any other pack runs the same way with its own `EVAL_PACK` and case ids.

```bash
# 1. Free, deterministic (also runs in CI)
npm test

# 2. Pipeline smoke — one case on a cheap model (~pennies).
#    `-t` filters by case id; run names are "[mode] case-id".
EVAL_PACK=acme AGENT_MODEL=claude-haiku-5-5 AGENT_MAX_TOKENS=8000 \
  npx vitest run --config vitest.eval.config.ts -t "acme-current-mrr"

# 3. A dashboard case — a saved widget, its SQL and a KPI figure graded
EVAL_PACK=acme AGENT_MODEL=claude-haiku-5-5 AGENT_MAX_TOKENS=8000 \
  npx vitest run --config vitest.eval.config.ts -t "acme-dashboard-current-mrr-kpi"

# 4. One case on the REAL shipped model (Opus, full 128k) — the true signal
EVAL_PACK=acme npx vitest run --config vitest.eval.config.ts -t "acme-revenue-ytd"

# 5. The full suite on Opus (minutes, real token cost)
EVAL_PACK=acme npm run eval
npm run eval:watch        # re-run on change while authoring cases
```

Before any case runs, the harness asks each model the run will call for a one-word
reply (`evals/harness/preflight.ts`): `llm.defaultModel`, `llm.fastModel`, `CLASSIFIER_MODEL` when set (the classifier sends it
instead of `llm.fastModel`), `llm.judgeModel`, `JUDGE_MODEL` and, unless `ROUTING_VERIFY_ANSWER=0`, `ANSWER_JUDGE_MODEL`, through the
same provider config the run uses. A model the provider refuses (a 404 or invalid id,
a rejected key) is reported with the role, the model and the provider, on the console and in the Slack
summary (which turns red); the run still goes on and posts, and exits 1:

```
Model preflight failed on bedrock (https://bedrock-runtime.us-east-1.amazonaws.com/anthropic, from env):
  JUDGE_MODEL: claude-nonexistent-9 (sent as us.anthropic.claude-nonexistent-9): 400 … The provided model identifier is invalid.
```

Overload, rate limits and dropped connections only warn, since the cases retry those.

Every run prints a scored table, writes `evals/results/<timestamp>.json`, and
diffs the pack's baseline (`packs/<name>/evals/baseline.json`). A harmless `[memory-extractor] ... insert into session_memories`
log can appear — it's a fire-and-forget background task racing with the harness
cleanup; it's caught and doesn't affect results.

### Trajectories (full conversations, to review or share)

Every case also saves its full trajectory as JSON in `evals/results/<timestamp>.trajectories/<case-id>.json`,
next to the run's results file (`<case-id>.run<N>.json` per repeat with `EVAL_REPEAT`). One file holds:

- `system` and `tools`: the system prompt and tool specs of the run's last model request, as sent
- `messages`: the conversation in OpenAI chat format (system, user, assistant `tool_calls`, `tool` results)
- `transcript`: the same conversation as zidane session turns, lossless (thinking blocks included);
  `subagents`: each sub-agent's assistant turns (their tool results are in `toolCalls`)
- `toolCalls` (inputs and results as the run reported them), `finalAnswer`, `grades`, `overall`, `passed`
- `models`: the agent's model as requested and as sent, the provider, the judge models, and every model call by source

Secrets are redacted before a file is written (`harness/redact.ts`):

- **Env values:** the values of credential env vars (`*_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_PAT`) and URLs
  with a password, wherever they appear, also in JSON-escaped form.
- **Text patterns:** connection-string credentials; key, token, JWT and private-key shapes; `Cookie:` headers;
  `token=`, `cookie=`, `X-Amz-Signature=` and other credential assignments. Prefixed names (`db_password`, `githubToken`)
  and JSON-escaped quotes are covered. A `token` set to an unquoted number is a count and stays, except an auth,
  access, refresh or bearer token.
- **Credential keys:** the value under a credential-named key (`password`, `db_password`, `dbpassword`, `snowflakePassword`,
  `x-api-key`, `cookie`, ...) is blanked whole, structured ones too (a `{ name, value }` or `{ type, value }` cookie).
  Null, booleans (`hasPassword: true`) and numbers under a `*token` key stay, except under an auth, access, refresh or
  bearer token key.
- **Schema exception:** a JSON schema under such a key (schema keywords only, with a JSON-Schema `type` or a
  `properties` object, like a tool schema's `token` property) is searched, not blanked.

It is pattern-based: check a zip before sharing it. Saving happens after grading and never fails a case, so it can't change a score.
A case whose grading throws (a judge call, say) is still saved, ungraded: `gradeError` holds the error, `grades` is empty
and the scores are null.

To share a run, bundle its trajectories into one zip (no `zip` binary needed):

```bash
npm run eval:zip -- evals/results/<timestamp>.json      # writes evals/results/<timestamp>.trajectories.zip
```

Like the rest of `evals/results/`, trajectories are gitignored. In a container they live in its filesystem and go with it.

### How grading maps to the three questions

| Dimension     | How it's scored                                                        |
| ------------- | ---------------------------------------------------------------------- |
| `tool_usage`  | `mustCall` present, `mustNotCall` absent, `before` ordering holds       |
| `data_quality`| `expectedFacts` substrings + `referenceSql` ground truth + LLM judge    |
| `widgets`     | dashboard mode: `expectWidgets` patterns over the SQL/config each widget saved |
| `kpi`         | `expectKpis`: each figure in the run's own query results vs a reference, within a tolerance |

`referenceSql` runs a trusted query at eval time to compute the true value, which
is injected into the judge prompt — robust to data drift, no brittle number-regex.

`expectKpis` takes the judge out of the numbers. Each entry names a `column`
(a regex) and a ground truth (`referenceSql: { sql, extract }`, run at grade time,
or a fixed `value`), plus a `tolerance` (`abs` and/or `rel`; default 1% relative).
The figure is read from the **last one-row `run_sql` result with a matching
column**, never from the reply's prose; multi-row results (a trend reusing the column
name) are skipped, and only fail the check when no one-row result matches. The check
passes or fails, with no judgement call: the `kpi` dimension is the share of KPIs within
tolerance. A failed KPI check fails the case: its `overall` is capped just below its
`passThreshold` and it is marked not passed, so the other dimensions can't average a wrong figure into a pass.
With `EVAL_REPEAT=K`, any run with a failed KPI check fails the aggregate, whatever the mean. The judge is told the figures are graded separately, so the rubric should
cover only how the answer presents them. With no Snowflake connection, that KPI is
skipped with a warning, not scored; a failing reference query (or one whose `extract`
isn't a finite number, e.g. an empty result) marks only its KPI errored, with the reason.
The other KPIs still grade, and the case reads `partial`, never passed, or `errored`
when every KPI's query failed. The console
table has a `kpi` column (`1/1`) and the run prints a KPI tally, as does the Slack summary.
See `acme-dashboard-current-mrr-kpi` (`packs/acme/evals/cases/acme-cases.ts`).

These four dimensions, the judge prompt and the pass/fail roll-up live in
`src/lib/evals` (shared with the app, which grades org-authored cases with them);
the harness adds `workflow`, `table_routing` and `answer_accuracy` on top
(`harness/grade.ts`).

### Eval packs

The harness (`evals/harness`: driver, graders, reports) is generic. An org's
cases and fixtures live in its pack, next to the org config the pack seeds:

```
packs/<name>/
  org.yaml, semantic.yaml, knowledge.md   # the org config (ORG_CONFIG_PACK)
  evals/
    cases/*.eval.ts                       # what `npm run eval` collects
    cases/*.test.ts                       # optional pure unit tests; `npm test` runs them
    fixtures/                             # data the cases read
    pack.json                             # optional: { "selfContained": true }
    catalog.json                          # the case catalog, generated (npm run eval:catalog)
    baseline.json                         # the pack's baseline
    routing-baseline.json                 # its routing baseline, when it has routing cases
```

`npm run eval` runs one pack, chosen in `vitest.eval.config.ts` by
`evals/harness/pack.ts`; the first that is set wins:

1. `EVAL_PACK`: a pack name (`<name>` under the packs directory: `QN_PACKS_DIR`,
   default `packs/`) or a path inside the app. A pack outside the app imports the
   harness as if it sat in `packs/<name>` (`vitest.eval.config.ts`).
2. `ORG_CONFIG_PACK`: the pack the deployment seeds its org config from
   (in `.env.local` per the setup above).
3. The stored org config's `org.id` (`packs/<org.id>`), read from the database
   only when neither variable is set.

The run logs its choice (`[eval] Pack: packs/acme/evals (from EVAL_PACK)`).
When nothing names a pack, or the pack has no `evals/` directory, it stops with an
error instead of passing with no cases.

To add a pack for another org:

1. Create `packs/<org-id>/evals/cases/<suite>.eval.ts`. Import the harness by
   relative path: `import { runAndGrade, type EvalCase } from '../../../../evals/harness';`
2. Read fixtures relative to the case file, not `process.cwd()`:
   `fileURLToPath(new URL('../fixtures/my-suite.json', import.meta.url))`.
3. Name `<org-id>` after the org config's `org.id`, or set `EVAL_PACK=<org-id>`.
   List what a run would collect without running anything:
   `EVAL_PACK=<org-id> npx vitest list --config vitest.eval.config.ts`.

Results go to `evals/results/` (gitignored) whatever the pack. Each run is diffed
against its own pack's `baseline.json` and `routing-baseline.json`; a pack without
one shows no baseline delta. Promote a run only into the pack that ran it.

#### Self-contained packs

A pack whose `evals/pack.json` sets `"selfContained": true` is graded on its own
org, as the app would serve it, rather than on whatever the env points at:

- The saved org config must be the pack's (same `org.id`): the prompts, the
  catalog and the warehouse all come from it. Run on a database of its own, seeded
  by starting the app on it once with `ORG_CONFIG_PACK=<name>`
  (`src/instrumentation.ts` seeds an empty store). The harness never writes the
  org config.
- The cases query the saved config's warehouse (`EVAL_WAREHOUSE=org-config`, which
  `vitest.eval.config.ts` sets), not the `SNOWFLAKE_*` env.
- Before any case runs, global setup (`harness/pack-preflight.ts`) stops the run
  when nothing is saved, the saved config isn't the pack's, it has no usable warehouse
  section, or its warehouse fails Settings → Admin → Warehouse's connection test
  (printing the failed checks).

`packs/acme` (Acme Freight, the GA quality gate) is one. With the warehouse set up
(`packs/acme/warehouse/README.md`) and `SNOWFLAKE_ACME_TOKEN` in the env:

```bash
EVAL_PACK=acme npm run eval
```

Its expected figures don't come from reference queries: `node scripts/acme/expected-kpis.mjs`
computes them from the generator's data into `packs/acme/evals/fixtures/expected-kpis.json`,
and `npm test` fails when that file or a case drifts from the generator.

### Adding a case

Append an `EvalCase` to a file in `packs/<name>/evals/cases/*.eval.ts`:

```ts
{
  id: 'arr-by-plan',
  mode: 'analytics',
  prompt: 'What is total ARR broken down by plan for the last full month?',
  expectTools: {
    mustCall: ['run_sql'],
    before: [['describe_table', 'run_sql']],
  },
  referenceSql: {
    sql: `SELECT SUM(arr) AS C FROM analytics.marts.fct_subscriptions WHERE ...`,
    extract: (rows) => Number(rows[0].C),
    tolerance: 0.01,
  },
  judgeRubric: 'Must report ARR per plan; total should match ground truth.',
  passThreshold: 0.7,
}
```

**The real signal comes from domain cases with your actual tables + reference SQL
(or fixed figures, as `packs/acme` does) — add those.**

> **Calibration gotcha:** `referenceSql` must count the *same population the agent
> will naturally report*, or pin the method in the prompt. Otherwise you're testing
> a definition mismatch, not correctness — e.g. counting tables in one schema while
> the agent's `list_tables` counts the whole database. When in doubt, set a small
> `tolerance` and name a specific table.

Then regenerate the pack's case catalog (next section) and commit it with the case.

### The case catalog (`catalog.json`)

`packs/<pack>/evals/catalog.json` lists every case a pack's `runAndGrade` files run, as data:
prompt, history, expectations (patterns as `"/re/flags"`, functions as their source text),
rubric, weight, threshold and a content hash (`src/lib/evals/catalog.ts`). The Evals page shows
the pack's cases from it, and the hash is what an edit made there is tied to. Files with their
own runner (not `runAndGrade`) are listed by file and case count only.

```bash
npm run eval:catalog                # every pack with cases
npm run eval:catalog -- acme        # one pack
```

Regenerate after any change to a case, a case file or a fixture a case reads; `npm test` fails with
`run npm run eval:catalog` while the committed file is stale. It runs the case files in collect mode
(`EVAL_COLLECT=1`, `evals/harness/collect.ts`): `runAndGrade` records each case instead of running
it, global setup is skipped, `.env.local` is not read, and every dashboard mirror is included.
No database, warehouse or LLM is needed, and it takes a few seconds.

A case whose prompt comes from an env variable is collected with `<from env: NAME>` in its place
and marked not editable: what runs depends on the env.

### Running chat evals in the dashboard builder

Chat and the dashboard builder share their data knowledge (`src/lib/agent/prompts`),
so a chat suite that expands its cases with `expandModes` (`evals/harness/modes.ts`;
`packs/acme/evals/cases/analytics.eval.ts` does) can also run every case in dashboard mode:

```bash
EVAL_PACK=acme EVAL_MODES=analytics,dashboard npm run eval
EVAL_PACK=acme EVAL_MODES=dashboard           npm run eval -- -t "out-of-scope"   # mirrors only
```

Each mirror is the chat case with `mode: 'dashboard'` and an `@dashboard` id suffix
(so results and the baseline keep the two apart). The judge is told the answer may
be a widget, and sees the widgets the run saved. Where the builder's contract
differs from chat, the suite declares a `DashboardVariant` next to its cases
(`evals/harness/modes.ts`): e.g. `packs/acme`'s scoping cases add
`mustNotCall: ['add_dashboard_widget']` (`ACME_DASHBOARD_VARIANTS`: those verdicts get
a chat answer, never a widget). A variant can also opt a case out with `{ skip: '<why>' }`.
Default `EVAL_MODES` is `analytics`, so plain runs cost what they did before.

When you add a chat case, check whether its dashboard mirror needs a variant.

### Baseline & regression

Each run writes `evals/results/<timestamp>.json` and diffs the pack's committed
`packs/<name>/evals/baseline.json`, flagging any case whose score dropped > 0.05. Once a
run looks right, promote it:

```bash
cp evals/results/<timestamp>.json packs/<name>/evals/baseline.json
git add packs/<name>/evals/baseline.json && git commit -m "chore(evals): update baseline"
```

Only the pack's baselines are tracked; `evals/results/` is gitignored.

A baseline case the run's configuration left out is counted as filtered: a mode
`EVAL_MODES` (or, for routing cases, `ROUTING_MODES`) didn't enable, a `ROUTING_*`
filter or a routing loader's marts-only default, or a `-t` / file argument. The console
prints one line with the count per reason. A baseline case the configuration selected
that has no result (disabled, skipped by an env gate, or crashed before it recorded one)
is listed as "did not run", in the console and in the Slack summary, which then goes red
whatever the aggregate, and the run fails. Under `-t` or file arguments every case that
didn't run counts as filtered. Set `EVAL_ALLOW_MISSING=1` when leaving selected cases
out is intended. To check the whole baseline ran, run with the modes it was promoted from.

Single runs vary, so the same code can fail a case once and pass it the next time.
Before treating a failed case as a regression, or promoting a run, re-run the failed ids
a few times:

```bash
EVAL_PACK=acme EVAL_REPEAT=3 \
  npx vitest run --config vitest.eval.config.ts -t "acme-current-mrr|acme-revenue-ytd"
```

A case that fails in every repeat is real; one that passes in some is noise. Its
`perRun` entries in the report show which check failed in each repeat.

### Efficiency: cost, latency, calls (reported, never scored)

Every case records `efficiency`, built from the run's `claude_calls` rows (one per
Anthropic API call: main loop, sub-agents, `review_analysis`, memory extraction):

- `costUsd` and `costBySource`: the four token kinds (input, output, cache write,
  cache read), each at its own rate from `harness/pricing.ts`. These are Anthropic API
  list prices, which is what an eval run pays. A deployment on Bedrock or another
  provider pays other rates, so read the dollars as a relative measure there. A model missing from the table is left out of
  the cost and named in `unpricedModels`, and the summary warns about it.
- `modelCalls`, `toolCalls`, `durationMs` (the final attempt only, so retried
  transport failures don't inflate it), plus the raw token counts.
- Judge calls are not included; `judgeTokens` stays the grading overhead.

The suite and routing reports add an `efficiency` rollup, overall and per mode:
total cost, median cost per case, **cost per passed case**, p50/p95 latency, mean
model/tool calls, and the share of prompt tokens served from cache. Transport
failures are excluded. With `EVAL_REPEAT=K` the case's efficiency is the mean per run,
so it compares like-for-like with a K=1 baseline. The Slack summary adds one cost line
per mode.

Against `baseline.json`, a case is flagged when its cost or duration rises by more
than 25% *and* by at least $0.05 / 15s, so cheap, fast cases don't flag on noise.
Flags are console warnings, not failures: one run's cost is noisy, so re-run the case
before reading a flag as a real change. Baselines promoted before efficiency existed
have no data, so nothing is flagged until a run with it is promoted.

A pack can also ship suites with their own runner that don't drive the agent loop (a
classifier or reviewer check, say). They run in the same `npm run eval` and are listed in
the catalog by file and case count only.

## Tier 2 — routing cases (reliability + consistency)

A case with a `routing` expectation (`TableRoutingExpectation`, `evals/harness/types.ts`)
measures the question the rest of the suite doesn't: **does the agent route a
natural-language question to the *right data source*, and does it do so *consistently*?**
Its prompt never names a table; it maps to `expectedTables` (primary first) +
`layer`/`domain`/`difficulty` + a reference SQL. Such a case is graded on
`table_routing` instead of `data_quality`. A pack supplies the cases (typically a
fixture and a loader of its own, with its own filters); the graders and reports below
are the harness's. Heavy/paid like the rest of Tier 2.

### How routing is graded (`table_routing` dimension)

Hybrid: **deterministic extraction is authoritative, an LLM judge only rescues near-misses.**

1. `graders/routing-extract.ts` pulls every model the run touched from its tool calls:
   `run_sql` SQL (`FROM`/`JOIN`, with comments, string literals, CTEs, subqueries,
   and `INFORMATION_SCHEMA` metadata filtered out), `SEMANTIC_VIEW(<cube> …)` cube names,
   `describe_table` targets, and dbt model names from `get_dbt_file`/`search_dbt_code`. All
   names are normalized to a leaf (`RAW.X.FACT_Y` → `fact_y`).
2. `graders/routing.ts` scores each expected table against **only the data the agent can
   access**, keyed on that table's *queryability* (not the layer label): queryable data —
   marts, cubes, and raw `source:` tables — must be reached via SQL; dbt-only models
   (`int_`/`stg_`) via the dbt tools. Staging is a special case: the `stg_` model and its
   raw `source:` table are the same data, so reaching **either** is a full hit (querying the
   raw source counts). Partial-credit bands live in `ROUTING_SCORE`:

   | Outcome | Score |
   | --- | --- |
   | primary target reached via the correct access path | **1.0** |
   | primary target reached via the wrong path (e.g. tried to query an `int_`) | **0.7** |
   | only an acceptable secondary table reached | **0.5 / 0.35** |
   | no expected table reached | **0.0** |

3. On an ambiguous result (0 < score < 1, or a miss with *some* model referenced),
   `graders/routing-judge.ts` adjudicates and can only **raise** the score (`max`),
   never lower a clean deterministic hit.

In dashboard mode the SQL saved on `add_dashboard_widget` / `update_dashboard_widget`
counts as routing evidence alongside `run_sql`, and `@dashboard` ids keep both modes'
results side by side in one report: the per-case gap is the alignment metric.

### Answer accuracy against the reference SQL (on by default)

Routing says where the agent looked, not whether the number it reported is right. Each routing case also executes its `routing.referenceSql` on Snowflake and a judge compares the agent's reported figures (and, in dashboard mode, the saved widgets) to the result (`graders/answer-check.ts`). This adds an `answer_accuracy` dimension: correct 1.0 / partial 0.5 (a different basis whose headline doesn't match, even if explained) / incorrect 0. It averages with the routing score in the case's overall. A reference query that errors, or a missing Snowflake connection, skips the check with a warning instead of scoring the agent. On by default, because routing alone can't tell a right table with wrong figures from a correct answer. It adds a Snowflake query and a judge call per case, and a reference query can drift with time-relative data; set `ROUTING_VERIFY_ANSWER=0` for a routing-only pass. The Slack summary adds one line per mode: routing score and answers correct / partial / wrong.

### Consistency (the headline metric)

Set `EVAL_REPEAT=K` to run each case K times. The report then shows, per case and
aggregated by layer/domain/difficulty: **accuracy** (mean score), **primaryHitRate**
(how often it found the right table), **modalStability** (does it pick the *same* table
every time), plus `passAllK`. Written to `evals/results/routing-<timestamp>.json` and
diffed against the pack's `packs/<name>/evals/routing-baseline.json`. The mean leaves out
a completed run that no check scored (e.g. its only KPI was skipped), and a failed run
counts as 0.

Promote a good run to the routing baseline the same way as the main suite:

```bash
cp evals/results/routing-<timestamp>.json packs/<name>/evals/routing-baseline.json
```

### Re-judging saved answers (no agent runs)

With `EVAL_TRACE_DIR=<dir>` a run saves every case's trace (tool inputs, results, final
answer) as `<dir>/<case>.json` (`harness/trace-dump.ts`). Results files keep tool names
only and the run's rows are deleted afterwards, so the trace is the only record of the SQL
a run executed. A pack's own replay script can re-grade those answers with a changed
reference query, judge or grader without paying for new agent runs. References are
re-executed then, so for date-relative data a reference can drift from what the agent saw.

### Results in the app's database

With `EVAL_RESULTS_TO_DB=1` the teardown also records the run in the app's `eval_runs` / `eval_case_results` as a `harness` run of the deployment's org, labelled with the pack, for the Evals page (`evals/harness/db-results.ts`; off by default, see [docs/EVALS.md](../docs/EVALS.md#results-in-the-apps-database-eval_results_to_db)).

### Run knobs

| Var | Default | Purpose |
| --- | --- | --- |
| `EVAL_PACK` | (none) | the pack to run (see [Eval packs](#eval-packs)) |
| `EVAL_REPEAT` | `1` | repeats per case (consistency signal) |
| `EVAL_MODES` | `analytics` | `analytics,dashboard` also runs each case in the dashboard builder (`@dashboard` ids) |
| `EVAL_CONCURRENCY` | `10` | forks, and concurrent cases within a file (`vitest.eval.config.ts`) |
| `ROUTING_VERIFY_ANSWER` | (on) | `0` turns off the answer check |
| `EVAL_TRACE_DIR` | (unset) | write each case's trace there |
| `EVAL_RESULTS_TO_DB` | (unset) | `1`: also record the run in the app's database |
| `EVAL_ALLOW_MISSING` | (unset) | `1`: baseline cases the run selected but didn't run are reported without failing |
| `EVAL_INFRA_RETRIES` | `1` | extra attempts for a run that died on a transport error (see below) |
| `EVAL_INFRA_RETRY_DELAY_MS` | `10000` | pause before such a retry |
| `SLACK_EVAL_CHANNEL` | (unset) | post the summary there (`EVAL_ENVIRONMENT`, `EVAL_PR_NUMBER` label preview runs) |

### Transport failures vs. real misses

A failed run scores **0** — grading a partial trace is meaningless — so an API
hiccup lands in the report looking exactly like a routing miss. That is the main
reason a case "passes sometimes and fails sometimes": a run that dies on
`Overloaded` (529) or `terminated` (the response stream dropped) has often already
reached its expected table, and a rerun scores it clean.

So `harness/retry.ts` classifies those errors and `runAgentCaseWithRetry` re-runs
the case from a fresh profile. If it still fails, the result is marked
`infraFailure` and the reports keep it separate: the console prints them under
their own warning (with `status: infra-fail` in the per-case table), the routing
report adds `overall.infraFailures` + `overall.meanAccuracyExclInfra`, the Slack
summary annotates the line with the error, and the baseline diff never counts one
as a regression. A case listed there needs a rerun, not a prompt fix.
