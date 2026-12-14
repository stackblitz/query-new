# Running evals

The heavy agent eval suite (`npm run eval`) runs the repo eval pack's cases
against the deployment's agent. Run it on demand, or on a schedule from your
deployment (a cron job or Kubernetes CronJob running `npm run eval` from an
image with the full source and devDependencies, such as the `Dockerfile`'s
eval target).

For what the suite covers, how it is graded, and how to run single cases
locally, see [`evals/README.md`](../evals/README.md#tldr).

Orgs write their own cases in `evals.yaml`, a config file edited in Settings;
see [EVALS_YAML.md](EVALS_YAML.md).

## The repo case catalog

Each repo eval pack commits `packs/<pack>/evals/catalog.json`: its cases as data
(prompt, expectations, rubric, threshold) with a content hash per case. It is
what the Evals page shows for the pack, and the hash is what an edit made there
is tied to. Regenerate it with `npm run eval:catalog` after any change to a case
or a fixture a case reads; `npm test` fails while it is stale. See
[`evals/README.md`](../evals/README.md#the-case-catalog-catalogjson).

### Overrides of repo cases

An admin of the deployment's org (the pack is `ORG_CONFIG_PACK`) can edit a
case's prompt, history, facts, KPIs, tool checks, rubric, weight and threshold,
or turn the case off. The edit is an override (`app.eval_case_overrides`), tied
to the case's catalog hash when it was saved, and each edited field replaces
the repo's whole. It applies only while that hash is current: once the repo
changes the case, the repo version runs and the override is stale until it is
re-applied or discarded. An override whose fields the repo now has is "in
the repo" and doesn't apply. Fields written as code (a KPI's `extract`, custom
widget checks, reference SQL) and env-derived cases can't be overridden; a
dashboard mirror's override is its chat case's. States and precedence are in
`src/lib/evals/override-state.ts`; the API is `/api/admin/evals/repo-cases`,
audited as `eval_override.save`, `eval_override.discard` and
`eval_override.reapply`.

### How overrides affect a run

A scheduled run (and any `npm run eval`) reads the deployment org's overrides
of the pack it runs, once per worker process, and never writes them
(`evals/harness/overrides.ts`). For each case `runAndGrade` runs, against the
case as the repo has it now:

| Override | What runs | Report |
| --- | --- | --- |
| none, or the repo already has its fields | the repo case | — |
| enabled, hash current | the case with the patched fields, graded against them | "ran with UI overrides" |
| hash not current (enabled or off) | the repo case | "stale overrides (repo version ran)" |
| off, hash current | nothing: the test is skipped with "off in the UI"; it doesn't count as a missing baseline case | "off in the UI" |
| its patch no longer fits the case | the repo case, with a warning | "overrides not applied" |

A dashboard mirror (`<id>@dashboard`) runs its chat case's override: the patch
is applied to the chat case before the mirror is made, so the mirror's own
variant still applies on top, and the mirror is skipped when the chat case is
off. The results JSON (`overrides`) and the Slack summary list the case ids of
each line that has any. If the overrides can't be read (the database is
unreachable, say), every case runs as the repo has it and the run reports a
warning; overrides never fail a run. `npm run eval:catalog` never reads or
applies them: the catalog is the repo's.

## Results

With `SLACK_EVAL_CHANNEL` and `SLACK_BOT_TOKEN` set, the run posts a
pass/fail and regression summary to that Slack channel. A run with no results,
or whose setup or teardown fails, posts a red "no results" alert instead.

A run that dies before the harness can report (the config doesn't load, vitest
crashes on startup) still posts: `npm run eval` runs vitest through
`evals/run.mjs`, which, when vitest exits non-zero and the harness posted
nothing, posts "Nightly eval run failed before reporting (exit N)" with the
last 40 lines of output, secrets redacted. It uses the same
`SLACK_EVAL_CHANNEL` and `SLACK_BOT_TOKEN`; without `SLACK_EVAL_CHANNEL`
(local runs) it only passes vitest through. The exit code is vitest's either
way.

### Results in the app's database (`EVAL_RESULTS_TO_DB`)

With `EVAL_RESULTS_TO_DB=1` the run also records its summary and every case's
result in the app's `eval_runs` / `eval_case_results` tables, as a
completed eval run of the deployment's org with `trigger: harness` and the
pack's name in `pack` (e.g. `acme`). The Evals page lists it, read-only,
next to the org's own `evals.yaml` runs. A transport failure or a failed agent
run is stored as **errored**, with no score, so the stored run score (the
weighted mean of the passed and failed cases, as for the app's runs) can be
higher than the Slack aggregate, which counts those cases as 0. The JSONL
results file and the Slack summary are unchanged, and a failed write is logged
and never fails the run. Off by default.

To turn it on for a scheduled run, set `EVAL_RESULTS_TO_DB=1` in the eval
job's environment, next to the app's database settings (`DATABASE_URL` or
`DATABASE_*`). Leave it off where a shared staging database shouldn't collect
the runs.

## Before you start

- A full run takes a while and costs real model tokens.
