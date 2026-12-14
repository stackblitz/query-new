import { describe, it, expect } from 'vitest';
import type { ChartConfig, DashboardWidget, KPIConfig, TableData } from '@/types';
import {
  applyPartialErrors,
  applyPrivateView,
  applyRefreshErrors,
  buildPartialErrors,
  buildPrivateView,
  buildRefreshErrors,
  isPrivateViewStale,
  shouldPersistRefresh,
  widgetDataFingerprint,
  widgetDefinitionKey,
} from './refresh-scope';

const stored = { region: ['EU', 'US'], range_preset: '1m' };

describe('shouldPersistRefresh', () => {
  it('persists an editor refresh with custom filters', () => {
    expect(
      shouldPersistRefresh({
        canEdit: true,
        explicitFilterValues: { region: ['EU'] },
        storedFilterValues: stored,
      }),
    ).toBe(true);
  });

  it('persists a viewer refresh that sends no filters', () => {
    expect(
      shouldPersistRefresh({ canEdit: false, explicitFilterValues: undefined, storedFilterValues: stored }),
    ).toBe(true);
  });

  it('persists a viewer refresh whose filters match the stored ones in a different key order', () => {
    expect(
      shouldPersistRefresh({
        canEdit: false,
        explicitFilterValues: { range_preset: '1m', region: ['EU', 'US'] },
        storedFilterValues: stored,
      }),
    ).toBe(true);
  });

  it('does not persist a viewer refresh with filters that differ from the stored ones', () => {
    expect(
      shouldPersistRefresh({
        canEdit: false,
        explicitFilterValues: { region: ['EU'], range_preset: '1m' },
        storedFilterValues: stored,
      }),
    ).toBe(false);
  });

  it('does not persist a viewer refresh with filters when nothing is stored', () => {
    expect(
      shouldPersistRefresh({
        canEdit: false,
        explicitFilterValues: { range_preset: '1w' },
        storedFilterValues: null,
      }),
    ).toBe(false);
  });
});

const kpi = (value: number): KPIConfig => ({ value, label: 'Signups' });

const widget = (
  id: string,
  config: DashboardWidget['config'],
  over: Partial<DashboardWidget> = {},
): DashboardWidget => ({
  id,
  dashboard_id: 'd1',
  type: 'kpi',
  title: null,
  config,
  position: { x: 0, y: 0, w: 1, h: 1 },
  dataset_id: null,
  query: 'select 1',
  query_params: null,
  data_source: null,
  sort_order: 0,
  created_at: '2026-09-29T00:00:00Z',
  updated_at: '2026-09-29T00:00:00Z',
  ...over,
});

const keyOf = (w: DashboardWidget) =>
  widgetDefinitionKey({
    type: w.type,
    query: w.query,
    queryParams: w.query_params,
    dataSource: w.data_source,
    config: w.config,
  });

const chart = (over: Partial<ChartConfig> = {}): ChartConfig => ({
  type: 'bar',
  data: [{ WEEK: '2026-09-21', N: 1 }],
  xAxis: 'WEEK',
  yAxis: ['N'],
  granularity: {
    active: 'week',
    options: [{ key: 'week', label: 'Weekly', query: 'select week', data: [{ WEEK: '2026-09-21' }] }],
  },
  aggregate: { label: 'Total', query: 'select sum(n)', values: { N: 1 } },
  ...over,
});

describe('widgetDefinitionKey', () => {
  it('ignores the chart data a refresh rewrites', () => {
    const before = widget('a', chart(), { type: 'chart' });
    const after = widget(
      'a',
      chart({
        data: [{ WEEK: '2026-09-28', N: 9 }],
        granularity: {
          active: 'week',
          options: [{ key: 'week', label: 'Weekly', query: 'select week', data: [{ WEEK: '2026-09-28' }] }],
        },
        aggregate: { label: 'Total', query: 'select sum(n)', values: { N: 9 } },
      }),
      { type: 'chart' },
    );
    expect(keyOf(after)).toBe(keyOf(before));
  });

  it('ignores the KPI value and comparison a refresh rewrites', () => {
    const after = widget('a', { ...kpi(9), comparisonValue: 3 });
    expect(keyOf(after)).toBe(keyOf(widget('a', kpi(1))));
  });

  it('ignores the table rows and columns a refresh rewrites', () => {
    const table = (rows: Record<string, unknown>[], columns: string[]): TableData => ({ columns, rows });
    const before = widget('a', table([{ A: 1 }], ['A']), { type: 'table' });
    const after = widget('a', table([{ A: 2, B: 3 }], ['A', 'B']), { type: 'table' });
    expect(keyOf(after)).toBe(keyOf(before));
  });

  it('ignores layout and title', () => {
    const moved = widget('a', kpi(1), { position: { x: 3, y: 2, w: 2, h: 2 }, sort_order: 4, title: 'New' });
    expect(keyOf(moved)).toBe(keyOf(widget('a', kpi(1))));
  });

  it('changes when the query changes', () => {
    expect(keyOf(widget('a', kpi(1), { query: 'select 2' }))).not.toBe(keyOf(widget('a', kpi(1))));
  });

  it('changes when the chart type changes', () => {
    const bar = widget('a', chart(), { type: 'chart' });
    const line = widget('a', chart({ type: 'line' }), { type: 'chart' });
    expect(keyOf(line)).not.toBe(keyOf(bar));
  });

  it('changes when a grain query changes', () => {
    const before = widget('a', chart(), { type: 'chart' });
    const after = widget(
      'a',
      chart({
        granularity: {
          active: 'week',
          options: [{ key: 'week', label: 'Weekly', query: 'select other', data: [{ WEEK: '2026-09-21' }] }],
        },
      }),
      { type: 'chart' },
    );
    expect(keyOf(after)).not.toBe(keyOf(before));
  });

  it('changes when the rows of a grain without a query change', () => {
    const inline = (n: number) =>
      chart({ granularity: { active: 'week', options: [{ key: 'week', label: 'Weekly', data: [{ WEEK: '2026-09-21', N: n }] }] } });
    expect(keyOf(widget('a', inline(2), { type: 'chart' }))).not.toBe(keyOf(widget('a', inline(1), { type: 'chart' })));
  });

  it('changes when the values of an aggregate without a query change', () => {
    const inline = (n: number) => chart({ aggregate: { label: 'Total', values: { N: n } } });
    expect(keyOf(widget('a', inline(2), { type: 'chart' }))).not.toBe(keyOf(widget('a', inline(1), { type: 'chart' })));
  });
});

describe('buildPrivateView', () => {
  it('records every widget version, with the fresh config or the error', () => {
    const view = buildPrivateView({
      results: [{ widget_id: 'a', config: kpi(10) }, { widget_id: 'b', error: 'boom' }],
      widget_versions: { a: 'v1', b: 'v1', c: 'v1' },
    });
    expect(view).toEqual({
      a: { version: 'v1', config: kpi(10) },
      b: { version: 'v1', error: 'boom' },
      c: { version: 'v1' },
    });
  });
});

describe('applyPrivateView', () => {
  it('replaces the config of widgets refreshed privately and leaves the rest', () => {
    const a = widget('a', kpi(1));
    const b = widget('b', kpi(2));
    const view = { a: { version: keyOf(a), config: kpi(10) }, b: { version: keyOf(b) } };
    expect(applyPrivateView([a, b], view).map((w) => w.config)).toEqual([kpi(10), kpi(2)]);
  });

  it('flags a widget whose private refresh failed instead of passing shared data off as filtered', () => {
    const a = widget('a', kpi(1));
    const [result] = applyPrivateView([a], { a: { version: keyOf(a), error: 'boom' } });
    expect(result.refresh_error).toBe('boom');
  });

  it('keeps the shared config of a widget edited since the private refresh, and flags it', () => {
    const edited = widget('a', kpi(1), { query: 'select 2' });
    const [result] = applyPrivateView([edited], { a: { version: 'old', config: kpi(10) } });
    expect([result.config, Boolean(result.refresh_error)]).toEqual([kpi(1), true]);
  });

  it('flags a widget added since the private refresh', () => {
    const [result] = applyPrivateView([widget('new', kpi(1))], {});
    expect(Boolean(result.refresh_error)).toBe(true);
  });

  it('keeps the private config when the owner only refreshed or moved the widget', () => {
    const a = widget('a', kpi(1));
    const view = { a: { version: keyOf(a), config: kpi(10) } };
    const refreshedAndMoved = widget('a', kpi(5), { position: { x: 1, y: 1, w: 1, h: 1 } });
    expect(applyPrivateView([refreshedAndMoved], view)[0].config).toEqual(kpi(10));
  });

  it('returns the same array when there is no private view', () => {
    const widgets = [widget('a', kpi(1))];
    expect(applyPrivateView(widgets, null)).toBe(widgets);
  });
});

describe('buildPartialErrors', () => {
  it("records each widget's partial_error with its version", () => {
    const errors = buildPartialErrors({
      results: [{ widget_id: 'a', partial_error: 'aggregate: boom' }, { widget_id: 'b' }, { widget_id: 'c', partial_error: 'week: boom' }],
      widget_versions: { a: 'v1', b: 'v1' },
    });
    expect(errors).toEqual({ a: { version: 'v1', error: 'aggregate: boom' } });
  });
});

describe('applyPartialErrors', () => {
  const a = widget('a', chart(), { type: 'chart' });

  it('keeps the flag when the widget is only moved: a newer updated_at, same data', () => {
    const moved = widget('a', a.config, { type: 'chart', sort_order: 3, updated_at: '2026-09-29T00:05:00Z' });
    const errors = { a: { version: keyOf(a), error: 'aggregate: boom', updatedAt: a.updated_at, fingerprint: widgetDataFingerprint(a) } };
    expect(applyPartialErrors([moved, widget('b', kpi(1))], errors).map((w) => w.partial_error)).toEqual(['aggregate: boom', undefined]);
  });

  it('drops the flag once the widget is edited', () => {
    const edited = widget('a', chart({ aggregate: { label: 'Total', query: 'select count(*)' } }), { type: 'chart' });
    expect(applyPartialErrors([edited], { a: { version: keyOf(a), error: 'aggregate: boom' } })[0].partial_error).toBeUndefined();
  });

  it('returns the same array when nothing failed in part', () => {
    const widgets = [a];
    expect(applyPartialErrors(widgets, {})).toBe(widgets);
  });
});

// A widget a shared refresh failed whole keeps its previous rows, flagged.
describe('buildRefreshErrors', () => {
  it("records each widget's error with its version, not its partial_error", () => {
    const errors = buildRefreshErrors({
      results: [{ widget_id: 'a', error: 'boom' }, { widget_id: 'b', partial_error: 'aggregate: boom' } as never, { widget_id: 'c', error: 'boom' }],
      widget_versions: { a: 'v1', b: 'v1' },
    });
    expect(errors).toEqual({ a: { version: 'v1', error: 'boom' } });
  });
});

describe('applyRefreshErrors', () => {
  const a = widget('a', kpi(1));

  it('keeps the flag when the widget is only moved: a newer updated_at, same data', () => {
    const moved = widget('a', a.config, { sort_order: 3, updated_at: '2026-09-29T00:05:00Z' });
    const errors = { a: { version: keyOf(a), error: 'boom', updatedAt: a.updated_at, fingerprint: widgetDataFingerprint(a) } };
    expect(applyRefreshErrors([moved, widget('b', kpi(1))], errors).map((w) => w.stale_error)).toEqual(['boom', undefined]);
  });

  it('drops the flag once the widget is edited', () => {
    const edited = widget('a', kpi(1), { query: 'select 2' });
    expect(applyRefreshErrors([edited], { a: { version: keyOf(a), error: 'boom' } })[0].stale_error).toBeUndefined();
  });

  it('drops the flag once a newer row carries different data, from anyone\'s refresh', () => {
    const errors = { a: { version: keyOf(a), error: 'boom', updatedAt: a.updated_at, fingerprint: widgetDataFingerprint(a) } };
    const rewritten = widget('a', kpi(5), { updated_at: '2026-09-29T00:05:00Z' });
    expect(applyRefreshErrors([a], errors)[0].stale_error).toBe('boom');
    expect(applyRefreshErrors([rewritten], errors)[0].stale_error).toBeUndefined();
    expect(applyPartialErrors([rewritten], errors)[0].partial_error).toBeUndefined();
  });

  // A refresh that returns the same rows changes no data, only data_updated_at.
  describe('keyed on data_updated_at', () => {
    const base = { updatedAt: a.updated_at, dataUpdatedAt: '2026-09-28T00:00:00.000Z', fingerprint: widgetDataFingerprint(a) };
    const errors = { a: { version: keyOf(a), error: 'boom', ...base } };
    const later = '2026-09-29T00:05:00.000Z';

    it("drops the flag once anyone's complete refresh rewrites the same rows", () => {
      const sameRows = widget('a', a.config, { updated_at: later, data_updated_at: later });
      expect(applyRefreshErrors([sameRows], errors)[0].stale_error).toBeUndefined();
      expect(applyPartialErrors([sameRows], errors)[0].partial_error).toBeUndefined();
    });

    // A partial write (a grain or the aggregate failed again) keeps the failed parts' old rows and leaves data_updated_at.
    it("keeps the flag through another viewer's partial refresh that writes the same rows", () => {
      const partlyFailed = widget('a', a.config, { updated_at: later, data_updated_at: base.dataUpdatedAt });
      expect(applyRefreshErrors([partlyFailed], errors)[0].stale_error).toBe('boom');
      expect(applyPartialErrors([partlyFailed], errors)[0].partial_error).toBe('boom');
    });

    it('keeps the flag through a move, which leaves data_updated_at', () => {
      const moved = widget('a', a.config, { sort_order: 3, updated_at: later, data_updated_at: base.dataUpdatedAt });
      expect(applyRefreshErrors([moved], errors)[0].stale_error).toBe('boom');
    });

    it('drops the flag on the first refresh since the column was added', () => {
      const never = { a: { ...errors.a, dataUpdatedAt: null } };
      expect(applyRefreshErrors([widget('a', a.config, { data_updated_at: null })], never)[0].stale_error).toBe('boom');
      expect(applyRefreshErrors([widget('a', a.config, { updated_at: later, data_updated_at: later })], never)[0].stale_error).toBeUndefined();
    });

    it("still drops the flag on an older build's refresh, which leaves data_updated_at but changes the data", () => {
      const olderBuild = widget('a', kpi(5), { updated_at: later, data_updated_at: base.dataUpdatedAt });
      expect(applyRefreshErrors([olderBuild], errors)[0].stale_error).toBeUndefined();
    });
  });

  it('sets neither the partial nor the private flag', () => {
    const [result] = applyRefreshErrors([a], { a: { version: keyOf(a), error: 'boom' } });
    expect([result.partial_error, result.refresh_error]).toEqual([undefined, undefined]);
  });

  it('returns the same array when nothing failed', () => {
    const widgets = [a];
    expect(applyRefreshErrors(widgets, {})).toBe(widgets);
  });
});

describe('isPrivateViewStale', () => {
  const a = widget('a', kpi(1));
  const view = { a: { version: keyOf(a), config: kpi(10) } };

  it('is fresh while every widget definition matches', () => {
    expect(isPrivateViewStale([a], view)).toBe(false);
  });

  it('stays fresh when the owner only refreshes data or moves widgets', () => {
    expect(isPrivateViewStale([widget('a', kpi(7), { sort_order: 3 })], view)).toBe(false);
  });

  it('is stale once a widget definition changes', () => {
    expect(isPrivateViewStale([widget('a', kpi(1), { query: 'select 2' })], view)).toBe(true);
  });

  it('is stale once a widget is added', () => {
    expect(isPrivateViewStale([a, widget('b', kpi(2))], view)).toBe(true);
  });

  it('is never stale without a private view', () => {
    expect(isPrivateViewStale([widget('a', kpi(1), { query: 'select 2' })], null)).toBe(false);
  });
});
