import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DashboardFilterDefinition, DashboardSnapshot, DashboardWidget } from '@/types';

/**
 * Staleness of a standing certification (loadCertificationStaleness), whether
 * an edit revokes it (revokeCertificationIfChanged), what changed since a
 * lapsed one (loadCertificationLapse) and whether certifying again is allowed
 * (certificationStanding), over a mocked
 * DB: a select resolves to the rows queued for its table, and records its
 * WHERE and ORDER BY so a test can check what it asked for.
 */

const dialect = new PgDialect();

const rows = new Map<string, () => unknown[]>();
const reads = new Map<string, number>();
const updates: Record<string, unknown>[] = [];
const selects: { table: string; where?: SQL; orderBy: SQL[] }[] = [];
function chain(): unknown {
  let table: string | undefined;
  let select: (typeof selects)[number] | undefined;
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(table ? (rows.get(table)?.() ?? []) : []);
      if (prop === 'from') {
        return (t: Table) => {
          table = getTableName(t);
          reads.set(table, (reads.get(table) ?? 0) + 1);
          select = { table, orderBy: [] };
          selects.push(select);
          return proxy;
        };
      }
      if (prop === 'where') return (where: SQL) => { if (select) select.where = where; return proxy; };
      if (prop === 'orderBy') return (...orderBy: SQL[]) => { if (select) select.orderBy = orderBy; return proxy; };
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({
  db: {
    select: vi.fn(() => chain()),
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { updates.push(values); } }) }),
  },
}));
const orgSection = vi.hoisted(() => ({ value: undefined as unknown, readFor: [] as string[] }));
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (orgId: string) => {
    orgSection.readFor.push(orgId);
    return orgSection.value;
  },
}));

// Where a version's widgets saved with no connection ran (unsetSqlRanOnAt reads the org's config history).
const ranOnAt = vi.hoisted(() => ({ value: undefined as { id: string; type: 'snowflake' } | null | undefined, calls: 0 }));
vi.mock('@/lib/dashboard/version-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dashboard/version-manager')>()),
  unsetSqlRanOnAt: async () => {
    ranOnAt.calls++;
    return ranOnAt.value;
  },
}));

const {
  certificationForTests,
  certificationStanding,
  computeCertificationContentHash,
  loadCertificationLapse,
  loadCertificationStaleness,
  recertifyRestoredVersion,
  revokeCertificationIfChanged,
} = await import('./certification');
const { certificationContentHashBeforeConnections, widgetCertificationHash, widgetCertificationHashBeforeConnections } = await import('./certification-audit');
const { buildDashboardSnapshot } = await import('@/lib/dashboard/version-manager');
const { db } = await import('@/lib/db');

const CERTIFIED_AT = new Date('2026-07-01T00:00:00.000Z');
const BEFORE_DUE = new Date('2026-08-01T00:00:00.000Z');
const AFTER_DUE = new Date('2026-10-01T00:00:00.000Z');

const LIVE_WIDGET = {
  id: 'w1', dashboardId: 'd1', type: 'kpi', title: 'Users', config: { label: 'Users', value: 3 },
  position: { x: 0, y: 0, w: 3, h: 2 }, datasetId: null, query: 'select count(*) from users', queryParams: null,
  dataSource: null, connectionId: 'warehouse', sortOrder: 0, createdAt: CERTIFIED_AT, updatedAt: CERTIFIED_AT, dataUpdatedAt: null,
};

// connectionId: what the snapshot stores; undefined for one taken before W.8, which has no connection_id.
function snapshotOf(query: string, title = 'Revenue', connectionId?: string | null): DashboardSnapshot {
  const widget: DashboardWidget = {
    id: 'w1', dashboard_id: 'd1', type: 'kpi', title: 'Users', config: { label: 'Users', value: 1 },
    position: { x: 0, y: 0, w: 3, h: 2 }, dataset_id: null, query, query_params: null, data_source: null,
    ...(connectionId !== undefined && { connection_id: connectionId }),
    sort_order: 0, created_at: '', updated_at: '',
  };
  return {
    schema_version: 1,
    dashboard: { title, description: null, layout_config: { columns: 12, rowHeight: 80 }, filter_definitions: [], filter_values: {}, thumbnail: null },
    widgets: [widget],
  };
}

type StalenessDashboard = Parameters<typeof loadCertificationStaleness>[0];
type WidgetRow = Parameters<typeof loadCertificationStaleness>[1][number];
let dashboard: StalenessDashboard;

beforeEach(() => {
  dashboard = {
    id: 'd1', orgId: 'org-1', certifiedBy: 'owner-1', certifiedAt: CERTIFIED_AT, certifiedVersionId: 'v4',
    title: 'Revenue', filterDefinitions: [],
  };
  orgSection.value = { settings: { dashboardRecertifyAfterDays: 90 } };
  orgSection.readFor = [];
  ranOnAt.value = undefined;
  ranOnAt.calls = 0;
  rows.clear();
  reads.clear();
  updates.length = 0;
  selects.length = 0;
  certificationForTests.reset();
  rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from users') }]);
});

describe('loadCertificationStaleness', () => {
  it('is null for a dashboard that is not certified', async () => {
    dashboard.certifiedBy = null;
    expect(await loadCertificationStaleness(dashboard, [LIVE_WIDGET], AFTER_DUE)).toBeNull();
  });

  it('reports nothing stale for an unchanged certification inside its period', async () => {
    expect(await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE)).toEqual({
      edited: null,
      recertify_due_at: '2026-09-29T00:00:00.000Z',
      recertify_due: false,
    });
  });

  it('flags the certification as due once the period has passed', async () => {
    expect(await loadCertificationStaleness(dashboard, [LIVE_WIDGET], AFTER_DUE)).toMatchObject({ recertify_due: true });
  });

  it("reads the period from the dashboard's org", async () => {
    await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE);
    expect(orgSection.readFor).toEqual(['org-1']);
  });

  it('never comes due when the org set the period to 0', async () => {
    orgSection.value = { settings: { dashboardRecertifyAfterDays: 0 } };
    expect(await loadCertificationStaleness(dashboard, [LIVE_WIDGET], AFTER_DUE)).toMatchObject({ recertify_due_at: null, recertify_due: false });
  });

  it('counts widgets whose certified content changed since the certified version', async () => {
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from all_users') }]);
    expect((await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE))?.edited).toEqual({
      version_number: 4, changed_widgets: 1, added_widgets: 0, removed_widgets: 0, title_changed: false,
    });
  });

  it('counts a title changed since the certified version', async () => {
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from users', 'Old title') }]);
    expect((await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE))?.edited).toMatchObject({
      changed_widgets: 0, title_changed: true,
    });
  });

  it('compares a certification from before pinning with the version found for it', async () => {
    dashboard.certifiedVersionId = null;
    rows.set('dashboard_versions', () => [{ id: 'v3', versionNumber: 3, snapshot: snapshotOf('select count(*) from all_users') }]);
    expect((await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE))?.edited).toMatchObject({ version_number: 3 });
  });

  it('finds the version for a certification from before pinning as the newest one saved by the time it was certified', async () => {
    dashboard.certifiedVersionId = null;
    await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE);
    const [lookup] = selects.filter((s) => s.table === 'dashboard_versions');
    expect(lookup.where && dialect.sqlToQuery(lookup.where)).toMatchObject({
      sql: '("app"."dashboard_versions"."dashboard_id" = $1 and "app"."dashboard_versions"."created_at" <= $2)',
      params: ['d1', CERTIFIED_AT.toISOString()],
    });
    expect(lookup.orderBy.map((o) => dialect.sqlToQuery(o).sql)).toEqual(['"app"."dashboard_versions"."version_number" desc']);
  });

  it('reads the certified version once across polls', async () => {
    await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE);
    await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE);
    expect(reads.get('dashboard_versions')).toBe(1);
  });

  it('still compares each poll with the live widgets', async () => {
    await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE);
    const edited = { ...LIVE_WIDGET, query: 'select count(*) from all_users' };
    expect((await loadCertificationStaleness(dashboard, [edited], BEFORE_DUE))?.edited).toMatchObject({ changed_widgets: 1 });
  });

  it('counts a widget moved to another connection since the certified version', async () => {
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from users', 'Revenue', 'finance') }]);
    expect((await loadCertificationStaleness(dashboard, [{ ...LIVE_WIDGET, connectionId: 'finance' }], BEFORE_DUE))?.edited).toBeNull();
    expect((await loadCertificationStaleness(dashboard, [{ ...LIVE_WIDGET, connectionId: 'sales' }], BEFORE_DUE))?.edited).toMatchObject({ changed_widgets: 1 });
    expect((await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE))?.edited).toMatchObject({ changed_widgets: 1 });
  });

  it('ignores what a refresh rewrites (the KPI value)', async () => {
    const refreshed = { ...LIVE_WIDGET, config: { label: 'Users', value: 999 } };
    expect((await loadCertificationStaleness(dashboard, [refreshed], BEFORE_DUE))?.edited).toBeNull();
  });

  it('reports no edits when there is no version to compare with', async () => {
    rows.set('dashboard_versions', () => []);
    expect((await loadCertificationStaleness(dashboard, [LIVE_WIDGET], BEFORE_DUE))?.edited).toBeNull();
  });

  it('reports no edits against a version saved from the dashboard as it stands', async () => {
    // The snapshot the version manager stores, through a jsonb-like JSON round
    // trip, for widgets using every field the certification hash reads.
    const filterDefinitions: DashboardFilterDefinition[] = [
      { id: 'f1', label: 'Region', type: 'select', param_name: 'region', default_value: 'eu', required: false },
    ];
    const chart: WidgetRow = {
      ...LIVE_WIDGET, id: 'w2', type: 'chart', title: 'Signups', sortOrder: 1, query: null, queryParams: null,
      config: {
        type: 'line' as const, xAxis: 'day', yAxis: ['n'], data: [{ day: '2026-07-01', n: 4 }],
        granularity: { active: 'week', options: [{ key: 'week', label: 'Weekly', data: [], query: 'select week, n from signups where region = :region' }] },
      },
      dataSource: { kind: 'snowflake' as const, query: 'select day, n from signups where region = :region', queryParams: { region: 'region' } },
    };
    const legacy: WidgetRow = { ...LIVE_WIDGET, queryParams: { region: 'region' }, query: 'select count(*) from users where region = :region' };
    const live = [legacy, chart];
    rows.set('dashboards', () => [{
      ...dashboard, description: null, layoutConfig: { columns: 12, rowHeight: 80 }, filterDefinitions,
      filterValues: {}, thumbnail: null,
    }]);
    rows.set('dashboard_widgets', () => live);
    const snapshot = JSON.parse(JSON.stringify(await buildDashboardSnapshot('d1', 'org-1')));
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot }]);

    expect((await loadCertificationStaleness({ ...dashboard, filterDefinitions }, live, BEFORE_DUE))?.edited).toBeNull();
  });
});

// Moving certified SQL to another connection revokes, by whichever path it moved.
describe('revokeCertificationIfChanged', () => {
  const FINANCE = { ...LIVE_WIDGET, connectionId: 'finance' };
  let live: WidgetRow[];
  let certifiedContentHash: string | null;

  beforeEach(() => {
    live = [FINANCE];
    certifiedContentHash = null;
    rows.set('dashboards', () => [{ ...dashboard, certifiedContentHash }]);
    rows.set('dashboard_widgets', () => live);
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from users', 'Revenue', 'finance') }]);
  });

  const certifyAsItStands = async () => {
    certifiedContentHash = await computeCertificationContentHash('d1', 'org-1');
  };
  // As a certification made before the hash covered bound connections stored it.
  const certifyAsBefore = () => {
    certifiedContentHash = certificationContentHashBeforeConnections(live, [], 'Revenue');
  };

  it('keeps a certification whose widgets did not change', async () => {
    await certifyAsItStands();
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
    expect(updates).toEqual([]);
  });

  it('revokes when a certified widget moves to another connection', async () => {
    await certifyAsItStands();
    live = [{ ...FINANCE, connectionId: 'sales' }];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
    expect(updates).toEqual([expect.objectContaining({ certifiedBy: null, certifiedContentHash: null, certifiedVersionId: null })]);
  });

  it("revokes when a certified widget moves onto or off 'warehouse'", async () => {
    await certifyAsItStands();
    live = [LIVE_WIDGET];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);

    live = [LIVE_WIDGET];
    certificationForTests.reset();
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from users') }]);
    await certifyAsItStands();
    live = [FINANCE];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
  });

  it('keeps a certification stored before connections were covered while its widgets run where the certified version did', async () => {
    certifyAsBefore();
    expect(await computeCertificationContentHash('d1', 'org-1')).not.toBe(certifiedContentHash);
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
    expect(updates).toEqual([]);
  });

  it('keeps one stored before connections were covered, on a pre-W.8 version, for a widget on the backfilled connection', async () => {
    live = [LIVE_WIDGET];
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from users') }]);
    certifyAsBefore();
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
  });

  it('revokes one stored before connections were covered once a widget moved away from where the certified version ran it', async () => {
    certifyAsBefore();
    live = [{ ...FINANCE, connectionId: 'sales' }];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);

    live = [FINANCE];
    certificationForTests.reset();
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, snapshot: snapshotOf('select count(*) from users') }]);
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
  });

  it("revokes one stored before connections were covered once a widget moved onto 'warehouse' or no connection", async () => {
    certifyAsBefore();
    live = [LIVE_WIDGET];
    expect(await computeCertificationContentHash('d1', 'org-1')).toBe(certifiedContentHash);
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);

    live = [{ ...FINANCE, connectionId: null }];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
  });

  it('keeps one on a widget without a connection when no version tells where it ran', async () => {
    live = [{ ...FINANCE, connectionId: null }];
    certifyAsBefore();
    rows.set('dashboard_versions', () => []);
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
  });

  it('revokes one stored before connections were covered when no version tells where its widgets ran', async () => {
    certifyAsBefore();
    rows.set('dashboard_versions', () => []);
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
  });

  it('revokes one stored before connections were covered when its content changed too', async () => {
    certifyAsBefore();
    live = [{ ...FINANCE, query: 'select count(*) from all_users' }];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
  });

  it('leaves a certification from before reviews (no stored hash) alone', async () => {
    live = [{ ...FINANCE, connectionId: 'sales' }];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
    expect(updates).toEqual([]);
  });

  // The unbind revokes in its own transaction, the one that sees the widgets it just wrote.
  it('reads and revokes with the transaction it is given', async () => {
    await certifyAsItStands();
    live = [{ ...FINANCE, connectionId: 'unbound:finance' }];
    const txUpdates: Record<string, unknown>[] = [];
    const tx = {
      select: vi.fn(() => chain()),
      update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { txUpdates.push(values); } }) }),
      execute: vi.fn(),
    };
    vi.mocked(db.select).mockClear();
    expect(await revokeCertificationIfChanged('d1', 'org-1', tx as never)).toBe(true);
    expect(tx.select).toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    expect(txUpdates).toEqual([expect.objectContaining({ certifiedBy: null, certifiedContentHash: null, certifiedVersionId: null })]);
  });

  it('revokes one stored before connections were covered once a widget is unbound', async () => {
    certifyAsBefore();
    live = [{ ...FINANCE, connectionId: 'unbound:finance' }];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
  });
});

describe('certificationStanding', () => {
  const certified = { certifiedBy: 'owner-1', certifiedAt: CERTIFIED_AT, certifiedContentHash: 'h1' };
  // Due 90 days after CERTIFIED_AT, on 2026-09-29. The review the
  // certification was made from, one run during its period, and one run once
  // it came due.
  const original = { createdAt: new Date('2026-06-30T00:00:00.000Z') };
  const duringPeriod = { createdAt: new Date('2026-07-02T00:00:00.000Z') };
  const rerun = { createdAt: new Date('2026-09-30T00:00:00.000Z') };
  const current = { alreadyCertified: true, renewalNeedsNewReview: false };
  const renewable = { alreadyCertified: false, renewalNeedsNewReview: false };
  const needsNewReview = { alreadyCertified: false, renewalNeedsNewReview: true };

  it('is already certified for a standing certification of the current content inside its period', async () => {
    expect(await certificationStanding(certified, 'h1', duringPeriod, 'org-1', BEFORE_DUE)).toEqual(current);
  });

  it('allows renewal once the certification has come due, with a review run after it', async () => {
    expect(await certificationStanding(certified, 'h1', rerun, 'org-1', AFTER_DUE)).toEqual(renewable);
  });

  it('needs a new review once the certification has come due, for the review it was made from', async () => {
    expect(await certificationStanding(certified, 'h1', original, 'org-1', AFTER_DUE)).toEqual(needsNewReview);
  });

  it('needs a new review once the certification has come due, for a review run before it came due', async () => {
    expect(await certificationStanding(certified, 'h1', duringPeriod, 'org-1', AFTER_DUE)).toEqual(needsNewReview);
  });

  it('allows renewal once the certification has come due, with a review run at the moment it came due', async () => {
    expect(await certificationStanding(certified, 'h1', { createdAt: new Date('2026-09-29T00:00:00.000Z') }, 'org-1', AFTER_DUE)).toEqual(renewable);
  });

  it('blocks nothing when the content changed since certification', async () => {
    expect(await certificationStanding(certified, 'h2', original, 'org-1', BEFORE_DUE)).toEqual(renewable);
  });

  it('blocks nothing for a certification from before reviews (no stored hash)', async () => {
    expect(await certificationStanding({ ...certified, certifiedContentHash: null }, 'h1', original, 'org-1', BEFORE_DUE)).toEqual(renewable);
  });

  it("reads the period from the dashboard's org", async () => {
    await certificationStanding(certified, 'h1', duringPeriod, 'org-1', BEFORE_DUE);
    expect(orgSection.readFor).toEqual(['org-1']);
  });

  it('blocks nothing for an uncertified dashboard', async () => {
    expect(await certificationStanding({ ...certified, certifiedBy: null }, 'h1', original, 'org-1', BEFORE_DUE)).toEqual(renewable);
  });
});

describe('recertifyRestoredVersion', () => {
  const REVIEW_CREATED_AT = new Date('2026-06-30T00:00:00.000Z');
  const REVIEW_COMPLETED_AT = new Date('2026-06-30T00:10:00.000Z');
  let review: Record<string, unknown>;

  beforeEach(async () => {
    rows.set('dashboards', () => [{ title: 'Revenue', filterDefinitions: [] }]);
    rows.set('dashboard_widgets', () => [LIVE_WIDGET]);
    const contentHash = await computeCertificationContentHash('d1', 'org-1');
    rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, certifiedReviewId: 'r1', snapshot: snapshotOf('select count(*) from users', 'Revenue', 'warehouse') }]);
    review = {
      id: 'r1', status: 'passed', contentHash, requestedBy: 'owner-1',
      createdAt: REVIEW_CREATED_AT, completedAt: REVIEW_COMPLETED_AT,
    };
    rows.set('dashboard_certification_reviews', () => [review]);
  });

  it('dates the restored certification from its review, so a restore does not renew it', async () => {
    expect(await recertifyRestoredVersion('d1', 'v4', 'org-1')).toBe(true);
    expect(updates.at(-1)).toMatchObject({ certifiedReviewId: 'r1', certifiedAt: REVIEW_COMPLETED_AT });
  });

  it('dates the restored certification from when its review started when it has no completion time', async () => {
    review.completedAt = null;
    expect(await recertifyRestoredVersion('d1', 'v4', 'org-1')).toBe(true);
    expect(updates.at(-1)).toMatchObject({ certifiedReviewId: 'r1', certifiedAt: REVIEW_CREATED_AT });
  });

  it('re-certifies from a review stored before connections were covered when the widgets run where the version did', async () => {
    rows.set('dashboard_widgets', () => [{ ...LIVE_WIDGET, connectionId: 'finance' }]);
    rows.set('dashboard_versions', () => [
      { id: 'v4', versionNumber: 4, certifiedReviewId: 'r1', snapshot: snapshotOf('select count(*) from users', 'Revenue', 'finance') },
    ]);
    review.contentHash = certificationContentHashBeforeConnections([{ ...LIVE_WIDGET, connectionId: 'finance' }], [], 'Revenue');
    expect(await recertifyRestoredVersion('d1', 'v4', 'org-1')).toBe(true);
  });

  it('does not re-certify when the restore left a widget on another connection than the certified one', async () => {
    rows.set('dashboard_widgets', () => [{ ...LIVE_WIDGET, connectionId: 'finance' }]);
    review.contentHash = await computeCertificationContentHash('d1', 'org-1');
    rows.set('dashboard_widgets', () => [{ ...LIVE_WIDGET, connectionId: 'sales' }]);
    expect(await recertifyRestoredVersion('d1', 'v4', 'org-1')).toBe(false);
  });

  // A restore that unbinds a widget whose connection is gone must not certify it again.
  it('does not re-certify when the restore left a widget unbound', async () => {
    rows.set('dashboard_widgets', () => [{ ...LIVE_WIDGET, connectionId: 'finance' }]);
    review.contentHash = await computeCertificationContentHash('d1', 'org-1');
    rows.set('dashboard_widgets', () => [{ ...LIVE_WIDGET, connectionId: 'unbound:snowflake:finance' }]);
    const writes = updates.length;
    expect(await recertifyRestoredVersion('d1', 'v4', 'org-1')).toBe(false);
    expect(updates).toHaveLength(writes);
  });
});

// A review stored before the hash covered bound connections holds each widget's hash without them.
describe('loadCertificationLapse', () => {
  const FINANCE = { ...LIVE_WIDGET, connectionId: 'finance' };
  let live: WidgetRow[];
  let storedHash: string;

  beforeEach(() => {
    live = [FINANCE];
    storedHash = widgetCertificationHashBeforeConnections(FINANCE, []);
    rows.set('dashboards', () => [{ certifiedBy: null, title: 'Revenue', filterDefinitions: [] }]);
    rows.set('dashboard_widgets', () => live);
    rows.set('dashboard_versions', () => [
      { id: 'v4', versionNumber: 4, certifiedReviewId: 'r1', snapshot: snapshotOf('select count(*) from users', 'Revenue', 'finance') },
    ]);
    rows.set('dashboard_certification_reviews', () => [{ preAudit: [{ widget_id: 'w1', widget_hash: storedHash }], dashboardTitle: 'Revenue' }]);
  });

  it('counts nothing changed for a widget that runs where the certified version ran it', async () => {
    expect(widgetCertificationHash(FINANCE, [])).not.toBe(storedHash);
    expect(await loadCertificationLapse('d1', 'org-1')).toMatchObject({ version_number: 4, changed_widgets: 0, added_widgets: 0, removed_widgets: 0 });
  });

  it('counts a widget moved to another connection since the certified version', async () => {
    live = [{ ...FINANCE, connectionId: 'sales' }];
    expect(await loadCertificationLapse('d1', 'org-1')).toMatchObject({ changed_widgets: 1 });
    live = [LIVE_WIDGET];
    expect(await loadCertificationLapse('d1', 'org-1')).toMatchObject({ changed_widgets: 1 });
  });

  it('counts a widget whose content changed', async () => {
    live = [{ ...FINANCE, query: 'select count(*) from all_users' }];
    expect(await loadCertificationLapse('d1', 'org-1')).toMatchObject({ changed_widgets: 1 });
  });

  it('counts nothing changed against a review stored since, without reading the version', async () => {
    storedHash = widgetCertificationHash(FINANCE, []);
    expect(await loadCertificationLapse('d1', 'org-1')).toMatchObject({ changed_widgets: 0 });
    expect(reads.get('dashboard_versions')).toBe(1);
  });
});

// A widget saved while it followed the default is snapshotted with no connection; a save that moves
// the default, the one-time pin or a restore later binds the live row to the connection it ran on.
describe('a widget the certified version stores with no connection', () => {
  const UNSET = { ...LIVE_WIDGET, connectionId: null };
  const PINNED = { ...LIVE_WIDGET, connectionId: 'finance' };
  let live: WidgetRow[];
  let certifiedContentHash: string | null;

  beforeEach(() => {
    live = [UNSET];
    certifiedContentHash = certificationContentHashBeforeConnections([UNSET], [], 'Revenue');
    ranOnAt.value = { id: 'finance', type: 'snowflake' };
    rows.set('dashboards', () => [{ ...dashboard, certifiedContentHash }]);
    rows.set('dashboard_widgets', () => live);
    rows.set('dashboard_versions', () => [
      { id: 'v4', versionNumber: 4, certifiedReviewId: 'r1', snapshot: snapshotOf('select count(*) from users', 'Revenue', null) },
    ]);
  });

  it('keeps the certification once the live row is bound to the connection it ran on', async () => {
    live = [PINNED];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
    expect(updates).toEqual([]);
  });

  it('revokes it once the live row is bound to another connection, or where it ran is not known', async () => {
    live = [{ ...PINNED, connectionId: 'sales' }];
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);

    live = [PINNED];
    ranOnAt.value = undefined;
    certificationForTests.reset();
    expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
  });

  it('reports no edit for the bound live row, and one for a row bound elsewhere', async () => {
    live = [PINNED];
    expect((await loadCertificationStaleness(dashboard, live, BEFORE_DUE))?.edited).toBeNull();
    expect((await loadCertificationStaleness(dashboard, [UNSET], BEFORE_DUE))?.edited).toBeNull();
    expect((await loadCertificationStaleness(dashboard, [{ ...PINNED, connectionId: 'sales' }], BEFORE_DUE))?.edited).toMatchObject({ changed_widgets: 1 });
    expect(ranOnAt.calls).toBe(1);
  });

  it('re-certifies a restore that bound the widget to the connection it ran on', async () => {
    live = [PINNED];
    rows.set('dashboard_certification_reviews', () => [{
      id: 'r1', status: 'passed', contentHash: certifiedContentHash, requestedBy: 'owner-1', createdAt: CERTIFIED_AT, completedAt: CERTIFIED_AT,
    }]);
    expect(await recertifyRestoredVersion('d1', 'v4', 'org-1')).toBe(true);
  });

  it('counts nothing changed in the lapse for the bound live row', async () => {
    live = [PINNED];
    rows.set('dashboards', () => [{ certifiedBy: null, title: 'Revenue', filterDefinitions: [] }]);
    rows.set('dashboard_certification_reviews', () => [{ preAudit: [{ widget_id: 'w1', widget_hash: widgetCertificationHash(UNSET, []) }], dashboardTitle: 'Revenue' }]);
    expect(await loadCertificationLapse('d1', 'org-1')).toMatchObject({ changed_widgets: 0 });
    live = [{ ...PINNED, connectionId: 'sales' }];
    expect(await loadCertificationLapse('d1', 'org-1')).toMatchObject({ changed_widgets: 1 });
  });

  // Review on #881: a certification stored since names the other widget's bound connection, so neither
  // form of the live hash matches it until the pinned widget is taken as the version holds it.
  describe('next to a widget bound to another connection', () => {
    const SALES = { ...LIVE_WIDGET, id: 'w2', title: 'Orders', query: 'select count(*) from orders', connectionId: 'sales' };
    const mixedSnapshot = (): DashboardSnapshot => {
      const snapshot = snapshotOf('select count(*) from users', 'Revenue', null);
      const [unset] = snapshot.widgets;
      return { ...snapshot, widgets: [unset, { ...unset, id: 'w2', title: 'Orders', query: 'select count(*) from orders', connection_id: 'sales' }] };
    };

    beforeEach(async () => {
      rows.set('dashboard_versions', () => [{ id: 'v4', versionNumber: 4, certifiedReviewId: 'r1', snapshot: mixedSnapshot() }]);
      live = [UNSET, SALES];
      certifiedContentHash = await computeCertificationContentHash('d1', 'org-1');
    });

    it('keeps the certification once the unset widget is bound to the connection it ran on', async () => {
      live = [PINNED, SALES];
      expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
      expect(updates).toEqual([]);
      expect((await loadCertificationStaleness(dashboard, live, BEFORE_DUE))?.edited).toBeNull();
    });

    it('re-certifies a restore that bound the unset widget to the connection it ran on', async () => {
      live = [PINNED, SALES];
      rows.set('dashboard_certification_reviews', () => [{
        id: 'r1', status: 'passed', contentHash: certifiedContentHash, requestedBy: 'owner-1', createdAt: CERTIFIED_AT, completedAt: CERTIFIED_AT,
      }]);
      expect(await recertifyRestoredVersion('d1', 'v4', 'org-1')).toBe(true);
    });

    it('revokes it once either widget moved', async () => {
      live = [{ ...PINNED, connectionId: 'marketing' }, SALES];
      expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
      live = [PINNED, { ...SALES, connectionId: 'warehouse' }];
      expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
      live = [PINNED, { ...SALES, connectionId: 'finance' }];
      expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
    });

    it('revokes one stored before connections were covered once the bound widget moved off', async () => {
      certifiedContentHash = certificationContentHashBeforeConnections([UNSET, SALES], [], 'Revenue');
      live = [PINNED, SALES];
      expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(false);
      live = [PINNED, { ...SALES, connectionId: 'warehouse' }];
      expect(await revokeCertificationIfChanged('d1', 'org-1')).toBe(true);
    });
  });
});
