/**
 * Static checks on a dashboard widget's stored query / data source against the
 * data rules the agent prompts share (src/lib/agent/prompts). Pure — no DB or
 * Snowflake — so it can run inside `validate_dashboard_widgets` on every build
 * turn, and later power an admin dashboard audit.
 *
 * The generic rules always run. The rules about cubes, metrics and tables come
 * from the semantic layer (semantic.yaml), the same fields the prompts render
 * from, and exist only when it declares them.
 *
 * Each rule is a shape that is almost always wrong on a refreshable widget. They
 * are advisory: `validate_dashboard_widgets` reports them as warnings next to
 * the ok/empty/error status, and the agent may keep a flagged shape when the
 * user explicitly asked for it (e.g. subscription-only ARR, a fixed quarter).
 * Keep rules narrow — a false positive trains the agent to ignore the list.
 */
import type { ChartConfig, DashboardFilterDefinition, WidgetDataSource } from '@/types';
import type { SemanticYaml } from '@/lib/org-config/schema';
import { PACK_CONNECTOR_CONFIG } from '#org-pack/connector-config';
import { requiredFilterSql, shortName } from '@/lib/agent/prompts/semantic';
import { dialectHints } from '@/lib/warehouse/dialect-hints';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { scanSqlWithVariants } from '@/lib/warehouse/sql-lexer';
import type { SqlDialect } from '@/lib/warehouse/types';
import { granularityQueries } from './granularity';
import { RANGE_END_PARAM, RANGE_START_PARAM, titleTimeframe } from './time-range';

export interface WidgetLintInput {
  type: string;
  config: unknown;
  dataSource: WidgetDataSource | null;
  /** Enables the time-range rule, which exempts widgets whose title names a timeframe. */
  title?: string | null;
}

export interface WidgetSqlStatement {
  /** 'query', 'granularity:<key>' or 'aggregate'. */
  label: string;
  sql: string;
}

/**
 * Every SQL statement a Snowflake widget re-runs on refresh: its query, each
 * granularity option's query, and a chart's aggregate query.
 */
export function widgetSqlStatements(query: string, widgetType: string, config: unknown): WidgetSqlStatement[] {
  const statements: WidgetSqlStatement[] = [{ label: 'query', sql: query }];
  if (widgetType === 'chart' && config && typeof config === 'object') {
    const chart = config as ChartConfig;
    for (const grain of granularityQueries(chart)) statements.push({ label: `granularity:${grain.key}`, sql: grain.query });
    if (chart.aggregate?.query) statements.push({ label: 'aggregate', sql: chart.aggregate.query });
  }
  return statements;
}

/** True when the SQL filters on both of the dashboard range placeholders. */
export function usesRangeBinding(sql: string, dialect: SqlDialect = 'snowflake'): boolean {
  const code = sqlCode(sql, dialect);
  return new RegExp(`:${RANGE_START_PARAM}\\b`).test(code) && new RegExp(`:${RANGE_END_PARAM}\\b`).test(code);
}

/**
 * Labels of the statements that ignore the dashboard range. Empty when the
 * title names its own timeframe, which exempts the widget.
 */
export function unboundRangeStatements(
  statements: WidgetSqlStatement[],
  title: string | null | undefined,
  dialect: SqlDialect = 'snowflake',
): string[] {
  if (titleTimeframe(title)) return [];
  return statements.filter((s) => !usesRangeBinding(s.sql, dialect)).map((s) => s.label);
}

export interface WidgetLintFinding {
  rule: string;
  message: string;
}

/** Strip SQL comments; string literals are kept (some rules read them). */
export function stripComments(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith("'") ? m : ' '));
}

/** Strip comments AND string literals, for rules about SQL structure. */
export function stripLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
}

/**
 * The SQL's code as the dialect's lexer reads it: comments as a space, every
 * string literal as '', quoted names kept as written. Falls back to
 * stripLiterals for SQL the lexer refuses (the read-only guard refuses it too).
 */
export function sqlCode(sql: string, dialect: SqlDialect): string {
  const { lex, lexVariants } = DIALECTS[dialect];
  const scanned = scanSqlWithVariants(sql, lex, lexVariants);
  return scanned.ok ? scanned.scan.named : stripLiterals(sql);
}

/** As sqlCode, but string literals kept (some rules read them); stripComments for SQL the lexer refuses. */
function sqlWithLiterals(sql: string, dialect: SqlDialect): string {
  const { lex, lexVariants } = DIALECTS[dialect];
  const scanned = scanSqlWithVariants(sql, lex, lexVariants);
  return scanned.ok ? scanned.scan.parseable : stripComments(sql);
}

/** `sql` with the dialect's identifier quotes removed, for matching names however they are quoted. */
function unquoteNames(sql: string, dialect: SqlDialect): string {
  let out = sql;
  for (const quote of DIALECTS[dialect].lex.identQuotes) out = out.replaceAll(quote, '');
  return out;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whether `name` appears in `sql` as a whole identifier (case-insensitive, like unquoted Snowflake names). */
const mentions = (sql: string, name: string) => new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, 'i').test(sql);

/** The span of the parentheses around `i`, or of the whole statement at the top level. */
function enclosingParens(code: string, i: number): [number, number] {
  let start = -1;
  for (let j = i - 1, depth = 0; j >= 0; j--) {
    if (code[j] === ')') depth++;
    else if (code[j] === '(' && depth-- === 0) {
      start = j;
      break;
    }
  }
  let end = code.length;
  for (let j = i, depth = 0; j < code.length; j++) {
    if (code[j] === '(') depth++;
    else if (code[j] === ')' && depth-- === 0) {
      end = j;
      break;
    }
  }
  return [start, end];
}

/**
 * Whether the SQL reads table `name`. A qualified reference matches when the
 * parts both names have agree, so either may be the more qualified:
 * LEGACY.FIN.REVENUE is read by fin.revenue, and FIN.REVENUE by
 * LEGACY.FIN.REVENUE, but neither by PROD.FIN.REVENUE. Identifier quotes are
 * ignored, and an empty part (DB..T, the default schema) matches any. A bare
 * reference matches on the short name, unless it is inside the parentheses
 * (or top-level statement) that define a CTE of that name.
 */
function readsTable(sql: string, name: string, dialect: SqlDialect): boolean {
  const code = unquoteNames(sql, dialect);
  const want = name.replaceAll('"', '').toUpperCase().split('.');
  const short = shortName(name.replaceAll('"', ''));
  const cteScopes = [...code.matchAll(new RegExp(`(?<![\\w$.])${escapeRegExp(short)}\\s+AS\\s*\\(`, 'gi'))].map((m) =>
    enclosingParens(code, m.index),
  );
  const reference = new RegExp(`(?<![\\w$.])((?:[\\w$]*\\.)*)${escapeRegExp(short)}(?![\\w$])`, 'gi');
  for (const m of code.matchAll(reference)) {
    if (!m[1]) {
      if (!cteScopes.some(([start, end]) => m.index > start && m.index < end)) return true;
      continue;
    }
    const got = m[0].toUpperCase().split('.');
    const shared = Math.min(got.length, want.length);
    let agree = true;
    for (let k = 1; k <= shared && agree; k++) {
      const part = got[got.length - k];
      agree = part === '' || part === want[want.length - k];
    }
    if (agree) return true;
  }
  return false;
}

/**
 * Whether the SQL (comments stripped, literals kept) filters `column` to exactly
 * `values`: `column = 'v'` or `column IN ('v', ...)`, in any order and case.
 */
function appliesFilter(sql: string, filter: { column: string; values: string[] }): boolean {
  const want = new Set(filter.values.map((v) => v.toLowerCase()));
  // The value list is scanned by hand: a regex for it backtracks exponentially on a run of quotes.
  const predicate = new RegExp(`(?<![\\w$])${escapeRegExp(filter.column)}\\s*(=|IN\\s*\\()`, 'gi');
  for (let m = predicate.exec(sql); m; m = predicate.exec(sql)) {
    const list = m[1] === '=' ? scanLiteral(sql, skipSpace(sql, predicate.lastIndex)) : scanInList(sql, predicate.lastIndex);
    // Resume after what was scanned, so the work stays linear.
    predicate.lastIndex = Math.max(predicate.lastIndex, list.end);
    if (!list.values) continue;
    const got = new Set(list.values.map((v) => v.toLowerCase()));
    if (got.size === want.size && [...want].every((v) => got.has(v))) return true;
  }
  return false;
}

interface Scanned {
  /** Undefined when the text there is not what was scanned for. */
  values?: string[];
  end: number;
}

const skipSpace = (sql: string, i: number) => {
  while (i < sql.length && /\s/.test(sql[i])) i++;
  return i;
};

/** The string literal at `i` ('' is an escaped quote). */
function scanLiteral(sql: string, i: number): Scanned {
  if (sql[i] !== "'") return { end: i };
  let value = '';
  for (let j = i + 1; j < sql.length; j++) {
    if (sql[j] !== "'") value += sql[j];
    else if (sql[j + 1] === "'") value += sql[++j];
    else return { values: [value], end: j + 1 };
  }
  return { end: sql.length };
}

/** `'a', 'b')` from `i`, just after the opening parenthesis. */
function scanInList(sql: string, i: number): Scanned {
  const values: string[] = [];
  for (;;) {
    const literal = scanLiteral(sql, skipSpace(sql, i));
    if (!literal.values) return { end: literal.end };
    values.push(...literal.values);
    i = skipSpace(sql, literal.end);
    if (sql[i] === ')') return { values, end: i + 1 };
    if (sql[i] !== ',') return { end: i };
    i++;
  }
}

/** ORDER BY ... DESC ... LIMIT 1, each found after the last; one regex for it backtracks polynomially. */
function picksLatestRow(code: string): boolean {
  let at = 0;
  for (const re of [/ORDER\s+BY/gi, /\bDESC\b/gi, /\bLIMIT\s+1\b/gi]) {
    re.lastIndex = at;
    const m = re.exec(code);
    if (!m) return false;
    at = m.index + m[0].length;
  }
  return true;
}

/** The semantic-layer checks lintWidget runs under `semantic`, for the prompts that list them. */
export function semanticChecks(semantic: SemanticYaml | undefined): {
  /** Columns of the cubes' required filters. */
  requiredFilterColumns: string[];
  /** Whether a snapshot flag on a daily flow metric is checked. */
  snapshotFlagOnFlow: boolean;
  /** How the prompts name each composite metric's check, e.g. "ARR without overage". */
  composites: string[];
  /** Whether a cube's input tables are checked. */
  cubeInputs: boolean;
} {
  const cubes = semantic?.cubes ?? [];
  return {
    requiredFilterColumns: [...new Set(cubes.flatMap((c) => c.requiredFilters.map((f) => f.column)))],
    snapshotFlagOnFlow: cubes.some((c) => c.unflaggedFlows),
    composites: (semantic?.metrics ?? []).flatMap((m) => (m.composite?.widgetCheck ? [m.composite.widgetCheck.label] : [])),
    cubeInputs: cubes.some((c) => c.inputTables.length > 0),
  };
}

/** Rules from the semantic layer. None without one. `connectionId`: the connection the SQL runs on, when known. */
function lintSemantic(withLiterals: string, code: string, semantic: SemanticYaml | undefined, dialect: SqlDialect, connectionId: string | undefined): WidgetLintFinding[] {
  if (!semantic) return [];
  const findings: WidgetLintFinding[] = [];
  const queried = semantic.cubes.filter((c) => mentions(code, shortName(c.name)));

  for (const cube of queried) {
    const missing = cube.requiredFilters.filter((f) => !appliesFilter(withLiterals, f));
    if (missing.length > 0) {
      findings.push({
        rule: 'missing-required-filter',
        message: `${shortName(cube.name)} query is missing the required ${missing.map(requiredFilterSql).join(' AND ')} filter.`,
      });
    }
  }

  for (const cube of queried) {
    const flags = cube.snapshotFlags.map((f) => f.column);
    const flows = cube.unflaggedFlows;
    if (flows && flows.metrics.some((m) => mentions(code, m)) && flags.some((f) => mentions(code, f))) {
      findings.push({
        rule: 'snapshot-flag-on-flow-metric',
        message: `${flows.label} are daily flows: SUM them across the period with no ${flags.join(' / ')} filter, which would keep only one day per month.`,
      });
    }
  }

  for (const cube of queried) {
    const latest = cube.snapshotFlags.find((f) => f.selects === 'latest-day-of-month')?.column;
    if (!latest || cube.snapshotFlags.some((f) => mentions(code, f.column))) continue;
    if (picksLatestRow(code)) {
      findings.push({
        rule: 'latest-row-without-snapshot',
        message: `Picks the latest ${shortName(cube.name)} row with ORDER BY ... DESC LIMIT 1, which can land on the still-loading day. For a current value use ${latest} IN ('TRUE').`,
      });
    }
  }

  for (const metric of semantic.metrics) {
    const check = metric.composite?.widgetCheck;
    if (!check || !mentions(code, metric.name)) continue;
    const missing = metric.composite!.of.filter((c) => !mentions(code, c));
    if (missing.length === 0) continue;
    findings.push({
      rule: 'composite-metric-incomplete',
      message:
        check.message ??
        `${metric.name} is queried without ${missing.join(', ')}. By default it is ${metric.composite!.rule}; leave ${missing.length === 1 ? 'it' : 'them'} out only if the user asked for that, and say so in the title.`,
    });
  }

  // Config may qualify tables (DB.SCHEMA.FACT_X) where the SQL doesn't. One finding per short name.
  const seen = new Set<string>();
  for (const table of semantic.cubes.flatMap((c) => c.inputTables)) {
    const short = shortName(table).toUpperCase();
    if (seen.has(short)) continue;
    if (readsTable(code, table, dialect)) {
      seen.add(short);
      findings.push({
        rule: 'cube-input-fact',
        message: `${table} is a semantic cube's input. For a metric the cube publishes, query the cube instead of recomputing it.`,
      });
    }
  }

  // One naming a connection is retired there only; without the widget's, as before, everywhere.
  for (const table of semantic.retiredTables) {
    if (table.connection !== undefined && connectionId !== undefined && table.connection !== connectionId) continue;
    if (readsTable(code, table.name, dialect)) {
      findings.push({
        rule: 'retired-table',
        message: `${table.name} is retired.${table.replacement ? ` Use ${table.replacement}.` : ''}`,
      });
    }
  }

  return findings;
}

function lintSqlQuery(
  query: string,
  widgetType: string,
  chartType: string | undefined,
  filterDefs: DashboardFilterDefinition[],
  semantic: SemanticYaml | undefined,
  dialect: SqlDialect,
  connectionId: string | undefined,
): WidgetLintFinding[] {
  const findings: WidgetLintFinding[] = [];
  const withLiterals = sqlWithLiterals(query, dialect);
  const code = sqlCode(query, dialect);

  // A string in any of the dialect's string quotes ('...', and "..." on BigQuery, Databricks and MySQL).
  if (new RegExp(`[${escapeRegExp(DIALECTS[dialect].lex.stringQuotes)}]20\\d\\d-\\d\\d-\\d\\d`).test(withLiterals)) {
    findings.push({
      rule: 'literal-date',
      message: `Query contains a literal date, so the widget stops moving forward on refresh. Use a relative window (${dialectHints(dialect).relativeDates}) unless the user asked for that fixed period.`,
    });
  }

  findings.push(...lintSemantic(withLiterals, code, semantic, dialect, connectionId));

  if (widgetType === 'chart' && (chartType === 'line' || chartType === 'area') && /\bLIMIT\s+\d+/i.test(code)) {
    findings.push({
      rule: 'series-limit',
      message: 'A time-series chart query has a LIMIT, which silently truncates the series as history grows.',
    });
  }

  for (const f of filterDefs) {
    if (f.type !== 'multi_select') continue;
    if (new RegExp(`=\\s*:${f.param_name}\\b`).test(code)) {
      findings.push({
        rule: 'multi-select-equality',
        message: `:${f.param_name} is a multi_select filter (an array). Use \`column IN (:${f.param_name})\`, not \`= :${f.param_name}\`.`,
      });
    }
  }

  return findings;
}

function lintToolSource(
  ds: Extract<WidgetDataSource, { kind: 'tool' }>,
  widgetType: string,
  config: Record<string, unknown>,
): WidgetLintFinding[] {
  const findings: WidgetLintFinding[] = [];

  if (widgetType === 'kpi' && !config.metric) {
    findings.push({
      rule: 'tool-kpi-missing-metric',
      message:
        'Tool-backed KPI has no config.metric, so it shows the first cell of the first row. Set config.metric (e.g. { aggregation: "count" }).',
    });
  }

  findings.push(...(PACK_CONNECTOR_CONFIG.lintToolSource?.(ds, widgetType, config) ?? []));

  return findings;
}

/**
 * A SQL-backed KPI takes its value from the query's first column and its comparison from the second
 * (widget-config.ts). With a one-column query, a `comparisonValue` stored in the config is never
 * refreshed: it is a typed-in number that goes stale while the card says it is live. Needs the
 * executed query's columns, so it runs in widget validation rather than in lintWidget.
 */
export function lintKpiQueryResult(widgetType: string, config: unknown, columns: string[]): WidgetLintFinding[] {
  if (widgetType !== 'kpi' || !config || typeof config !== 'object') return [];
  const c = config as Record<string, unknown>;
  if (c.metric || c.comparisonValue === undefined || c.comparisonValue === null || columns.length >= 2) return [];
  return [
    {
      rule: 'kpi-static-comparison',
      message:
        'KPI has config.comparisonValue but its query returns one column, so the comparison is a fixed number that never refreshes. Return the prior-period value as the second column of the same query and remove config.comparisonValue.',
    },
  ];
}

/**
 * Lint one widget. Returns [] for inline-data widgets. `semantic` is the
 * semantic layer the prompts render from (getPromptSemantic()); without one only
 * the generic rules run. `dialect` is that of the connection the widget's SQL
 * runs on: it decides how the SQL is lexed and which SQL the advice shows.
 * `connectionId`: that connection's id, when known; a retired table that
 * names another connection isn't flagged.
 */
export function lintWidget(
  widget: WidgetLintInput,
  filterDefs: DashboardFilterDefinition[] = [],
  semantic?: SemanticYaml,
  dialect: SqlDialect = 'snowflake',
  connectionId?: string,
): WidgetLintFinding[] {
  const ds = widget.dataSource;
  if (!ds) return [];
  const config =
    widget.config && typeof widget.config === 'object' ? (widget.config as Record<string, unknown>) : {};
  if (ds.kind === 'tool') return lintToolSource(ds, widget.type, config);
  const chartType = typeof config.type === 'string' ? config.type : undefined;
  const findings = lintSqlQuery(ds.query, widget.type, chartType, filterDefs, semantic, dialect, connectionId);

  if (widget.title !== undefined) {
    const unbound = unboundRangeStatements(widgetSqlStatements(ds.query, widget.type, widget.config), widget.title, dialect);
    if (unbound.length > 0) {
      const { sql } = dialectHints(dialect);
      findings.push({
        rule: 'unbound-time-range',
        message: `${unbound.join(', ')} ${unbound.length === 1 ? 'does' : 'do'} not filter on the dashboard range. Add \`date_col BETWEEN ${sql.rangeBound('range_start')} AND ${sql.rangeBound('range_end')}\`, or, if this widget is meant to show a fixed timeframe, name it in the title (e.g. "Current ARR", "Signups — FY2025").`,
      });
    }
  }
  return findings;
}
