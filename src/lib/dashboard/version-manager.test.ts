import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { ChartConfig, DashboardSnapshot, DashboardWidget, KPIConfig, TableData } from '@/types';

/**
 * What counts as an authored change to a dashboard: refreshed rows and figures
 * (the rows of a grain with a query, the values of an aggregate with one) are
 * not, so a refresh neither makes a restore capture "unsaved manual edits" nor
 * reads as "widgets updated". Rows and values that no query rewrites are.
 * restoreDashboardVersion runs over a mocked DB: a select resolves to the rows
 * queued for its table, and writes are recorded once committed: a transaction's
 * only when its callback resolves.
 */

type Fields = Record<string, unknown> | undefined;
const rows = new Map<string, (fields: Fields) => unknown[]>();
const inserts: { table: string; values: unknown }[] = [];
const deletes: string[] = [];
const updates: string[] = [];
// Bound parameters of each raw statement (the prune).
const executed: unknown[][] = [];
// Set to a table to make the next inserts into it fail, as a key collision or dropped connection would.
const failingInsert = vi.hoisted(() => ({ table: '', error: undefined as unknown }));
function chain(resolveRows: () => unknown[]): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          try {
            resolve(resolveRows());
          } catch (error) {
            reject(error);
          }
        };
      }
      return () => proxy;
    },
  });
  return proxy;
}
function select(fields: Fields): unknown {
  let table = '';
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(rows.get(table)?.(fields) ?? []);
      if (prop === 'from') return (t: Table) => ((table = getTableName(t)), proxy);
      return () => proxy;
    },
  });
  return proxy;
}
interface Writes { inserts: typeof inserts; deletes: string[]; updates: string[] }
function writer(log: Writes) {
  return {
    select: (fields?: Record<string, unknown>) => select(fields),
    insert: (t: Table) => ({
      values: (values: unknown) => {
        if (failingInsert.table === getTableName(t)) {
          return chain(() => { throw failingInsert.error ?? new Error(`duplicate key value violates unique constraint "${failingInsert.table}_pkey"`); });
        }
        log.inserts.push({ table: getTableName(t), values });
        return chain(() => [{ id: 'safety-version' }]);
      },
    }),
    update: (t: Table) => (log.updates.push(getTableName(t)), chain(() => [])),
    delete: (t: Table) => (log.deletes.push(getTableName(t)), chain(() => [])),
    execute: async (query: SQL) => (executed.push(new PgDialect().sqlToQuery(query).params), []),
  };
}
vi.mock('@/lib/db', () => ({
  db: {
    ...writer({ inserts, deletes, updates }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const pending: Writes = { inserts: [], deletes: [], updates: [] };
      const result = await fn(writer(pending));
      inserts.push(...pending.inserts);
      deletes.push(...pending.deletes);
      updates.push(...pending.updates);
      return result;
    },
  },
}));

// The org's connections a restored widget may stay bound to.
const orgConnections = vi.hoisted(() => ({
  error: undefined as unknown,
  list: [
    { id: 'warehouse', type: 'snowflake', label: 'Warehouse', default: true, enabled: true },
    { id: 'finance', type: 'snowflake', label: 'Finance', default: false, enabled: true },
  ],
}));
vi.mock('@/lib/warehouse/connections', () => ({
  listPortableConnections: async () => {
    if (orgConnections.error) throw orgConnections.error;
    return orgConnections.list;
  },
}));

// The mocked DB ignores filters, so any org will do.
const ORG_ID = 'org-1';

const { ConnectionsUnreadableError, computeChangeSummary, computeDashboardFingerprint, fingerprintsEqual, restoreDashboardVersion, snapshotsEqual, VersionWidgetsTakenError } =
  await import('./version-manager');
const { OrgConfigError } = await import('@/lib/org-config/loader');

function chartConfig(day: number, week: number, total: number, weekQuery = 'select week'): ChartConfig {
  return {
    type: 'bar',
    data: [{ day: '2026-01-01', users: day }],
    xAxis: 'day',
    yAxis: 'users',
    granularity: {
      active: 'day',
      options: [
        { key: 'day', label: 'Daily', query: 'select day', data: [{ day: '2026-01-01', users: day }] },
        { key: 'week', label: 'Weekly', query: weekQuery, data: [{ day: '2025-12-29', users: week }] },
      ],
    },
    aggregate: { label: 'Total', query: 'select total', values: { users: total } },
  };
}

// The weekly grain and the aggregate hold hand-entered figures: no query re-runs them.
function inlineChartConfig(day: number, week: number, total: number): ChartConfig {
  const config = chartConfig(day, week, total);
  return {
    ...config,
    granularity: {
      active: 'day',
      options: config.granularity!.options.map(({ query, ...o }) => (o.key === 'week' ? o : { ...o, query })),
    },
    aggregate: { label: 'Total', values: { users: total } },
  };
}

function snapshot(config: ChartConfig, title?: string): DashboardSnapshot {
  return snapshotOf('chart', config, title);
}

function tableSnapshot(columns: string[], users: number): DashboardSnapshot {
  const config: TableData = { columns, rows: [{ day: '2026-01-01', users, region: 'EU' }], searchColumn: 'region' };
  return snapshotOf('table', config);
}

function snapshotOf(type: DashboardWidget['type'], config: DashboardWidget['config'], title = 'Revenue'): DashboardSnapshot {
  const widget = {
    id: 'w1', dashboard_id: 'd1', type, title: 'Users', config,
    position: { x: 0, y: 0, w: 6, h: 4 }, dataset_id: null, query: 'select day', query_params: null,
    data_source: null, sort_order: 0, created_at: '', updated_at: '',
  } satisfies DashboardWidget;
  return {
    schema_version: 1,
    dashboard: { title, description: null, layout_config: { columns: 12, rowHeight: 80 }, filter_definitions: [], filter_values: {}, thumbnail: null },
    widgets: [widget],
  };
}

// No query or data source: a refresh skips the widget, so all of its config is authored.
function inlineSnapshot(type: DashboardWidget['type'], config: DashboardWidget['config']): DashboardSnapshot {
  const s = snapshotOf(type, config);
  return { ...s, widgets: s.widgets.map((w) => ({ ...w, query: null })) };
}

// A metric reduces the source's rows to the value alone; a refresh never writes its comparison.
function metricKpiSnapshot(value: number, comparisonValue: number): DashboardSnapshot {
  const config: KPIConfig = { label: 'Users', value, comparisonValue, metric: { aggregation: 'count' } };
  return snapshotOf('kpi', config);
}

// An aggregate with a query on a widget that a refresh skips: nothing re-runs it.
function unrefreshedAggregateSnapshot(total: number): DashboardSnapshot {
  const config: ChartConfig = {
    type: 'bar', xAxis: 'day', yAxis: 'users', data: [],
    aggregate: { label: 'Total', query: 'select total', values: { users: total } },
  };
  return inlineSnapshot('chart', config);
}

const AUTHORED = snapshot(chartConfig(1, 7, 30));
const REFRESHED = snapshot(chartConfig(2, 9, 41));

function dashboardRow(s: DashboardSnapshot) {
  const d = s.dashboard;
  return {
    id: 'd1', title: d.title, description: d.description, layoutConfig: d.layout_config,
    filterDefinitions: d.filter_definitions, filterValues: d.filter_values, thumbnail: d.thumbnail,
    activeVersionId: 'v-active',
  };
}
function widgetRows(s: DashboardSnapshot) {
  return s.widgets.map((w) => ({
    id: w.id, dashboardId: w.dashboard_id, type: w.type, title: w.title, config: w.config,
    position: w.position, datasetId: w.dataset_id, query: w.query, queryParams: w.query_params,
    dataSource: w.data_source, sortOrder: w.sort_order, createdAt: null, updatedAt: null,
  }));
}
function setLive(live: DashboardSnapshot) {
  rows.set('dashboards', () => [dashboardRow(live)]);
  rows.set('dashboard_widgets', () => widgetRows(live));
}

beforeEach(() => {
  rows.clear();
  inserts.length = 0;
  deletes.length = 0;
  updates.length = 0;
  executed.length = 0;
});

describe('snapshotsEqual', () => {
  it('treats a refresh of a granular chart with an aggregate as no change', () => {
    expect(snapshotsEqual(AUTHORED, REFRESHED)).toBe(true);
  });

  it('treats an edited grain query as a change', () => {
    expect(snapshotsEqual(AUTHORED, snapshot(chartConfig(1, 7, 30, 'select week_v2')))).toBe(false);
  });

  it('compares a chart whose granularity has no options instead of throwing', () => {
    const noOptions = { ...chartConfig(1, 7, 30), granularity: { active: 'day' } } as unknown as ChartConfig;
    expect(snapshotsEqual(snapshot(noOptions), snapshot(noOptions))).toBe(true);
  });

  it('treats edited rows of a grain without a query as a change', () => {
    expect(snapshotsEqual(snapshot(inlineChartConfig(1, 7, 30)), snapshot(inlineChartConfig(1, 8, 30)))).toBe(false);
  });

  it('treats edited values of an aggregate without a query as a change', () => {
    expect(snapshotsEqual(snapshot(inlineChartConfig(1, 7, 30)), snapshot(inlineChartConfig(1, 7, 31)))).toBe(false);
  });

  it('treats a refresh of the queried grain of a chart with an inline grain as no change', () => {
    expect(snapshotsEqual(snapshot(inlineChartConfig(1, 7, 30)), snapshot(inlineChartConfig(2, 7, 30)))).toBe(true);
  });

  it("treats an edit to an inline KPI's value as a change", () => {
    expect(snapshotsEqual(inlineSnapshot('kpi', { label: 'Users', value: 3 }), inlineSnapshot('kpi', { label: 'Users', value: 4 }))).toBe(false);
  });

  it("treats a refresh of a metric KPI's value as no change", () => {
    expect(snapshotsEqual(metricKpiSnapshot(3, 2), metricKpiSnapshot(9, 2))).toBe(true);
  });

  it("treats an edit to a metric KPI's comparison value as a change", () => {
    expect(snapshotsEqual(metricKpiSnapshot(3, 2), metricKpiSnapshot(3, 5))).toBe(false);
  });

  it('treats edited figures of an aggregate that no refresh re-runs as a change', () => {
    expect(snapshotsEqual(unrefreshedAggregateSnapshot(30), unrefreshedAggregateSnapshot(31))).toBe(false);
  });

  it('treats a column hidden from a table as a change', () => {
    expect(snapshotsEqual(tableSnapshot(['day', 'users', 'region'], 5), tableSnapshot(['day', 'users'], 5))).toBe(false);
  });

  it("treats a refresh that resets a table's columns to a new result shape as no change", () => {
    expect(snapshotsEqual(tableSnapshot(['signup_day'], 5), tableSnapshot(['day', 'users', 'region'], 8))).toBe(true);
  });

  const onConnection = (s: DashboardSnapshot, connection_id: string | null | undefined) =>
    ({ ...s, widgets: s.widgets.map((w) => ({ ...w, connection_id })) });

  it("treats a change of a widget's connection as a change", () => {
    expect(snapshotsEqual(onConnection(AUTHORED, 'sales'), onConnection(AUTHORED, 'finance'))).toBe(false);
  });

  it('treats a snapshot from before W.8 as equal to the backfilled widget', () => {
    expect(snapshotsEqual(onConnection(AUTHORED, undefined), onConnection(AUTHORED, 'warehouse'))).toBe(true);
    expect(snapshotsEqual(onConnection(AUTHORED, undefined), onConnection(AUTHORED, 'finance'))).toBe(false);
  });
});

describe('fingerprintsEqual', () => {
  async function fingerprintOf(s: DashboardSnapshot) {
    setLive(s);
    return computeDashboardFingerprint('d1', ORG_ID);
  }

  it('treats a refresh during a run as no change', async () => {
    expect(fingerprintsEqual(await fingerprintOf(AUTHORED), await fingerprintOf(REFRESHED))).toBe(true);
  });

  it('treats a column hidden from a table during a run as a change', async () => {
    const before = await fingerprintOf(tableSnapshot(['day', 'users', 'region'], 5));
    expect(fingerprintsEqual(before, await fingerprintOf(tableSnapshot(['day', 'users'], 5)))).toBe(false);
  });
});

describe('computeChangeSummary', () => {
  it('reports no visible changes for a refresh of a granular chart', () => {
    expect(computeChangeSummary(AUTHORED, REFRESHED)).toBe('No visible changes');
  });

  it('counts a widget whose grain query was edited as updated', () => {
    expect(computeChangeSummary(AUTHORED, snapshot(chartConfig(2, 9, 41, 'select week_v2')))).toBe('1 widget updated');
  });

  it('counts a table whose shown columns were edited as updated', () => {
    expect(computeChangeSummary(tableSnapshot(['day', 'users', 'region'], 5), tableSnapshot(['day', 'users'], 5))).toBe('1 widget updated');
  });

  it('reports no visible changes for a refresh of a table with curated columns', () => {
    expect(computeChangeSummary(tableSnapshot(['day', 'users'], 5), tableSnapshot(['day', 'users'], 8))).toBe('No visible changes');
  });

  it('reports no visible changes for a refresh that resets a table\'s columns to a new result shape', () => {
    expect(computeChangeSummary(tableSnapshot(['signup_day'], 5), tableSnapshot(['day', 'users', 'region'], 8))).toBe('No visible changes');
  });

  it('counts a table switched from curated columns to all of them as updated', () => {
    expect(computeChangeSummary(tableSnapshot(['day', 'users'], 5), tableSnapshot(['day', 'users', 'region'], 5))).toBe('1 widget updated');
  });

  it('reports no visible changes for a refresh that resets a table\'s columns to a result whose rows have uneven keys', () => {
    const before = snapshotOf('table', { columns: ['signup_day'], rows: [] });
    const after = snapshotOf('table', {
      columns: ['day', 'users', 'region'],
      rows: [{ day: '2026-01-01', users: 5 }, { day: '2026-01-02', users: 8, region: 'EU' }],
    });
    expect(computeChangeSummary(before, after)).toBe('No visible changes');
  });

  // With no rows the result's columns are unknown, so any columns could be a
  // refresh's; the version diff shows no change either.
  it('reports no visible changes for a columns change on a table whose result has no rows', () => {
    const before = snapshotOf('table', { columns: ['signup_day'], rows: [] });
    const after = snapshotOf('table', { columns: ['day', 'users'], rows: [] });
    expect(computeChangeSummary(before, after)).toBe('No visible changes');
  });

  it("counts a widget whose inline KPI value was edited as updated", () => {
    expect(computeChangeSummary(inlineSnapshot('kpi', { label: 'Users', value: 3 }), inlineSnapshot('kpi', { label: 'Users', value: 4 }))).toBe('1 widget updated');
  });
});

describe('restoreDashboardVersion', () => {
  function setActive(active: DashboardSnapshot) {
    rows.set('dashboard_versions', (fields) => {
      if (fields && 'maxVersion' in fields) return [{ maxVersion: 3 }];
      if (fields && 'snapshot' in fields) return [{ snapshot: active }];
      return [{ id: 'v-target', dashboardId: 'd1', snapshot: active }];
    });
  }

  beforeEach(() => {
    setActive(AUTHORED);
  });

  it('captures no safety version when the live dashboard was only refreshed', async () => {
    setLive(REFRESHED);
    const result = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(result?.safetyVersionId).toBeNull();
    expect(inserts.filter((i) => i.table === 'dashboard_versions')).toEqual([]);
  });

  it('captures a safety version of a hand edit made after the active version', async () => {
    setLive(snapshot(chartConfig(2, 9, 41), 'Revenue (edited)'));
    const result = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(result?.safetyVersionId).toBe('safety-version');
    expect(inserts.filter((i) => i.table === 'dashboard_versions')).toHaveLength(1);
  });

  it('captures a safety version of hand-edited rows in a grain without a query', async () => {
    setActive(snapshot(inlineChartConfig(1, 7, 30)));
    setLive(snapshot(inlineChartConfig(1, 8, 30)));
    const result = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(result?.safetyVersionId).toBe('safety-version');
  });

  it('captures a safety version of a column hidden from a table', async () => {
    setActive(tableSnapshot(['day', 'users', 'region'], 5));
    setLive(tableSnapshot(['day', 'users'], 5));
    const result = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(result?.safetyVersionId).toBe('safety-version');
  });

  // The delete, insert and dashboard update commit together or not at all.
  it("leaves the live widgets and the active version as they were when the widget insert fails", async () => {
    setLive(snapshot(chartConfig(2, 9, 41), 'Revenue (edited)'));
    failingInsert.table = 'dashboard_widgets';
    try {
      await expect(restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID)).rejects.toThrow('dashboard_widgets_pkey');
    } finally {
      failingInsert.table = '';
    }
    expect(deletes).toEqual([]);
    expect(updates).toEqual([]);
    // The safety version of the hand edit is written before the swap and kept: it only adds history.
    expect(inserts.map((i) => i.table)).toEqual(['dashboard_versions']);
  });

  // The live state a failed restore left is already saved, and its capture never prunes the target.
  it('captures one safety version over two failed restores in a row, protecting the target from the prune', async () => {
    const edited = snapshot(chartConfig(2, 9, 41), 'Revenue (edited)');
    setLive(edited);
    rows.set('dashboard_versions', (fields) => {
      if (fields && 'maxVersion' in fields) return [{ maxVersion: 3 }];
      // The newest safety version: the one the first restore wrote, once it has.
      if (fields && 'id' in fields) {
        const safety = inserts.find((i) => i.table === 'dashboard_versions');
        return safety ? [{ id: 'safety-version', snapshot: (safety.values as { snapshot: DashboardSnapshot }).snapshot }] : [];
      }
      if (fields && 'snapshot' in fields) return [{ snapshot: AUTHORED }];
      return [{ id: 'v-target', dashboardId: 'd1', snapshot: AUTHORED }];
    });
    failingInsert.table = 'dashboard_widgets';
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID)).rejects.toThrow('dashboard_widgets_pkey');
      }
    } finally {
      failingInsert.table = '';
    }
    expect(inserts.filter((i) => i.table === 'dashboard_versions')).toHaveLength(1);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain('v-target');

    // Once the restore goes through, it reports the safety version the failed ones wrote.
    const result = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(result?.safetyVersionId).toBe('safety-version');
    expect(inserts.filter((i) => i.table === 'dashboard_versions')).toHaveLength(1);
  });

  // A widget id another dashboard holds would fail the insert on every try.
  it('refuses a version whose widget id another dashboard holds, naming the widget and writing nothing', async () => {
    const live = snapshot(chartConfig(2, 9, 41), 'Revenue (edited)');
    setLive(live);
    rows.set('dashboard_versions', (fields) => {
      if (fields && 'snapshot' in fields) return [{ snapshot: AUTHORED }];
      return [{ id: 'v-target', dashboardId: 'd1', versionNumber: 2, snapshot: AUTHORED }];
    });
    // The id lookup finds the snapshot's widget on another dashboard.
    rows.set('dashboard_widgets', (fields) => (fields && 'dashboardId' in fields ? [{ id: 'w1', dashboardId: 'd2' }] : widgetRows(live)));

    const failure = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(VersionWidgetsTakenError);
    expect((failure as Error).message).toBe(
      'Version 2 can\'t be restored: its widget "Users" is now on another dashboard. Restore a different version.',
    );
    // Refused before the hand edit's safety capture and the swap.
    expect(inserts).toEqual([]);
    expect(deletes).toEqual([]);
    expect(updates).toEqual([]);
    expect(executed).toEqual([]);
  });

  // From review: another replica takes the id between the check and the insert.
  describe('when the id is taken after the check', () => {
    const pgError = (constraint: string) => ({ cause: { code: '23505', constraint } });
    function raceFor(constraint: string) {
      const live = snapshot(chartConfig(2, 9, 41), 'Revenue (edited)');
      setLive(live);
      rows.set('dashboard_versions', (fields) => {
        if (fields && 'snapshot' in fields) return [{ snapshot: AUTHORED }];
        return [{ id: 'v-target', dashboardId: 'd1', versionNumber: 2, snapshot: AUTHORED }];
      });
      // The first id lookup finds nothing taken; once the insert has failed, the widget is on another dashboard.
      let lookups = 0;
      rows.set('dashboard_widgets', (fields) => {
        if (!(fields && 'dashboardId' in fields)) return widgetRows(live);
        return lookups++ === 0 ? [{ id: 'w1', dashboardId: 'd1' }] : [{ id: 'w1', dashboardId: 'd2' }];
      });
      failingInsert.table = 'dashboard_widgets';
      failingInsert.error = pgError(constraint);
    }
    afterEach(() => {
      failingInsert.table = '';
      failingInsert.error = undefined;
    });

    it('answers as the check does, naming the widget', async () => {
      raceFor('dashboard_widgets_pkey');
      const failure = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(VersionWidgetsTakenError);
      expect((failure as Error).message).toBe(
        'Version 2 can\'t be restored: its widget "Users" is now on another dashboard. Restore a different version.',
      );
      // The swap rolled back: nothing of it is recorded.
      expect(inserts.filter((i) => i.table === 'dashboard_widgets')).toEqual([]);
      expect(deletes).toEqual([]);
      expect(updates).toEqual([]);
    });

    it('lets a unique violation on another constraint through', async () => {
      raceFor('dashboard_widgets_other_key');
      await expect(restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID)).rejects.toEqual(pgError('dashboard_widgets_other_key'));
    });
  });

  it("doesn't count the dashboard's own widgets as taken", async () => {
    setLive(REFRESHED);
    // The id lookup finds the snapshot's widget where it is now: on this dashboard.
    rows.set('dashboard_widgets', (fields) => (fields && 'dashboardId' in fields ? [{ id: 'w1', dashboardId: 'd1' }] : widgetRows(REFRESHED)));
    const result = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(result?.activeVersionId).toBe('v-target');
    expect(inserts.map((i) => i.table)).toEqual(['dashboard_widgets']);
  });
});

// W.8: a restored widget runs on the connection its snapshot names.
describe('restoreDashboardVersion connections', () => {
  function restoring(target: DashboardSnapshot) {
    rows.set('dashboard_versions', (fields) => {
      if (fields && 'maxVersion' in fields) return [{ maxVersion: 3 }];
      if (fields && 'snapshot' in fields) return [{ snapshot: target }];
      return [{ id: 'v-target', dashboardId: 'd1', snapshot: target }];
    });
    setLive(target);
  }
  const restoredConnection = () =>
    (inserts.find((i) => i.table === 'dashboard_widgets')!.values as { connectionId: string | null }[]).map((w) => w.connectionId);

  it("maps a snapshot taken before connections to the migrated connection, for widgets with SQL only", async () => {
    restoring(AUTHORED);
    await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(restoredConnection()).toEqual(['warehouse']);

    inserts.length = 0;
    restoring(inlineSnapshot('table', { columns: ['a'], rows: [{ a: 1 }] }));
    await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(restoredConnection()).toEqual([null]);
  });

  it("keeps the connection a newer snapshot recorded", async () => {
    restoring({ ...AUTHORED, widgets: AUTHORED.widgets.map((w) => ({ ...w, connection_id: 'finance' })) });
    await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
    expect(restoredConnection()).toEqual(['finance']);
  });

  it("restores a widget on a connection the org has disabled, or doesn't have, unbound with a warning", async () => {
    orgConnections.list = [
      { id: 'warehouse', type: 'snowflake', label: 'Warehouse', default: true, enabled: true },
      { id: 'finance', type: 'snowflake', label: 'Finance', default: false, enabled: false },
    ];
    try {
      const widget = AUTHORED.widgets[0];
      restoring({
        ...AUTHORED,
        widgets: [
          { ...widget, id: 'w-off', title: 'Off', connection_id: 'finance' },
          { ...widget, id: 'w-foreign', title: 'Foreign', connection_id: null, data_source: { kind: 'sql', connectionId: 'other_org_db', query: 'select 1' } },
        ],
      });
      const result = await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
      expect(restoredConnection()).toEqual(['unbound:snowflake:finance', 'unbound:other_org_db']);
      expect((inserts.find((i) => i.table === 'dashboard_widgets')!.values as { dataSource: unknown }[])[1].dataSource).toEqual({ kind: 'sql', query: 'select 1' });
      expect(result!.warnings.map((w) => [w.widget, w.kind])).toEqual([['Off', 'connection-unbound'], ['Foreign', 'connection-unbound']]);
      // A restore's fix is restoring again, through another version since this one is now active.
      for (const w of result!.warnings) expect(w.detail).toContain('restore another version and then this one again');
    } finally {
      orgConnections.list = [
        { id: 'warehouse', type: 'snowflake', label: 'Warehouse', default: true, enabled: true },
        { id: 'finance', type: 'snowflake', label: 'Finance', default: false, enabled: true },
      ];
    }
  });

  it('binds nothing when the org config is invalid, and writes nothing when the connections are otherwise unreadable', async () => {
    const target = { ...AUTHORED, widgets: AUTHORED.widgets.map((w) => ({ ...w, connection_id: 'finance' })) };
    try {
      orgConnections.error = new OrgConfigError([]);
      restoring(target);
      await restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID);
      expect(restoredConnection()).toEqual(['unbound:finance']);

      inserts.length = 0;
      deletes.length = 0;
      orgConnections.error = new Error('connection terminated unexpectedly');
      restoring(target);
      // A hand edit since the active version, which a restore would otherwise capture first.
      setLive(snapshot(chartConfig(2, 9, 41), 'Revenue (edited)'));
      await expect(restoreDashboardVersion('d1', 'v-target', 'user-1', ORG_ID)).rejects.toBeInstanceOf(ConnectionsUnreadableError);
      expect(inserts).toEqual([]);
      expect(deletes).toEqual([]);
    } finally {
      orgConnections.error = undefined;
    }
  });
});
