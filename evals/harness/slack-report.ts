import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { postMessage } from '@/lib/slack/client';
import { formatDuration, formatTokenCount, infraFailures, kpiTally } from './report';
import { formatUsd } from './efficiency';
import type { EvalPack } from './pack';
import type { CaseResult, OverrideSummary, SuiteResult } from './types';

/**
 * The PR this run is exercising, or null outside a preview run. Accepts either a
 * bare number or a preview namespace (`querynew-pr-187`) — the CronJob feeds the
 * namespace straight in via the downward API, so no template substitution is
 * needed to get the number in.
 */
function prNumber(raw = process.env.EVAL_PR_NUMBER): string | null {
  return raw?.match(/^(?:.*-pr-)?(\d+)$/)?.[1] ?? null;
}

/**
 * How the *PR:* line names the PR: a link when EVAL_REPO_URL names the repo it
 * belongs to (`https://github.com/<owner>/<repo>`), else the bare number.
 */
function prReference(pr: string, repoUrl = process.env.EVAL_REPO_URL): string {
  const base = repoUrl?.trim().replace(/\/+$/, '');
  return base ? `<${base}/pull/${pr}|#${pr}>` : `#${pr}`;
}

/**
 * Prefix identifying where a run came from, e.g. `[preview PR #187] `. Preview
 * runs post into the *same* channel as scheduled runs, so they have to be
 * distinguishable at a glance — an unlabelled red circle from a PR's eval reads
 * as a prod regression. Empty when EVAL_ENVIRONMENT is unset, which leaves prod's
 * CronJob and local runs with an unprefixed header.
 */
export function formatOrigin(
  environment = process.env.EVAL_ENVIRONMENT,
  pr = process.env.EVAL_PR_NUMBER,
): string {
  if (!environment) return '';
  const suffix = prNumber(pr) ? ` PR #${prNumber(pr)}` : '';
  return `[${environment}${suffix}] `;
}

/**
 * The pack's name, e.g. `acme` for packs/acme/evals: the directory that holds
 * its evals/. Every pack posts to the same channel, so the header names it.
 * A pack rooted at the app itself (EVAL_PACK=.) would take the app directory's
 * name, which says nothing, so it goes by its label instead.
 */
export function packName(pack: Pick<EvalPack, 'dir' | 'label'>, cwd = process.cwd()): string {
  const root = path.dirname(pack.dir);
  return path.resolve(root) === path.resolve(cwd) ? pack.label : path.basename(root);
}

/** Slack caps a section's text at 3000 chars; stay well under it however many cases fail. */
const MAX_FAILED_LINES = 25;

/** Chars the listed lines may take, leaving room for the section's title and the "…and N more" line. */
const MAX_LINES_CHARS = 2800;

/** The first `max` lines that fit the section, plus a count of the rest. */
function truncateLines(lines: string[], max: number): string {
  const shown: string[] = [];
  let length = 0;
  for (const line of lines.slice(0, max)) {
    if (length + line.length + 1 > MAX_LINES_CHARS) break;
    shown.push(line);
    length += line.length + 1;
  }
  if (lines.length > shown.length) shown.push(`…and ${lines.length - shown.length} more (see the run logs)`);
  return shown.join('\n');
}

/** One `• case: score` line per failed case, truncated with a count of the rest. */
export function formatFailedLines(failed: CaseResult[], max = MAX_FAILED_LINES): string {
  // Flag transport failures inline: a 0.00 from a dropped stream reads exactly
  // like a wrong answer otherwise, and it's the reruns that make a case look flaky.
  const lines = failed.map((c) => {
    const base = `• \`${c.caseId}\`: ${c.overall.toFixed(2)} (threshold ${c.passThreshold})`;
    // Capped: one long provider error would push the section past Slack's limit and drop the whole post.
    const error = (c.error ?? 'transport error').slice(0, 200);
    return c.infraFailure ? `${base} — run failed: ${error} (retried)` : base;
  });
  return truncateLines(lines, max);
}

/** One `• case` line per baseline case that didn't run, truncated like the failed list. */
export function formatMissingLines(missing: string[], max = MAX_FAILED_LINES): string {
  return truncateLines(missing.map((id) => `• \`${id}\``), max);
}

/**
 * Routing-benchmark lines for the summary, one per mode (chat / dashboard), or [] when the suite has no routing
 * cases. Routing and answer accuracy are reported separately because a case can route correctly and still report
 * the wrong figures.
 */
export function routingSlackLines(cases: CaseResult[]): string[] {
  const routed = cases.filter((c) => c.routing && !c.infraFailure);
  const lines: string[] = [];
  for (const mode of ['analytics', 'dashboard'] as const) {
    const inMode = routed.filter((c) => c.mode === mode);
    if (inMode.length === 0) continue;
    const score = (c: CaseResult, dim: string) => c.grades.find((g) => g.dimension === dim)?.score;
    const routing = inMode.map((c) => score(c, 'table_routing')).filter((x): x is number => x !== undefined);
    const answers = inMode.map((c) => score(c, 'answer_accuracy')).filter((x): x is number => x !== undefined);
    const passed = inMode.filter((c) => c.passed).length;
    const mean = (xs: number[]) => (xs.length ? `${((100 * xs.reduce((a, b) => a + b, 0)) / xs.length).toFixed(0)}%` : 'n/a');
    const parts = [`routing ${mean(routing)}`];
    if (answers.length > 0) {
      const correct = answers.filter((a) => a >= 1).length;
      const partial = answers.filter((a) => a > 0 && a < 1).length;
      parts.push(`answers ${correct} correct / ${partial} partial / ${answers.length - correct - partial} wrong`);
    } else {
      parts.push('answer check not run');
    }
    lines.push(`*Routing, ${mode === 'dashboard' ? 'dashboard' : 'chat'}:* ${passed}/${inMode.length} passed — ${parts.join(', ')}`);
  }
  return lines;
}

/** Case ids an override line names before it counts the rest. */
const MAX_OVERRIDE_IDS = 10;

function idList(ids: string[]): string {
  const shown = ids.slice(0, MAX_OVERRIDE_IDS).map((id) => `\`${id}\``).join(', ');
  return ids.length > MAX_OVERRIDE_IDS ? `${shown} and ${ids.length - MAX_OVERRIDE_IDS} more` : shown;
}

/**
 * What the run's UI overrides did (overrides.ts), one line per non-empty list.
 * Why a patch didn't apply, or the overrides couldn't be read, is in the run logs
 * and the results file: error text stays out of the mrkdwn summary.
 */
export function overrideSlackLines(o: OverrideSummary | undefined): string[] {
  if (!o) return [];
  return [
    ...(o.applied ? [`*Ran with UI overrides:* ${idList(o.applied)}`] : []),
    ...(o.stale ? [`*Stale overrides (repo version ran):* ${idList(o.stale)}`] : []),
    ...(o.off ? [`*Off in the UI:* ${idList(o.off)}`] : []),
    ...(o.invalid ? [`*Overrides not applied, invalid (repo version ran):* ${idList(o.invalid.map((i) => i.caseId))}`] : []),
    ...(o.warnings ? ['*UI overrides:* could not be read, the repo cases ran (see the run logs)'] : []),
  ];
}

/**
 * Agent cost lines for the summary, one per mode (chat / dashboard / builder), or []
 * for a suite with no efficiency data (a baseline written before it existed).
 * Dollars are Anthropic API list prices: a relative measure, not the Bedrock bill.
 */
export function efficiencySlackLines(suite: SuiteResult): string[] {
  const byMode = suite.efficiency?.byMode ?? {};
  const label: Record<string, string> = { analytics: 'chat' };
  return Object.entries(byMode)
    .filter(([, m]) => m.n > 0)
    .map(([mode, m]) => {
      const perPass = m.costPerPassUsd === null ? 'no passes' : `${formatUsd(m.costPerPassUsd)} per pass`;
      return (
        `*Cost, ${label[mode] ?? mode}:* ${formatUsd(m.totalCostUsd)} — median ${formatUsd(m.medianCostUsd)}/case, ` +
        `${perPass}, ` +
        (m.meanDurationMs !== undefined ? `mean ${formatDuration(m.meanDurationMs)}, ` : '') +
        `p95 ${formatDuration(m.p95DurationMs)}`
      );
    });
}

/** The deployment's bot (CI's SLACK_BOT_TOKEN): eval reports belong to no org. */
function evalBotToken(): string {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) throw new Error('SLACK_BOT_TOKEN not configured');
  return token;
}

/**
 * Tell evals/run.mjs (`npm run eval`) that the harness posted, so it doesn't post
 * its own "failed before reporting" alert for the same run. The wrapper names the
 * file in EVAL_SLACK_POSTED_MARKER; unset outside it. Never throws.
 */
function markPosted(): void {
  const marker = process.env.EVAL_SLACK_POSTED_MARKER;
  if (!marker) return;
  try {
    writeFileSync(marker, '');
  } catch (err) {
    console.warn(`[slack-report] could not write the posted marker: ${(err as Error).message}`);
  }
}

/** Slack caps section text at 3000 chars. */
const MAX_SECTION_CHARS = 2900;

/**
 * Provider and harness error text as a section: plain_text, so it can't ping a
 * channel or render as markup, and cut to the section limit.
 */
function errorSection(text: string): object {
  return { type: 'section', text: { type: 'plain_text', text: text.slice(0, MAX_SECTION_CHARS) } };
}

/**
 * Red alert for a run that has no summary to post (no case recorded), so it
 * isn't silent in Slack. Best-effort like postSuiteToSlack.
 */
export async function postRunFailureToSlack(reason: string): Promise<void> {
  const channel = process.env.SLACK_EVAL_CHANNEL;
  if (!channel) return;

  const header = `:red_circle: ${formatOrigin()}query.new evals — no results`;
  const pr = prNumber();
  const blocks: object[] = [
    { type: 'header', text: { type: 'plain_text', text: header, emoji: true } },
    errorSection(reason),
    ...(pr ? [{ type: 'section', text: { type: 'mrkdwn', text: `*PR:* ${prReference(pr)}` } }] : []),
  ];

  try {
    await postMessage(evalBotToken(), { channel, text: header, blocks });
    markPosted();
  } catch (err) {
    console.warn(`[slack-report] failed to post run failure: ${(err as Error).message}`);
  }
}

/**
 * Post an eval-suite summary to Slack. Called from the vitest globalSetup
 * teardown only when SLACK_EVAL_CHANNEL is set, so local `npm run eval` runs
 * stay silent and only the Kubernetes CronJob reports. Best-effort: never let a
 * Slack failure fail the run.
 *
 * Intentionally simple: just the aggregate summary + failed cases. The
 * baseline diff (regressions) is still computed and printed to the console by
 * `printSummary` / written to the routing report — this just doesn't repeat it
 * in Slack.
 *
 * The header names `pack` (packName), since every pack posts to the same channel.
 *
 * The header icon is driven by the aggregate score, not by whether any case
 * failed: green above 95%, red at or below it. `missing` (baseline cases that
 * didn't run, report.ts missingFromRun) turns it red too: the aggregate then
 * covers less than the baseline, so a high score says less than it seems.
 * `preflightFailure` (a model that refused the setup check) turns it red and is
 * shown verbatim, since the cases calling that model fail for that reason.
 */
export async function postSuiteToSlack(
  suite: SuiteResult,
  pack: Pick<EvalPack, 'dir' | 'label'>,
  missing: string[] = [],
  preflightFailure?: string,
): Promise<void> {
  const channel = process.env.SLACK_EVAL_CHANNEL;
  if (!channel) return;

  const failed = suite.cases.filter((c) => !c.passed);
  const infra = infraFailures(suite.cases);
  const aggregatePercent = suite.aggregate * 100;
  const aggregateLabel = `${aggregatePercent.toFixed(1)}%`;
  const icon = aggregatePercent > 95 && missing.length === 0 && !preflightFailure ? ':large_green_circle:' : ':red_circle:';

  const header = `${icon} ${formatOrigin()}query.new evals (${packName(pack)}) — ${suite.model}`;
  const pr = prNumber();
  const kpis = kpiTally(suite.cases);
  // A KPI whose reference query failed is errored, not skipped, and so is a case whose every KPI did, so
  // the summary names them apart. A partial case with both a skipped and an errored KPI is on both lines.
  const erroredCases = failed.filter((c) => c.allKpisErrored);
  const partial = failed.filter((c) => c.kpisSkipped && !c.allKpisErrored);
  const kpisSkippedIn = partial.filter((c) => c.kpisSkipped?.some((k) => !k.errored)).length;
  const kpisErroredIn = partial.filter((c) => c.kpisSkipped?.some((k) => k.errored)).length;
  const summary = [
    `*Aggregate:* ${aggregateLabel}`,
    `*Cases:* ${suite.cases.length - failed.length}/${suite.cases.length} passed`,
    ...(missing.length > 0 ? [`*Did not run:* ${missing.length} baseline case(s)`] : []),
    ...routingSlackLines(suite.cases),
    ...(infra.length > 0
      ? [`*Transport failures:* ${infra.length} (scored 0 without reaching a verdict)`]
      : []),
    ...(kpis ? [`*KPIs:* ${kpis.passed}/${kpis.total} within tolerance of the reference`] : []),
    ...(kpisSkippedIn > 0 ? [`*Partial:* ${kpisSkippedIn} case(s) not passed because KPIs were skipped`] : []),
    ...(kpisErroredIn > 0 ? [`*KPIs errored:* ${kpisErroredIn} case(s) not passed because a KPI's reference query failed`] : []),
    ...(erroredCases.length > 0
      ? [`*Errored:* ${erroredCases.length} case(s) not graded because every KPI's reference query failed`]
      : []),
    `*Duration:* ${formatDuration(suite.durationMs)}`,
    `*Tokens:* ${formatTokenCount(suite.tokens.total.input)} in / ${formatTokenCount(suite.tokens.total.output)} out`,
    ...efficiencySlackLines(suite),
    // Header text is plain_text and can't hold a link, so the clickable PR
    // reference goes here instead.
    ...(pr ? [`*PR:* ${prReference(pr)}`] : []),
  ].join('\n');

  const blocks: object[] = [
    { type: 'header', text: { type: 'plain_text', text: header, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: summary } },
    ...(preflightFailure ? [errorSection(preflightFailure)] : []),
  ];

  if (failed.length > 0) {
    const lines = formatFailedLines(failed);
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Failed cases*\n${lines}` },
    });
  }

  if (missing.length > 0) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Baseline cases that did not run*\n${formatMissingLines(missing)}` },
    });
  }

  // Its own section: up to four lists of ids would push the summary toward Slack's per-section cap.
  const overrides = overrideSlackLines(suite.overrides);
  if (overrides.length > 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: overrides.join('\n') } });
  }

  try {
    await postMessage(evalBotToken(), { channel, text: `${header} — aggregate ${aggregateLabel}`, blocks });
    markPosted();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[slack-report] failed to post summary: ${(err as Error).message}`);
  }
}
