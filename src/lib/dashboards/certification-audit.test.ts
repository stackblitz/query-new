import { describe, it, expect, vi } from 'vitest';
import {
  applyProposal,
  certificationContentHash,
  certificationContentHashBeforeConnections,
  certifyBlocker,
  classifyTable,
  complexitySignals,
  dashboardTitleFinding,
  extractTableRefs,
  mergeReview,
  priorStanding,
  proposalProblems,
  runsProposal,
  sameSql,
  titleSettled,
  widgetCertificationHash,
} from './certification-audit';
import type { PriorReview } from './certification-audit';
import type { CertifiableWidget } from './certification-audit';
import type { CertificationPreAuditWidget, CertificationWidgetReview } from './certification-types';
import { resolveCatalogScope } from '@/lib/org-config/catalog';
import { SemanticYamlSchema } from '@/lib/org-config/schema';
import type { SqlDialect } from '@/lib/warehouse/types';

// The deployment's fallback scope: nothing is built in, so the env names the database.
vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
const envScope = resolveCatalogScope(undefined, true);
vi.unstubAllEnvs();

const tables = (sql: string) => extractTableRefs(sql, envScope).map((t) => `${t.resolved}${t.isMart ? '' : ' (non-mart)'}`);

describe('classifyTable', () => {
  it('resolves bare and two-part names against REPORTING.MARTS', () => {
    expect(classifyTable(['FACT_TICKETS'], envScope)).toMatchObject({ resolved: 'REPORTING.MARTS.FACT_TICKETS', isMart: true });
    expect(classifyTable(['PRODUCT', 'FACT_X'], envScope)).toMatchObject({ resolved: 'REPORTING.PRODUCT.FACT_X', isMart: true });
  });

  it('treats every reporting schema in REPORTING as marts, including METRICS', () => {
    expect(classifyTable(['REPORTING', 'METRICS', 'KPI_VALUES'], envScope)).toMatchObject({
      resolved: 'REPORTING.METRICS.KPI_VALUES',
      isMart: true,
    });
    expect(classifyTable(['METRICS', 'DIM_KPIS'], envScope).isMart).toBe(true);
    expect(classifyTable(['REPORTING', 'LIFECYCLE', 'FACT_X'], envScope).isMart).toBe(true);
    expect(classifyTable(['REPORTING', 'INFORMATION_SCHEMA', 'TABLES'], envScope).isMart).toBe(false);
    expect(classifyTable(['REPORTING', 'SANDBOX', 'SCRATCH'], envScope).isMart).toBe(false);
    expect(classifyTable(['REPORTING', 'REVERSE_ETL', 'CRM_CONTACTS'], envScope).isMart).toBe(false);
    expect(classifyTable(['REPORTING', 'DBT_JDOE', 'FACT_X'], envScope).isMart).toBe(false);
    expect(classifyTable(['REPORTING', 'METRICS', 'INT_METRICS__TRIAL_CONVERSION_LONG'], envScope).isMart).toBe(false);
  });

  it('treats other databases, unknown schemas and bare dbt-layer names as non-mart', () => {
    expect(classifyTable(['RAW', 'STRIPE', 'INVOICES'], envScope).isMart).toBe(false);
    expect(classifyTable(['INTERMEDIATE', 'INT_X'], envScope).isMart).toBe(false);
    expect(classifyTable(['INTERMEDIATE', 'METRICS', 'INT_METRICS__TRIAL_CONVERSION_LONG'], envScope).isMart).toBe(false);
    expect(classifyTable(['INT_METRICS__USER_ACTIVITY'], envScope).isMart).toBe(false);
    expect(classifyTable(['STG_STRIPE__INVOICES'], envScope).isMart).toBe(false);
  });
});

describe('extractTableRefs', () => {
  it('finds FROM and JOIN targets, fully qualified or not', () => {
    const sql = `SELECT * FROM reporting.marts.dim_customers c
      JOIN "REPORTING"."FINANCE"."FACT_GL" g ON g.id = c.id
      LEFT JOIN raw.stripe.invoices i ON i.customer = c.id`;
    expect(tables(sql)).toEqual([
      'REPORTING.MARTS.DIM_CUSTOMERS',
      'REPORTING.FINANCE.FACT_GL',
      'RAW.STRIPE.INVOICES (non-mart)',
    ]);
  });

  it('counts a cube read through SEMANTIC_VIEW as a mart', () => {
    const sql = `SELECT SUM("METRIC_ARR") FROM (SELECT * FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY
      DIMENSIONS DIM_DATE METRICS METRIC_ARR WHERE DIM_SOURCE IN ('billing')))`;
    expect(tables(sql)).toEqual(['REPORTING.MARTS.CUBE_ACCOUNTS_DAILY']);
  });

  it('counts the KPI table and its semantic view as marts', () => {
    const sql = `SELECT kpi_date, SUM(rate_numerator) / NULLIF(SUM(rate_denominator), 0) AS rate
      FROM reporting.metrics.kpi_values
      WHERE kpi_name = 'trial_conversion_rate_7_day' AND slice = 'all' AND is_final
      GROUP BY 1`;
    expect(tables(sql)).toEqual(['REPORTING.METRICS.KPI_VALUES']);
    const cube = `SELECT * FROM SEMANTIC_VIEW(REPORTING.METRICS.CUBE_KPI_DAILY
      DIMENSIONS KPI.DIM_KPI_DATE METRICS KPI.METRIC_RATE)`;
    expect(tables(cube)).toEqual(['REPORTING.METRICS.CUBE_KPI_DAILY']);
  });

  it('skips CTE names, subqueries and table functions', () => {
    const sql = `WITH monthly AS (SELECT * FROM fact_tickets), ranked AS (SELECT * FROM monthly)
      SELECT * FROM ranked r, LATERAL FLATTEN(input => r.arr) f
      JOIN TABLE(GENERATOR(ROWCOUNT => 10)) g ON TRUE`;
    expect(tables(sql)).toEqual(['REPORTING.MARTS.FACT_TICKETS']);
  });

  it('ignores FROM inside EXTRACT / TRIM and IS DISTINCT FROM', () => {
    const sql = `SELECT EXTRACT(YEAR FROM created_at), TRIM(BOTH ' ' FROM name)
      FROM dim_users WHERE a IS DISTINCT FROM b`;
    expect(tables(sql)).toEqual(['REPORTING.MARTS.DIM_USERS']);
  });

  it('ignores table names inside comments and string literals', () => {
    const sql = `-- FROM raw.stripe.invoices\nSELECT 'FROM raw.x.y' AS s FROM dim_users`;
    expect(tables(sql)).toEqual(['REPORTING.MARTS.DIM_USERS']);
  });
});

describe('complexitySignals', () => {
  it('counts joins, CTEs, subqueries, window functions and CASEs', () => {
    const sql = `WITH a AS (SELECT * FROM x), b AS (SELECT * FROM (SELECT * FROM y))
      SELECT CASE WHEN 1 THEN 2 END, ROW_NUMBER() OVER (PARTITION BY k ORDER BY d)
      FROM a JOIN b ON a.k = b.k LEFT JOIN z ON z.k = a.k`;
    expect(complexitySignals(sql)).toMatchObject({ joins: 2, ctes: 2, subqueries: 1, windowFunctions: 1, caseExpressions: 1 });
  });
});

const fact = (overrides: Partial<CertificationPreAuditWidget> = {}): CertificationPreAuditWidget => ({
  widget_id: 'w1',
  title: 'Monthly MRR',
  type: 'chart',
  source: 'snowflake',
  execution: { status: 'ok', row_count: 12 },
  lint: [],
  tables: [],
  non_mart_tables: [],
  complexity: null,
  ...overrides,
});

const verdict = (widget_id: string, v: CertificationWidgetReview['verdict']): CertificationWidgetReview => ({
  widget_id,
  title: 'from reviewer',
  verdict: v,
  findings: [],
  questions: [],
});

const submitted = (widgets: CertificationWidgetReview[]) => ({
  widgets,
  fix_plan: { steps: [], combined_prompt: '' },
  summary: 's',
});

const TITLED = { title: 'Self-serve revenue — weekly' };

describe('mergeReview', () => {
  it('passes when every widget passes and nothing blocks', () => {
    const merged = mergeReview([fact()], submitted([verdict('w1', 'pass')]), TITLED);
    expect(merged.passed).toBe(true);
    expect(merged.widgets[0].title).toBe('Monthly MRR');
  });

  it('fails a widget the reviewer passed when it reads outside the answer surface', () => {
    const merged = mergeReview(
      [fact({ non_mart_tables: ['RAW.STRIPE.INVOICES'] })],
      submitted([verdict('w1', 'pass')]),
      TITLED,
    );
    expect(merged.passed).toBe(false);
    expect(merged.widgets[0].verdict).toBe('fail');
    expect(merged.widgets[0].findings[0]).toMatchObject({ criterion: 'marts' });
    expect(merged.widgets[0].server_notes).toHaveLength(1);
  });

  it('fails errored, empty and static widgets', () => {
    const merged = mergeReview(
      [
        fact({ widget_id: 'a', execution: { status: 'error', error: 'boom' } }),
        fact({ widget_id: 'b', execution: { status: 'empty', row_count: 0 } }),
        fact({ widget_id: 'c', source: 'inline', execution: { status: 'skipped' } }),
      ],
      submitted([verdict('a', 'pass'), verdict('b', 'pass'), verdict('c', 'pass')]),
      TITLED,
    );
    expect(merged.widgets.map((w) => w.verdict)).toEqual(['fail', 'fail', 'fail']);
    expect(merged.widgets[0].findings[0].message).toContain('boom');
  });

  it('keeps a question as a question rather than upgrading it to fail', () => {
    const merged = mergeReview(
      [fact({ non_mart_tables: ['RAW.X.Y'] })],
      submitted([verdict('w1', 'question')]),
      TITLED,
    );
    expect(merged.widgets[0].verdict).toBe('question');
    expect(merged.passed).toBe(false);
  });

  it('turns a widget the reviewer skipped into a question and ignores unknown ids', () => {
    const merged = mergeReview([fact()], submitted([verdict('not-on-dashboard', 'pass')]), TITLED);
    expect(merged.widgets).toHaveLength(1);
    expect(merged.widgets[0].verdict).toBe('question');
    expect(merged.passed).toBe(false);
  });

  it('makes a proposal on a failing widget non-optional', () => {
    const w = verdict('w1', 'fail');
    w.proposal = { sql: 'SELECT 1', justification: 'j', changes_numbers: false, fix_prompt: 'p', optional: true };
    expect(mergeReview([fact()], submitted([w]), TITLED).widgets[0].proposal?.optional).toBe(false);
  });

  it('fails a dashboard with a placeholder title even when every widget passes', () => {
    const merged = mergeReview([fact()], submitted([verdict('w1', 'pass')]), { title: 'Untitled Dashboard' });
    expect(merged.passed).toBe(false);
    expect(merged.dashboard_findings).toEqual([expect.objectContaining({ criterion: 'title' })]);
  });

  it('fails on a title finding the reviewer raised, without duplicating the placeholder one', () => {
    const reviewerFinding = { criterion: 'title' as const, message: 'Title says revenue; widgets show usage.' };
    const bad = mergeReview([fact()], { ...submitted([verdict('w1', 'pass')]), dashboard_findings: [reviewerFinding] }, { title: 'Untitled' });
    expect(bad.dashboard_findings).toEqual([reviewerFinding]);
    const vague = mergeReview([fact()], { ...submitted([verdict('w1', 'pass')]), dashboard_findings: [reviewerFinding] }, TITLED);
    expect(vague.passed).toBe(false);
  });

  it('fails a Snowflake widget whose SQL ignores the time range', () => {
    const merged = mergeReview(
      [fact({ time_range: { title_timeframe: null, unbound_statements: ['query', 'aggregate'] } })],
      submitted([verdict('w1', 'pass')]),
      TITLED,
    );
    expect(merged.widgets[0].verdict).toBe('fail');
    expect(merged.widgets[0].findings[0]).toMatchObject({ criterion: 'time_range' });
    expect(merged.widgets[0].findings[0].message).toContain('query, aggregate');
  });

  it('passes an exempt widget and ignores tool-backed ones', () => {
    const exempt = mergeReview(
      [fact({ time_range: { title_timeframe: 'Current', unbound_statements: [] } })],
      submitted([verdict('w1', 'pass')]),
      TITLED,
    );
    expect(exempt.passed).toBe(true);
    const tool = mergeReview(
      [fact({ source: 'tool', time_range: { title_timeframe: null, unbound_statements: ['query'] } })],
      submitted([verdict('w1', 'pass')]),
      TITLED,
    );
    expect(tool.passed).toBe(true);
  });

  it('never passes an empty dashboard', () => {
    expect(mergeReview([], submitted([]), TITLED).passed).toBe(false);
  });
});

describe('certificationContentHash', () => {
  // Loosely typed so tests can add chart fields (granularity, aggregate) to it.
  const config: Record<string, unknown> = {
    type: 'line',
    xAxis: 'month',
    yAxis: 'mrr',
    data: [{ month: 'Jan', mrr: 1 }],
  };
  const widget = {
    id: 'w1',
    type: 'chart',
    title: 'Monthly MRR',
    config,
    query: 'SELECT 1',
    queryParams: null,
    dataSource: null,
    connectionId: null,
  };
  const hash = (w: CertifiableWidget, title = 'Revenue') => certificationContentHash([w], [], title);

  it('ignores refreshed data and layout-only config', () => {
    expect(hash({ ...widget, config: { ...widget.config, data: [{ month: 'Feb', mrr: 2 }] } })).toBe(hash(widget));
  });

  it('changes when the query, title, chart shape or filters change', () => {
    expect(hash({ ...widget, query: 'SELECT 2' })).not.toBe(hash(widget));
    expect(hash({ ...widget, title: 'MRR' })).not.toBe(hash(widget));
    expect(hash({ ...widget, config: { ...widget.config, type: 'bar' } })).not.toBe(hash(widget));
    expect(certificationContentHash([widget], [{ id: 'r' } as never], 'Revenue')).not.toBe(hash(widget));
  });

  it('changes when a granularity or aggregate query changes', () => {
    const grained = (q: string) => ({
      ...widget,
      config: { ...widget.config, granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: q }] } },
    });
    expect(hash(grained('SELECT 1'))).not.toBe(hash(grained('SELECT 2')));
    expect(hash({ ...widget, config: { ...widget.config, aggregate: { label: 'T', query: 'SELECT 3' } } })).not.toBe(hash(widget));
  });

  it('changes when the dashboard is renamed', () => {
    expect(hash(widget, 'Revenue by plan')).not.toBe(hash(widget));
  });

  it('changes when a widget is added or removed', () => {
    expect(certificationContentHash([widget, { ...widget, id: 'w2' }], [], 'Revenue')).not.toBe(hash(widget));
  });

  // A restore that leaves a widget unbound must not keep its certification.
  it('changes when the connection its SQL runs on is unbound', () => {
    const on = (connectionId: string | null) => hash({ ...widget, connectionId });
    expect(on('unbound:snowflake:finance')).not.toBe(on('finance'));
    expect(on('unbound:snowflake:finance')).not.toBe(on('unbound:snowflake:sales'));
    const grainedOnly = { ...widget, query: null, config: { ...widget.config, granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: 'SELECT 1' }] } } };
    expect(hash({ ...grainedOnly, connectionId: 'unbound:snowflake:finance' })).not.toBe(hash({ ...grainedOnly, connectionId: 'finance' }));
    const sql = (connectionId: string | undefined, column: string | null) =>
      hash({ ...widget, query: null, connectionId: column, dataSource: { kind: 'sql', ...(connectionId !== undefined && { connectionId }), query: 'SELECT 1' } });
    expect(sql(undefined, 'unbound:snowflake:finance')).not.toBe(sql('finance', 'finance'));
  });

  // Certified SQL moved to another database is no longer what was certified.
  it('changes when the bound connection its SQL runs on moves', () => {
    const on = (connectionId: string | null) => hash({ ...widget, connectionId });
    expect(on('finance')).not.toBe(on('sales'));
    expect(on('finance')).not.toBe(on('warehouse'));
    expect(on('finance')).not.toBe(on(null));
    const grainedOnly = { ...widget, query: null, config: { ...widget.config, granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: 'SELECT 1' }] } } };
    expect(hash({ ...grainedOnly, connectionId: 'finance' })).not.toBe(hash({ ...grainedOnly, connectionId: 'sales' }));
    const own = (connectionId: string) => hash({ ...widget, query: null, connectionId: 'finance', dataSource: { kind: 'sql', connectionId, query: 'SELECT 1' } });
    expect(own('finance')).not.toBe(own('sales'));
    expect(widgetCertificationHash({ ...widget, connectionId: 'finance' }, [])).not.toBe(widgetCertificationHash({ ...widget, connectionId: 'sales' }, []));
  });

  // Hashes stored before the connection was covered must still match where they can: 0098 set every SQL widget
  // to 'warehouse', and the env fallback's first database keeps that id.
  it("leaves out 'warehouse', no connection, a connection on a widget without SQL and the column under a 'sql' source's own", () => {
    expect(hash({ ...widget, connectionId: 'warehouse' })).toBe(hash(widget));
    const inline = { ...widget, query: null };
    expect(hash({ ...inline, connectionId: 'finance' })).toBe(hash(inline));
    const sql = { ...widget, query: null, dataSource: { kind: 'sql' as const, connectionId: 'finance', query: 'SELECT 1' } };
    expect(hash({ ...sql, connectionId: 'sales' })).toBe(hash(sql));
  });

  // Digests computed before the hash covered the connection: a certification of any of these stays valid across the deploy.
  it('hashes a widget with no, the default or an unbound connection byte for byte as before', () => {
    const grainedOnly = { ...widget, query: null, config: { ...widget.config, granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: 'SELECT 1' }] } } };
    const before: [CertifiableWidget, string, string][] = [
      [widget, 'c68a6163bf4a3c57b16fd9be40b3189445e34c6a897dfac1511fae153cfabff9', 'cc9991dee86828a95548a9ea4f082e6ea89853f2af405dae45558bc547127049'],
      [{ ...widget, connectionId: 'warehouse' }, 'c68a6163bf4a3c57b16fd9be40b3189445e34c6a897dfac1511fae153cfabff9', 'cc9991dee86828a95548a9ea4f082e6ea89853f2af405dae45558bc547127049'],
      [{ ...grainedOnly, connectionId: 'warehouse' }, '4e5e19932b827abfbdd4096ad7d6098dad2b80721cc907e6214d9d730a719565', 'edffd91e8487e2229857413fb2991c5bbf04e423aadbb4eec737f6b4f142bbf9'],
      [
        { ...widget, query: null, connectionId: 'finance', dataSource: { kind: 'sql', connectionId: 'finance', query: 'SELECT 1' } },
        'e62244733430f8bf2130e859b7a6a1e11080a9bb938ae10cc995c17effeba5a6',
        '769bf2781521d4f3d53a443b655c4ebe63748c3b03788cb4b3958f9c01ccdac4',
      ],
      [{ ...widget, query: null, connectionId: 'finance' }, 'a003203a7c57fe9775574b7628376fe1f770a9c1546da9a9aaeaba2444e2e886', '43593b995bdc0b75675dfb41a98d5cb75a44069b01539e7f8ab3298220ecb548'],
      [{ ...widget, connectionId: 'unbound:snowflake:finance' }, 'cc47e8f95ffb827a016f9a8597149db715609fa4a74c614a418f437367a6e51b', '79c2767bf13b7d07e1359d58539151a33b8c1f79a3888bd5124f96e892c637d3'],
    ];
    for (const [w, content, perWidget] of before) {
      expect(hash(w), JSON.stringify(w.connectionId)).toBe(content);
      expect(widgetCertificationHash(w, []), JSON.stringify(w.connectionId)).toBe(perWidget);
    }
  });

  it('hashes as before connections were covered for certificationContentHashBeforeConnections', () => {
    const before = (w: CertifiableWidget) => certificationContentHashBeforeConnections([w], [], 'Revenue');
    expect(before({ ...widget, connectionId: 'finance' })).toBe(hash(widget));
    expect(before({ ...widget, connectionId: 'sales' })).toBe(before({ ...widget, connectionId: 'finance' }));
    expect(before({ ...widget, connectionId: 'unbound:snowflake:finance' })).toBe('cc47e8f95ffb827a016f9a8597149db715609fa4a74c614a418f437367a6e51b');
    expect(before({ ...widget, connectionId: 'warehouse' })).toBe(hash({ ...widget, connectionId: 'warehouse' }));
  });
});

describe('dashboardTitleFinding', () => {
  it('rejects blank and create-flow placeholder titles', () => {
    for (const t of [null, '', '   ', 'Untitled Dashboard', 'untitled', 'New Dashboard', 'Dashboard', 'My dashboard', 'Test', 'Untitled Dashboard (2)', 'ab']) {
      expect(dashboardTitleFinding(t), JSON.stringify(t)).toMatchObject({ criterion: 'title' });
    }
  });

  it('accepts a descriptive title', () => {
    for (const t of ['Self-serve revenue — weekly', 'ARR', 'Dashboard of churn by plan', 'New customers by channel']) {
      expect(dashboardTitleFinding(t), t).toBeNull();
    }
  });
});

describe('proposals', () => {
  const BOUND = `SELECT DATE_TRUNC('day', d) AS day, SUM(x) AS v FROM REPORTING.MARTS.FACT_X
WHERE d BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end) GROUP BY 1`;
  const UNBOUND = `SELECT DATE_TRUNC('week', d) AS week, SUM(x) AS v FROM REPORTING.MARTS.FACT_X GROUP BY 1`;
  const chart = {
    type: 'chart',
    title: 'Revenue by day',
    queryParams: null,
    config: {
      type: 'line',
      xAxis: 'day',
      yAxis: 'v',
      data: [],
      granularity: {
        active: 'day',
        options: [
          { key: 'day', label: 'Daily', data: [], query: BOUND },
          { key: 'week', label: 'Weekly', data: [], query: UNBOUND },
        ],
      },
      aggregate: { label: 'Total', query: 'SELECT 1 AS total FROM REPORTING.MARTS.FACT_X WHERE d BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end)' },
    },
  };

  it('applies the query, named grains and the aggregate, leaving other grains alone', () => {
    const applied = applyProposal(chart, { sql: BOUND, granularity: { week: BOUND }, aggregate: 'SELECT 2' });
    const config = applied.config as { granularity: { options: { key: string; query: string }[] }; aggregate: { query: string; label: string } };
    expect(applied.problems).toEqual([]);
    expect(applied.query).toBe(BOUND);
    expect(config.granularity.options.map((o) => o.query)).toEqual([BOUND, BOUND]);
    expect(config.aggregate).toEqual({ label: 'Total', query: 'SELECT 2' });
    // The stored widget config is not mutated.
    expect(chart.config.granularity.options[1].query).toBe(UNBOUND);
  });

  it('reports grains and aggregates the widget does not have', () => {
    const kpi = { type: 'kpi', config: {} };
    expect(applyProposal(kpi, { sql: BOUND, aggregate: 'SELECT 1' }).problems).toEqual(['only charts have an aggregate query']);
    expect(applyProposal(chart, { sql: BOUND, granularity: { month: BOUND } }).problems).toEqual([
      'the chart has no granularity option "month"',
    ]);
  });

  it('flags a proposal that fixes the query but leaves a grain ignoring the time range', () => {
    const problems = proposalProblems(chart, { sql: BOUND }, [], envScope);
    expect(problems.some((p) => p.startsWith('unbound-time-range') && p.includes('granularity:week'))).toBe(true);
    expect(proposalProblems(chart, { sql: BOUND, granularity: { week: BOUND } }, [], envScope)).toEqual([]);
  });

  it('flags a proposal that reads outside the answer surface', () => {
    const sql = BOUND.replace('REPORTING.MARTS.FACT_X', 'INTERMEDIATE.METRICS.INT_X');
    expect(proposalProblems(chart, { sql, granularity: { week: BOUND } }, [], envScope)).toEqual([
      'reads INTERMEDIATE.METRICS.INT_X, outside the answer surface',
    ]);
  });

  it("checks a proposal against the semantic layer's rules only when it has one", () => {
    const semantic = SemanticYamlSchema.parse({ cubes: [{ name: 'CUBE_X', requiredFilters: [{ column: 'SOURCE', values: ['a'] }] }] });
    const sql = BOUND.replace('REPORTING.MARTS.FACT_X', 'REPORTING.MARTS.CUBE_X');
    const proposal = { sql, granularity: { week: BOUND } };
    expect(proposalProblems(chart, proposal, [], envScope, semantic)).toEqual([
      "missing-required-filter: CUBE_X query is missing the required SOURCE IN ('a') filter.",
    ]);
    expect(proposalProblems(chart, proposal, [], envScope)).toEqual([]);
  });

  it('flags literal range dates left in place of the placeholders', () => {
    const sql = BOUND.replace("TO_DATE(:range_start) AND TO_DATE(:range_end)", "'2026-09-01' AND '2026-09-30'");
    const problems = proposalProblems({ ...chart, config: { type: 'line', xAxis: 'day', yAxis: 'v', data: [] } }, { sql }, [], envScope);
    expect(problems.some((p) => p.startsWith('unbound-time-range'))).toBe(true);
  });
});

describe('sticky verdicts in mergeReview', () => {
  const carried = fact({ prior: { status: 'carried', review_id: 'r0', reviewed_at: '2026-10-01T00:00:00.000Z', verdict: 'pass' } });
  const applied = fact({ prior: { status: 'applied_proposal', review_id: 'r0', reviewed_at: '2026-10-01T00:00:00.000Z' } });
  const failWith = (criterion: 'simplicity' | 'scope', reopen?: string): CertificationWidgetReview => ({
    ...verdict('w1', 'fail'),
    findings: [{ criterion, message: 'a simpler query exists' }],
    ...(reopen ? { reopen_reason: reopen } : {}),
  });

  it('passes a carried widget the reviewer left out', () => {
    const merged = mergeReview([carried], submitted([]), TITLED);
    expect(merged.passed).toBe(true);
    expect(merged.widgets[0].server_notes?.[0]).toMatch(/Unchanged since an earlier review passed it/);
  });

  it('overrides a judgement failure on a settled widget without a reopen reason', () => {
    for (const f of [carried, applied]) {
      const merged = mergeReview([f], submitted([failWith('simplicity')]), TITLED);
      expect(merged.widgets[0].verdict).toBe('pass');
      expect(merged.widgets[0].findings).toEqual([]);
      expect(merged.widgets[0].server_notes?.join(' ')).toMatch(/a simpler query exists.*doesn't block/);
    }
  });

  it("keeps the reviewer's failure when it gives a reopen reason", () => {
    const merged = mergeReview([applied], submitted([failWith('scope', 'mixes ARR and seat counts on one axis')]), TITLED);
    expect(merged.widgets[0].verdict).toBe('fail');
    expect(merged.passed).toBe(false);
  });

  it('still applies the deterministic rules to a settled widget', () => {
    const broken = { ...carried, execution: { status: 'error' as const, error: 'boom' } };
    const merged = mergeReview([broken], submitted([]), TITLED);
    expect(merged.widgets[0].verdict).toBe('fail');
  });

  it('keeps a proposal on an overridden widget as an optional suggestion', () => {
    const withProposal = {
      ...failWith('simplicity'),
      proposal: { sql: 'SELECT 1', justification: 'j', changes_numbers: false, fix_prompt: 'Certification fix: x', optional: false },
    };
    const merged = mergeReview([carried], submitted([withProposal]), TITLED);
    expect(merged.widgets[0].proposal?.optional).toBe(true);
    expect(merged.passed).toBe(true);
  });

  it('treats an applied proposal the reviewer skipped as unanswered', () => {
    expect(mergeReview([applied], submitted([]), TITLED).widgets[0].verdict).toBe('question');
  });
});

describe('widgetCertificationHash', () => {
  const region = { id: 'f1', label: 'Region', type: 'select' as const, param_name: 'region', default_value: 'EU', required: false };
  const other = { ...region, id: 'f2', label: 'Plan', param_name: 'plan' };
  const w = {
    id: 'w1', type: 'kpi', title: 'ARR', config: {}, queryParams: null, dataSource: null, connectionId: null,
    query: 'SELECT SUM(arr) AS v FROM CUBE_X WHERE region = :region',
  };

  it('changes with a filter the widget reads, not with others', () => {
    const base = widgetCertificationHash(w, [region, other]);
    expect(widgetCertificationHash(w, [region, { ...other, default_value: 'pro' }])).toBe(base);
    expect(widgetCertificationHash(w, [{ ...region, possible_values: ['EU', 'US'] }, other])).not.toBe(base);
  });

  it('changes with the widget itself', () => {
    expect(widgetCertificationHash({ ...w, title: 'ARR (EU)' }, [region])).not.toBe(widgetCertificationHash(w, [region]));
  });

  // A stored 'sql' source (W.8) is SQL, as refresh reads it.
  it("changes with a filter a 'sql' source reads", () => {
    const sql = { ...w, query: null, dataSource: { kind: 'sql' as const, connectionId: 'finance', query: w.query } };
    const base = widgetCertificationHash(sql, [region, other]);
    expect(widgetCertificationHash(sql, [region, { ...other, default_value: 'pro' }])).toBe(base);
    expect(widgetCertificationHash(sql, [{ ...region, possible_values: ['EU', 'US'] }, other])).not.toBe(base);
  });
});

describe('runsProposal', () => {
  it('matches across whitespace and a trailing semicolon', () => {
    expect(sameSql('SELECT 1\n  FROM t;', 'SELECT 1 FROM t')).toBe(true);
    expect(runsProposal({ type: 'kpi', query: 'SELECT  1', config: {} }, { sql: 'SELECT 1;' })).toBe(true);
    expect(runsProposal({ type: 'kpi', query: 'SELECT 2', config: {} }, { sql: 'SELECT 1' })).toBe(false);
  });

  it('requires the named grain and aggregate statements too', () => {
    const config = { granularity: { options: [{ key: 'week', label: 'W', data: [], query: 'SELECT w' }] }, aggregate: { label: 'T', query: 'SELECT a' } };
    const widget = { type: 'chart', query: 'SELECT 1', config };
    expect(runsProposal(widget, { sql: 'SELECT 1', granularity: { week: 'SELECT w' }, aggregate: 'SELECT a' })).toBe(true);
    expect(runsProposal(widget, { sql: 'SELECT 1', granularity: { week: 'SELECT other' } })).toBe(false);
    expect(runsProposal(widget, { sql: 'SELECT 1', aggregate: 'SELECT b' })).toBe(false);
  });
});

describe('priorStanding', () => {
  const review = (id: string, day: number, widgets: CertificationWidgetReview[], hashes: Record<string, string>, extra: Partial<PriorReview> = {}): PriorReview => ({
    id,
    createdAt: new Date(Date.UTC(2026, 9, day)),
    preAudit: Object.entries(hashes).map(([widget_id, widget_hash]) => fact({ widget_id, widget_hash })),
    widgets,
    dashboardTitle: 'Revenue',
    dashboardFindings: [],
    ...extra,
  });
  const widget = { id: 'w1', hash: 'h2', type: 'kpi', query: 'SELECT new', config: {} };

  it('is new when no review saw the widget', () => {
    expect(priorStanding(widget, [])).toEqual({ status: 'new' });
  });

  it('carries a pass from any earlier review that saw the same hash', () => {
    const reviews = [
      review('r2', 2, [verdict('w1', 'fail')], { w1: 'h3' }),
      review('r1', 1, [verdict('w1', 'pass')], { w1: 'h2' }),
    ];
    expect(priorStanding(widget, reviews)).toMatchObject({ status: 'carried', review_id: 'r1' });
  });

  it('does not carry an older pass past a newer failure of the same content', () => {
    const reviews = [
      review('r2', 2, [{ ...verdict('w1', 'fail'), reopen_reason: 'new evidence' }], { w1: 'h2' }),
      review('r1', 1, [verdict('w1', 'pass')], { w1: 'h2' }),
    ];
    expect(priorStanding(widget, reviews).status).not.toBe('carried');
  });

  it('does not carry a failure', () => {
    const reviews = [review('r1', 1, [verdict('w1', 'fail')], { w1: 'h2' })];
    expect(priorStanding(widget, reviews)).toMatchObject({ status: 'changed', review_id: 'r1', verdict: 'fail' });
  });

  it("recognises the latest review's proposal, applied", () => {
    const proposed = { ...verdict('w1', 'fail'), proposal: { sql: 'SELECT new', justification: '', changes_numbers: false, fix_prompt: '', optional: false } };
    expect(priorStanding(widget, [review('r1', 1, [proposed], { w1: 'h1' })])).toMatchObject({ status: 'applied_proposal' });
    // Only the latest review's proposal counts.
    const later = review('r2', 2, [], {});
    expect(priorStanding(widget, [later, review('r1', 1, [proposed], { w1: 'h1' })]).status).toBe('changed');
  });
});

describe('titleSettled', () => {
  const r = (title: string, findings: PriorReview['dashboardFindings'] = []): PriorReview => ({
    id: 'r', createdAt: new Date(), preAudit: [], widgets: [], dashboardTitle: title, dashboardFindings: findings,
  });
  it('settles a title an earlier review saw without objecting', () => {
    expect(titleSettled('Revenue', [r('Revenue')])).toBe(true);
    expect(titleSettled('Revenue', [r('Revenue', [{ criterion: 'title', message: 'vague' }])])).toBe(false);
    expect(titleSettled('Revenue v2', [r('Revenue')])).toBe(false);
  });
});

describe('certifyBlocker', () => {
  const ok = { status: 'passed', isCurrent: true, isLatest: true, alreadyCertified: false, renewalNeedsNewReview: false };

  it('allows the newest passing review of the current content', () => {
    expect(certifyBlocker(ok)).toBeNull();
  });

  it('blocks an older review even when it passed the same content', () => {
    expect(certifyBlocker({ ...ok, isLatest: false })).toMatch(/newer review/);
  });

  it('blocks a stale, non-passing, or already-certified review', () => {
    expect(certifyBlocker({ ...ok, isCurrent: false })).toMatch(/changed/);
    expect(certifyBlocker({ ...ok, status: 'changes_requested' })).toMatch(/passing/);
    expect(certifyBlocker({ ...ok, alreadyCertified: true })).toMatch(/already certified/);
  });

  it('asks for a new review when a due certification would be renewed with one run before it came due', () => {
    expect(certifyBlocker({ ...ok, renewalNeedsNewReview: true })).toBe('Re-certification is due: run the review again to renew it.');
  });
});

describe('extractTableRefs — per dialect', () => {
  const tablesIn = (sql: string, dialect: SqlDialect) => extractTableRefs(sql, envScope, dialect).map((t) => t.resolved);

  it('splits a BigQuery backtick path into its parts', () => {
    expect(tablesIn('SELECT * FROM `reporting.marts.fact_orders` o JOIN `raw`.`stripe`.`invoices` i ON TRUE', 'bigquery')).toEqual([
      'reporting.marts.fact_orders',
      'raw.stripe.invoices',
    ]);
  });

  it('reads an unquoted BigQuery path with dashes as one name per part', () => {
    expect(tablesIn('SELECT * FROM wrong-project.marts.orders JOIN reporting.marts.fact-x ON TRUE', 'bigquery')).toEqual([
      'wrong-project.marts.orders',
      'reporting.marts.fact-x',
    ]);
    expect(tablesIn('SELECT a-b FROM t', 'bigquery')).toEqual(['REPORTING.MARTS.t']);
  });

  it("reads SEMANTIC_VIEW( and FLATTEN as Snowflake's only", () => {
    expect(tablesIn('SELECT * FROM SEMANTIC_VIEW(cube_x DIMENSIONS d)', 'snowflake')).toEqual(['REPORTING.MARTS.CUBE_X']);
    expect(tablesIn('SELECT * FROM SEMANTIC_VIEW(cube_x DIMENSIONS d)', 'postgres')).toEqual([]);
    expect(tablesIn('SELECT * FROM t, LATERAL FLATTEN(input => t.a) f JOIN flatten ON TRUE', 'snowflake')).toEqual(['REPORTING.MARTS.T']);
    expect(tablesIn('SELECT * FROM t JOIN flatten ON TRUE', 'postgres')).toEqual(['REPORTING.MARTS.t', 'REPORTING.MARTS.flatten']);
  });

  it('skips ClickHouse ARRAY JOIN, which unnests a column', () => {
    expect(tablesIn('SELECT tag FROM events ARRAY JOIN tags AS tag LEFT ARRAY JOIN more AS m', 'clickhouse')).toEqual(['REPORTING.MARTS.events']);
  });

  it("finds no table in the dialect's literals and comments", () => {
    expect(tablesIn('SELECT $x$ FROM raw.secret $x$ AS s FROM t', 'postgres')).toEqual(['REPORTING.MARTS.t']);
    expect(tablesIn('SELECT 1 # FROM raw.secret\nFROM t', 'mysql')).toEqual(['REPORTING.MARTS.t']);
  });

  // The pre-audit lists a table as its engine names it.
  it('folds unquoted names as the engine does: lower-case on Postgres, Redshift and Databricks, upper-case on Snowflake', () => {
    const sql = 'SELECT * FROM Raw.Stripe.Invoices';
    expect(tablesIn(sql, 'postgres')).toEqual(['raw.stripe.invoices']);
    expect(tablesIn(sql, 'redshift')).toEqual(['raw.stripe.invoices']);
    expect(tablesIn(sql, 'databricks')).toEqual(['raw.stripe.invoices']);
    expect(tablesIn(sql, 'snowflake')).toEqual(['RAW.STRIPE.INVOICES']);
    expect(tablesIn(sql, 'clickhouse')).toEqual(['Raw.Stripe.Invoices']);
    expect(tablesIn(sql, 'mysql')).toEqual(['Raw.Stripe.Invoices']);
  });

  it('keeps a quoted name as written, except on Snowflake', () => {
    expect(tablesIn('SELECT * FROM raw.stripe."Invoices"', 'postgres')).toEqual(['raw.stripe.Invoices']);
    expect(tablesIn('SELECT * FROM raw.stripe."Invoices"', 'snowflake')).toEqual(['RAW.STRIPE.INVOICES']);
    expect(tablesIn('SELECT * FROM signups', 'postgres')).toEqual(['REPORTING.MARTS.signups']);
    // Postgres folds signups and "signups" to one table.
    expect(tablesIn('SELECT * FROM qn_x.SIGNUPS JOIN qn_x."signups" ON TRUE', 'postgres')).toEqual(['REPORTING.qn_x.signups']);
  });

  it('changes no verdict: CTEs and table keywords still match in any case, and the marts check is case-insensitive', () => {
    for (const dialect of ['postgres', 'clickhouse', 'bigquery', 'snowflake'] as const) {
      expect(tablesIn('WITH Recent AS (SELECT 1) SELECT * FROM recent', dialect)).toEqual([]);
      expect(
        extractTableRefs('SELECT * FROM reporting.marts.fact_x JOIN RAW.stripe.invoices ON TRUE', envScope, dialect).map((t) => t.isMart),
      ).toEqual([true, false]);
    }
  });
});
