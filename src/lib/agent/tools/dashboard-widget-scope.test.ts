import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * update/remove_dashboard_widget must only touch widgets on the run's own
 * dashboard, and that dashboard only while it is in the run's org.
 * Runs drizzle's real query builder against a client that records each
 * statement and answers `rows`, so the test asserts on the condition that
 * reaches Postgres, not on how it was assembled;
 * dashboard-widget-scope.db.test.ts runs it against Postgres.
 */

const state = vi.hoisted(() => ({ sent: [] as { text: string; values: unknown[] }[], rows: [] as unknown[][] }));
vi.mock('@/lib/db', async () => {
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const client = {
    query: async (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      state.sent.push(typeof q === 'string' ? { text: q, values: values ?? [] } : { text: q.text, values: q.values ?? values ?? [] });
      return { rows: state.rows, rowCount: state.rows.length, fields: [] };
    },
  };
  return { db: drizzle(client as never) };
});

const { executeUpdateDashboardWidget, executeRemoveDashboardWidget } = await import('./dashboard');
const { executeTool } = await import('../mcp-server');

const DASHBOARD = '11111111-1111-4111-8111-111111111111';
const WIDGET = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';

/** Each statement's WHERE names the widget, the run's dashboard, and the run's org. */
function expectScoped({ text, values }: { text: string; values: unknown[] }) {
  const where = text.slice(text.indexOf(' where '));
  const param = (value: string) => `$${values.indexOf(value) + 1}`;
  expect(where).toContain(`"dashboard_widgets"."id" = ${param(WIDGET)}`);
  expect(where).toContain(`"dashboard_widgets"."dashboard_id" = ${param(DASHBOARD)}`);
  expect(where).toContain('"dashboard_widgets"."dashboard_id" in (select "id" from "app"."dashboards" where');
  expect(where).toContain(`"dashboards"."org_id" = ${param(ORG)}`);
}

beforeEach(() => {
  state.sent.length = 0;
  state.rows = [];
});

describe('dashboard widget mutators', () => {
  it("scopes every update query to the run dashboard in the run's org", async () => {
    // The lookup's columns: type, config, query, queryParams, dataSource, connectionId.
    state.rows = [['kpi', {}, null, null, null, null]];
    await executeUpdateDashboardWidget({ widget_id: WIDGET, title: 'New' }, DASHBOARD, ORG);

    expect(state.sent.map((s) => s.text.split(' ')[0])).toEqual(['select', 'update']);
    state.sent.forEach(expectScoped);
  });

  it('refuses to update a widget that is not on the run dashboard', async () => {
    state.rows = [];
    await expect(
      executeUpdateDashboardWidget({ widget_id: WIDGET, title: 'New' }, DASHBOARD, ORG),
    ).rejects.toThrow(/not found on this dashboard/);
    // Only the lookup ran; no UPDATE was issued.
    expect(state.sent).toHaveLength(1);
  });

  it("scopes the delete to the run dashboard in the run's org", async () => {
    state.rows = [[WIDGET]];
    await executeRemoveDashboardWidget({ widget_id: WIDGET }, DASHBOARD, ORG);

    expect(state.sent).toHaveLength(1);
    expect(state.sent[0].text).toMatch(/^delete from "app"\."dashboard_widgets" /);
    expectScoped(state.sent[0]);
  });

  it('reports failure when the delete matched nothing', async () => {
    state.rows = [];
    await expect(executeRemoveDashboardWidget({ widget_id: WIDGET }, DASHBOARD, ORG)).rejects.toThrow(
      /not found on this dashboard/,
    );
  });

  it.each(['update_dashboard_widget', 'remove_dashboard_widget'])(
    '%s errors outside a dashboard run without touching the DB',
    async (tool) => {
      const connectors = { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: new Set(['dashboard'] as const) };
      const res = await executeTool(tool, { widget_id: WIDGET }, { connectors });
      expect(res).toEqual({ type: 'error', error: `${tool} requires a dashboard run` });
      expect(state.sent).toHaveLength(0);
    },
  );
});
