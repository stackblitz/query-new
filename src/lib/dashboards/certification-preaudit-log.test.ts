import { describe, expect, it, vi } from 'vitest';

/** The certification pre-audit runs every widget's SQL: it goes to query history as 'certification', with the dashboard, run and connection. */

// Every query resolves to no rows: only the validation call matters here.
function chain(): unknown {
  return new Proxy(() => {}, {
    get: (_t, prop) => (prop === 'then' ? (resolve: (v: unknown) => void) => resolve([]) : () => chain()),
  });
}
vi.mock('@/lib/db', () => ({ db: { select: () => chain() } }));
vi.mock('@/lib/org-config/catalog', () => ({ getCatalogScope: vi.fn(async () => null) }));
vi.mock('@/lib/agent/tools/dashboard', () => ({
  executeValidateDashboardWidgets: vi.fn(async () => ({ dashboard_id: 'd-1', results: [], summary: {} })),
}));

const { buildCertificationPreAudit } = await import('./certification');
const { executeValidateDashboardWidgets } = await import('@/lib/agent/tools/dashboard');

describe('buildCertificationPreAudit', () => {
  it("logs the widgets' queries as the run's certification queries, on the run client's connection", async () => {
    const conn = { connectionId: 'finance' } as never;
    await buildCertificationPreAudit('d-1', conn, 'org-a', { userId: 'u-1', runId: 'r-1' });
    expect(executeValidateDashboardWidgets).toHaveBeenCalledWith({ dashboard_id: 'd-1' }, conn, 'org-a', {
      orgId: 'org-a',
      userId: 'u-1',
      purpose: 'certification',
      dashboardId: 'd-1',
      runId: 'r-1',
      connectionId: 'finance',
    });
  });

  it("runs the widgets on the run's connections, so a widget on another engine runs on its own", async () => {
    const connections = { list: [] } as never;
    await buildCertificationPreAudit('d-1', null, 'org-a', { userId: 'u-1', runId: 'r-1', connectionId: 'app_db' }, connections);
    expect(executeValidateDashboardWidgets).toHaveBeenLastCalledWith(
      { dashboard_id: 'd-1' },
      null,
      'org-a',
      expect.objectContaining({ purpose: 'certification', connectionId: 'app_db' }),
      'app_db',
      undefined,
      connections,
    );
  });
});
