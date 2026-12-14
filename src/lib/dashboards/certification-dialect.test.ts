import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCatalogScope, type CatalogScope } from '@/lib/org-config/catalog';
import type { RunConnection } from '@/lib/warehouse/run-connections';
import { SemanticYamlSchema } from '@/lib/org-config/schema';

/**
 * The certification pre-audit and the reviewer's proposals read a widget's SQL
 * in the dialect of the connection it runs on: its tables, its
 * complexity, its range binding and its lint. The DB is mocked: each select
 * resolves to the next queued rows.
 */

const selects: unknown[][] = [];
function chain(): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(selects.shift() ?? []);
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({ db: { select: () => chain() } }));
// A connection's own scope where a test sets one, else the deployment's default, on the env's database.
const SCOPES = vi.hoisted(() => ({ byId: {} as Record<string, CatalogScope> }));
vi.mock('@/lib/org-config/catalog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/catalog')>()),
  getCatalogScope: async (_orgId: string, id?: string | null) => (id && SCOPES.byId[id]) || resolveCatalogScope(undefined, true),
}));
const SEMANTIC = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('@/lib/org-config/current', () => ({ getPromptSemantic: async () => SEMANTIC.value }));
vi.mock('@/lib/agent/tools/dashboard', () => ({
  executeValidateDashboardWidgets: vi.fn(async () => ({ dashboard_id: 'd1', results: [], summary: {} })),
}));
const LIST = vi.hoisted(() => ({ value: [] as RunConnection[] | Error }));
vi.mock('@/lib/warehouse/run-connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/run-connections')>()),
  listRunConnections: async () => {
    if (LIST.value instanceof Error) throw LIST.value;
    return LIST.value;
  },
}));
/** Whether the one-time pin of unset saved SQL has run. */
const pin = vi.hoisted(() => ({ hasRun: true }));
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault: async () => pin.hasRun }));

const { buildCertificationPreAudit } = await import('./certification');
const { executeSubmitCertificationReview } = await import('@/lib/agent/tools/certification');

const FINANCE: RunConnection = { id: 'finance', label: 'Finance', type: 'snowflake', dialect: 'snowflake', default: false, scope: [] };
const APP_DB: RunConnection = { id: 'app_db', label: 'App', type: 'postgres', dialect: 'postgres', default: true, scope: [] };
const connections = { list: [APP_DB, FINANCE] } as never;

// Postgres reads $x$ ... $x$ as a string; Snowflake reads it as code, and sees RAW.STRIPE.INVOICES.
const DOLLAR_QUOTED = 'SELECT $x$ FROM RAW.STRIPE.INVOICES $x$ AS s FROM t WHERE d BETWEEN :range_start AND :range_end';
const widget = (id: string, connectionId: string | null, query: string | null = DOLLAR_QUOTED) => ({
  id, dashboardId: 'd1', type: 'table', title: id, config: {}, query, queryParams: null, dataSource: null, connectionId, position: { x: 0, y: 0, w: 6, h: 4 }, sortOrder: 0,
});

const ANALYTICS: CatalogScope = {
  source: 'org-config', database: 'ANALYTICS', schemas: ['CORE'], defaultDatabase: 'ANALYTICS', defaultSchema: 'CORE', excludeSchemas: ['INFORMATION_SCHEMA'], excludeSchemaPrefixes: [], dbtOnlyLayers: [],
};
const BOTH_SURFACES = 'SELECT * FROM ANALYTICS.CORE.ORDERS o JOIN REPORTING.MARTS.CUSTOMERS c ON TRUE WHERE d BETWEEN :range_start AND :range_end';

beforeEach(() => {
  vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
  selects.length = 0;
  SCOPES.byId = {};
  pin.hasRun = true;
  LIST.value = [APP_DB, FINANCE];
  SEMANTIC.value = undefined;
});

describe('the certification pre-audit', () => {
  const preAudit = (rows: ReturnType<typeof widget>[], runConnections: unknown = connections) => {
    selects.push([{ filterDefinitions: [] }], rows);
    return buildCertificationPreAudit('d1', null, 'org-1', { userId: 'u1', runId: 'r1', connectionId: 'app_db' }, (runConnections ?? undefined) as never);
  };

  it("lists a widget's tables as its connection's engine lexes them, and Snowflake widgets' as before", async () => {
    const audit = await preAudit([widget('pg', 'app_db'), widget('sf', 'finance')]);
    expect(audit.map((w) => [w.widget_id, w.tables.map((t) => t.resolved)])).toEqual([
      ['pg', ['REPORTING.MARTS.t']],
      ['sf', ['RAW.STRIPE.INVOICES', 'REPORTING.MARTS.T']],
    ]);
    expect(audit.map((w) => w.non_mart_tables)).toEqual([[], ['RAW.STRIPE.INVOICES']]);
  });

  it("lists a Postgres widget's tables in lower case, as Postgres folds unquoted names, and a Snowflake widget's in upper case", async () => {
    const query = 'SELECT * FROM QN_x.Signups s JOIN raw.stripe.invoices i ON TRUE WHERE d BETWEEN :range_start AND :range_end';
    const audit = await preAudit([widget('pg', 'app_db', query), widget('sf', 'finance', query)]);
    expect(audit.map((w) => [w.widget_id, w.tables.map((t) => t.resolved), w.non_mart_tables])).toEqual([
      ['pg', ['REPORTING.qn_x.signups', 'raw.stripe.invoices'], ['raw.stripe.invoices']],
      ['sf', ['REPORTING.QN_X.SIGNUPS', 'RAW.STRIPE.INVOICES'], ['RAW.STRIPE.INVOICES']],
    ]);
  });

  it("counts complexity and finds the range binding in the widget's dialect", async () => {
    // The CTE is in a dollar-quoted string on Postgres; the range placeholders in one too.
    const query = 'SELECT $q$ WITH a AS (SELECT 1) :range_start :range_end $q$ AS s FROM t';
    const audit = await preAudit([widget('pg', 'app_db', query), widget('sf', 'finance', query)]);
    expect(audit.map((w) => w.complexity?.ctes)).toEqual([0, 1]);
    expect(audit.map((w) => w.time_range?.unbound_statements)).toEqual([['query'], []]);
  });

  it("reads a widget with no connection in the default's dialect once the one-time pin has run, as Snowflake SQL until then", async () => {
    expect((await preAudit([widget('unset', null)]))[0].non_mart_tables).toEqual([]);
    pin.hasRun = false;
    expect((await preAudit([widget('unset', null)]))[0].non_mart_tables).toEqual(['RAW.STRIPE.INVOICES']);
  });

  it("reads a chart whose SQL is only its grains and aggregate: their tables, and a grain that ignores the range, in its connection's dialect", async () => {
    const config = {
      type: 'line', xAxis: 'd', yAxis: 'n',
      granularity: {
        active: 'day',
        options: [
          { key: 'day', label: 'Daily', data: [], query: DOLLAR_QUOTED },
          { key: 'week', label: 'Weekly', data: [], query: 'SELECT d, n FROM RAW.EVENTS.WEEKLY' },
        ],
      },
      aggregate: { query: 'SELECT SUM(n) FROM agg WHERE d BETWEEN :range_start AND :range_end' },
    };
    const [audit] = await preAudit([{ ...widget('grains', 'finance', null), type: 'chart', config }]);
    expect(audit.source).toBe('inline');
    expect(audit.tables.map((t) => t.resolved)).toEqual(['RAW.STRIPE.INVOICES', 'REPORTING.MARTS.T', 'RAW.EVENTS.WEEKLY', 'REPORTING.MARTS.AGG']);
    expect(audit.non_mart_tables).toEqual(['RAW.STRIPE.INVOICES', 'RAW.EVENTS.WEEKLY']);
    expect(audit.time_range?.unbound_statements).toEqual(['granularity:week']);
  });

  it("doesn't read an inline chart's aggregate, which is never refreshed", async () => {
    const config = { type: 'line', xAxis: 'd', yAxis: 'n', aggregate: { query: 'SELECT SUM(n) FROM RAW.EVENTS.ALL' } };
    const [audit] = await preAudit([{ ...widget('inline', 'finance', null), type: 'chart', config }]);
    expect(audit.tables).toEqual([]);
    expect(audit.time_range?.unbound_statements).toEqual([]);
  });

  it("checks each widget's tables against the answer surface of the connection it runs on", async () => {
    SCOPES.byId.finance = ANALYTICS;
    const audit = await preAudit([widget('pg', 'app_db', BOTH_SURFACES), widget('sf', 'finance', BOTH_SURFACES), widget('unset', null, BOTH_SURFACES)]);
    expect(audit.map((w) => [w.widget_id, w.non_mart_tables])).toEqual([
      ['pg', ['analytics.core.orders']],
      ['sf', ['REPORTING.MARTS.CUSTOMERS']],
      ['unset', ['analytics.core.orders']],
    ]);
    // Without the run's connections every widget runs on the default's client: its surface.
    expect((await preAudit([widget('sf', 'finance', BOTH_SURFACES)], null))[0].non_mart_tables).toEqual(['ANALYTICS.CORE.ORDERS']);
  });

  it("reads every widget as Snowflake SQL without the run's connections, which then all run on Snowflake", async () => {
    const audit = await preAudit([widget('pg', 'app_db')], null);
    expect(audit[0].non_mart_tables).toEqual(['RAW.STRIPE.INVOICES']);
  });
});

describe('submit_certification_review', () => {
  const submit = (rows: ReturnType<typeof widget>[], ctx: { connectionId?: string; connections?: { list: RunConnection[] } } = {}, sql = DOLLAR_QUOTED) => {
    selects.push([{ id: 'rev-1', status: 'running', preAudit: [], contentHash: 'h' }], [{ title: 'D', filterDefinitions: [] }], rows);
    return executeSubmitCertificationReview(
      {
        summary: 's',
        dashboard_findings: [],
        widgets: rows.map((w) => ({
          widget_id: w.id,
          verdict: 'changes_requested',
          findings: [],
          proposal: { sql, justification: 'j', changes_numbers: false, fix_prompt: 'f' },
        })),
      } as never,
      { runId: 'r1', dashboardId: 'd1', orgId: 'org-1', ...ctx },
    );
  };

  it("checks a proposal in the dialect of the widget's connection, and a Snowflake widget's as before", async () => {
    const error = await submit([widget('pg', 'app_db'), widget('sf', 'finance')]).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('- sf (sf): reads RAW.STRIPE.INVOICES, outside the answer surface');
    expect((error as Error).message).not.toContain('- pg (pg)');
  });

  it("checks a proposal on a chart whose SQL is only its grains in the dialect of the widget's connection, which its refresh runs it on", async () => {
    const config = { type: 'line', xAxis: 'd', yAxis: 'n', granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: 'SELECT d, n FROM t WHERE d BETWEEN :range_start AND :range_end' }] } };
    const error = await submit([{ ...widget('grains', 'finance', null), type: 'chart', config }]).catch((e: Error) => e);
    expect((error as Error).message).toContain('- grains (grains): reads RAW.STRIPE.INVOICES, outside the answer surface');
  });

  it('checks a widget saved with no connection against retired tables on the run\'s connection, as validation does, unless the run leaves the default out', async () => {
    SEMANTIC.value = SemanticYamlSchema.parse({ retiredTables: [{ name: 'FACT_OLD', connection: 'sales' }] });
    const SF_DEFAULT: RunConnection = { ...FINANCE, default: true };
    const SALES: RunConnection = { ...FINANCE, id: 'sales', label: 'Sales' };
    LIST.value = [SF_DEFAULT, SALES];
    const sql = 'SELECT n FROM FACT_OLD WHERE d BETWEEN :range_start AND :range_end';
    const retiredFor = async (ctx: Parameters<typeof submit>[1]) => {
      const error = await submit([widget('unset', null, sql), widget('onsales', 'sales', sql)], ctx, sql).catch((e: Error) => e);
      return (error as Error).message.split('\n').filter((l) => l.includes('retired-table')).map((l) => l.slice(2, l.indexOf(' (')));
    };
    // The run is on the default, finance: the table is retired only on sales.
    expect(await retiredFor({ connectionId: 'finance', connections: { list: [SF_DEFAULT, SALES] } })).toEqual(['onsales']);
    // Picks that leave the default out: where it runs is unknown, so it is checked, as validation checks it.
    expect(await retiredFor({ connectionId: 'sales', connections: { list: [SALES] } })).toEqual(['unset', 'onsales']);
  });

  it("checks a proposal against the answer surface of the widget's connection", async () => {
    SCOPES.byId.finance = ANALYTICS;
    const error = await submit([widget('pg', 'app_db'), widget('sf', 'finance')], {}, 'SELECT * FROM ANALYTICS.CORE.ORDERS WHERE d BETWEEN :range_start AND :range_end').catch((e: Error) => e);
    expect((error as Error).message).toContain('- pg (pg): reads analytics.core.orders, outside the answer surface');
    expect((error as Error).message).not.toContain('- sf (sf)');
  });

  it("checks one as Snowflake SQL when the org's connections can't be read", async () => {
    LIST.value = new Error('connections: invalid');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = await submit([widget('pg', 'app_db')]).catch((e: Error) => e);
    expect((error as Error).message).toContain('- pg (pg): reads RAW.STRIPE.INVOICES, outside the answer surface');
  });
});
