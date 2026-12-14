/**
 * How update_dashboard_widget folds a re-sent config into the stored one.
 * Dependency-free: the eval grader replays updates with the same
 * rules (src/lib/evals/widgets.ts), so a grade sees the widget the tool stored.
 */
import { isDeepStrictEqual } from 'node:util';

/** The agent's snake_case spellings; the camelCase key wins for showTotal, the alias (when set) for the rest, as before. */
const CHART_KEY_ALIASES = { chart_type: 'type', x_axis: 'xAxis', y_axis: 'yAxis', show_total: 'showTotal' } as const;

export function canonicalChartKeys(config: Record<string, unknown>): Record<string, unknown> {
  const out = { ...config };
  for (const [alias, key] of Object.entries(CHART_KEY_ALIASES)) {
    if (!(alias in out)) continue;
    const value = out[alias];
    delete out[alias];
    if (out[key] === undefined || (key !== 'showTotal' && value)) out[key] = value;
  }
  return out;
}

/** Shallow-merge an update's config into the stored one: omitted keys are kept, null removes one. */
export function mergeConfig(stored: unknown, sent: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(stored && typeof stored === 'object' ? stored as Record<string, unknown> : {}), ...sent };
  for (const [key, value] of Object.entries(merged)) if (value === null) delete merged[key];
  return merged;
}

/** The config keys a refresh fills in from the widget's query, by widget type. */
const REFRESHED_KEYS: Record<string, string[]> = { kpi: ['value', 'comparisonValue'], table: ['rows'] };

/**
 * Merge a kpi or table update into the stored config. Once the bindings or the
 * query behind them change (`rowsFit` false), the figures a refresh filled in
 * (a kpi's value, a table's rows) are dropped unless the update re-sends them.
 */
export function mergeRefreshedConfig(type: string, stored: unknown, sent: Record<string, unknown>, rowsFit: boolean): Record<string, unknown> {
  const merged = mergeConfig(stored, sent);
  if (!rowsFit) {
    for (const key of REFRESHED_KEYS[type] ?? []) if (sent[key] === undefined) delete merged[key];
  }
  return merged;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * Merge a chart update (canonical keys) into the stored config. The grain rows
 * and aggregate figures a refresh filled in are kept only while the bindings
 * (query_params, data_source) and time range behind them are unchanged (#641);
 * `keepRows` says whether they were.
 */
export function mergeChartConfig(stored: unknown, sent: Record<string, unknown>, bindingsUnchanged: boolean): { config: Record<string, unknown>; keepRows: boolean } {
  const before = asRecord(stored);
  const config = mergeConfig(stored, sent);
  const keepRows = bindingsUnchanged && isDeepStrictEqual(config.timeRange, before?.timeRange);
  // Left out, these are the stored objects, carrying rows refreshed under the old bindings.
  const granularity = asRecord(before?.granularity);
  if (!keepRows && sent.granularity === undefined && granularity && Array.isArray(granularity.options)) {
    config.granularity = { ...granularity, options: granularity.options.map((o) => {
      const { data: _data, ...option } = asRecord(o) ?? {};
      return option;
    }) };
  }
  const storedAggregate = asRecord(before?.aggregate);
  if (!keepRows && sent.aggregate === undefined && storedAggregate) {
    const { values: _values, ...aggregate } = storedAggregate;
    config.aggregate = aggregate;
  }
  // Refresh fills in the figures; re-sent with the same SQL they stay until the next refresh.
  const aggregate = asRecord(config.aggregate);
  if (keepRows && aggregate && aggregate.values === undefined && storedAggregate?.values && storedAggregate.query === aggregate.query) {
    config.aggregate = { ...aggregate, values: storedAggregate.values };
  }
  return { config, keepRows };
}
