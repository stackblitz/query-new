/**
 * Deterministic half of the dashboard certification review. Pure — no DB or
 * Snowflake — so it is unit-tested directly and runs inside both the review
 * run's setup (to brief the reviewer) and `submit_certification_review` (to
 * enforce the blocking rules on whatever the reviewer submitted).
 *
 * The data team's review asks three things of every chart: its SQL reads the
 * answer surface, its logic is simple, and it answers one simple question.
 * Only the first is mechanical; this module decides it outright. Simplicity is
 * measured here (complexity signals) but judged by the reviewer, and scope is
 * the reviewer's call alone.
 */
import { createHash } from 'node:crypto';
import type { ChartConfig, DashboardFilterDefinition, WidgetDataSource } from '@/types';
import type {
  CertificationFinding,
  CertificationFixPlan,
  CertificationProposal,
  CertificationPreAuditWidget,
  CertificationPrior,
  CertificationWidgetReview,
  ComplexitySignals,
  TableRef,
} from './certification-types';
import { lintWidget, sqlCode, stripLiterals, widgetSqlStatements } from './widget-lint';
import { DIALECTS, foldUnquotedName } from '@/lib/warehouse/dialects';
import type { SqlDialect } from '@/lib/warehouse/types';
import { granularityQueries } from './granularity';
import { widgetHasSql } from './data-sources';
import { UNBOUND_CONNECTION_PREFIX } from './unbound-connection';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import { isAnswerSurfaceTable, type CatalogScope } from '@/lib/org-config/catalog';
import type { SemanticYaml } from '@/lib/org-config/schema';

// Which tables count as marts is the catalog scope (src/lib/org-config/
// catalog.ts), shared with check_data_availability. Its default database and
// schema (the connection's) resolve bare and two-part names; every non-excluded schema in the
// database is the marts layer (see the multi-schema answer-surface rule in
// src/lib/agent/prompts/shared-knowledge.ts), so the database alone decides
// this check; whether a mart is the right source for the question is the
// reviewer's call. Async callers pass getCatalogScope(); the default is the
// unconfigured fallback.

/**
 * A name part: bare, or in one of the dialect's identifier quotes ("..." or `...`).
 * BigQuery takes unquoted dashes in FROM paths (my-project.ds.t).
 */
function identPattern(dialect: SqlDialect): string {
  const quoted = [...DIALECTS[dialect].lex.identQuotes].map((q) => `${q}[^${q}]+${q}`);
  const bare = dialect === 'bigquery' ? String.raw`[A-Za-z_][\w$]*(?:-\w+)*` : String.raw`[A-Za-z_][\w$]*`;
  return String.raw`(?:${[...quoted, bare].join('|')})`;
}

const chainPattern = (ident: string) => String.raw`${ident}(?:\s*\.\s*${ident}){0,2}`;

// FROM inside these calls is syntax, not a table: EXTRACT(YEAR FROM d), TRIM(x FROM y).
const FROM_KEYWORD_FUNCTIONS = new Set(['EXTRACT', 'TRIM', 'SUBSTRING', 'SUBSTR', 'POSITION', 'OVERLAY', 'DATE_PART']);
// Table functions and keywords that can follow FROM/JOIN without naming a table.
const NON_TABLE_WORDS = new Set(['TABLE', 'LATERAL', 'UNNEST', 'SELECT', 'VALUES']);
// Snowflake's only: LATERAL FLATTEN(...), TABLE(GENERATOR(...)), SEMANTIC_VIEW(...).
const SNOWFLAKE_NON_TABLE_WORDS = new Set(['SEMANTIC_VIEW', 'FLATTEN', 'GENERATOR']);

const upper = (name: string) => name.toUpperCase();
const asWritten = (name: string) => name;
// Unquoted names are folded as the engine folds them (foldUnquotedName), so the pre-audit lists a table as the engine names it.

/**
 * The name parts of a chain, unquoted, unquoted names folded as the engine
 * folds them. A quoted name keeps its case, except on Snowflake, where the
 * pre-audit has always upper-cased it. A quoted part holding dots is a whole
 * path in BigQuery (`project.dataset.table`), so it is split.
 */
function splitChain(chain: string, dialect: SqlDialect): string[] {
  const { identQuotes } = DIALECTS[dialect].lex;
  return (chain.match(new RegExp(identPattern(dialect), 'g')) ?? []).flatMap((p) => {
    if (!identQuotes.includes(p[0])) return [foldUnquotedName(dialect, p)];
    const name = dialect === 'snowflake' ? upper(p.slice(1, -1)) : p.slice(1, -1);
    return dialect === 'bigquery' ? name.split('.') : [name];
  });
}

/** Name of the function whose argument list encloses `index`, if any. */
function enclosingCall(code: string, index: number): string | null {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const c = code[i];
    if (c === ')') depth++;
    else if (c === '(') {
      if (depth === 0) {
        const m = /([A-Za-z_][\w$]*)\s*$/.exec(code.slice(0, i));
        return m ? m[1].toUpperCase() : null;
      }
      depth--;
    }
  }
  return null;
}

/** Common-table-expression names defined in the query (never real tables), upper-cased: matched case-insensitively. */
function cteNames(code: string, dialect: SqlDialect): Set<string> {
  const names = new Set<string>();
  const re = new RegExp(String.raw`(${identPattern(dialect)})\s+AS\s*\(`, 'gi');
  for (const m of code.matchAll(re)) names.add(upper(splitChain(m[1], dialect)[0]));
  return names;
}

export function classifyTable(parts: string[], scope: CatalogScope, dialect: SqlDialect = 'snowflake'): TableRef {
  const name = parts.join('.');
  // The connection's defaults are names as configured, which the engine takes as they are; Snowflake's upper-cased as before.
  const fold = dialect === 'snowflake' ? upper : asWritten;
  let db = fold(scope.defaultDatabase);
  let schema = fold(scope.defaultSchema);
  let table = parts[parts.length - 1];
  if (parts.length === 3) [db, schema, table] = parts;
  else if (parts.length === 2) [schema, table] = parts;
  const resolved = schema ? `${db}.${schema}.${table}` : name;
  return { name, resolved, isMart: isAnswerSurfaceTable(scope, db, schema, table, dialect) };
}

/**
 * Every table (or view / semantic view) a query reads, de-duplicated. The SQL
 * is read in the `dialect` of the connection it runs on: its quotes, comments
 * and table functions.
 */
export function extractTableRefs(sql: string, scope: CatalogScope, dialect: SqlDialect = 'snowflake'): TableRef[] {
  const code = sqlCode(sql, dialect);
  const ctes = cteNames(code, dialect);
  const seen = new Map<string, TableRef>();
  const nonTable = (word: string) => NON_TABLE_WORDS.has(word) || (dialect === 'snowflake' && SNOWFLAKE_NON_TABLE_WORDS.has(word));
  const chain = chainPattern(identPattern(dialect));

  const add = (text: string) => {
    const parts = splitChain(text, dialect);
    if (parts.length === 0) return;
    // CTEs and keywords match in any case, so folding names per engine changes no verdict.
    if (parts.length === 1 && (ctes.has(upper(parts[0])) || nonTable(upper(parts[0])))) return;
    const ref = classifyTable(parts, scope, dialect);
    if (!seen.has(ref.resolved)) seen.set(ref.resolved, ref);
  };

  const fromJoin = new RegExp(String.raw`\b(FROM|JOIN)\s+(${chain})(\s*\()?`, 'gi');
  for (const m of code.matchAll(fromJoin)) {
    if (m[3]) continue; // FROM fn(...) — a table function, handled below if it's a semantic view
    const index = m.index ?? 0;
    if (m[1].toUpperCase() === 'FROM') {
      if (/\bDISTINCT\s+$/i.test(code.slice(0, index))) continue; // IS DISTINCT FROM
      const call = enclosingCall(code, index);
      if (call && FROM_KEYWORD_FUNCTIONS.has(call)) continue;
    } else if (dialect === 'clickhouse' && /\bARRAY\s+$/i.test(code.slice(0, index))) {
      continue; // ARRAY JOIN arr unnests a column
    }
    add(m[2]);
  }

  if (dialect === 'snowflake') {
    const semanticView = new RegExp(String.raw`\bSEMANTIC_VIEW\s*\(\s*(${chain})`, 'gi');
    for (const m of code.matchAll(semanticView)) add(m[1]);
  }

  return [...seen.values()];
}

export function complexitySignals(sql: string, dialect: SqlDialect = 'snowflake'): ComplexitySignals {
  const code = sqlCode(sql, dialect);
  const count = (re: RegExp) => (code.match(re) ?? []).length;
  return {
    lines: sql.split('\n').filter((l) => l.trim().length > 0).length,
    joins: count(/\bJOIN\b/gi),
    ctes: cteNames(code, dialect).size,
    // A CTE body is `name AS (SELECT ...)` — counted under ctes, not here.
    subqueries: count(/\(\s*SELECT\b/gi) - count(/\bAS\s*\(\s*SELECT\b/gi),
    windowFunctions: count(/\bOVER\s*\(/gi),
    caseExpressions: count(/\bCASE\b/gi),
  };
}

// ── What a certification vouches for ──────────────────────────

export interface CertifiableWidget {
  id: string;
  type: string;
  title: string | null;
  config: unknown;
  query: string | null;
  queryParams: Record<string, string> | null;
  dataSource: WidgetDataSource | null;
  connectionId: string | null;
}

/**
 * Hash of what a certification vouches for: the dashboard title, each widget's
 * identity, title, chart shape, data source and the connection its SQL runs on,
 * plus the filter definitions. Layout, filter values and refreshed data are left
 * out on purpose, so moving or refreshing a chart doesn't revoke the
 * certification — changing what it computes, where, or how it is framed does.
 */
export function certificationContentHash(
  widgets: CertifiableWidget[],
  filterDefinitions: DashboardFilterDefinition[],
  title: string,
): string {
  return contentHash(widgets, filterDefinitions, title, coveredConnection);
}

/**
 * certificationContentHash as it was before it covered bound connections:
 * only an unbound one counts. A hash stored then still holds for
 * a dashboard whose widgets run where the certified version's do
 * (certification.ts, holdsCertifiedContent).
 */
export function certificationContentHashBeforeConnections(
  widgets: CertifiableWidget[],
  filterDefinitions: DashboardFilterDefinition[],
  title: string,
): string {
  return contentHash(widgets, filterDefinitions, title, (w) => {
    const connection = coveredConnection(w);
    return connection?.startsWith(UNBOUND_CONNECTION_PREFIX) ? connection : null;
  });
}

function contentHash(
  widgets: CertifiableWidget[],
  filterDefinitions: DashboardFilterDefinition[],
  title: string,
  covered: (w: CertifiableWidget) => string | null,
): string {
  const canonical = JSON.stringify({
    title,
    filters: filterDefinitions,
    widgets: [...widgets].sort((a, b) => a.id.localeCompare(b.id)).map((w) => widgetCanonical(w, covered(w))),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * The connection a widget's hash names, or null when it names none. It is the
 * one the widget's SQL runs on from the column, as refresh resolves it: a
 * 'sql' source's own connectionId shadows the column and is hashed with the
 * source. LEGACY_WAREHOUSE_CONNECTION_ID is left out, as is a widget with no
 * connection, so the hash of a widget the 0098 backfill or the env fallback
 * bound is the one stored before connections were covered. A
 * restore that unbinds a widget changes it too.
 */
export function coveredConnection(w: CertifiableWidget): string | null {
  const source = canonicalSource(w);
  const own = source?.kind === 'sql' ? source.connectionId : undefined;
  const connection = widgetHasSql(w) ? own ?? w.connectionId : null;
  return connection !== null && connection !== own && connection !== LEGACY_WAREHOUSE_CONNECTION_ID ? connection : null;
}

// Same precedence as coerceWidgetDataSource: legacy query columns count only
// when there is no data_source.
function canonicalSource(w: CertifiableWidget) {
  return w.dataSource ?? (w.query ? { kind: 'snowflake' as const, query: w.query, queryParams: w.queryParams } : null);
}

// The shape certificationContentHash hashes per widget. Changing it changes
// every stored certification hash, which revokes every certification.
function widgetCanonical(w: CertifiableWidget, connection: string | null) {
  const config = (w.config ?? {}) as Record<string, unknown>;
  const source = canonicalSource(w);
  return {
    id: w.id,
    type: w.type,
    title: w.title,
    chart: w.type === 'chart'
      ? {
          type: config.type,
          xAxis: config.xAxis,
          yAxis: config.yAxis,
          timeRange: config.timeRange ?? null,
          // The other SQL a chart re-runs is certified too.
          grains: granularityQueries(config as never),
          aggregate: (config.aggregate as { query?: string } | undefined)?.query ?? null,
        }
      : null,
    source,
    ...(connection !== null && { connection }),
  };
}

/**
 * Per-widget counterpart of certificationContentHash: the widget's certified
 * content plus the definitions of the filters its SQL reads, since changing a
 * filter changes what the widget computes. Equal hashes mean an earlier
 * review's judgement of the widget still holds.
 */
export function widgetCertificationHash(w: CertifiableWidget, filterDefinitions: DashboardFilterDefinition[]): string {
  return widgetHash(w, filterDefinitions, coveredConnection(w));
}

/**
 * widgetCertificationHash as it was before it covered bound connections,
 * as a review stored then holds it: only an unbound one counts.
 */
export function widgetCertificationHashBeforeConnections(w: CertifiableWidget, filterDefinitions: DashboardFilterDefinition[]): string {
  const connection = coveredConnection(w);
  return widgetHash(w, filterDefinitions, connection?.startsWith(UNBOUND_CONNECTION_PREFIX) ? connection : null);
}

function widgetHash(w: CertifiableWidget, filterDefinitions: DashboardFilterDefinition[], connection: string | null): string {
  const canonical = widgetCanonical(w, connection);
  const source = canonical.source;
  const sql = source && (source.kind === 'snowflake' || source.kind === 'sql') && 'query' in source && source.query
    ? stripLiterals(widgetSqlStatements(source.query, w.type, w.config).map((st) => st.sql).join('\n'))
    : '';
  const filters = filterDefinitions
    .filter((f) => new RegExp(`:${f.param_name}\\b`).test(sql))
    .sort((a, b) => a.param_name.localeCompare(b.param_name));
  return createHash('sha256').update(JSON.stringify({ widget: canonical, filters })).digest('hex');
}

/** Whitespace- and trailing-semicolon-insensitive SQL comparison. */
export function sameSql(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (sql: string | null | undefined) => (sql ?? '').replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
  return norm(a) === norm(b);
}

/**
 * True when the widget runs exactly the SQL a proposal would have written:
 * its query, and every granularity / aggregate statement the proposal named.
 */
export function runsProposal(
  widget: { type: string; query: string | null; config: unknown },
  proposal: Pick<CertificationProposal, 'sql' | 'granularity' | 'aggregate'>,
): boolean {
  if (!sameSql(widget.query, proposal.sql)) return false;
  const config = (widget.config ?? {}) as ChartConfig;
  const grains = new Map(granularityQueries(config).map((g) => [g.key, g.query]));
  for (const [key, sql] of Object.entries(proposal.granularity ?? {})) {
    if (!sameSql(grains.get(key), sql)) return false;
  }
  if (proposal.aggregate && !sameSql(config.aggregate?.query, proposal.aggregate)) return false;
  return true;
}

// ── Proposals ────────────────────────────────────────────────

/**
 * The widget's query and config once a proposal is applied: the query is
 * replaced, and so is each granularity / aggregate statement the proposal
 * names. Shared by proposal validation and the tool that applies proposals,
 * so what was validated is exactly what gets written.
 */
export function applyProposal(
  widget: { type: string; config: unknown },
  proposal: Pick<CertificationProposal, 'sql' | 'granularity' | 'aggregate'>,
): { query: string; config: unknown; problems: string[] } {
  const problems: string[] = [];
  if (widget.type !== 'chart' || !widget.config || typeof widget.config !== 'object') {
    if (proposal.granularity && Object.keys(proposal.granularity).length > 0) problems.push('only charts have granularity options');
    if (proposal.aggregate) problems.push('only charts have an aggregate query');
    return { query: proposal.sql, config: widget.config, problems };
  }

  const chart = widget.config as ChartConfig;
  let config: ChartConfig = chart;
  const grains = proposal.granularity ?? {};
  const options = chart.granularity?.options ?? [];
  for (const key of Object.keys(grains)) {
    if (!options.some((o) => o.key === key)) problems.push(`the chart has no granularity option "${key}"`);
  }
  if (chart.granularity && Object.keys(grains).length > 0) {
    config = {
      ...config,
      granularity: {
        ...chart.granularity,
        options: options.map((o) => (grains[o.key] ? { ...o, query: grains[o.key] } : o)),
      },
    };
  }
  if (proposal.aggregate) {
    if (chart.aggregate) config = { ...config, aggregate: { ...chart.aggregate, query: proposal.aggregate } };
    else problems.push('the chart has no aggregate query');
  }
  return { query: proposal.sql, config, problems };
}

/**
 * Why a proposal can't be offered as written: the widget it would produce
 * would fail the server's own blocking rules on the next review (a table
 * outside the answer surface, a statement ignoring the time range) or a lint rule the
 * reviewer is told to treat as a failure. Empty when it is fine. Catching it
 * here keeps an applied fix from failing the very next review.
 */
export function proposalProblems(
  widget: { type: string; title: string | null; config: unknown; queryParams?: Record<string, string> | null },
  proposal: Pick<CertificationProposal, 'sql' | 'granularity' | 'aggregate'>,
  filterDefs: DashboardFilterDefinition[],
  scope: CatalogScope,
  semantic?: SemanticYaml,
  dialect: SqlDialect = 'snowflake',
  connectionId?: string,
): string[] {
  const applied = applyProposal(widget, proposal);
  const problems = [...applied.problems];

  const statements = widgetSqlStatements(applied.query, widget.type, applied.config);
  const nonMart = [
    ...new Set(statements.flatMap((st) => extractTableRefs(st.sql, scope, dialect)).filter((t) => !t.isMart).map((t) => t.resolved)),
  ];
  if (nonMart.length > 0) problems.push(`reads ${nonMart.join(', ')}, outside the answer surface`);

  const lint = lintWidget(
    {
      type: widget.type,
      title: widget.title,
      config: applied.config,
      dataSource: { kind: 'snowflake', query: applied.query, queryParams: widget.queryParams ?? undefined },
    },
    filterDefs,
    semantic,
    dialect,
    connectionId,
  );
  for (const finding of lint) problems.push(`${finding.rule}: ${finding.message}`);
  return problems;
}

// ── Earlier reviews ─────────────────────────────────────────

/** What a completed earlier review recorded, as loadPriorReviews selects it. */
export interface PriorReview {
  id: string;
  createdAt: Date;
  preAudit: CertificationPreAuditWidget[] | null;
  widgets: CertificationWidgetReview[] | null;
  dashboardTitle: string | null;
  dashboardFindings: CertificationFinding[] | null;
}

/**
 * Where a widget stands against earlier reviews (see CertificationPriorStatus).
 * Carried: the newest review that saw this exact widget (same hash) passed it. Applied proposal: the latest review proposed SQL for it and the widget
 * now runs exactly that. Pure given the loaded reviews.
 */
export function priorStanding(
  widget: { id: string; hash: string; type: string; query: string | null; config: unknown },
  reviews: PriorReview[],
): CertificationPrior {
  // The newest review that saw this exact widget decides: a later failure on
  // the same content (e.g. a reopened widget the fix couldn't change) must
  // not be skipped in favour of an older pass.
  const sameContent = reviews.find((r) => r.preAudit?.find((f) => f.widget_id === widget.id)?.widget_hash === widget.hash);
  const sameVerdict = sameContent?.widgets?.find((v) => v.widget_id === widget.id)?.verdict;
  if (sameContent && sameVerdict === 'pass') {
    return { status: 'carried', review_id: sameContent.id, reviewed_at: sameContent.createdAt.toISOString(), verdict: sameVerdict };
  }

  const latest = reviews.find((r) => r.widgets?.some((v) => v.widget_id === widget.id));
  if (!latest) return { status: 'new' };
  const last = latest.widgets!.find((v) => v.widget_id === widget.id)!;
  const base = { review_id: latest.id, reviewed_at: latest.createdAt.toISOString(), verdict: last.verdict, findings: last.findings };
  if (latest === reviews[0] && last.proposal && runsProposal(widget, last.proposal)) {
    return { status: 'applied_proposal', ...base };
  }
  return { status: 'changed', ...base };
}

/**
 * True when an earlier review saw this same dashboard title and raised nothing
 * about it, so the reviewer needn't judge it again.
 */
export function titleSettled(title: string, reviews: PriorReview[]): boolean {
  const latestWithTitle = reviews.find((r) => r.dashboardTitle === title);
  return Boolean(latestWithTitle) && !(latestWithTitle!.dashboardFindings ?? []).some((f) => f.criterion === 'title');
}

/**
 * What changed between a certified review and the dashboard now: widgets by
 * their certification hash, plus the title.
 */
export function certificationDiff(
  certified: { title: string | null; widgetHashes: Record<string, string> },
  current: { title: string; widgetHashes: Record<string, string> },
): { changed_widgets: number; added_widgets: number; removed_widgets: number; title_changed: boolean } {
  const before = certified.widgetHashes;
  const after = current.widgetHashes;
  const ids = (o: Record<string, string>) => Object.keys(o);
  return {
    changed_widgets: ids(after).filter((id) => id in before && before[id] !== after[id]).length,
    added_widgets: ids(after).filter((id) => !(id in before)).length,
    removed_widgets: ids(before).filter((id) => !(id in after)).length,
    title_changed: certified.title !== null && certified.title !== current.title,
  };
}

// ── Dashboard title ──────────────────────────────────────────

// Titles the create flows fill in (see MyDashboardsTab, ChatModeIndicator) or
// that say nothing about the content.
const PLACEHOLDER_TITLE = /^(untitled|new|my|test)?\s*(dashboard)?\s*(\(?\d+\)?)?$/i;

/**
 * A certified dashboard is listed company-wide by its title, so it needs a
 * real one. Catches only the mechanical cases (blank, a create-flow
 * placeholder); whether a real title describes the content is the reviewer's
 * call.
 */
export function dashboardTitleFinding(title: string | null | undefined): CertificationFinding | null {
  const trimmed = (title ?? '').trim();
  if (trimmed.length >= 3 && !PLACEHOLDER_TITLE.test(trimmed)) return null;
  return {
    criterion: 'title',
    message: trimmed
      ? `"${trimmed}" is a placeholder. Give the dashboard a title that says what it shows (click the title in the header to rename it).`
      : 'The dashboard has no title. Give it one that says what it shows (click the title in the header to rename it).',
  };
}

// ── Enforcing the blocking rules ─────────────────────────────

export interface SubmittedReview {
  dashboard_findings?: CertificationFinding[];
  widgets: CertificationWidgetReview[];
  fix_plan: CertificationFixPlan;
  summary: string;
}

export interface MergedReview {
  dashboard_findings: CertificationFinding[];
  widgets: CertificationWidgetReview[];
  fix_plan: CertificationFixPlan;
  summary: string;
  passed: boolean;
}

/**
 * Sticky verdicts. A widget an earlier review settled — unchanged since it
 * passed, or now running the SQL that review proposed — passes on judgement
 * unless the reviewer re-opens it with a stated reason; otherwise consecutive
 * reviews could disagree with each other forever. Returns null when the
 * reviewer's own verdict stands. The deterministic rules in mergeReview still
 * apply on top either way.
 */
function settledByEarlierReview(
  fact: CertificationPreAuditWidget,
  given: CertificationWidgetReview | undefined,
): CertificationWidgetReview | null {
  const status = fact.prior?.status;
  if (status !== 'carried' && status !== 'applied_proposal') return null;
  if (given && (given.verdict === 'pass' || given.reopen_reason?.trim())) return null;
  // The reviewer skipped an applied proposal: it still has to be looked at.
  if (!given && status === 'applied_proposal') return null;

  const when = fact.prior?.reviewed_at ? ` (${fact.prior.reviewed_at.slice(0, 10)})` : '';
  const notes = [
    status === 'carried'
      ? `Unchanged since an earlier review passed it${when}.`
      : `Runs the SQL an earlier review proposed for it${when}.`,
  ];
  if (given && given.verdict !== 'pass') {
    const raised = [...given.findings.map((f) => f.message), ...given.questions];
    notes.push(`The reviewer raised${raised.length ? `: ${raised.join(' / ')}` : ' an issue'} — without a reopen reason, so it doesn't block.`);
  }
  return {
    widget_id: fact.widget_id,
    title: fact.title,
    verdict: 'pass',
    findings: [],
    questions: [],
    // Kept as a suggestion: it can't block a settled widget.
    ...(given?.proposal ? { proposal: { ...given.proposal, optional: true } } : {}),
    server_notes: notes,
  };
}

function block(review: CertificationWidgetReview, note: string, finding?: CertificationFinding): void {
  if (review.verdict === 'pass') review.verdict = 'fail';
  review.server_notes = [...(review.server_notes ?? []), note];
  if (finding && !review.findings.some((f) => f.message === finding.message)) review.findings.push(finding);
}

/**
 * Combine the reviewer's submission with the pre-audit facts. The reviewer
 * judges simplicity and scope; the facts it cannot overrule are enforced here:
 * a widget that errors, returns nothing, refreshes from nothing, reads outside
 * the answer surface, or ignores the dashboard time range without naming a timeframe
 * in its title cannot pass, and a widget the reviewer skipped is a question. A dashboard passes only when every widget does and nothing is
 * wrong with the dashboard itself — its title is checked here too.
 */
export function mergeReview(
  preAudit: CertificationPreAuditWidget[],
  submitted: SubmittedReview,
  dashboard: { title: string | null },
): MergedReview {
  const byId = new Map(submitted.widgets.map((w) => [w.widget_id, w]));
  const widgets: CertificationWidgetReview[] = [];

  for (const fact of preAudit) {
    const given = byId.get(fact.widget_id);
    const settled = settledByEarlierReview(fact, given);
    const review: CertificationWidgetReview = settled
      ?? (given
        ? { ...given, title: fact.title, findings: [...given.findings], questions: [...given.questions] }
        : {
            widget_id: fact.widget_id,
            title: fact.title,
            verdict: 'question',
            findings: [],
            questions: [],
            server_notes: ['The reviewer returned no verdict for this widget.'],
          });

    // An optional proposal is a suggestion on a passing widget; on a widget
    // that has to change it is the fix, so it can't be optional.
    if (review.proposal && review.verdict !== 'pass' && review.proposal.optional) {
      review.proposal = { ...review.proposal, optional: false };
    }

    if (fact.source === 'inline') {
      block(review, 'Static data cannot be certified.', {
        criterion: 'refreshable',
        message: 'This widget holds a fixed copy of its data and never refreshes. Back it with a query so it stays current.',
      });
    } else if (fact.execution.status === 'error') {
      block(review, 'The query failed when run for the review.', {
        criterion: 'correctness',
        message: `The widget's query fails: ${fact.execution.error ?? 'unknown error'}`,
      });
    } else if (fact.execution.status === 'empty') {
      block(review, 'The query returned no rows when run for the review.', {
        criterion: 'correctness',
        message: 'The widget returns no rows with the dashboard\'s current filters.',
      });
    }

    if (fact.non_mart_tables.length > 0) {
      block(review, 'Reads tables outside the answer surface.', {
        criterion: 'marts',
        message: `Reads ${fact.non_mart_tables.join(', ')}, which ${fact.non_mart_tables.length === 1 ? 'is' : 'are'} outside the answer surface.`,
      });
    }

    const unbound = fact.time_range?.unbound_statements ?? [];
    if (fact.source === 'snowflake' && unbound.length > 0) {
      block(review, 'SQL ignores the dashboard time range and the title names no timeframe.', {
        criterion: 'time_range',
        message: `${unbound.join(', ')} ${unbound.length === 1 ? 'does' : 'do'} not filter on the dashboard's time range (:range_start / :range_end), and the title doesn't name a timeframe, so the chart won't follow the range picker.`,
      });
    }

    widgets.push(review);
  }

  const dashboardFindings = [...(submitted.dashboard_findings ?? [])];
  const titleFinding = dashboardTitleFinding(dashboard.title);
  if (titleFinding && !dashboardFindings.some((f) => f.criterion === 'title')) dashboardFindings.push(titleFinding);

  const passed =
    widgets.length > 0 && widgets.every((w) => w.verdict === 'pass') && dashboardFindings.length === 0;
  return { dashboard_findings: dashboardFindings, widgets, fix_plan: submitted.fix_plan, summary: submitted.summary, passed };
}

/**
 * Why a review can't certify the dashboard right now, or null when it can.
 * Only the newest review counts: an older pass of the same content (a re-run,
 * or an edit that was reverted) must not offer a second Certify.
 */
export function certifyBlocker(input: {
  status: string;
  isCurrent: boolean;
  isLatest: boolean;
  alreadyCertified: boolean;
  renewalNeedsNewReview: boolean;
}): string | null {
  if (input.status !== 'passed') return 'Only a passing review can certify this dashboard.';
  if (input.alreadyCertified) return 'This dashboard is already certified.';
  if (!input.isLatest) return 'A newer review exists. Use that review, or run it again.';
  if (!input.isCurrent) return 'The dashboard has changed since this review. Run the review again.';
  if (input.renewalNeedsNewReview) return 'Re-certification is due: run the review again to renew it.';
  return null;
}
