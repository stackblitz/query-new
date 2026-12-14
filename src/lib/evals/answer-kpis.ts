import { EVAL_REFERENCE_SQL_MAX_CHARS, kpiColumnPattern } from './case-schema';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { checkReadOnlySql } from '@/lib/warehouse/read-only';

// "Save as eval": the figures an answer shows, matched to the cells
// of the query results the run got, so each can become an expect.kpis entry.
// The graders read a KPI from the run's tool results, not the prose (see
// evals/harness/graders/kpi.ts), so a candidate carries the cell's own value
// and column, never the rounded number the answer printed.

/** A run_sql call of the run that returned rows. */
export interface RunQuery {
  sql: string;
  columns: string[];
  rows: Record<string, unknown>[];
  /** The org connection it ran on, when the run named one (a run with two or more); else the run's default. */
  connection?: string;
}

export interface KpiCandidate {
  /** Stable within one draft: `${query}:${row}:${column}`. */
  key: string;
  /** A readable name from the column, e.g. TOTAL_REVENUE → "total revenue". */
  name: string;
  column: string;
  /** The cell's value, as the grader will read it from a new run. */
  value: number;
  /** The figure as the answer wrote it, e.g. "$1.2M". */
  shown: string;
  sql: string;
  /** 0-based, in the order the run made its queries. */
  queryIndex: number;
  rowCount: number;
  /**
   * The query the grader would read this column from in a replay of the run:
   * the last one-row result with a matching column. Another query than
   * queryIndex means a KPI on this column is checked against that one's figure.
   */
  gradedFrom: number | null;
  /** The SQL whose first column of the first row is this value; null when there isn't one (see referenceSqlUnavailable). */
  referenceSql: string | null;
  referenceSqlUnavailable?: string;
  /** The connection referenceSql runs on: its query's (RunQuery.connection). */
  connection?: string;
}

/** A number written in prose, with the half-unit its last digit stands for. */
interface ShownNumber {
  text: string;
  /** Candidate true values: a percentage may be stored as points or as a ratio. */
  values: { value: number; halfUnit: number }[];
}

const SCALES: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };

// A figure: optional sign and currency, digits (with thousands commas), an
// optional fraction and an optional scale or percent. Not part of a word, a
// date, a time or a version (2024-01-31, 10:30, 1.2.3).
const NUMBER = /(?<![\w.\-/:])([-−])?[$€£]?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?:\s?(%|(?:k|mm|m|bn|b|thousand|million|billion)\b))?(?![\w]|[-/:]\d|\.\d)/gi;

/** The answer without what isn't a figure it states: SQL blocks, code and ordered-list markers. */
function proseOf(answer: string): string {
  return answer
    .replace(/<details>[\s\S]*?<\/details>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/^\s*\d+[.)]\s/gm, ' ');
}

/** Every number the answer writes, in order. */
export function shownNumbers(answer: string): ShownNumber[] {
  const out: ShownNumber[] = [];
  for (const m of proseOf(answer).matchAll(NUMBER)) {
    const [text, , whole, fraction = '', suffixRaw] = m;
    const n = Number(`${whole.replace(/,/g, '')}${fraction}`);
    if (!Number.isFinite(n)) continue;
    const decimals = fraction ? fraction.length - 1 : 0;
    const half = 0.5 * 10 ** -decimals;
    const suffix = suffixRaw?.toLowerCase();
    if (suffix === '%') {
      out.push({ text: text.trim(), values: [{ value: n, halfUnit: half }, { value: n / 100, halfUnit: half / 100 }] });
    } else {
      const scale = suffix ? SCALES[suffix] : 1;
      out.push({ text: text.trim(), values: [{ value: n * scale, halfUnit: half * scale }] });
    }
  }
  return out;
}

function numericCell(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  // Snowflake NUMBER/DECIMAL columns can come back as strings.
  if (typeof raw === 'string' && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(raw.trim())) return Number(raw);
  return null;
}

/** Whether `shown` is `cell` as the answer would have rounded it (sign aside: "down 5%" is often -0.05). */
function matches(shown: ShownNumber, cell: number): boolean {
  const abs = Math.abs(cell);
  return shown.values.some(({ value, halfUnit }) => Math.abs(abs - value) <= halfUnit * (1 + 1e-9));
}

function readableName(column: string): string {
  return column.replace(/_+/g, ' ').trim().toLowerCase() || column;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The KPI's reference query: first column of the first row, as case-schema fixes its extract. */
function referenceSqlFor(query: RunQuery, column: string): { sql: string } | { unavailable: string } {
  if (query.rows.length !== 1) {
    return { unavailable: `From a ${query.rows.length}-row result: a referenceSql is read from its first row only` };
  }
  const base = query.sql.trim().replace(/;+\s*$/, '');
  const sql = query.columns[0] === column ? base : `SELECT ${quoteIdent(column)} FROM (\n${base}\n) AS q`;
  if (sql.length > EVAL_REFERENCE_SQL_MAX_CHARS) return { unavailable: 'The query is too long for a referenceSql' };
  if (!checkReadOnlySql(sql, DIALECTS.snowflake, { quiet: true }).ok) return { unavailable: 'The query is not a single read-only statement' };
  return { sql };
}

/** At most this many candidates: enough for any answer, few enough to review. */
export const MAX_KPI_CANDIDATES = 30;
/** Rows matched per result: past them a figure is in a long table, which the grader can't read a KPI from anyway. */
export const MAX_ROWS_SCANNED = 200;

/**
 * The result cells the answer's figures match, in the order the answer shows
 * them; one candidate per cell. A number the answer writes that matches no
 * numeric cell (a year, "top 5") is left out.
 */
export function findKpiCandidates(answer: string, queries: RunQuery[]): KpiCandidate[] {
  // As extractKpiValue (evals/harness/graders/kpi.ts) picks the result: the last one-row one with the column.
  const gradedFrom = (column: string) => {
    const pattern = kpiColumnPattern(column);
    const i = queries.findLastIndex((q) => q.rows.length === 1 && q.columns.some((c) => pattern.test(c)));
    return i === -1 ? null : i;
  };
  const out: KpiCandidate[] = [];
  const seen = new Set<string>();
  for (const shown of shownNumbers(answer)) {
    queries.forEach((query, queryIndex) => {
      query.rows.slice(0, MAX_ROWS_SCANNED).forEach((row, rowIndex) => {
        for (const column of query.columns) {
          const cell = numericCell(row[column]);
          const key = `${queryIndex}:${rowIndex}:${column}`;
          if (cell === null || seen.has(key) || !matches(shown, cell)) continue;
          seen.add(key);
          const ref = referenceSqlFor(query, column);
          out.push({
            key,
            name: readableName(column),
            column,
            value: cell,
            shown: shown.text,
            sql: query.sql,
            queryIndex,
            rowCount: query.rows.length,
            gradedFrom: gradedFrom(column),
            referenceSql: 'sql' in ref ? ref.sql : null,
            ...('unavailable' in ref && { referenceSqlUnavailable: ref.unavailable }),
            ...(query.connection !== undefined && { connection: query.connection }),
          });
        }
      });
    });
    if (out.length >= MAX_KPI_CANDIDATES) break;
  }
  return out.slice(0, MAX_KPI_CANDIDATES);
}
