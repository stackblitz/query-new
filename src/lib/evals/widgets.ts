import { isDeepStrictEqual } from 'node:util';
import { canonicalChartKeys, mergeChartConfig, mergeRefreshedConfig } from '../dashboards/config-merge';
import { seriesProblem } from '../charts/series';
import { sqlPattern } from './matchers';
import type { EvalTrace, GradeResult, WidgetExpectations, WidgetWrite } from './types';

const WIDGET_TOOLS = new Set(['add_dashboard_widget', 'update_dashboard_widget']);

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function isFailedCall(call: EvalTrace['toolCalls'][number]): boolean {
  if (call.isError !== undefined) return call.isError;
  return typeof call.result === 'string' && call.result.startsWith('Error:');
}

function widgetIdOf(call: EvalTrace['toolCalls'][number], input: Record<string, unknown>): string | undefined {
  if (typeof input.widget_id === 'string') return input.widget_id;
  let result = call.result;
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result);
    } catch {
      return undefined;
    }
  }
  const id = asRecord(result)?.widget_id;
  return typeof id === 'string' ? id : undefined;
}

/**
 * The widgets a run saved, one entry per widget in the state the dashboard ends
 * up with, in the order they were first written. Failed tool calls are skipped,
 * and a successful remove_dashboard_widget drops the widget it targets so
 * removed or unsaved widgets are not graded. An update_dashboard_widget
 * call sends only the fields it changes, so it is merged into the widget it
 * targets (matched by widget_id) instead of listed on its own: listed per call,
 * one widget patched three times read to the judge as three untitled, typeless
 * widgets, and a literal date fixed in a later update still failed
 * sqlMustNotMatch. An update whose widget can't be matched stays its own entry.
 * Its config merges into the stored one as the tool does: a
 * colour-only update keeps the chart's type, axes and aggregate, a chart
 * drops its refreshed grain rows and aggregate figures once its bindings or
 * time range change, and a kpi or table drops its refreshed value or rows once
 * its bindings or query change.
 */
export function extractWidgetWrites(trace: EvalTrace): WidgetWrite[] {
  const out: WidgetWrite[] = [];
  const byId = new Map<string, WidgetWrite>();
  const paramsById = new Map<string, unknown>();
  for (const call of trace.toolCalls) {
    if (call.name === 'remove_dashboard_widget') {
      if (isFailedCall(call)) continue;
      const input = asRecord(call.input) ?? {};
      const id = widgetIdOf(call, input);
      if (!id) continue;
      const existing = byId.get(id);
      if (existing) {
        const idx = out.indexOf(existing);
        if (idx !== -1) out.splice(idx, 1);
        byId.delete(id);
        paramsById.delete(id);
      }
      continue;
    }
    if (!WIDGET_TOOLS.has(call.name) || isFailedCall(call)) continue;
    const input = asRecord(call.input) ?? {};
    const id = widgetIdOf(call, input);
    const fields = {
      type: typeof input.type === 'string' ? input.type : undefined,
      title: typeof input.title === 'string' ? input.title : undefined,
      query: typeof input.query === 'string' && input.query.trim() ? input.query : undefined,
      config: asRecord(input.config),
      dataSource: asRecord(input.data_source),
    };
    const existing = call.name === 'update_dashboard_widget' && id ? byId.get(id) : undefined;
    if (existing) {
      const { config, ...rest } = fields;
      const bindingsUnchanged = (input.query_params === undefined || isDeepStrictEqual(input.query_params, paramsById.get(id!)))
        && (input.data_source === undefined || isDeepStrictEqual(input.data_source, existing.dataSource));
      const queryUnchanged = fields.query === undefined || fields.query === existing.query;
      // The tool refuses a chart update whose merged series can't be drawn and stores none of it.
      if ((fields.type ?? existing.type) === 'chart' && config) {
        const merged = mergeChartConfig(existing.config, canonicalChartKeys(config), bindingsUnchanged).config;
        const drawn = { type: (merged.type || 'bar') as never, series: merged.series as never, horizontal: merged.horizontal as boolean | undefined };
        // Each keyed grain with its own yAxis is checked too, read as normalizeGranularity reads it (y_axis or yAxis).
        const grainOptions = asRecord(merged.granularity)?.options;
        const grainYAxes = (Array.isArray(grainOptions) ? grainOptions : [])
          .map((o) => asRecord(o))
          .filter((o) => typeof o?.key === 'string' && o.key.length > 0)
          .map((o) => (o!.y_axis ?? o!.yAxis) as string | string[] | undefined)
          .filter((y) => Boolean(y));
        if ([(merged.yAxis || '') as string | string[], ...grainYAxes].some((yAxis) => seriesProblem({ ...drawn, yAxis: yAxis! }))) continue;
      }
      if (input.query_params !== undefined) paramsById.set(id!, input.query_params);
      for (const [key, value] of Object.entries(rest)) {
        if (value !== undefined) Object.assign(existing, { [key]: value });
      }
      if (existing.type === 'chart' && (config || (!bindingsUnchanged && existing.config))) {
        existing.config = mergeChartConfig(existing.config, canonicalChartKeys(config ?? {}), bindingsUnchanged).config;
      } else if (config || (!(bindingsUnchanged && queryUnchanged) && existing.config)) {
        existing.config = mergeRefreshedConfig(existing.type ?? '', existing.config, config ?? {}, bindingsUnchanged && queryUnchanged);
      }
      existing.updates = (existing.updates ?? 0) + 1;
      continue;
    }
    // The tool stores a chart's config with canonical keys (chart_type → type, …), so a later update's alias replaces the key.
    if (fields.type === 'chart' && fields.config) fields.config = canonicalChartKeys(fields.config);
    const widget: WidgetWrite = { tool: call.name as WidgetWrite['tool'], widgetId: id, ...fields };
    out.push(widget);
    if (id) {
      byId.set(id, widget);
      paramsById.set(id, input.query_params);
    }
  }
  return out;
}

/** The pattern as a RegExp, or null after recording an invalid one as a failed check, so it can't abort the grade. */
function patternOrCheck(p: RegExp | string, verb: 'matches' | 'avoids', checks: GradeResult['checks']): RegExp | null {
  try {
    return sqlPattern(p);
  } catch (err) {
    checks.push({ name: `widget SQL ${verb} ${p}`, passed: false, detail: `invalid pattern: ${err instanceof Error ? err.message : String(err)}` });
    return null;
  }
}

/**
 * Grade the widgets a dashboard run saved. Score is the fraction of checks that
 * pass; "wrote at least one widget" is always a check, so a run that only
 * explored and never built scores low rather than vacuously passing.
 */
export function gradeWidgets(exp: WidgetExpectations, widgets: WidgetWrite[]): GradeResult {
  const checks: GradeResult['checks'] = [];
  const queries = widgets.map((w) => w.query).filter((q): q is string => !!q);

  checks.push({
    name: 'wrote a widget',
    passed: widgets.length > 0,
    detail: widgets.length > 0 ? undefined : 'no saved dashboard widget',
  });

  for (const p of exp.sqlMustMatch ?? []) {
    const re = patternOrCheck(p, 'matches', checks);
    if (!re) continue;
    const passed = queries.some((q) => q.search(re) >= 0);
    checks.push({ name: `widget SQL matches ${re}`, passed, detail: passed ? undefined : 'no stored widget query matched' });
  }

  for (const p of exp.sqlMustNotMatch ?? []) {
    const re = patternOrCheck(p, 'avoids', checks);
    if (!re) continue;
    const offender = queries.find((q) => q.search(re) >= 0);
    checks.push({
      name: `widget SQL avoids ${re}`,
      passed: !offender,
      detail: offender ? `matched in: ${offender.slice(0, 160).replace(/\s+/g, ' ')}` : undefined,
    });
  }

  for (const c of exp.custom ?? []) {
    let passed = false;
    try {
      passed = c.test(widgets);
    } catch {
      passed = false;
    }
    checks.push({ name: c.name, passed });
  }

  const score = checks.filter((c) => c.passed).length / checks.length;
  return { dimension: 'widgets', score, checks };
}

/**
 * Compact text rendering of the widget writes for the LLM judge — a dashboard
 * run's real output is the widgets, not its closing chat message. Inline data
 * rows are dropped (only their count is kept) to bound the prompt. An empty
 * array on a SQL-backed widget is a placeholder, not its result, so it is left
 * out: rendered as "[0 rows]" the judge read it as a widget that returned nothing.
 */
export function describeWidgetWrites(widgets: WidgetWrite[]): string {
  return widgets
    .map((w, i) => {
      const config = w.config ? { ...w.config } : undefined;
      for (const key of ['data', 'rows']) {
        if (!config || !Array.isArray(config[key])) continue;
        const n = (config[key] as unknown[]).length;
        if (n === 0 && w.query) delete config[key];
        else config[key] = `[${n} rows]`;
      }
      if (config && asRecord(config.granularity)) config.granularity = '[granularity options omitted]';
      return [
        `#${i + 1} ${w.tool} type=${w.type ?? '?'} title=${JSON.stringify(w.title ?? '')}` +
          (w.updates ? ` (then updated ${w.updates}x; final state shown)` : ''),
        w.query ? `  query:\n${w.query.replace(/^/gm, '    ')}` : null,
        w.dataSource ? `  data_source: ${JSON.stringify(w.dataSource)}` : null,
        config ? `  config: ${JSON.stringify(config).slice(0, 1500)}` : null,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');
}
