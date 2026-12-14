import { formatRowsForSummary } from './summary-data';
import { OP_LABELS } from './client';
import { actualValueText, rowCountText } from '@/lib/scheduler/truncated-run';

export interface TriggerContextInput {
  itemName: string;
  metric: string;
  operator: string;
  value: string;
  actual: number | null;
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number | null;
  /** The check query as the run executed it; runs from before it was stored have none. */
  sql?: string | null;
  /** The check's result was cut at SAVED_SQL_MAX_ROWS: rowCount is the kept rows', the whole result had more. */
  truncated?: boolean;
}

/** Characters of the trigger context, not counting the Check SQL line, which has its own cap. */
export const TRIGGER_CONTEXT_MAX_CHARS = 20_000;

/** Characters of the check SQL in the trigger context; outside the rows' budget so a long query never crowds them out. */
export const CHECK_SQL_MAX_CHARS = 10_000;

const TRUNCATED = '\n[trigger rows truncated]';

function checkSqlLine(sql: string | null | undefined): string {
  if (!sql) return '';
  const body =
    sql.length > CHECK_SQL_MAX_CHARS
      ? `${sql.slice(0, CHECK_SQL_MAX_CHARS)}\n-- [truncated: first ${CHECK_SQL_MAX_CHARS} of ${sql.length} characters]`
      : sql;
  return `\nCheck SQL: ${body}`;
}

export function buildTriggerContext(
  t: TriggerContextInput,
  maxChars = TRIGGER_CONTEXT_MAX_CHARS,
): string {
  const total = t.rowCount ?? t.rows.length;
  const op = OP_LABELS[t.operator] ?? t.operator;
  const sqlLine = checkSqlLine(t.sql);
  const limit = maxChars + sqlLine.length;
  const assemble = (budget: number) => {
    const { text, shown } = formatRowsForSummary(t.columns, t.rows, budget);
    const totalText = rowCountText(total, !!t.truncated);
    const rowsLabel = shown < total ? `first ${shown} of ${totalText} rows` : `${totalText} rows`;
    return `Trigger (why this report was sent):
Check: "${t.itemName}" — ${t.metric} = ${actualValueText(t.metric, t.actual, !!t.truncated)} ${op} ${t.value}${sqlLine}
Check rows (${rowsLabel}; first line is the column names, then one JSON array per row):
${text}`;
  };
  // Shrink the row budget by the overflow so the header never forces a cut inside a row.
  let budget = maxChars;
  let out = assemble(budget);
  for (let i = 0; i < 5 && out.length > limit && budget > 0; i++) {
    budget = Math.max(0, budget - (out.length - limit));
    out = assemble(budget);
  }
  return out.length > limit ? out.slice(0, limit) + TRUNCATED : out;
}

export function reportFallbackSummary(a: { itemName: string; reportRowCount: number; truncated?: boolean }): string {
  return `Sent because "${a.itemName}" triggered. Report: ${rowCountText(a.reportRowCount, !!a.truncated)} ${a.reportRowCount === 1 && !a.truncated ? 'row' : 'rows'}.`;
}

const REASON_INTRO = `This report was sent because a check query's threshold triggered; the trigger rows below show what tripped it.`;
const REASON_RULE_WITH_INSTRUCTIONS = `${REASON_INTRO} Explain the trigger the way the analysis instructions ask. If they don't say, open with one line on why this report was sent, based on the trigger rows. Don't quote the threshold metric or value unless asked.`;
const REASON_RULE_DEFAULT = `${REASON_INTRO} Open with one line on why this report was sent, based on the trigger rows. Don't quote the threshold metric or value.`;

export interface SummaryPromptInput {
  name: string;
  sql: string;
  rowCount: number;
  /** The result was cut at SAVED_SQL_MAX_ROWS: rowCount is the kept rows', the whole result had more. */
  truncated?: boolean;
  columns: string[];
  rows: Record<string, unknown>[]; // the rows given to the AI (dataForAI)
  analysisInstructions: string | null;
  threshold: {
    metric: string;
    triggered: boolean;
    actual: number | null;
    operator: string;
    value: string;
  };
  trigger?: TriggerContextInput | null;
}

export function buildSummaryPrompt(input: SummaryPromptInput): string {
  const { name, sql, rowCount, truncated = false, columns, rows: dataForAI, analysisInstructions, threshold, trigger } = input;
  const hasCustomInstructions = !!analysisInstructions;
  const { text: snapshotText, shown } = formatRowsForSummary(columns, dataForAI);
  const dataLabel =
    shown < dataForAI.length
      ? `first ${shown} of ${truncated ? rowCountText(rowCount, true) : dataForAI.length} rows; say the summary covers only these`
      : `${shown} rows`;
  const thresholdNote = trigger
    ? `\n\n${buildTriggerContext(trigger, TRIGGER_CONTEXT_MAX_CHARS)}`
    : threshold.triggered && threshold.actual !== null
      ? `\n\nThreshold was TRIGGERED: actual value ${actualValueText(threshold.metric, threshold.actual, truncated)} ${threshold.operator} ${threshold.value}`
      : '';
  const defaultPrompt = `You are a data analyst writing a brief Slack notification. Write a 2-4 sentence analytical summary of these query results. Be specific about numbers. Do not use markdown headings or bullet points.`;
  const customPrompt = `You are a data analyst writing a Slack notification. Analyze the query results below and follow the user's instructions carefully. Format your response for Slack (use *bold*, bullet points with •, etc. as appropriate).

User's analysis instructions:
${analysisInstructions}`;

  // A cut result: the model is told the count is a floor, so the summary never gives it as the total.
  const rowCountLine = truncated
    ? `${rowCountText(rowCount, true)} (the result was cut at its first ${rowCount.toLocaleString('en-US')} rows: say it has ${rowCountText(rowCount, true)} rows, never exactly ${rowCount.toLocaleString('en-US')})`
    : String(rowCount);
  const reasonRule = hasCustomInstructions ? REASON_RULE_WITH_INSTRUCTIONS : REASON_RULE_DEFAULT;
  return `${trigger ? `${reasonRule}\n\n` : ''}${hasCustomInstructions ? customPrompt : defaultPrompt}

Query: ${name}
SQL: ${sql}
Row count: ${rowCountLine}
Columns: ${columns.join(', ')}
Data (${dataLabel}; first line is the column names, then one JSON array per row):
${snapshotText}${thresholdNote}`;
}
