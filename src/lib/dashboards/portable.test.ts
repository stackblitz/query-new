import { describe, it, expect } from 'vitest';
import {
  DASHBOARD_EXPORT_FORMAT,
  bindImportedConnection,
  buildManifest,
  checkPortability,
  manifestFilename,
  parseManifest,
  refusedConnection,
  requestedConnectionIds,
  scopeWidgetConnection,
  type PortableConnection,
} from './portable';
import { UNBOUND_CONNECTION_PREFIX } from './unbound-connection';
import type { DashboardFilterDefinition, DashboardLayoutConfig, WidgetPosition } from '@/types';

const dash = {
  title: 'New user analysis',
  description: 'desc',
  layoutConfig: { columns: 12, rowHeight: 80 } as DashboardLayoutConfig,
  filterDefinitions: [] as DashboardFilterDefinition[],
  filterValues: { range_preset: '28d' },
};

const pos: WidgetPosition = { x: 0, y: 0, w: 6, h: 4 };

const snowflakeWidget = {
  type: 'chart', title: 'Signups', config: { type: 'bar', data: [] }, position: pos,
  query: 'SELECT 1', queryParams: { range_start: 'range_start' }, dataSource: null, connectionId: null as string | null, sortOrder: 1,
};

const inlineWidget = {
  type: 'table', title: 'Every prompt', config: { columns: ['a'], rows: [{ a: 'x'.repeat(600 * 1024) }] },
  position: pos, query: null, queryParams: null, dataSource: null, connectionId: null, sortOrder: 0,
};

describe('buildManifest', () => {
  it('orders widgets by sortOrder regardless of input order', () => {
    const m = buildManifest(dash, [snowflakeWidget, inlineWidget]);
    expect(m.widgets.map((w) => w.title)).toEqual(['Every prompt', 'Signups']);
  });

  it('stamps the current format version', () => {
    expect(buildManifest(dash, []).formatVersion).toBe(DASHBOARD_EXPORT_FORMAT);
  });

  // Import refuses a fraction, so a widget stored off the grid must export on it to round-trip.
  it('exports a position stored off the grid rounded to grid cells, which import accepts', () => {
    const m = buildManifest(dash, [{ ...snowflakeWidget, position: { x: 0.4, y: 2.6, w: 3.7, h: 2.2 } }]);
    expect(m.widgets[0].position).toEqual({ x: 0, y: 3, w: 4, h: 2 });
    expect(parseManifest(JSON.parse(JSON.stringify(m))).widgets[0].position).toEqual({ x: 0, y: 3, w: 4, h: 2 });
  });

  it('carries filters and layout so the target renders identically', () => {
    const m = buildManifest(dash, []);
    expect(m.dashboard.filterValues).toEqual({ range_preset: '28d' });
    expect(m.dashboard.layoutConfig).toEqual({ columns: 12, rowHeight: 80 });
  });
});

describe('checkPortability', () => {
  it('says nothing about a plain Snowflake widget', () => {
    const m = buildManifest(dash, [snowflakeWidget]);
    expect(checkPortability(m)).toEqual([]);
  });

  it('flags inline data as a frozen snapshot, and flags it again when oversized', () => {
    const m = buildManifest(dash, [inlineWidget]);
    const kinds = checkPortability(m).map((w) => w.kind);
    expect(kinds).toContain('inline-snapshot');
    expect(kinds).toContain('oversized');
  });

  it('flags a widget that expands rows via an endpoint the target may lack', () => {
    const m = buildManifest(dash, [{
      ...snowflakeWidget,
      config: { expandable: { column: 'Prompt', idColumn: 'row_id', endpoint: '/api/prompt-labels' } },
    }]);
    const w = checkPortability(m).find((x) => x.kind === 'external-endpoint');
    expect(w?.detail).toContain('/api/prompt-labels');
  });

  it('flags tool-backed sources as needing the integration configured', () => {
    const m = buildManifest(dash, [{
      ...snowflakeWidget, query: null, queryParams: null,
      dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} },
    }]);
    const w = checkPortability(m).find((x) => x.kind === 'tool-source');
    expect(w?.detail).toContain('list_linear_issues');
  });
});

describe('parseManifest', () => {
  it('round-trips an exported manifest', () => {
    const m = buildManifest(dash, [snowflakeWidget]);
    const back = parseManifest(JSON.parse(JSON.stringify(m)));
    expect(back.dashboard.title).toBe('New user analysis');
    expect(back.widgets[0].query).toBe('SELECT 1');
  });

  it('rejects junk', () => {
    expect(() => parseManifest({ nope: true })).toThrow();
    expect(() => parseManifest({ formatVersion: 1, dashboard: { title: '' }, widgets: [] })).toThrow();
  });

  it('refuses a manifest from a newer format than this instance understands', () => {
    const m = { ...buildManifest(dash, []), formatVersion: DASHBOARD_EXPORT_FORMAT + 1 };
    expect(() => parseManifest(m)).toThrow(/newer than this instance/);
  });

  it('defaults optional widget fields so older manifests still import', () => {
    const back = parseManifest({
      formatVersion: 1,
      dashboard: { title: 'T', description: null },
      widgets: [{ type: 'kpi', config: {}, position: pos }],
    });
    expect(back.widgets[0].query).toBeNull();
    // No default: the import route orders it by its manifest position.
    expect(back.widgets[0].sortOrder).toBeUndefined();
    expect(back.dashboard.filterDefinitions).toEqual([]);
  });

  // sort_order is an int4 column; a larger value must fail here, not at the insert.
  it('bounds sortOrder to int4', () => {
    const widget = (sortOrder: number) => ({
      formatVersion: 1,
      dashboard: { title: 'T', description: null },
      widgets: [{ type: 'kpi', config: {}, position: pos, sortOrder }],
    });
    expect(parseManifest(widget(2147483647)).widgets[0].sortOrder).toBe(2147483647);
    expect(parseManifest(widget(-2147483648)).widgets[0].sortOrder).toBe(-2147483648);
    for (const bad of [2147483648, -2147483649, 1e20, 1.5]) expect(() => parseManifest(widget(bad))).toThrow();
  });

  // An imported fraction was stored, and PATCH then refused every resize of the widget.
  it('refuses a position off the integer grid', () => {
    const widget = (position: unknown) => ({
      formatVersion: 1,
      dashboard: { title: 'T', description: null },
      widgets: [{ type: 'kpi', config: {}, position }],
    });
    expect(parseManifest(widget({ x: 0, y: 2, w: 6, h: 4 })).widgets[0].position).toEqual({ x: 0, y: 2, w: 6, h: 4 });
    for (const bad of [{ x: 0.5, y: 0, w: 6, h: 4 }, { x: 0, y: 0, w: 6, h: 1.5 }]) {
      expect(() => parseManifest(widget(bad))).toThrow(/position/);
    }
  });
});

const finance: PortableConnection = { id: 'finance', label: 'Finance', type: 'snowflake', enabled: true };
const appDb: PortableConnection = { id: 'app_db', label: 'Product database', type: 'postgres', enabled: true };

/** `widgets` exported from an org with `from`, as the import route reads the file back. */
const exported = (widgets: (typeof snowflakeWidget)[], from: PortableConnection[]) =>
  parseManifest(JSON.parse(JSON.stringify(buildManifest(dash, widgets, undefined, from)))).widgets;

describe('portable connections (W.8)', () => {
  it("exports the widget's connection id with the label and type the org has for it", () => {
    const [w] = exported([{ ...snowflakeWidget, connectionId: 'finance' }], [appDb, finance]);
    expect(w.connection).toEqual({ id: 'finance', label: 'Finance', type: 'snowflake' });
  });

  it("exports a SQL source's own connection over the column, and an id alone for a connection the org lost", () => {
    const sql = { kind: 'sql' as const, connectionId: 'app_db', query: 'SELECT 2' };
    expect(exported([{ ...snowflakeWidget, query: null, dataSource: sql, connectionId: 'finance' } as never], [appDb, finance])[0].connection)
      .toEqual({ id: 'app_db', label: 'Product database', type: 'postgres' });
    expect(exported([{ ...snowflakeWidget, connectionId: 'gone' }], [finance])[0].connection).toEqual({ id: 'gone' });
    expect(exported([snowflakeWidget], [finance])[0].connection).toBeNull();
  });

  it('round-trips into the same org on the same connection', () => {
    const [w] = exported([{ ...snowflakeWidget, connectionId: 'app_db' }], [finance, appDb]);
    expect(bindImportedConnection(w, [finance, appDb])).toEqual({ connectionId: 'app_db', dataSource: null });
  });

  it('matches by type and label when the id differs, case and spacing aside', () => {
    const [w] = exported([{ ...snowflakeWidget, connectionId: 'finance' }], [finance]);
    const theirs = { id: 'fin_wh', label: ' finance ', type: 'snowflake', enabled: true };
    expect(bindImportedConnection(w, [appDb, theirs]).connectionId).toBe('fin_wh');
  });

  it("never binds into another org's missing, disabled, or other-type connection, nor its default", () => {
    const [w] = exported([{ ...snowflakeWidget, connectionId: 'finance' }], [finance]);
    const targets: PortableConnection[][] = [
      [],
      [{ ...appDb, default: true } as PortableConnection],
      [{ ...finance, enabled: false }],
      // Same id, another engine: Snowflake SQL must not land on it.
      [{ ...finance, type: 'bigquery' }],
      // Same label, another engine.
      [{ id: 'bq', label: 'Finance', type: 'bigquery', enabled: true }],
      // Two equally good matches: neither is picked.
      [{ id: 'f1', label: 'Finance', type: 'snowflake', enabled: true }, { id: 'f2', label: 'Finance', type: 'snowflake', enabled: true }],
    ];
    for (const target of targets) {
      const bound = bindImportedConnection(w, target);
      expect(bound.connectionId).toBe(`${UNBOUND_CONNECTION_PREFIX}snowflake:finance`);
      expect(bound.warning).toMatchObject({ widget: 'Signups', kind: 'connection-unbound' });
      expect(bound.warning!.detail).toContain('"Finance" (snowflake, id "finance")');
    }
    expect(bindImportedConnection(w, targets[5]).warning!.detail).toContain('2 enabled snowflake connections labelled "Finance"');
  });

  it('re-exports an unbound widget under its original id, so the original org binds it back', () => {
    const [w] = exported([{ ...snowflakeWidget, connectionId: `${UNBOUND_CONNECTION_PREFIX}finance` }], [appDb]);
    expect(w.connection).toEqual({ id: 'finance' });
    expect(bindImportedConnection(w, [finance, appDb]).connectionId).toBe('finance');
    // A file exported before the prefix was stripped still binds, and never nests the prefix.
    const legacy = { title: 'T', type: 'kpi' as const, dataSource: null, connection: { id: `${UNBOUND_CONNECTION_PREFIX}finance` } };
    expect(bindImportedConnection(legacy, [finance]).connectionId).toBe('finance');
    expect(bindImportedConnection(legacy, [appDb]).connectionId).toBe(`${UNBOUND_CONNECTION_PREFIX}finance`);
  });

  it("re-exports an unbound widget with its original type, not this org's same-id connection's", () => {
    // Org A's Snowflake finance, imported into an org whose finance is Postgres.
    const [fromA] = exported([{ ...snowflakeWidget, connectionId: 'finance' }], [finance]);
    const pgFinance = { ...finance, label: 'Finance (pg)', type: 'postgres' };
    const stored = bindImportedConnection(fromA, [pgFinance]).connectionId!;
    const [again] = exported([{ ...snowflakeWidget, connectionId: stored }], [pgFinance]);
    expect(again.connection).toEqual({ id: 'finance', type: 'snowflake' });
    // Re-imported into that org, or any with a Postgres finance, it stays unbound; back in A it binds.
    expect(bindImportedConnection(again, [pgFinance]).connectionId).toBe(stored);
    expect(bindImportedConnection(again, [finance]).connectionId).toBe('finance');
  });

  // Importing again makes another dashboard, so the hint says to drop this one.
  it('tells the importer how to fix an unbound widget', () => {
    const [w] = exported([{ ...snowflakeWidget, connectionId: 'finance' }], [finance]);
    const detail = bindImportedConnection(w, [appDb]).warning!.detail;
    expect(detail).toContain("Add or enable a matching connection, then delete this dashboard and import the manifest again, or recreate the widget on one of this org's connections");
    expect(detail).not.toMatch(/connection and import again/);
  });

  it("drops a data source's own connectionId: it names a connection of the exporting org", () => {
    const dataSource = { kind: 'sql', connectionId: 'finance', query: 'SELECT 1' };
    // A manifest from between W.8 and this: the id only travels in the source.
    const old = bindImportedConnection({ title: 'T', type: 'kpi', dataSource }, [{ ...finance, enabled: false }]);
    expect(old).toMatchObject({ connectionId: `${UNBOUND_CONNECTION_PREFIX}finance`, dataSource: { kind: 'sql', query: 'SELECT 1' } });
    expect(old.dataSource).not.toHaveProperty('connectionId');
    expect(bindImportedConnection({ title: 'T', type: 'kpi', dataSource }, [finance]).connectionId).toBe('finance');
    // `connection` wins over the source's id.
    const both = bindImportedConnection({ title: 'T', type: 'kpi', dataSource, connection: { id: 'app_db', label: 'Product database', type: 'postgres' } }, [finance, appDb]);
    expect(both).toEqual({ connectionId: 'app_db', dataSource: { kind: 'sql', query: 'SELECT 1' } });
  });

  it("imports a manifest without connections on the org's Snowflake default, by id, data source untouched", () => {
    const back = parseManifest({
      formatVersion: 1,
      dashboard: { title: 'T', description: null },
      widgets: [
        { type: 'kpi', config: {}, position: pos, query: 'SELECT 1' },
        { type: 'kpi', config: {}, position: pos, dataSource: { kind: 'snowflake', query: 'SELECT 2' } },
      ],
    });
    expect(back.widgets.map((w) => bindImportedConnection(w, [{ ...finance, default: true }, appDb]))).toEqual([
      { connectionId: 'finance', dataSource: null },
      { connectionId: 'finance', dataSource: { kind: 'snowflake', query: 'SELECT 2' } },
    ]);
  });

  // SQL that names no connection ran on a Snowflake default; on another engine's it would run in the wrong dialect.
  it('leaves SQL that names no connection unbound, with a warning, unless the default is Snowflake', () => {
    const sql = { title: 'Revenue', type: 'kpi' as const, dataSource: { kind: 'sql', query: 'SELECT 1' } };
    const unbound = `${UNBOUND_CONNECTION_PREFIX}snowflake:(default)`;
    for (const target of [[finance, { ...appDb, default: true }], [finance, appDb], []]) {
      const bound = bindImportedConnection(sql, target);
      expect(bound).toMatchObject({ connectionId: unbound, dataSource: { kind: 'sql', query: 'SELECT 1' }, warning: { widget: 'Revenue', kind: 'connection-unbound' } });
      expect(bound.warning!.detail).toContain('Make a Snowflake connection the default, then delete this dashboard and import the manifest again, or recreate the widget');
      expect(bound.warning!.detail).not.toMatch(/default and import again/);
    }
    expect(bindImportedConnection(sql, [finance, { ...appDb, default: true }]).warning!.detail).toContain('"Product database" (postgres, id "app_db")');
    expect(bindImportedConnection(sql, [{ ...finance, default: true }, appDb])).toEqual({ connectionId: 'finance', dataSource: sql.dataSource });
    // A widget that runs no SQL (inline data, a tool source) has no connection to bind.
    expect(bindImportedConnection({ title: 'Inline', type: 'kpi', dataSource: null }, [{ ...appDb, default: true }], false)).toEqual({ connectionId: null, dataSource: null });
  });

  it("re-imports such SQL by the same rule, never on a non-default Snowflake connection, not even warehouse", () => {
    const warehouse = { id: 'warehouse', label: 'Warehouse', type: 'snowflake', enabled: true };
    const pgOrg = [{ ...appDb, default: true }, warehouse];
    const stored = bindImportedConnection({ title: 'Revenue', type: 'kpi', dataSource: null }, pgOrg).connectionId;
    const [again] = exported([{ ...snowflakeWidget, connectionId: stored }], pgOrg);
    const back = bindImportedConnection(again, pgOrg);
    expect(back).toMatchObject({ connectionId: stored, warning: { widget: 'Signups', kind: 'connection-unbound' } });
    expect(back.warning!.detail).toContain('Make a Snowflake connection the default, then delete this dashboard and import the manifest again');
    expect(bindImportedConnection(again, [{ ...warehouse, default: true }]).connectionId).toBe('warehouse');
  });
});

// A copy (duplicate, version restore) stores a widget's connection again only while the org can use it.
describe('scopeWidgetConnection', () => {
  const w = (connectionId: string | null, dataSource: Parameters<typeof scopeWidgetConnection>[0]['dataSource'] = null) => ({ title: 'T', type: 'kpi', connectionId, dataSource });
  const sql = (connectionId?: string) => ({ kind: 'sql' as const, query: 'SELECT 1', ...(connectionId !== undefined && { connectionId }) });

  it('keeps an enabled connection of the org, an unbound one, and none', () => {
    expect(scopeWidgetConnection(w('finance'), [finance])).toEqual({ connectionId: 'finance', dataSource: null });
    expect(scopeWidgetConnection(w(null, sql('finance')), [finance])).toEqual({ connectionId: null, dataSource: sql('finance') });
    expect(scopeWidgetConnection(w(`${UNBOUND_CONNECTION_PREFIX}archive`), [finance])).toEqual({ connectionId: `${UNBOUND_CONNECTION_PREFIX}archive`, dataSource: null });
    expect(scopeWidgetConnection(w(null), [])).toEqual({ connectionId: null, dataSource: null });
  });

  it("unbinds a disabled connection under its type, and another org's under its id, with a warning", () => {
    const off = scopeWidgetConnection(w('finance'), [{ ...finance, enabled: false }]);
    expect(off).toMatchObject({ connectionId: `${UNBOUND_CONNECTION_PREFIX}snowflake:finance`, warning: { widget: 'T', kind: 'connection-unbound' } });
    expect(off.warning!.detail).toContain('"Finance" (snowflake, id "finance")');
    expect(scopeWidgetConnection(w('theirs'), [finance]).connectionId).toBe(`${UNBOUND_CONNECTION_PREFIX}theirs`);
  });

  // Duplicating again makes another copy, so each copy says how to redo itself.
  it('tells a duplicate to duplicate again over this copy, a restore to restore again, and neither to just "try again"', () => {
    const detail = (copy?: 'duplicate' | 'restore') => scopeWidgetConnection(w('finance'), [{ ...finance, enabled: false }], copy).warning!.detail;
    expect(detail('duplicate')).toContain("Enable the connection, then delete this copy and duplicate the dashboard again, or recreate the widget on one of this org's connections");
    // The restored version is active, and version history shows no Restore for it.
    expect(detail('restore')).toContain("Enable the connection, then restore another version and then this one again, or recreate the widget on one of this org's connections");
    expect(detail()).toContain("left unbound, so it won't refresh. Recreate the widget on one of this org's connections");
    for (const copy of ['duplicate', 'restore', undefined] as const) expect(detail(copy)).not.toContain('try again');
  });

  it("tells a copy to add a connection the org has none with that id for, not enable it", () => {
    const detail = (copy: 'duplicate' | 'restore') => scopeWidgetConnection(w('gone_conn'), [finance], copy).warning!.detail;
    expect(detail('duplicate')).toContain('Add the connection, then delete this copy and duplicate the dashboard again, or ');
    expect(detail('restore')).toContain('Add the connection, then restore another version and then this one again, or ');
    for (const copy of ['duplicate', 'restore'] as const) expect(detail(copy)).not.toContain('Enable');
  });

  it("drops a data source's own connectionId the org can't use, and never keeps a shadowed column it can't", () => {
    expect(scopeWidgetConnection(w('finance', sql('theirs')), [finance])).toMatchObject({ connectionId: `${UNBOUND_CONNECTION_PREFIX}theirs`, dataSource: sql() });
    expect(scopeWidgetConnection(w('theirs', sql('finance')), [finance])).toEqual({ connectionId: 'finance', dataSource: sql('finance') });
  });
});

describe('requestedConnectionIds / refusedConnection', () => {
  it('reads connection_id and a data source connectionId, and refuses any not enabled in the org', () => {
    const named = requestedConnectionIds({ connection_id: 'finance', data_source: { kind: 'sql', connectionId: 'theirs', query: 'SELECT 1' } });
    expect(named).toEqual(['finance', 'theirs']);
    expect(requestedConnectionIds({ query: 'SELECT 1', connection_id: null })).toEqual([]);
    expect(requestedConnectionIds(null)).toEqual([]);
    expect(refusedConnection(['finance'], [finance])).toBeNull();
    expect(refusedConnection(named, [finance])).toContain('"theirs"');
    expect(refusedConnection(['finance'], [{ ...finance, enabled: false }])).toContain('"finance"');
    expect(refusedConnection([42], [finance])).toContain('42');
  });
});

describe('manifestFilename', () => {
  it('slugifies the title', () => {
    expect(manifestFilename('New user analysis')).toBe('new-user-analysis.dashboard.json');
  });

  it('falls back when the title has no usable characters', () => {
    expect(manifestFilename('!!!')).toBe('dashboard.dashboard.json');
  });
});
