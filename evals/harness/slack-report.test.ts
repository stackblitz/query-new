import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { postMessage } from '@/lib/slack/client';
import {
  efficiencySlackLines,
  formatFailedLines,
  formatMissingLines,
  formatOrigin,
  overrideSlackLines,
  packName,
  postRunFailureToSlack,
  postSuiteToSlack,
  routingSlackLines,
} from './slack-report';

vi.mock('@/lib/slack/client', () => ({ postMessage: vi.fn() }));
import type { CaseResult, EfficiencySummary, SuiteResult } from './types';

describe('formatOrigin', () => {
  it('is empty when EVAL_ENVIRONMENT is unset, leaving prod/local headers unprefixed', () => {
    expect(formatOrigin(undefined, undefined)).toBe('');
    expect(formatOrigin(undefined, '187')).toBe('');
  });

  it('labels a preview run with its PR number', () => {
    expect(formatOrigin('preview', '187')).toBe('[preview PR #187] ');
  });

  it('takes the PR number from a preview namespace, as the downward API supplies it', () => {
    expect(formatOrigin('preview', 'querynew-pr-187')).toBe('[preview PR #187] ');
  });

  it('still labels the environment when no PR number resolves', () => {
    expect(formatOrigin('preview', undefined)).toBe('[preview] ');
    expect(formatOrigin('preview', 'querynew-pr-xx')).toBe('[preview] ');
    expect(formatOrigin('preview', 'query-new')).toBe('[preview] ');
  });
});

function routed(id: string, mode: 'analytics' | 'dashboard', routing: number, answer?: number, extra: Partial<CaseResult> = {}): CaseResult {
  return {
    caseId: id,
    mode,
    weight: 1,
    passThreshold: 0.8,
    status: 'completed',
    overall: answer === undefined ? routing : (routing + answer) / 2,
    passed: (answer === undefined ? routing : (routing + answer) / 2) >= 0.8,
    grades: [
      { dimension: 'table_routing', score: routing, checks: [] },
      ...(answer === undefined ? [] : [{ dimension: 'answer_accuracy' as const, score: answer, checks: [] }]),
    ],
    toolCalls: [],
    durationMs: 1,
    tokens: { input: 0, output: 0 },
    judgeTokens: { input: 0, output: 0 },
    routing: { layer: 'marts', domain: 'x', difficulty: 'easy', expectedTables: ['t'], referencedModels: [], primaryHit: true, secondaryHit: false, judgeUsed: false, ...(extra.routing ?? {}) },
    ...extra,
  } as CaseResult;
}

describe('routingSlackLines', () => {
  it('is empty when the suite has no routing cases', () => {
    expect(routingSlackLines([{ ...routed('a', 'analytics', 1), routing: undefined }])).toEqual([]);
  });

  it('reports chat and dashboard separately, with the answer-check split', () => {
    const lines = routingSlackLines([
      routed('table-routing-001', 'analytics', 1, 1),
      routed('table-routing-002', 'analytics', 1, 0.5),
      routed('table-routing-003', 'analytics', 0, 0),
      routed('table-routing-001@dashboard', 'dashboard', 1, 1),
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('*Routing, chat:* 1/3 passed — routing 67%, answers 1 correct / 1 partial / 1 wrong');
    expect(lines[1]).toBe('*Routing, dashboard:* 1/1 passed — routing 100%, answers 1 correct / 0 partial / 0 wrong');
  });

  it('says when the answer check did not run, and ignores transport failures', () => {
    const lines = routingSlackLines([routed('a', 'analytics', 1), routed('b', 'analytics', 0, undefined, { infraFailure: true })]);
    expect(lines).toEqual(['*Routing, chat:* 1/1 passed — routing 100%, answer check not run']);
  });
});

describe('formatFailedLines', () => {
  it('truncates long lists so the Slack section stays under its text limit', () => {
    const failed = Array.from({ length: 80 }, (_, i) => routed(`table-routing-${String(i).padStart(3, '0')}@dashboard`, 'dashboard', 0));
    const text = formatFailedLines(failed);
    expect(text.split('\n')).toHaveLength(26);
    expect(text).toContain('…and 55 more');
    expect(text.length).toBeLessThan(3000);
  });

  it('caps transport error text so 25 failures still fit one section', () => {
    const failed = Array.from({ length: 25 }, (_, i) => routed(`case-${i}`, 'analytics', 0, undefined, { infraFailure: true, error: 'x'.repeat(5000) }));
    const text = formatFailedLines(failed);
    expect(text.length).toBeLessThan(3000 - '*Failed cases*\n'.length);
    expect(text).toMatch(/…and \d+ more \(see the run logs\)$/);
    expect(text.split('\n')[0]).toBe(`• \`case-0\`: 0.00 (threshold 0.8) — run failed: ${'x'.repeat(200)} (retried)`);
  });
});

describe('efficiencySlackLines', () => {
  const summary = (over: Partial<EfficiencySummary>): EfficiencySummary => ({
    n: 2,
    totalCostUsd: 1.5,
    medianCostUsd: 0.6,
    costPerPassUsd: 0.75,
    p50DurationMs: 60_000,
    p95DurationMs: 185_000,
    meanDurationMs: 65_000,
    meanModelCalls: 5,
    meanToolCalls: 7,
    cacheReadShare: 0.8,
    ...over,
  });
  const suite = (efficiency?: SuiteResult['efficiency']): SuiteResult => ({
    timestamp: 't',
    model: 'claude-opus-5-5',
    cases: [],
    aggregate: 1,
    tokens: { agent: { input: 0, output: 0 }, judge: { input: 0, output: 0 }, total: { input: 0, output: 0 } },
    durationMs: 1,
    efficiency,
  });

  it('prints one line per mode with data, chat first', () => {
    const lines = efficiencySlackLines(
      suite({
        ...summary({}),
        byMode: {
          analytics: summary({}),
          dashboard: summary({ totalCostUsd: 0.004, medianCostUsd: 0.002, costPerPassUsd: null }),
          builder: summary({ n: 0 }),
        },
      }),
    );
    expect(lines).toEqual([
      '*Cost, chat:* $1.50 — median $0.60/case, $0.75 per pass, mean 1m 5s, p95 3m 5s',
      '*Cost, dashboard:* <$0.01 — median <$0.01/case, no passes, mean 1m 5s, p95 3m 5s',
    ]);
  });

  it('leaves the mean out for results written before it existed', () => {
    const lines = efficiencySlackLines(suite({ ...summary({}), byMode: { analytics: summary({ meanDurationMs: undefined }) } }));
    expect(lines).toEqual(['*Cost, chat:* $1.50 — median $0.60/case, $0.75 per pass, p95 3m 5s']);
  });

  it('is empty for a suite without efficiency data', () => {
    expect(efficiencySlackLines(suite(undefined))).toEqual([]);
  });
});

const ACME = { dir: '/app/packs/acme/evals', label: 'packs/acme/evals' };
const EXAMPLE = { dir: '/app/packs/example/evals', label: 'packs/example/evals' };

const perfect: SuiteResult = {
  timestamp: 't',
  model: 'claude-opus-5-5',
  cases: [routed('a', 'analytics', 1)],
  aggregate: 1,
  tokens: { agent: { input: 0, output: 0 }, judge: { input: 0, output: 0 }, total: { input: 0, output: 0 } },
  durationMs: 1,
};
const posted = () => vi.mocked(postMessage).mock.calls[0][1] as unknown as { text: string; blocks: { text: { text: string } }[] };

function stubSlack() {
  vi.mocked(postMessage).mockReset().mockResolvedValue(undefined as never);
  vi.stubEnv('SLACK_EVAL_CHANNEL', 'C-test');
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-eval');
  vi.stubEnv('EVAL_ENVIRONMENT', '');
  vi.stubEnv('EVAL_PR_NUMBER', '');
  vi.stubEnv('EVAL_REPO_URL', '');
}

describe('packName', () => {
  it('is the directory that holds the evals', () => {
    expect(packName(ACME, '/app')).toBe('acme');
  });

  it('names a pack given by path the same way', () => {
    expect(packName({ dir: '/app/examples/packs/demo/evals', label: 'examples/packs/demo/evals' }, '/app')).toBe('demo');
  });

  it('falls back to the label for a pack rooted at the app itself', () => {
    expect(packName({ dir: '/app/evals', label: './evals' }, '/app')).toBe('./evals');
  });
});

describe('run failure alerts', () => {
  beforeEach(() => {
    vi.mocked(postMessage).mockReset().mockResolvedValue({ ts: 't' });
    vi.stubEnv('SLACK_EVAL_CHANNEL', 'C-test');
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-eval');
    vi.stubEnv('EVAL_ENVIRONMENT', '');
    vi.stubEnv('EVAL_PR_NUMBER', '');
    vi.stubEnv('EVAL_REPO_URL', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('posts a red alert with the reason', async () => {
    await postRunFailureToSlack('No eval cases recorded.');
    expect(postMessage).toHaveBeenCalledExactlyOnceWith('xoxb-eval', {
      channel: 'C-test',
      text: ':red_circle: query.new evals — no results',
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: ':red_circle: query.new evals — no results', emoji: true } },
        { type: 'section', text: { type: 'plain_text', text: 'No eval cases recorded.' } },
      ],
    });
  });

  it('stays silent locally when no Slack channel is set', async () => {
    vi.stubEnv('SLACK_EVAL_CHANNEL', '');
    await postRunFailureToSlack('No eval cases recorded.');
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('identifies preview runs and links their PR', async () => {
    vi.stubEnv('EVAL_ENVIRONMENT', 'preview');
    vi.stubEnv('EVAL_PR_NUMBER', 'querynew-pr-187');
    vi.stubEnv('EVAL_REPO_URL', 'https://github.com/example/query/');
    await postRunFailureToSlack('No eval cases recorded.');
    const message = vi.mocked(postMessage).mock.calls[0][1];
    expect(message.text).toBe(':red_circle: [preview PR #187] query.new evals — no results');
    expect(message.blocks).toContainEqual({
      type: 'section', text: { type: 'mrkdwn', text: '*PR:* <https://github.com/example/query/pull/187|#187>' },
    });
  });

  it('names the PR without a link when EVAL_REPO_URL is unset', async () => {
    vi.stubEnv('EVAL_ENVIRONMENT', 'preview');
    vi.stubEnv('EVAL_PR_NUMBER', '187');
    await postRunFailureToSlack('No eval cases recorded.');
    expect(vi.mocked(postMessage).mock.calls[0][1].blocks).toContainEqual({ type: 'section', text: { type: 'mrkdwn', text: '*PR:* #187' } });
  });

  it('bounds error text to Slack limits without interpreting markup', async () => {
    await postRunFailureToSlack('<!channel>'.repeat(1000));
    const blocks = vi.mocked(postMessage).mock.calls[0][1].blocks as { text: { type: string; text: string } }[];
    expect(blocks[1].text.type).toBe('plain_text');
    expect(blocks[1].text.text.length).toBeLessThan(3000);
  });

  it('only warns when Slack fails', async () => {
    vi.mocked(postMessage).mockRejectedValue(new Error('Slack API error: invalid_auth'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(postRunFailureToSlack('No eval cases recorded.')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[slack-report] failed to post run failure: Slack API error: invalid_auth');
  });
});

describe('postSuiteToSlack', () => {
  beforeEach(() => {
    stubSlack();
    // packName compares the pack root with the cwd; pin it so the header
    // doesn't depend on where vitest runs.
    vi.spyOn(process, 'cwd').mockReturnValue('/app');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('names the pack in the header', async () => {
    await postSuiteToSlack(perfect, ACME);
    expect(posted().blocks[0].text.text).toBe(':large_green_circle: query.new evals (acme) — claude-opus-5-5');
  });

  it('names the pack in the notification text', async () => {
    await postSuiteToSlack(perfect, ACME);
    expect(posted().text).toBe(':large_green_circle: query.new evals (acme) — claude-opus-5-5 — aggregate 100.0%');
  });

  it('names the pack after the preview prefix', async () => {
    vi.stubEnv('EVAL_ENVIRONMENT', 'preview');
    vi.stubEnv('EVAL_PR_NUMBER', '187');
    await postSuiteToSlack(perfect, EXAMPLE);
    expect(posted().blocks[0].text.text).toBe(':large_green_circle: [preview PR #187] query.new evals (example) — claude-opus-5-5');
  });

  it('names errored KPIs and errored cases apart from skipped KPIs', async () => {
    const skipped = { name: 'sales ARR', reason: 'reference SQL names connection "sales"' };
    const errored = { name: 'seats', reason: 'Query timed out', errored: true as const };
    const cases = [
      routed('skipped', 'analytics', 1, undefined, { passed: false, kpisSkipped: [skipped] }),
      routed('errored-kpi', 'analytics', 1, undefined, { passed: false, kpisSkipped: [errored, skipped] }),
      routed('errored-case', 'analytics', 1, undefined, { passed: false, kpisSkipped: [errored], allKpisErrored: true }),
    ];
    await postSuiteToSlack({ ...perfect, cases }, EXAMPLE);
    const lines = posted().blocks[1].text.text.split('\n');
    expect(lines).toContain('*Partial:* 2 case(s) not passed because KPIs were skipped');
    expect(lines).toContain("*KPIs errored:* 1 case(s) not passed because a KPI's reference query failed");
    expect(lines).toContain("*Errored:* 1 case(s) not graded because every KPI's reference query failed");
  });

  it('says nothing about skipped KPIs when the only ungraded KPI errored', async () => {
    const errored = { name: 'seats', reason: 'Query timed out', errored: true as const };
    await postSuiteToSlack({ ...perfect, cases: [routed('errored-case', 'analytics', 1, undefined, { passed: false, kpisSkipped: [errored], allKpisErrored: true })] }, EXAMPLE);
    expect(posted().blocks[1].text.text).not.toContain('skipped');
  });
});

describe('baseline cases that did not run', () => {
  beforeEach(stubSlack);
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('truncates the list like the failed cases', () => {
    const text = formatMissingLines(Array.from({ length: 30 }, (_, i) => `case-${i}`));
    expect(text.split('\n')).toHaveLength(26);
    expect(text.split('\n')[0]).toBe('• `case-0`');
    expect(text).toContain('…and 5 more');
  });

  it('lists them and turns a perfect aggregate red', async () => {
    await postSuiteToSlack(perfect, EXAMPLE, ['b', 'c@dashboard']);
    const { text, blocks } = posted();
    expect(text.startsWith(':red_circle:')).toBe(true);
    expect(blocks[1].text.text).toContain('*Did not run:* 2 baseline case(s)');
    expect(blocks[2].text.text).toBe('*Baseline cases that did not run*\n• `b`\n• `c@dashboard`');
  });

  it('shows a preflight failure as plain text and turns the header red', async () => {
    await postSuiteToSlack(perfect, EXAMPLE, [], 'Model preflight failed on bedrock: llm.fastModel: 404');
    const { text, blocks } = posted();
    expect(text.startsWith(':red_circle:')).toBe(true);
    expect(blocks[2]).toEqual({ type: 'section', text: { type: 'plain_text', text: 'Model preflight failed on bedrock: llm.fastModel: 404' } });
  });

  it('is unchanged when every baseline case ran', async () => {
    await postSuiteToSlack(perfect, EXAMPLE);
    const { text, blocks } = posted();
    expect(text.startsWith(':large_green_circle:')).toBe(true);
    expect(blocks).toHaveLength(2);
    expect(blocks[1].text.text).not.toContain('Did not run');
  });
});

describe('posted marker (evals/run.mjs)', () => {
  let dir: string;
  let marker: string;
  beforeEach(() => {
    stubSlack();
    dir = mkdtempSync(path.join(os.tmpdir(), 'slack-marker-'));
    marker = path.join(dir, 'slack-posted');
    vi.stubEnv('EVAL_SLACK_POSTED_MARKER', marker);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is written once a summary is posted', async () => {
    await postSuiteToSlack(perfect, ACME);
    expect(existsSync(marker)).toBe(true);
  });

  it('is written once a run failure alert is posted', async () => {
    await postRunFailureToSlack('No eval cases recorded.');
    expect(existsSync(marker)).toBe(true);
  });

  it('is not written when Slack refused the post, so the wrapper still alerts', async () => {
    vi.mocked(postMessage).mockRejectedValue(new Error('Slack API error: invalid_auth'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await postRunFailureToSlack('No eval cases recorded.');
    expect(existsSync(marker)).toBe(false);
  });

  it('is not written when nothing is posted', async () => {
    vi.stubEnv('SLACK_EVAL_CHANNEL', '');
    await postRunFailureToSlack('No eval cases recorded.');
    expect(existsSync(marker)).toBe(false);
  });
});

describe('UI overrides in the summary', () => {
  beforeEach(stubSlack);
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('lists what the overrides did in their own section, each line only when it has cases', async () => {
    await postSuiteToSlack({ ...perfect, overrides: { applied: ['a', 'a@dashboard'], stale: ['b'], off: ['c'] } }, EXAMPLE);
    const { blocks } = posted();
    expect(blocks).toHaveLength(3);
    expect(blocks[1].text.text).not.toMatch(/overrides|in the UI/i);
    expect(blocks[2].text.text).toBe(
      ['*Ran with UI overrides:* `a`, `a@dashboard`', '*Stale overrides (repo version ran):* `b`', '*Off in the UI:* `c`'].join('\n'),
    );
  });

  it('says nothing about overrides when none did anything', async () => {
    await postSuiteToSlack(perfect, EXAMPLE);
    expect(posted().blocks).toHaveLength(2);
    expect(JSON.stringify(posted().blocks)).not.toMatch(/overrides|in the UI/i);
  });

  it("names invalid patches and an unreadable store, but leaves their error text to the logs", () => {
    expect(
      overrideSlackLines({ invalid: [{ caseId: 'd', error: '<!channel> prompt: too long' }], warnings: ['UI overrides could not be read: <!here>'] }),
    ).toEqual([
      '*Overrides not applied, invalid (repo version ran):* `d`',
      '*UI overrides:* could not be read, the repo cases ran (see the run logs)',
    ]);
  });

  it('counts the ids past the first ten', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `case-${i}`);
    expect(overrideSlackLines({ off: ids })[0]).toBe(`*Off in the UI:* ${ids.slice(0, 10).map((id) => `\`${id}\``).join(', ')} and 2 more`);
  });
});
