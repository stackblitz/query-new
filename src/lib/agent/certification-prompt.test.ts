import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * buildCertificationBrief shows the reviewer each widget's SQL where refresh
 * reads it (widgetSqlSource): a stored 'sql' source (W.8) is SQL, split into
 * its statements, as a legacy 'snowflake' one is. The DB is mocked:
 * each select resolves to the next queued rows.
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

const { buildCertificationBrief } = await import('./certification-prompt');

const DASHBOARD = { id: 'd1', title: 'Revenue by region', description: null, filterDefinitions: [], filterValues: {} };
const SQL = 'SELECT region, SUM(arr) AS arr FROM marts.fct_arr GROUP BY 1';
const widget = (dataSource: Record<string, unknown>) => ({
  id: 'w1', type: 'table', title: 'ARR', config: { columns: ['region', 'arr'] }, query: null, queryParams: null, dataSource, connectionId: null,
});

beforeEach(() => {
  selects.length = 0;
});

describe('buildCertificationBrief', () => {
  it.each([
    ['snowflake', { kind: 'snowflake', query: SQL, queryParams: { region: 'region' } }],
    ['sql', { kind: 'sql', connectionId: 'finance', query: SQL, queryParams: { region: 'region' } }],
  ])("shows a '%s' source's SQL and query params", async (_kind, dataSource) => {
    selects.push([DASHBOARD], [widget(dataSource)]);
    const brief = await buildCertificationBrief('d1', 'org-1', []);
    expect(brief).toContain(`query_params: {"region":"region"}\nsql:\n\`\`\`sql\n${SQL}\n\`\`\``);
    expect(brief).not.toContain('data_source:');
  });

  it("shows a tool source as its data source", async () => {
    selects.push([DASHBOARD], [widget({ kind: 'tool', tool: 'get_cloud_spend', args: {} })]);
    const brief = await buildCertificationBrief('d1', 'org-1', []);
    expect(brief).toContain('data_source: {"kind":"tool"');
  });
});
