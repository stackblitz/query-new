import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The dashboard-in-org check of the agent's widget and review writes lives in one helper, onRunDashboard:
 * the dashboard tools and the certification tools both reach their rows through it, rather than each
 * restating the subquery. Runs drizzle's real query builder against a client that records each statement.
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
vi.mock('./run-dashboard-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./run-dashboard-scope')>();
  return { onRunDashboard: vi.fn(actual.onRunDashboard) };
});

const { onRunDashboard } = await import('./run-dashboard-scope');
const { dashboardCertificationReviews, dashboardWidgets } = await import('@/lib/db/schema');
const { executeRemoveDashboardWidget, executeUpdateDashboardWidget } = await import('./dashboard');
const { updateReviewOnRunDashboard, updateWidgetOnRunDashboard } = await import('./certification');

const DASHBOARD = '11111111-1111-4111-8111-111111111111';
const WIDGET = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  state.sent.length = 0;
  state.rows = [];
  vi.mocked(onRunDashboard).mockClear();
});

describe('onRunDashboard', () => {
  it('is the check behind the dashboard tools\' widget edits', async () => {
    state.rows = [['kpi', {}, null, null, null, null]];
    await executeUpdateDashboardWidget({ widget_id: WIDGET, title: 'New' }, DASHBOARD, ORG);
    state.rows = [[WIDGET]];
    await executeRemoveDashboardWidget({ widget_id: WIDGET }, DASHBOARD, ORG);

    // The update's lookup and write, then the delete.
    expect(vi.mocked(onRunDashboard).mock.calls).toEqual([
      [dashboardWidgets.dashboardId, DASHBOARD, ORG],
      [dashboardWidgets.dashboardId, DASHBOARD, ORG],
      [dashboardWidgets.dashboardId, DASHBOARD, ORG],
    ]);
  });

  it("is the check behind certification's widget and review writes", async () => {
    state.rows = [[WIDGET]];
    await updateWidgetOnRunDashboard(WIDGET, DASHBOARD, ORG, { title: 'New' });
    await updateReviewOnRunDashboard(WIDGET, DASHBOARD, ORG, { summary: 'ok' } as never);

    expect(vi.mocked(onRunDashboard).mock.calls).toEqual([
      [dashboardWidgets.dashboardId, DASHBOARD, ORG],
      [dashboardCertificationReviews.dashboardId, DASHBOARD, ORG],
    ]);
  });
});
