import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// Captures each query and answers with canned rows, so the TS-side fold is
// exercised on the row shapes Postgres returns (bigint sums as strings, one
// null-surface row per empty bucket) without a database.
const executed: SQL[] = [];
let nextRows: Array<Record<string, unknown>> = [];
let txConfig: unknown;
let txStatements = 0;

vi.mock('@/lib/db', () => {
  const execute = async (query: SQL) => {
    executed.push(query);
    return { rows: nextRows };
  };
  // Counted separately, so a test can tell transaction statements from pool ones.
  const tx = {
    execute: async (query: SQL) => {
      txStatements += 1;
      return execute(query);
    },
  };
  return {
    db: {
      execute,
      transaction: async (fn: (t: typeof tx) => unknown, config: unknown) => {
        txConfig = config;
        return fn(tx);
      },
    },
  };
});

// No stored org config: spend is priced for the env provider (direct API here).
const getOrgLlmSection = vi.fn(async (): Promise<undefined> => undefined);
vi.mock('@/lib/org-config/current', () => ({
  getOrgLlmSection: () => getOrgLlmSection(),
}));

const {
  getConversationTrend,
  getTokenSurfaceTrend,
  getUsageSummary,
  getUserTrend,
  getTokenTrend,
  getTopUsers,
  getInferenceErrorReport,
  getReliabilityStats,
  getReliabilityPage,
  getSpendSummary,
  getSpendTrend,
  getUserSpend,
  getViewerSummary,
  getViewerTrend,
  getTimeSavedSummary,
  getTimeSavedTrend,
  getCsatSummary,
  getMcpUserTrend,
  getMcpCallTrend,
  withUserSpend,
} = await import('./usage-queries');

const dialect = new PgDialect();
const ORG = 'org-a';
const lastSql = () => dialect.sqlToQuery(executed[executed.length - 1]).sql;

beforeEach(() => {
  executed.length = 0;
  nextRows = [];
  txConfig = undefined;
  txStatements = 0;
});

/** One line per SQL statement, whitespace collapsed, for inline snapshots. */
const flat = (q: SQL) => dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ').trim();

describe('surface trend folding', () => {
  it('keeps empty buckets from null-surface rows and groups the rest', async () => {
    nextRows = [
      { bucket: '2026-09-01', surface: null, count: 0 },
      { bucket: '2026-09-02', surface: 'dashboard', count: 2 },
      { bucket: '2026-09-02', surface: 'drilldown', count: 1 },
      { bucket: '2026-09-02', surface: 'mcp', count: 4 },
    ];
    expect(await getConversationTrend(ORG, 'day', 2)).toEqual([
      { date: '2026-09-01', Chat: 0, Dashboards: 0, Workflows: 0, Papers: 0, MCP: 0, Slack: 0, Monitors: 0 },
      { date: '2026-09-02', Chat: 0, Dashboards: 3, Workflows: 0, Papers: 0, MCP: 4, Slack: 0, Monitors: 0 },
    ]);
  });

  it('parses bigint token sums returned as strings', async () => {
    nextRows = [
      { bucket: '2026-09-01', surface: 'chat', tokens: '9007199254740' },
      { bucket: '2026-09-01', surface: 'builder', tokens: '12' },
    ];
    const [point] = await getTokenSurfaceTrend(ORG, 'day', 1);
    expect(point).toMatchObject({ Chat: 9007199254740, Workflows: 12 });
  });

  it('drops an eval row even if one reaches the fold', async () => {
    nextRows = [{ bucket: '2026-09-01', surface: 'eval', count: 5 }];
    const [point] = await getConversationTrend(ORG, 'day', 1);
    expect(point).toEqual({ date: '2026-09-01', Chat: 0, Dashboards: 0, Workflows: 0, Papers: 0, MCP: 0, Slack: 0, Monitors: 0 });
  });
});

describe('eval exclusion', () => {
  // Every query here that reads app.runs must filter eval: the prod nightly
  // eval seeds runs into the same database.
  const runQueries: Array<[string, () => Promise<unknown>]> = [
    ['getUsageSummary', () => getUsageSummary(ORG)],
    ['getUserTrend', () => getUserTrend(ORG, 'day', 30)],
    ['getConversationTrend', () => getConversationTrend(ORG, 'day', 30)],
    ['getTokenTrend', () => getTokenTrend(ORG, 'day', 30)],
    ['getTokenSurfaceTrend', () => getTokenSurfaceTrend(ORG, 'day', 30)],
    ['getTopUsers', () => getTopUsers(ORG, 30)],
  ];
  const spendQueries: Array<[string, () => Promise<unknown>]> = [
    ['getSpendSummary', () => getSpendSummary(ORG)],
    ['getSpendTrend', () => getSpendTrend(ORG, 'day', 30)],
    ['getUserSpend', () => getUserSpend(ORG, 30)],
  ];

  it.each(runQueries)('%s filters out eval runs', async (_name, run) => {
    nextRows = [{}];
    await run();
    expect(lastSql()).toMatch(/app\.runs/);
    expect(lastSql()).toMatch(/surface <> 'eval'/);
  });

  // The call's own surface outlives its run, which the retention purge deletes.
  it.each(spendQueries)('%s filters out eval calls by their own surface, then their run\'s', async (_name, run) => {
    nextRows = [{}];
    await run();
    expect(lastSql()).toContain("COALESCE(cc.surface, r.surface) IS DISTINCT FROM 'eval'");
  });

  it.each(spendQueries)('%s also drops eval profiles outside a run', async (_name, run) => {
    nextRows = [{}];
    await run();
    expect(lastSql()).toMatch(/p\.email NOT LIKE 'eval\+%'/);
  });

  it('no longer attributes MCP runs through mcp_audit_log', async () => {
    for (const [, run] of [...runQueries, ...spendQueries]) {
      nextRows = [{}];
      await run();
      expect(lastSql()).not.toMatch(/mcp_audit_log/);
    }
  });
});

describe('monitor exclusion', () => {
  // A monitor run is the owner's timer, not the owner at a screen: it counts
  // toward tokens and spend (as its own chart group), not active users or
  // conversations.
  it('leaves monitor runs out of the summary\'s active-user and conversation counts, not its token sums', async () => {
    nextRows = [{}];
    await getUsageSummary(ORG);
    const lines = lastSql().split('\n');
    for (const name of ['dau', 'wau', 'mau', 'conversations_today', 'conversations_week', 'conversations_month']) {
      expect(lines.find((l) => l.includes(`AS ${name},`) || l.trimEnd().endsWith(`AS ${name}`)), name).toContain("r.surface <> 'monitor'");
    }
    for (const name of ['tokens_today', 'tokens_week', 'tokens_month']) {
      expect(lines.find((l) => l.includes(`AS ${name}`)), name).not.toContain('monitor');
    }
  });

  it('leaves monitor runs out of the active-user trend', async () => {
    nextRows = [];
    await getUserTrend(ORG, 'day', 30);
    expect(lastSql()).toContain("surface <> 'monitor'");
  });

  it('leaves monitor runs out of the conversation trend', async () => {
    nextRows = [];
    await getConversationTrend(ORG, 'day', 30);
    expect(lastSql()).toContain("r.surface <> 'monitor'");
  });

  it("leaves monitor runs out of a top user's turn count, not their tokens", async () => {
    nextRows = [];
    await getTopUsers(ORG, 30);
    const lines = lastSql().split('\n');
    expect(lines.find((l) => l.includes('AS runs,'))).toContain("r.surface <> 'monitor'");
    expect(lines.find((l) => l.includes('AS total_tokens'))).not.toContain('monitor');
    // The per-turn average covers the same turns as the count.
    expect(lines.find((l) => l.includes('FILTER (WHERE r.input_tokens'))).toContain("r.surface <> 'monitor'");
  });

  it('keeps monitor runs in the token trend, as their own group', async () => {
    nextRows = [{ bucket: '2026-09-01', surface: 'monitor', tokens: '7' }];
    const [point] = await getTokenSurfaceTrend(ORG, 'day', 1);
    expect(lastSql()).not.toContain('monitor');
    expect(point).toMatchObject({ Monitors: 7, Chat: 0 });
  });
});

describe('getInferenceErrorReport', () => {
  it('runs three queries joined to runs, excluding eval, with fixed windows', async () => {
    await getInferenceErrorReport(ORG, '7d');
    expect(executed).toHaveLength(3);
    const [buckets, recent, failed] = executed.map((q) => dialect.sqlToQuery(q).sql);
    for (const text of [buckets, recent]) {
      expect(text).toContain('JOIN app.runs r ON r.id = e.run_id');
    }
    for (const text of [buckets, recent, failed]) {
      expect(text).toContain("r.surface <> 'eval'");
    }
    // 7d window: 7 UTC calendar days including today, shared by all three queries
    const start7d = "(date_trunc('day', NOW() AT TIME ZONE 'UTC') - INTERVAL '6 days') AT TIME ZONE 'UTC'";
    expect(buckets).toContain(`e.created_at >= ${start7d}`);
    expect(buckets).toContain("to_char(date_trunc('day', e.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')");
    expect(buckets).toContain('COUNT(*) FILTER (WHERE NOT e.final)::int AS retried');
    expect(buckets).toContain('COUNT(*) FILTER (WHERE e.final)::int AS final');
    expect(buckets).toContain('e.source');
    expect(recent).toContain(`e.created_at >= ${start7d}`);
    expect(recent).toContain('ORDER BY e.created_at DESC, e.id DESC');
    expect(recent).toContain('LIMIT 20');
    // one row per visible group; the status only helps classify unmapped types
    expect(buckets).toContain('MAX(e.status_code) AS status_code');
    expect(buckets).toContain('GROUP BY 1, 2, 3, 4, 5\n');
    expect(buckets).toContain('ORDER BY 1 DESC, 8 DESC, 7 DESC');
    expect(failed).toContain('LIMIT 25');
    expect(failed).toContain("r.status = 'failed'");
    expect(failed).toContain(`r.completed_at >= ${start7d}`);
    expect(failed).toContain('(SUM(COUNT(*)) OVER ())::int AS total_runs');
    expect(failed).toContain("e.run_id = r.id AND e.final AND e.source = 'main'");
    // Only the first line of runs.error: Drizzle puts query params on the next line.
    expect(failed).toContain("split_part(replace(r.error, chr(13), chr(10)), chr(10), 1)");
    expect(failed).toContain("WHEN r.error LIKE 'Failed query:%' THEN 'Database query failed'");
    // runs, then most recent (last_at is column 6 after total_runs and captured)
    expect(failed).toContain('ORDER BY 3 DESC, 6 DESC');
  });

  it('maps rows to numbers and strings', async () => {
    nextRows = [
      {
        bucket: '2026-10-08', surface: 'chat', source: 'main', model: 'us.anthropic.claude-opus-5-5',
        error_type: 'overloaded_error', retried: '4', final: '1',
        error: 'Overloaded', runs: '3', captured: '3', last_at: '2026-10-08 14:02', total_runs: '40',
        id: 'e1', created_at: '2026-10-08 14:02:03', status_code: 529, attempt: 6, message: 'Overloaded',
        request_id: 'req_1',
      },
    ];
    const report = await getInferenceErrorReport(ORG, '7d');
    expect(report.buckets[0]).toEqual({
      date: '2026-10-08', surface: 'chat', source: 'main', model: 'us.anthropic.claude-opus-5-5',
      errorType: 'overloaded_error', statusCode: 529, retried: 4, final: 1,
    });
    expect(report.failedRuns[0]).toEqual({ surface: 'chat', error: 'Overloaded', runs: 3, captured: 3, lastAt: '2026-10-08 14:02' });
    expect(report.failedRunsTotal).toBe(40);
    expect(report.recent[0]).toEqual({
      id: 'e1', createdAt: '2026-10-08 14:02:03', surface: 'chat', source: 'main', model: 'us.anthropic.claude-opus-5-5',
      statusCode: 529, errorType: 'overloaded_error', attempt: 6, message: 'Overloaded', requestId: 'req_1', final: true,
    });
  });
});

describe('getReliabilityStats', () => {
  it('uses hourly buckets for 24h and daily for 7d, from main/sub-agent calls and errors, excluding eval', async () => {
    await getReliabilityStats(ORG, '24h');
    expect(executed).toHaveLength(3);
    const [series, attempts, runs] = executed.map((q) => dialect.sqlToQuery(q).sql);
    const start24h = "(date_trunc('hour', NOW() AT TIME ZONE 'UTC') - INTERVAL '23 hours') AT TIME ZONE 'UTC'";
    expect(series).toContain("INTERVAL '1 hour'");
    expect(series).toContain("'YYYY-MM-DD HH24:00'");
    expect(attempts).toContain("c.source IN ('main', 'subagent') AND c.created_at >= " + start24h);
    expect(attempts).toContain('e.created_at >= ' + start24h);
    expect(attempts).toContain('CASE WHEN e.final THEN 1 ELSE 0 END');
    expect(attempts.match(/r\.surface <> 'eval'/g)).toHaveLength(2);
    expect(runs).toContain('r.completed_at >= ' + start24h);
    expect(runs).toContain("r.surface <> 'eval'");
    expect(runs).toContain("COUNT(*) FILTER (WHERE r.status = 'failed')::int AS failed");

    executed.length = 0;
    await getReliabilityStats(ORG, '7d');
    expect(dialect.sqlToQuery(executed[1]).sql).toContain("(date_trunc('day', NOW() AT TIME ZONE 'UTC') - INTERVAL '6 days') AT TIME ZONE 'UTC'");
  });

  // Pins the whole statements: substring checks let UNION-for-UNION ALL, swapped
  // success/failure columns and a wrong series step through.
  it('builds exactly these statements', async () => {
    await getReliabilityStats(ORG, '24h');
    await getReliabilityStats(ORG, '7d');
    const [series24h, attempts24h, runs24h, series7d] = executed.map(flat);
    expect(series24h).toMatchInlineSnapshot(`"SELECT to_char(g, 'YYYY-MM-DD HH24:00') AS bucket FROM generate_series(date_trunc('hour', NOW() AT TIME ZONE 'UTC') - INTERVAL '23 hours', date_trunc('hour', NOW() AT TIME ZONE 'UTC'), INTERVAL '1 hour') AS g ORDER BY g"`);
    expect(attempts24h).toMatchInlineSnapshot(`"WITH attempts AS ( SELECT to_char(date_trunc('hour', c.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS bucket, r.surface, c.model, 1 AS succeeded, 0 AS failed_attempts, 0 AS failed_turns FROM app.claude_calls c JOIN app.runs r ON r.id = c.run_id WHERE c.source IN ('main', 'subagent') AND c.created_at >= (date_trunc('hour', NOW() AT TIME ZONE 'UTC') - INTERVAL '23 hours') AT TIME ZONE 'UTC' AND r.surface <> 'eval' AND c.org_id = $1 UNION ALL SELECT to_char(date_trunc('hour', e.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00'), r.surface, e.model, 0, 1, CASE WHEN e.final THEN 1 ELSE 0 END FROM app.inference_errors e JOIN app.runs r ON r.id = e.run_id WHERE e.created_at >= (date_trunc('hour', NOW() AT TIME ZONE 'UTC') - INTERVAL '23 hours') AT TIME ZONE 'UTC' AND r.surface <> 'eval' AND r.org_id = $2 ) SELECT bucket, surface, model, SUM(succeeded)::int AS succeeded, SUM(failed_attempts)::int AS failed_attempts, SUM(failed_turns)::int AS failed_turns FROM attempts GROUP BY 1, 2, 3"`);
    expect(runs24h).toMatchInlineSnapshot(`"SELECT to_char(date_trunc('hour', r.completed_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS bucket, r.surface, COUNT(*) FILTER (WHERE r.status = 'completed')::int AS completed, COUNT(*) FILTER (WHERE r.status = 'failed')::int AS failed, COUNT(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled FROM app.runs r WHERE r.completed_at >= (date_trunc('hour', NOW() AT TIME ZONE 'UTC') - INTERVAL '23 hours') AT TIME ZONE 'UTC' AND r.surface <> 'eval' AND r.org_id = $1 GROUP BY 1, 2"`);
    expect(series7d).toMatchInlineSnapshot(`"SELECT to_char(g, 'YYYY-MM-DD') AS bucket FROM generate_series(date_trunc('day', NOW() AT TIME ZONE 'UTC') - INTERVAL '6 days', date_trunc('day', NOW() AT TIME ZONE 'UTC'), INTERVAL '1 day') AS g ORDER BY g"`);
  });

  it('maps rows into totals', async () => {
    nextRows = [
      { bucket: '2026-10-08 13:00', surface: 'chat', model: 'm', succeeded: 9, failed_attempts: 3, failed_turns: 1, completed: 4, failed: 1, cancelled: 0 },
    ];
    const s = await getReliabilityStats(ORG, '24h');
    expect(s.totals).toMatchObject({ succeeded: 9, failedAttempts: 3, failedTurns: 1 });
    expect(s.runs).toMatchObject({ completed: 4, failed: 1, successRate: 0.8 });
    expect(s.byTime.map((t) => t.key)).toEqual(['2026-10-08 13:00']);
  });
});

describe('getViewerSummary', () => {
  // The org's whole page_views history used to be read for 30-day counts.
  it('bounds the scan by created_at to the longest window it counts', async () => {
    nextRows = [{}];
    await getViewerSummary(ORG);
    const text = lastSql();
    const windows = [...text.matchAll(/WHEN created_at >= NOW\(\) - INTERVAL '(\d+) days' THEN user_id/g)].map((m) => Number(m[1]));
    expect(windows).toEqual([1, 7, 30]);
    const where = text.slice(text.indexOf('WHERE'));
    expect(where).toMatch(/org_id = \$1/);
    expect(where).toContain(`AND created_at >= NOW() - INTERVAL '${Math.max(...windows)} days'`);
  });

  it('builds exactly this statement', async () => {
    nextRows = [{}];
    await getViewerSummary(ORG);
    expect(flat(executed[0])).toMatchInlineSnapshot(`"SELECT COUNT(DISTINCT CASE WHEN created_at >= NOW() - INTERVAL '1 days' THEN user_id END)::int AS dav, COUNT(DISTINCT CASE WHEN created_at >= NOW() - INTERVAL '7 days' THEN user_id END)::int AS wav, COUNT(DISTINCT CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN user_id END)::int AS mav FROM app.page_views WHERE org_id = $1 AND created_at >= NOW() - INTERVAL '30 days'"`);
  });

  it('maps the row to numbers', async () => {
    nextRows = [{ dav: 2, wav: '5', mav: null }];
    expect(await getViewerSummary(ORG)).toEqual({ dav: 2, wav: 5, mav: 0 });
  });
});

describe('getReliabilityPage', () => {
  it('reads stats and the error report in one read-only snapshot', async () => {
    const page = await getReliabilityPage(ORG, '24h');
    expect(txConfig).toEqual({ isolationLevel: 'repeatable read', accessMode: 'read only' });
    expect(executed).toHaveLength(7);
    expect(txStatements).toBe(7);
    // "as of" is the transaction's NOW(), the same instant the window is built from
    expect(flat(executed[0])).toBe("SELECT to_char(NOW() AT TIME ZONE 'UTC', 'HH24:MI') AS as_of");
    expect(page.asOf).toBe('');
    expect(page.stats.byTime).toEqual([]);
    expect(page.report.buckets).toEqual([]);
  });
});

describe('org scope', () => {
  // Every statement that reads a table filters it by the caller's org; the
  // reliability series and the "as of" clock read no table.
  const queries: Array<[string, () => Promise<unknown>]> = [
    ['getUsageSummary', () => getUsageSummary(ORG)],
    ['getUserTrend', () => getUserTrend(ORG, 'day', 30)],
    ['getConversationTrend', () => getConversationTrend(ORG, 'day', 30)],
    ['getTokenTrend', () => getTokenTrend(ORG, 'day', 30)],
    ['getTokenSurfaceTrend', () => getTokenSurfaceTrend(ORG, 'day', 30)],
    ['getViewerSummary', () => getViewerSummary(ORG)],
    ['getViewerTrend', () => getViewerTrend(ORG, 'day', 30)],
    ['getTimeSavedSummary', () => getTimeSavedSummary(ORG)],
    ['getTimeSavedTrend', () => getTimeSavedTrend(ORG, 'day', 30)],
    ['getCsatSummary', () => getCsatSummary(ORG, 30)],
    ['getMcpUserTrend', () => getMcpUserTrend(ORG, 'day', 30)],
    ['getMcpCallTrend', () => getMcpCallTrend(ORG, 'day', 30)],
    ['getTopUsers', () => getTopUsers(ORG, 30)],
    ['getReliabilityPage', () => getReliabilityPage(ORG, '24h')],
    ['getSpendSummary', () => getSpendSummary(ORG)],
    ['getSpendTrend', () => getSpendTrend(ORG, 'day', 30)],
    ['getUserSpend', () => getUserSpend(ORG, 30)],
  ];

  it.each(queries)('%s filters every table it reads by org', async (_name, run) => {
    nextRows = [{ created_at: '2026-09-01T00:00:00Z' }];
    await run();
    const reads = executed.map((q) => dialect.sqlToQuery(q)).filter((q) => /FROM app\./.test(q.sql));
    expect(reads.length).toBeGreaterThan(0);
    for (const q of reads) {
      const roots = q.sql.match(/FROM app\.\w+(?: \w+)?/g) ?? [];
      for (const root of roots) {
        // inference_errors has no org_id: it is scoped through its joined run.
        const alias = root.startsWith('FROM app.inference_errors') ? 'r' : root.split(' ')[2];
        const column = alias ? `${alias}.org_id` : 'org_id';
        const params = [...q.sql.matchAll(new RegExp(`(?<![\\w.])${column.replace('.', '\\.')} = \\$(\\d+)`, 'g'))].map((m) => q.params[Number(m[1]) - 1]);
        expect(params, `${root} in ${q.sql}`).toContain(ORG);
      }
    }
  });

  it('scopes the inference error report through runs', async () => {
    await getInferenceErrorReport(ORG, '7d');
    const [buckets, recent, failed] = executed.map((q) => dialect.sqlToQuery(q));
    for (const q of [buckets, recent, failed]) {
      expect(q.sql).toMatch(/AND r\.org_id = \$\d+/);
      expect(q.params).toContain(ORG);
    }
  });
});

describe('spend', () => {
  // Opus 5.5: $4 in / $20 out / $5 cache write / $0.20 cache read per MTok.
  // Haiku 5.5: $0.10 / $0.50 / $0.125 / $0.01. Neither is swapped on Bedrock.
  it('prices each model per window and names unpriced models', async () => {
    nextRows = [
      {
        model: 'claude-opus-5-5',
        d1_input_tokens: '1000000', d1_output_tokens: '0', d1_cache_creation_tokens: '0', d1_cache_read_tokens: '0',
        d7_input_tokens: '1000000', d7_output_tokens: '100000', d7_cache_creation_tokens: '0', d7_cache_read_tokens: '0',
        d30_input_tokens: '1000000', d30_output_tokens: '100000', d30_cache_creation_tokens: '200000', d30_cache_read_tokens: '2000000',
      },
      {
        model: 'mystery-model',
        d1_input_tokens: '5', d1_output_tokens: '5', d1_cache_creation_tokens: '0', d1_cache_read_tokens: '0',
        d7_input_tokens: '5', d7_output_tokens: '5', d7_cache_creation_tokens: '0', d7_cache_read_tokens: '0',
        d30_input_tokens: '5', d30_output_tokens: '5', d30_cache_creation_tokens: '0', d30_cache_read_tokens: '0',
      },
    ];
    const s = await getSpendSummary(ORG);
    expect(s.spendToday).toBeCloseTo(4);
    expect(s.spendWeek).toBeCloseTo(6);
    expect(s.spendMonth).toBeCloseTo(7.4);
    expect(s.unpricedModels).toEqual(['mystery-model']);
    expect(lastSql()).toMatch(/app\.claude_calls/);
  });

  it('prices by the env provider when the stored config cannot be resolved', async () => {
    getOrgLlmSection.mockRejectedValueOnce(new Error('Invalid org config'));
    nextRows = [{
      model: 'claude-opus-5-5',
      d1_input_tokens: '1000000', d1_output_tokens: '0', d1_cache_creation_tokens: '0', d1_cache_read_tokens: '0',
      d7_input_tokens: '0', d7_output_tokens: '0', d7_cache_creation_tokens: '0', d7_cache_read_tokens: '0',
      d30_input_tokens: '0', d30_output_tokens: '0', d30_cache_creation_tokens: '0', d30_cache_read_tokens: '0',
    }];
    expect((await getSpendSummary(ORG)).spendToday).toBeCloseTo(4);
  });

  // Review #501: the deployment's LLM_PROVIDER is its own org's; any other org
  // without a config is priced at the direct API's rates. Bedrock serves
  // claude-sonnet-4-6 as Opus 4.8, so the two prices differ.
  it("prices another org with no LLM set up at the direct API's rates, not the deployment's Bedrock", async () => {
    const sonnetRow = () => [{
      model: 'claude-sonnet-4-6',
      d1_input_tokens: '1000000', d1_output_tokens: '0', d1_cache_creation_tokens: '0', d1_cache_read_tokens: '0',
      d7_input_tokens: '0', d7_output_tokens: '0', d7_cache_creation_tokens: '0', d7_cache_read_tokens: '0',
      d30_input_tokens: '0', d30_output_tokens: '0', d30_cache_creation_tokens: '0', d30_cache_read_tokens: '0',
    }];
    nextRows = sonnetRow();
    const direct = (await getSpendSummary(SINGLE_ORG_ID)).spendToday;
    vi.stubEnv('LLM_PROVIDER', 'bedrock');
    nextRows = sonnetRow();
    const deploymentOnBedrock = (await getSpendSummary(SINGLE_ORG_ID)).spendToday;
    nextRows = sonnetRow();
    const otherOrg = (await getSpendSummary('00000000-0000-0000-0000-0000000000b2')).spendToday;
    vi.unstubAllEnvs();
    expect(deploymentOnBedrock).not.toBeCloseTo(direct);
    expect(otherOrg).toBeCloseTo(direct);
  });

  it('folds the trend by token kind and by surface, keeping empty buckets', async () => {
    const tokens = (input: string, cacheWrite = '0') => ({
      input_tokens: input, output_tokens: '0', cache_creation_tokens: cacheWrite, cache_read_tokens: '0',
    });
    nextRows = [
      { bucket: '2026-09-01', surface: null, model: null, ...tokens('0') },
      { bucket: '2026-09-02', surface: 'chat', model: 'claude-opus-5-5', ...tokens('1000000', '1000000') },
      { bucket: '2026-09-02', surface: 'drilldown', model: 'claude-haiku-5-5', ...tokens('10000000') },
      // No run (e.g. route_prompt): counts toward the total, has no surface.
      { bucket: '2026-09-02', surface: null, model: 'claude-haiku-5-5', ...tokens('10000000') },
    ];
    const t = await getSpendTrend(ORG, 'day', 2);
    expect(t.byKind[0]).toEqual({ date: '2026-09-01', input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 });
    expect(t.byKind[1].input).toBeCloseTo(4 + 1 + 1);
    expect(t.byKind[1].cacheWrite).toBeCloseTo(5);
    expect(t.byKind[1].total).toBeCloseTo(11);
    expect(t.bySurface[1]).toMatchObject({ Chat: 9, Dashboards: 1 });
    expect(t.bySurface[0]).toMatchObject({ Chat: 0, Dashboards: 0 });
  });

  it('sums spend per user across models and attaches it to the top users', async () => {
    nextRows = [
      { email: 'a@example.com', model: 'claude-opus-5-5', input_tokens: '1000000', output_tokens: '0', cache_creation_tokens: '0', cache_read_tokens: '0' },
      { email: 'a@example.com', model: 'claude-haiku-5-5', input_tokens: '10000000', output_tokens: '0', cache_creation_tokens: '0', cache_read_tokens: '0' },
    ];
    const spend = await getUserSpend(ORG, 30);
    expect(spend['a@example.com']).toBeCloseTo(5);
    const users = withUserSpend(
      [
        { email: 'a@example.com', runs: 1, mcpRuns: 0, totalTokens: 1, avgTokensPerRun: 1 },
        { email: 'b@example.com', runs: 1, mcpRuns: 0, totalTokens: 1, avgTokensPerRun: 1 },
      ],
      spend,
    );
    expect(users.map((u) => u.spendUsd)).toEqual([spend['a@example.com'], 0]);
  });
});
