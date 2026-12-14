import { describe, expect, it, vi } from 'vitest';

// dashboard.ts imports the db client; nothing here touches it.
vi.mock('@/lib/db', () => ({ db: {} }));

const { addDashboardWidgetSchema, updateDashboardWidgetSchema } = await import('./dashboard');

// A widget's query runs on its connection, of any engine: the error names none.
describe('a widget given both a data_source and a query', () => {
  const dataSource = { kind: 'tool', tool: 'list_linear_issues', args: {} };
  const message = 'A widget refreshes from exactly one source: provide data_source (tool-backed) OR query/query_params (SQL), not both.';

  it('is refused on add and update, with an error that names no engine', () => {
    const add = addDashboardWidgetSchema.safeParse({ dashboard_id: 'd', type: 'kpi', title: 't', config: {}, query: 'SELECT 1', data_source: dataSource });
    const update = updateDashboardWidgetSchema.safeParse({ widget_id: 'w', query_params: { region: 'region' }, data_source: dataSource });
    for (const result of [add, update]) {
      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([expect.objectContaining({ path: ['data_source'], message })]);
    }
  });
});
