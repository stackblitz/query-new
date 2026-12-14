import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import { lintKpiQueryResult, lintWidget, semanticChecks, type WidgetLintInput } from './widget-lint';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import type { SemanticYaml } from '@/lib/org-config/schema';
import type { DashboardFilterDefinition } from '@/types';
import type { SqlDialect } from '@/lib/warehouse/types';
import { expectLinearTime } from '@/test-utils/timing';

// The build's pack connectors are a neutral pack's (example-db), whatever pack it compiles in.
vi.mock('@org-pack/connectors', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('@org-pack/connector-prompts', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('#org-pack/connector-config', () => import('@/lib/org-config/__fixtures__/example-pack'));

const root = new URL('../../../', import.meta.url);
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, root)), 'utf8');
const EXAMPLE = 'src/lib/org-config/__fixtures__/packs/example/';
// A full pack's semantic layer (the neutral Example Co fixture): the semantic rules below are its.
const PACK = parseOrgConfigFiles({
  orgYaml: read(`${EXAMPLE}org.yaml`),
  semanticYaml: read(`${EXAMPLE}semantic.yaml`),
  knowledgeMd: read(`${EXAMPLE}knowledge.md`),
}).semantic;

const sf = (query: string, type = 'kpi', config: Record<string, unknown> = {}): WidgetLintInput => ({
  type,
  config,
  dataSource: { kind: 'snowflake', query },
});
const rules = (w: WidgetLintInput, filters?: DashboardFilterDefinition[], semantic: SemanticYaml | undefined = PACK) =>
  lintWidget(w, filters, semantic).map((f) => f.rule);

const GOOD_CURRENT_ARR = `
SELECT SUM("METRIC_ARR") + SUM("METRIC_ADDON_ARR") AS total_arr
FROM (SELECT * FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY
  DIMENSIONS DIM_DATE METRICS METRIC_ARR, METRIC_ADDON_ARR
  WHERE DIM_DATE >= DATEADD('month', -1, DATE_TRUNC('month', CURRENT_DATE()))
    AND DIM_SOURCE IN ('billing') AND DIM_IS_MONTH_LATEST IN ('TRUE')))`;

describe('lintWidget — Snowflake widgets, a full pack', () => {
  it('passes a well-formed current-ARR KPI', () => {
    expect(lintWidget(sf(GOOD_CURRENT_ARR), [], PACK)).toEqual([]);
  });

  it('flags a literal date but not one inside a comment', () => {
    expect(rules(sf("SELECT 1 FROM fact_x WHERE d >= '2026-06-15'"))).toContain('literal-date');
    expect(rules(sf("SELECT 1 FROM fact_x -- was '2026-06-15'\nWHERE d >= CURRENT_DATE()"))).not.toContain('literal-date');
  });

  it('flags the primary cube without its required source filter', () => {
    expect(rules(sf(GOOD_CURRENT_ARR.replace("AND DIM_SOURCE IN ('billing')", '')))).toContain(
      'missing-required-filter',
    );
    expect(rules(sf(GOOD_CURRENT_ARR.replace("DIM_SOURCE IN ('billing')", "DIM_SOURCE = 'billing'")))).not.toContain(
      'missing-required-filter',
    );
  });

  it('flags a snapshot flag on a net-new flow metric', () => {
    const q = `SELECT SUM("METRIC_NET_NEW_MRR") FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_NET_NEW_MRR
      WHERE DIM_SOURCE IN ('billing') AND DIM_IS_MONTH_END IN ('TRUE'))`;
    expect(rules(sf(q))).toContain('snapshot-flag-on-flow-metric');
    expect(rules(sf(q.replace("AND DIM_IS_MONTH_END IN ('TRUE')", '')))).not.toContain('snapshot-flag-on-flow-metric');
  });

  it('flags picking the latest unflagged row', () => {
    const q = GOOD_CURRENT_ARR.replace("AND DIM_IS_MONTH_LATEST IN ('TRUE')", '') + ' ORDER BY DIM_DATE DESC LIMIT 1';
    expect(rules(sf(q))).toContain('latest-row-without-snapshot');
  });

  it('flags ARR without add-ons, but not ARR change metrics', () => {
    expect(rules(sf("SELECT SUM(\"METRIC_ARR\") FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_ARR WHERE DIM_SOURCE IN ('billing'))"))).toContain(
      'composite-metric-incomplete',
    );
    expect(rules(sf("SELECT SUM(METRIC_ARR_DELTA) FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_ARR_DELTA WHERE DIM_SOURCE IN ('billing'))"))).not.toContain(
      'composite-metric-incomplete',
    );
  });

  it('flags recomputing a cube metric from its input fact, and the retired net-new table', () => {
    expect(rules(sf('SELECT SUM(cost) FROM example_marts.marts.fact_account_metrics_daily'))).toContain('cube-input-fact');
    expect(rules(sf('SELECT * FROM example_marts.finance.ledger_net_new_monthly'))).toContain('retired-table');
  });

  it('flags a retired table that names a connection only on a widget whose SQL runs there, and one that names none everywhere', () => {
    const q = sf('SELECT * FROM ledger_net_new_monthly');
    const on = (connection: string | undefined) => ({ ...PACK, retiredTables: PACK.retiredTables.map((t) => ({ ...t, connection })) });
    const retired = (semantic: SemanticYaml, connectionId?: string) => lintWidget(q, [], semantic, 'snowflake', connectionId).map((f) => f.rule).includes('retired-table');
    expect(retired(on('finance'), 'finance')).toBe(true);
    expect(retired(on('finance'), 'app_db')).toBe(false);
    // The widget's connection unknown: checked, as before.
    expect(retired(on('finance'))).toBe(true);
    expect(retired(on(undefined), 'app_db')).toBe(true);
  });

  it('flags a LIMIT on a line chart but not on a bar ranking', () => {
    const q = 'SELECT d, n FROM fact_x ORDER BY d LIMIT 30';
    expect(rules(sf(q, 'chart', { type: 'line' }))).toContain('series-limit');
    expect(rules(sf(q, 'chart', { type: 'bar' }))).not.toContain('series-limit');
  });

  it('flags = :param on a multi_select filter only', () => {
    const filters: DashboardFilterDefinition[] = [
      { id: 'm', label: 'Model', type: 'multi_select', param_name: 'model', default_value: [], required: false },
      { id: 'r', label: 'Region', type: 'select', param_name: 'region', default_value: 'ALL', required: false },
    ];
    expect(rules(sf('SELECT 1 FROM fact_x WHERE model = :model', 'kpi'), filters)).toContain('multi-select-equality');
    expect(rules(sf('SELECT 1 FROM fact_x WHERE model IN (:model)', 'kpi'), filters)).not.toContain('multi-select-equality');
    expect(rules(sf("SELECT 1 FROM fact_x WHERE (:region = 'ALL' OR region = :region)", 'kpi'), filters)).toEqual([]);
  });

  it('words each semantic warning as before the rules moved to config', () => {
    const message = (query: string, rule: string) => lintWidget(sf(query), [], PACK).find((f) => f.rule === rule)?.message;
    expect(message(GOOD_CURRENT_ARR.replace("AND DIM_SOURCE IN ('billing')", ''), 'missing-required-filter')).toBe(
      "CUBE_ACCOUNTS_DAILY query is missing the required DIM_SOURCE IN ('billing') filter.",
    );
    expect(
      message(
        "SELECT SUM(METRIC_NET_NEW_MRR) FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_NET_NEW_MRR WHERE DIM_SOURCE IN ('billing') AND DIM_IS_MONTH_END IN ('TRUE'))",
        'snapshot-flag-on-flow-metric',
      ),
    ).toBe(
      'Direct-new and trial-upgrade metrics are daily flows: SUM them across the period with no DIM_IS_MONTH_LATEST / DIM_IS_MONTH_END filter, which would keep only one day per month.',
    );
    expect(
      message(GOOD_CURRENT_ARR.replace("AND DIM_IS_MONTH_LATEST IN ('TRUE')", '') + ' ORDER BY DIM_DATE DESC LIMIT 1', 'latest-row-without-snapshot'),
    ).toBe(
      "Picks the latest CUBE_ACCOUNTS_DAILY row with ORDER BY ... DESC LIMIT 1, which can land on the still-loading day. For a current value use DIM_IS_MONTH_LATEST IN ('TRUE').",
    );
    expect(message('SELECT METRIC_ARR FROM x', 'composite-metric-incomplete')).toBe(
      'This ARR leaves add-ons out. Add METRIC_ADDON_ARR for total ARR; if the user wanted subscriptions only, put that in the title.',
    );
    expect(message('SELECT SUM(cost) FROM example_marts.marts.fact_account_metrics_daily', 'cube-input-fact')).toBe(
      "fact_account_metrics_daily is a semantic cube's input. For a metric the cube publishes, query the cube instead of recomputing it.",
    );
    expect(message('SELECT * FROM ledger_net_new_monthly', 'retired-table')).toBe(
      'ledger_net_new_monthly is retired. Use METRIC_NET_NEW_MRR and METRIC_TRIAL_CONVERSION_MRR on the accounts cube.',
    );
  });

  it('checks only the composite metrics the pack asks it to (ARR, not MRR)', () => {
    expect(rules(sf('SELECT METRIC_MRR FROM x'))).toEqual([]);
    expect(rules(sf('SELECT METRIC_ADDON_ARR FROM x'))).toEqual([]);
  });

  it('flags only the net-new / trial-conversion flows under a snapshot flag, not every flow', () => {
    // METRIC_NEW_MRR is a flow, but not one the pack lists as unflagged.
    const q = `SELECT SUM(METRIC_NEW_MRR) FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_NEW_MRR
      WHERE DIM_SOURCE IN ('billing') AND DIM_IS_MONTH_END IN ('TRUE'))`;
    expect(rules(sf(q))).toEqual([]);
  });

  it('flags every input table the pack lists, including the int_ model the old list left out', () => {
    // int_ models aren't in Snowflake, so a widget reading one already errors.
    expect(rules(sf('SELECT * FROM int_workspace_activity_daily'))).toEqual(['cube-input-fact']);
  });

  it('matches the required filter as a whole value set, in any order and case', () => {
    const q = (filter: string) => `SELECT * FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_MRR WHERE ${filter})`;
    expect(rules(sf(q("DIM_SOURCE IN ( 'BILLING' )")))).toEqual([]);
    expect(rules(sf(q("dim_source='billing'")))).toEqual([]);
    expect(rules(sf(q("DIM_SOURCE IN ('billing', 'stripe')")))).toEqual(['missing-required-filter']);
    expect(rules(sf(q("DIM_SOURCE NOT IN ('billing')")))).toEqual(['missing-required-filter']);
    expect(rules(sf(q("OTHER_DIM_SOURCE IN ('billing')")))).toEqual(['missing-required-filter']);
    // A filter that only appears in a comment doesn't count.
    expect(rules(sf(`${q('1 = 1')} -- DIM_SOURCE IN ('billing')`))).toEqual(['missing-required-filter']);
  });
});

describe('lintWidget — without a semantic layer', () => {
  // Every semantic rule of the pack would fire on this query.
  const EVERYTHING = `SELECT SUM(METRIC_ARR), SUM(METRIC_NET_NEW_MRR)
    FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_ARR, METRIC_NET_NEW_MRR WHERE DIM_IS_MONTH_END IN ('TRUE'))
    JOIN fact_account_metrics_daily JOIN ledger_net_new_monthly
    WHERE d >= '2026-06-01' ORDER BY d DESC LIMIT 1`;
  const empty = parseOrgConfigFiles({}).semantic;

  it('the pack flags it under every semantic rule', () => {
    expect(rules(sf(EVERYTHING, 'chart', { type: 'line' }))).toEqual([
      'literal-date',
      'missing-required-filter',
      'snapshot-flag-on-flow-metric',
      'composite-metric-incomplete',
      'cube-input-fact',
      'retired-table',
      'series-limit',
    ]);
  });

  it.each([
    ['nothing configured', undefined],
    ['a saved config with no semantic.yaml', empty],
  ])('with %s, only the generic rules run', (_, semantic) => {
    // lintWidget directly: rules() would default undefined to the pack.
    const only = (w: WidgetLintInput) => lintWidget(w, [], semantic).map((f) => f.rule);
    expect(only(sf(EVERYTHING, 'chart', { type: 'line' }))).toEqual(['literal-date', 'series-limit']);
    expect(only(sf(GOOD_CURRENT_ARR.replace("AND DIM_IS_MONTH_LATEST IN ('TRUE')", '') + ' ORDER BY DIM_DATE DESC LIMIT 1'))).toEqual([]);
    expect(lintWidget(sf(EVERYTHING))).toEqual(lintWidget(sf(EVERYTHING), [], semantic));
  });

  it('semanticChecks lists nothing', () => {
    expect(semanticChecks(undefined)).toEqual({ requiredFilterColumns: [], snapshotFlagOnFlow: false, composites: [], cubeInputs: false });
    expect(semanticChecks(empty)).toEqual(semanticChecks(undefined));
  });
});

describe('lintWidget — a hand-written semantic layer', () => {
  const ACME = parseOrgConfigFiles({
    semanticYaml: `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
    primary: true
    requiredFilters:
      - column: SOURCE
        values: [stripe, "o'brien"]
      - column: REGION_SCOPE
        values: [global]
    inputTables: [fact_revenue]
    snapshotFlags:
      - column: IS_LATEST
        selects: latest-day-of-month
    unflaggedFlows:
      label: Bookings
      metrics: [M_BOOKINGS]
  - name: ACME.MARTS.CUBE_USAGE
    inputTables: [fact_revenue, fact_events]
    snapshotFlags:
      - column: IS_MONTH_END
        selects: month-end
metrics:
  - name: M_REVENUE
    composite:
      of: [M_REVENUE, M_OVERAGE, M_CREDITS]
      rule: M_REVENUE + M_OVERAGE + M_CREDITS
      widgetCheck:
        label: revenue without overage
  - name: M_BOOKINGS
    kind: flow
retiredTables:
  - name: fact_old
`,
  }).semantic;
  const lint = (query: string) => lintWidget(sf(query), [], ACME);
  const FILTERED = "SOURCE IN ('o''brien', 'stripe') AND REGION_SCOPE = 'global'";

  it('requires every filter of a cube it names, qualified or not, and lists the missing ones', () => {
    expect(lint(`SELECT * FROM SEMANTIC_VIEW(acme.marts.cube_revenue METRICS M_BOOKINGS WHERE ${FILTERED})`)).toEqual([]);
    expect(lint("SELECT * FROM SEMANTIC_VIEW(CUBE_REVENUE METRICS M_BOOKINGS WHERE SOURCE = 'stripe')")).toEqual([
      {
        rule: 'missing-required-filter',
        message: "CUBE_REVENUE query is missing the required SOURCE IN ('stripe', 'o''brien') AND REGION_SCOPE IN ('global') filter.",
      },
    ]);
    // Another cube's name containing it doesn't count as naming it.
    expect(lint('SELECT * FROM CUBE_REVENUE_V2')).toEqual([]);
  });

  it("names the cube's own flags and label for a flow under a snapshot flag", () => {
    expect(lint(`SELECT M_BOOKINGS FROM SEMANTIC_VIEW(CUBE_REVENUE METRICS M_BOOKINGS WHERE ${FILTERED} AND IS_LATEST IN ('TRUE'))`)).toEqual([
      {
        rule: 'snapshot-flag-on-flow-metric',
        message: 'Bookings are daily flows: SUM them across the period with no IS_LATEST filter, which would keep only one day per month.',
      },
    ]);
    // CUBE_USAGE has a flag but no unflagged flows.
    expect(lint("SELECT M_BOOKINGS FROM SEMANTIC_VIEW(CUBE_USAGE METRICS M_BOOKINGS WHERE IS_MONTH_END IN ('TRUE'))")).toEqual([]);
  });

  it("checks the latest unflagged row only on a cube with a latest-day-of-month flag, naming it", () => {
    expect(lint(`SELECT * FROM SEMANTIC_VIEW(CUBE_REVENUE METRICS M_BOOKINGS WHERE ${FILTERED}) ORDER BY D DESC LIMIT 1`)).toEqual([
      {
        rule: 'latest-row-without-snapshot',
        message: "Picks the latest CUBE_REVENUE row with ORDER BY ... DESC LIMIT 1, which can land on the still-loading day. For a current value use IS_LATEST IN ('TRUE').",
      },
    ]);
    expect(lint('SELECT * FROM SEMANTIC_VIEW(CUBE_USAGE METRICS M_X) ORDER BY D DESC LIMIT 1')).toEqual([]);
  });

  it('words a composite warning from its columns and rule when it sets no message', () => {
    expect(lint('SELECT M_REVENUE, M_CREDITS FROM x')).toEqual([
      {
        rule: 'composite-metric-incomplete',
        message: 'M_REVENUE is queried without M_OVERAGE. By default it is M_REVENUE + M_OVERAGE + M_CREDITS; leave it out only if the user asked for that, and say so in the title.',
      },
    ]);
    expect(lint('SELECT M_REVENUE FROM x')[0].message).toMatch(/^M_REVENUE is queried without M_OVERAGE, M_CREDITS\..*leave them out/);
    expect(lint('SELECT M_REVENUE, M_OVERAGE, M_CREDITS FROM x')).toEqual([]);
  });

  it('flags each input table once, however many cubes list it, and a retired table without a replacement', () => {
    expect(lint('SELECT * FROM fact_revenue JOIN fact_events JOIN fact_old')).toEqual([
      { rule: 'cube-input-fact', message: "fact_revenue is a semantic cube's input. For a metric the cube publishes, query the cube instead of recomputing it." },
      { rule: 'cube-input-fact', message: "fact_events is a semantic cube's input. For a metric the cube publishes, query the cube instead of recomputing it." },
      { rule: 'retired-table', message: 'fact_old is retired.' },
    ]);
    // In a string literal it is data, not a table.
    expect(lint("SELECT 'fact_old' AS note FROM t")).toEqual([]);
  });

  it('matches qualified input and retired tables by their short name, like cubes', () => {
    const QUALIFIED = parseOrgConfigFiles({
      semanticYaml: `cubes:
  - name: DB.MARTS.CUBE_X
    primary: true
    inputTables: [DB.MARTS.FACT_X]
retiredTables:
  - name: DB.MARTS.FACT_OLD
    replacement: DB.MARTS.CUBE_X
`,
    }).semantic;
    const lintQ = (query: string) => lintWidget(sf(query), [], QUALIFIED);
    for (const table of ['fact_x', 'marts.fact_x', 'DB.MARTS.FACT_X']) {
      expect(lintQ(`SELECT * FROM ${table}`)).toEqual([
        { rule: 'cube-input-fact', message: "DB.MARTS.FACT_X is a semantic cube's input. For a metric the cube publishes, query the cube instead of recomputing it." },
      ]);
    }
    for (const table of ['fact_old', 'marts.FACT_OLD', 'db.marts.fact_old']) {
      expect(lintQ(`SELECT * FROM ${table}`)).toEqual([{ rule: 'retired-table', message: 'DB.MARTS.FACT_OLD is retired. Use DB.MARTS.CUBE_X.' }]);
    }
    // A longer name ending the same is another table.
    expect(lintQ('SELECT * FROM fact_x_v2 JOIN my_fact_old')).toEqual([]);
  });

  describe('a table sharing a configured short name', () => {
    const SAME_SHORT = parseOrgConfigFiles({
      semanticYaml: `cubes:
  - name: DB.MARTS.CUBE_X
    inputTables: [DB.RAW.ORDERS]
retiredTables:
  - name: LEGACY.FIN.REVENUE
    replacement: PROD.FIN.REVENUE
`,
    }).semantic;
    const lintS = (query: string) => lintWidget(sf(query), [], SAME_SHORT).map((f) => f.rule);

    it('does not flag the replacement, whose qualifiers name another database', () => {
      expect(lintS('SELECT * FROM PROD.FIN.REVENUE')).toEqual([]);
    });

    it('does not flag other schemas joined under aliases', () => {
      expect(lintS('SELECT * FROM prod.fin.revenue r JOIN other.revenue o ON r.id = o.id')).toEqual([]);
    });

    it.each(['LEGACY.FIN.REVENUE', 'fin.revenue', 'revenue'])('flags the retired table read as %s', (table) => {
      expect(lintS(`SELECT * FROM ${table}`)).toEqual(['retired-table']);
    });

    it('does not flag an input table name under another database', () => {
      expect(lintS('SELECT * FROM analytics.marts.orders')).toEqual([]);
    });

    it('does not flag a CTE of that name', () => {
      expect(lintS('WITH orders AS (SELECT 1 AS id) SELECT * FROM orders')).toEqual([]);
    });

    it('flags the physical table read inside a CTE of that name', () => {
      expect(lintS('WITH orders AS (SELECT * FROM db.raw.orders) SELECT * FROM orders')).toEqual(['cube-input-fact']);
    });

    it('flags a bare read of the input table', () => {
      expect(lintS('SELECT * FROM orders')).toEqual(['cube-input-fact']);
    });

    it('flags a bare read outside the subquery that defines a CTE of that name', () => {
      expect(lintS('SELECT id FROM revenue UNION ALL SELECT id FROM (WITH revenue AS (SELECT 1 AS id) SELECT id FROM revenue) x')).toEqual([
        'retired-table',
      ]);
    });

    it('does not flag a bare read inside the subquery that defines a CTE of that name', () => {
      expect(lintS('SELECT id FROM (WITH revenue AS (SELECT 1 AS id) SELECT id FROM revenue) x')).toEqual([]);
    });

    it('reads quoted identifiers like unquoted ones', () => {
      expect(lintS('SELECT * FROM "LEGACY"."FIN"."REVENUE"')).toEqual(['retired-table']);
      expect(lintS('SELECT * FROM "PROD"."FIN"."REVENUE"')).toEqual([]);
    });

    it('matches an empty part of the reference, the default schema, against any', () => {
      expect(lintS('SELECT * FROM DB..ORDERS')).toEqual(['cube-input-fact']);
    });
  });

  describe('a 2-part configured name', () => {
    const TWO_PART = parseOrgConfigFiles({
      semanticYaml: `cubes:
  - name: DB.MARTS.CUBE_X
    inputTables: [RAW.ORDERS]
retiredTables:
  - name: FIN.REVENUE
`,
    }).semantic;
    const lint2 = (query: string) => lintWidget(sf(query), [], TWO_PART).map((f) => f.rule);

    it('flags a 3-part read of it', () => {
      expect(lint2('SELECT * FROM DB.RAW.ORDERS JOIN LEGACY.FIN.REVENUE')).toEqual(['cube-input-fact', 'retired-table']);
    });

    it('does not flag a 3-part read under another schema', () => {
      expect(lint2('SELECT * FROM DB.MARTS.ORDERS JOIN LEGACY.PROD.REVENUE')).toEqual([]);
    });

    it('flags a read with a quoted qualifier', () => {
      expect(lint2('SELECT * FROM "REPORTING".FIN.REVENUE')).toEqual(['retired-table']);
    });
  });

  it('reads a long run of quotes in a filter in linear time', () => {
    // Not followed by `)`: the old IN-list regex tried every split of the run into literals.
    const filters = (quotes: string) => [`SOURCE IN (${quotes}`, `SOURCE IN (${quotes})`, `SOURCE = ${quotes}`, `SOURCE IN ('stripe', ${quotes}`];
    const sql = (filter: string) => `SELECT * FROM SEMANTIC_VIEW(CUBE_REVENUE METRICS M_BOOKINGS WHERE ${filter} AND 1 = 1)`;
    // Timed at 4 → 40 quotes first: the old regex doubled its time every two
    // quotes (minutes at 250), so it fails there in seconds rather than hanging
    // later. Not 4 → 32: there the fixed cost of 4 quotes, run 8 times, hid it
    // (4.0x against 4); at 40 it measures 42x. That cost also hides a
    // quadratic scan, so then at 2,000 → 64,000 (11x for an indexOf scan from
    // each quote). Even counts, like the 5,000-quote check: an odd run never
    // closes its literal, a different scanLiteral branch.
    filters("'".repeat(5000)).forEach((filter, i) => {
      for (const [size, factor] of [[4, 10], [2000, 32]]) {
        expectLinearTime((n) => {
          const query = sql(filters("'".repeat(n))[i]);
          return () => lint(query);
        }, size, { factor });
      }
      expect(lint(sql(filter)).map((f) => f.rule)).toEqual(['missing-required-filter']);
    });
    // Eight timings: about 0.1 s each, up to about 1.3 s each under load.
  }, 40_000);

  it('reads a long run of ORDER BY / DESC in linear time', () => {
    const sql = (n: number) => `SELECT * FROM SEMANTIC_VIEW(CUBE_REVENUE METRICS M_BOOKINGS WHERE ${FILTERED}) ${'ORDER BY '.repeat(n)}${'DESC '.repeat(n)}`;
    // Timed at 25 → 200 first: the old regex was cubic (0.2 s at 200, 11 s at
    // 1,000), so it fails there in seconds (15x). lint's fixed cost hides a
    // quadratic scan at that size, and a milder cubic regex (3x there) would
    // take minutes at 8,000, so then at 100 → 800 (15–23x for that one), and at
    // 250 → 8,000: a quadratic regex measures 17x and takes 1 s a call there,
    // 16 s at 32,000.
    for (const [size, factor] of [[25, 8], [100, 8], [250, 32]]) {
      expectLinearTime((n) => {
        const query = sql(n);
        return () => lint(query);
      }, size, { factor });
    }
    expect(lint(sql(2000))).toEqual([]);
  }, 20_000);

  it('semanticChecks lists what it checks, for the prompts', () => {
    expect(semanticChecks(ACME)).toEqual({
      requiredFilterColumns: ['SOURCE', 'REGION_SCOPE'],
      snapshotFlagOnFlow: true,
      composites: ['revenue without overage'],
      cubeInputs: true,
    });
    expect(semanticChecks(PACK)).toEqual({
      requiredFilterColumns: ['DIM_SOURCE'],
      snapshotFlagOnFlow: true,
      composites: ['ARR missing add-ons'],
      cubeInputs: true,
    });
  });
});

describe('lintWidget — production callers', () => {
  // Pure module, so the callers are pinned by source: dropping the argument would
  // silently fall back to the generic rules.
  it("validation and certification pass the semantic layer the prompts render from, and the widget's dialect and connection", () => {
    const dashboard = read('src/lib/agent/tools/dashboard.ts');
    expect(dashboard).toMatch(/const semantic = await getPromptSemantic\(orgId\);/);
    expect(dashboard).toMatch(/lintWidget\(\{ type: widget\.type, title: widget\.title, config: widget\.config, dataSource: ds \}, filterDefs, semantic, dialect, sqlConnectionId\)/);
    const certification = read('src/lib/agent/tools/certification.ts');
    expect(certification).toMatch(/const semantic = await getPromptSemantic\(ctx\.orgId\);/);
    expect(certification).toMatch(/proposalProblems\(widget, w\.proposal, filterDefs, scope, semantic, dialect, connectionId \?\? unsetRunsOn\)/);
    // Which the run's connection resolves for a widget saved with none, as validation resolves it.
    expect(read('src/lib/agent/connectors/certification.ts')).toMatch(/executeSubmitCertificationReview\(args, \{ runId, dashboardId, orgId, connectionId, connections \}\)/);
    expect(read('src/lib/dashboards/certification-audit.ts')).toMatch(/filterDefs,\n\s+semantic,\n\s+dialect,\n\s+connectionId,\n\s+\);/);
    // The certification pre-audit lints through validate_dashboard_widgets.
    expect(read('src/lib/dashboards/certification.ts')).toMatch(/executeValidateDashboardWidgets\(/);
  });
});

describe('lintWidget — tool-backed and inline widgets', () => {
  it('flags a tool-backed KPI with no config.metric', () => {
    const w: WidgetLintInput = {
      type: 'kpi',
      config: { label: 'Conversations' },
      dataSource: { kind: 'tool', tool: 'list_recent_conversations', args: { limit: 100 } },
    };
    expect(rules(w)).toEqual(['tool-kpi-missing-metric']);
    expect(rules({ ...w, config: { label: 'Conversations', metric: { aggregation: 'count' } } })).toEqual([]);
  });

  it('has nothing to say about an inline-data widget', () => {
    expect(lintWidget({ type: 'chart', config: {}, dataSource: null })).toEqual([]);
  });
});

describe('lintWidget — dashboard time range', () => {
  const titled = (query: string, title: string, config: Record<string, unknown> = {}): WidgetLintInput => ({
    type: 'chart',
    title,
    config: { type: 'line', ...config },
    dataSource: { kind: 'snowflake', query },
  });
  const BOUND = 'SELECT d, SUM(x) FROM fact_x WHERE d BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end) GROUP BY d';
  const UNBOUND = "SELECT d, SUM(x) FROM fact_x WHERE d >= DATEADD('day', -30, CURRENT_DATE()) GROUP BY d";

  it('flags SQL that ignores the range when the title names no timeframe', () => {
    expect(rules(titled(UNBOUND, 'Daily signups'))).toContain('unbound-time-range');
    expect(rules(titled(BOUND, 'Daily signups'))).not.toContain('unbound-time-range');
  });

  it('exempts a widget whose title names its own timeframe', () => {
    expect(rules(titled(UNBOUND, 'Daily signups — last 30 days'))).not.toContain('unbound-time-range');
    expect(rules(titled(UNBOUND, 'MRR retention by channel (cohorts with 12 full months)'))).not.toContain('unbound-time-range');
  });

  it('checks granularity and aggregate queries too', () => {
    const w = titled(BOUND, 'Signups', {
      granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: BOUND }, { key: 'week', label: 'Weekly', data: [], query: UNBOUND }] },
      aggregate: { label: 'Total', query: 'SELECT COUNT(*) FROM fact_x' },
    });
    const finding = lintWidget(w).find((f) => f.rule === 'unbound-time-range');
    expect(finding?.message).toContain('granularity:week, aggregate');
  });

  it('does not count placeholders inside comments', () => {
    expect(rules(titled(`${UNBOUND} -- :range_start :range_end`, 'Signups'))).toContain('unbound-time-range');
  });

  it('is skipped when no title is passed (callers that predate the rule)', () => {
    expect(rules(sf(UNBOUND, 'chart', { type: 'line' }))).not.toContain('unbound-time-range');
  });
});

describe('lintKpiQueryResult', () => {
  const rules = (type: string, config: unknown, columns: string[]) =>
    lintKpiQueryResult(type, config, columns).map((f) => f.rule);

  it('flags a typed-in comparison on a one-column KPI query', () => {
    // The ARR KPI eval case: prior month-end ARR hardcoded as 27165105 in config.
    expect(rules('kpi', { label: 'ARR', comparisonValue: 27165105 }, ['TOTAL_ARR'])).toEqual(['kpi-static-comparison']);
  });

  it('accepts a comparison the query returns as its second column', () => {
    expect(rules('kpi', { label: 'ARR', comparisonValue: 27165105 }, ['TOTAL_ARR', 'PRIOR_ARR'])).toEqual([]);
  });

  it('ignores KPIs without a comparison, tool-backed KPIs and other widget types', () => {
    expect(rules('kpi', { label: 'ARR' }, ['TOTAL_ARR'])).toEqual([]);
    expect(rules('kpi', { label: 'Calls', metric: { aggregation: 'count' }, comparisonValue: 3 }, ['id'])).toEqual([]);
    expect(rules('chart', { comparisonValue: 3 }, ['x'])).toEqual([]);
  });
});

describe('lintWidget — per dialect', () => {
  const lint = (query: string, dialect: SqlDialect, title?: string) =>
    lintWidget({ type: 'kpi', config: {}, dataSource: { kind: 'snowflake', query }, ...(title !== undefined && { title }) }, [], undefined, dialect);

  it("reads the dialect's comments: a literal date after # is commented out on BigQuery, code on Snowflake", () => {
    const query = "SELECT 1 FROM t # WHERE d >= '2026-06-15'\n";
    expect(lint(query, 'bigquery').map((f) => f.rule)).not.toContain('literal-date');
    expect(lint(query, 'snowflake').map((f) => f.rule)).toContain('literal-date');
  });

  it('flags a literal date in a "..." string where that is a string (BigQuery), not where it is a name (Postgres)', () => {
    const query = 'SELECT 1 FROM t WHERE d >= "2026-06-15"';
    expect(lint(query, 'bigquery').map((f) => f.rule)).toContain('literal-date');
    expect(lint(query, 'postgres').map((f) => f.rule)).not.toContain('literal-date');
  });

  it("gives the dialect's advice: relative windows and the range filter", () => {
    const [literal] = lint("SELECT 1 FROM t WHERE d >= '2026-06-15'", 'postgres');
    expect(literal.message).toContain('INTERVAL arithmetic / DATE_TRUNC on CURRENT_DATE');
    expect(literal.message).not.toContain('DATEADD');
    const unbound = lint('SELECT 1 FROM t', 'postgres', 'Signups').find((f) => f.rule === 'unbound-time-range');
    expect(unbound?.message).toContain('`date_col BETWEEN :range_start AND :range_end`');
    expect(lint('SELECT 1 FROM t', 'snowflake', 'Signups').find((f) => f.rule === 'unbound-time-range')?.message).toContain(
      '`date_col BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end)`',
    );
  });

  it('sees the range placeholders only in code, as the dialect lexes it', () => {
    // Postgres dollar quotes hide them; Snowflake reads $a$ as code.
    const hidden = 'SELECT 1 FROM t WHERE $a$ :range_start :range_end $a$ IS NOT NULL';
    expect(lint(hidden, 'postgres', 'Signups').map((f) => f.rule)).toContain('unbound-time-range');
    expect(lint(hidden, 'snowflake', 'Signups').map((f) => f.rule)).not.toContain('unbound-time-range');
  });
});
