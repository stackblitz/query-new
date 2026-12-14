import { OP_LABELS } from './client';

/** Rows of each result shown to the agent: all a run's snapshot keeps (execute-scheduled-query stores 50). */
const SAMPLE_ROWS = 50;

/**
 * Characters of each seed block (a query's SQL, a result's rows). The seed
 * opens every reply's history, which prompt.ts cuts at MAX_MSG_CHARS; four
 * blocks this size, six free-text pieces of SEED_LINE_MAX_CHARS and the
 * labels stay under it.
 */
export const SEED_BLOCK_MAX_CHARS = 10_000;

/** Characters of each free-text seed piece: the item name, the rule's metric, column and operator, and both column lists. */
export const SEED_LINE_MAX_CHARS = 1_000;

export interface ThresholdRule {
  metric: string;
  column: string | null;
  operator: string;
  value: string;
}

export interface ThreadContextRun {
  resultSnapshot: Record<string, unknown>[] | null;
  resultColumns: string[] | null;
  resultRowCount: number | null;
  reportSql: string | null;
  thresholdActualValue: string | null;
  checkSql: string | null;
  checkResultSnapshot: Record<string, unknown>[] | null;
  checkResultColumns: string[] | null;
  checkResultRowCount: number | null;
  thresholdMetric: string | null;
  thresholdColumn: string | null;
  thresholdOperator: string | null;
  thresholdValue: string | null;
}

export interface ThreadContextItem {
  name: string;
  sqlQuery: string;
  thresholdMetric: string;
  thresholdColumn: string | null;
  thresholdOperator: string;
  thresholdValue: string;
}

type StoredRule = Pick<ThreadContextRun, 'thresholdMetric' | 'thresholdColumn' | 'thresholdOperator' | 'thresholdValue'>;

function hasStoredRule(run: StoredRule): run is StoredRule & { thresholdMetric: string; thresholdOperator: string; thresholdValue: string } {
  return run.thresholdMetric !== null && run.thresholdOperator !== null && run.thresholdValue !== null;
}

/**
 * The threshold rule a run was evaluated with. Stored on report runs, and
 * later on every threshold run; older runs fall back to
 * the item's current rule.
 */
export function runThresholdRule(item: ThreadContextItem, run: StoredRule): ThresholdRule {
  if (hasStoredRule(run)) {
    return { metric: run.thresholdMetric, column: run.thresholdColumn, operator: run.thresholdOperator, value: run.thresholdValue };
  }
  return { metric: item.thresholdMetric, column: item.thresholdColumn, operator: item.thresholdOperator, value: item.thresholdValue };
}

function sampleJson(rows: Record<string, unknown>[] | null): string {
  return JSON.stringify((rows ?? []).slice(0, SAMPLE_ROWS), null, 2);
}

/** Leading rows, at most SAMPLE_ROWS, whose sampleJson fits SEED_BLOCK_MAX_CHARS. */
function boundedRows(rows: Record<string, unknown>[] | null): Record<string, unknown>[] {
  const candidates = (rows ?? []).slice(0, SAMPLE_ROWS);
  // sampleJson is "[\n" + each row's indented JSON, joined by ",\n", + "\n]". So a
  // row adds its own one-row sampleJson minus the brackets, plus a separator,
  // and the length grows without re-serialising the rows already kept.
  let shown = 0;
  let length = 0;
  for (const row of candidates) {
    const alone = sampleJson([row]).length;
    const next = shown === 0 ? alone : length + ',\n'.length + alone - '[\n\n]'.length;
    if (next > SEED_BLOCK_MAX_CHARS) break;
    length = next;
    shown++;
  }
  return candidates.slice(0, shown);
}

/** A fenced SQL block, cut at SEED_BLOCK_MAX_CHARS with a comment saying so. */
function sqlBlock(sql: string): string {
  const body =
    sql.length > SEED_BLOCK_MAX_CHARS
      ? `${sql.slice(0, SEED_BLOCK_MAX_CHARS)}\n-- [truncated: first ${SEED_BLOCK_MAX_CHARS} of ${sql.length} characters]`
      : sql;
  return `\`\`\`sql\n${body}\n\`\`\``;
}

/** The first SEED_LINE_MAX_CHARS of free text, and a note to append when that cut some off. */
function cutText(text: string): { head: string; note: string } {
  return text.length > SEED_LINE_MAX_CHARS
    ? { head: text.slice(0, SEED_LINE_MAX_CHARS), note: ` [truncated: first ${SEED_LINE_MAX_CHARS} of ${text.length} characters]` }
    : { head: text, note: '' };
}

/** The item name, quoted, cut at SEED_LINE_MAX_CHARS with a note saying so. */
function nameLine(name: string): string {
  const { head, note } = cutText(name);
  return `"${head}"${note}`;
}

/** The rule's metric as the trigger line shows it, e.g. sum(ARR). Both parts are user-entered, so each is cut like the name. */
function metricLabel(rule: ThresholdRule): string {
  const metric = cutText(rule.metric);
  if (!rule.column || rule.metric === 'row_count') return `${metric.head}${metric.note}`;
  const column = cutText(rule.column);
  return `${metric.head}${metric.note}(${column.head}${column.note})`;
}

/** The rule's operator as the trigger line shows it, e.g. >. The route stores any text, so one without a label is cut like the name. */
function operatorLabel(operator: string): string {
  const label = OP_LABELS[operator];
  if (label) return label;
  const { head, note } = cutText(operator);
  return `${head}${note}`;
}

/** Leading column names whose list fits SEED_LINE_MAX_CHARS, with a note when some are left out. */
function columnsLine(columns: string[] | null): string {
  const all = columns ?? [];
  // One pass over the running length: a result can have thousands of columns.
  let length = 0;
  let shown = 0;
  while (shown < all.length) {
    const next = length + (shown > 0 ? ', '.length : 0) + all[shown].length;
    if (next > SEED_LINE_MAX_CHARS) break;
    length = next;
    shown++;
  }
  const list = all.slice(0, shown).join(', ');
  return shown < all.length ? `${list} [first ${shown} of ${all.length} columns]` : list;
}

/**
 * First message of the agent session behind a scheduled-query Slack thread.
 * A report post also carries the check query that tripped it: its SQL, rule
 * and rows, so "which deals triggered this?" can be answered without a query.
 */
export function buildThreadContextMessage(item: ThreadContextItem, run: ThreadContextRun): string {
  const sample = run.resultSnapshot ?? [];
  const sampleRows = boundedRows(sample);
  // Labelled only when the size cap dropped rows, so an uncut seed reads as before.
  const sampleLabel =
    sampleRows.length < Math.min(sample.length, SAMPLE_ROWS)
      ? `Sample data (first ${sampleRows.length} of ${run.resultRowCount ?? sample.length}):`
      : 'Sample data:';
  const result =
    `Result: ${run.resultRowCount ?? 0} rows\n` +
    `Columns: ${columnsLine(run.resultColumns)}\n\n` +
    `${sampleLabel}\n${sampleJson(sampleRows)}`;

  if (!run.reportSql) {
    return (
      `[Context from Slack thread]\n\n` +
      `Scheduled query: ${nameLine(item.name)}\n\n` +
      `SQL:\n${sqlBlock(item.sqlQuery)}\n\n` +
      result
    );
  }

  const rule = runThresholdRule(item, run);
  const metric = metricLabel(rule);
  const actual = parseFloat(String(run.thresholdActualValue));
  const checkTotal = run.checkResultRowCount ?? run.checkResultSnapshot?.length ?? 0;
  const checkRows = boundedRows(run.checkResultSnapshot);
  const checkShown = checkRows.length;
  const bound = `${operatorLabel(rule.operator)} ${parseFloat(rule.value)}`;
  const trigger = hasStoredRule(run)
    ? `This report was posted because the check query tripped its threshold: ${metric} = ${actual} ${bound}.`
    : `This report was posted because the check query tripped its threshold; its actual value was ${actual}. ` +
      `This run predates storing the rule it ran with; the item's current rule, which may have been edited since, is ${metric} ${bound}.`;
  const checkSqlLabel = run.checkSql
    ? 'Check SQL'
    : "Check SQL (the item's current query: this run predates storing the one it ran)";

  return (
    `[Context from Slack thread]\n\n` +
    `Scheduled query: ${nameLine(item.name)}\n\n` +
    `${trigger}\n\n` +
    `${checkSqlLabel}:\n${sqlBlock(run.checkSql ?? item.sqlQuery)}\n\n` +
    `Check result: ${checkTotal} rows\n` +
    `Check columns: ${columnsLine(run.checkResultColumns)}\n\n` +
    `Check rows (${checkShown < checkTotal ? `first ${checkShown} of ${checkTotal}` : 'all'}):\n${sampleJson(checkRows)}\n\n` +
    `Report SQL:\n${sqlBlock(run.reportSql)}\n\n` +
    result
  );
}
