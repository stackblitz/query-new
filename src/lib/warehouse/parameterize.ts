import { RANGE_END_PARAM, RANGE_START_PARAM } from '@/lib/dashboards/time-range';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { scanSqlWithVariants, sourceIndex } from '@/lib/warehouse/sql-lexer';
import type { BindStyle, QueryParams, QueryParamValue, SqlDialect } from '@/lib/warehouse/types';

type Bind = string | number | boolean | null;

/**
 * The placeholder each dialect's adapter takes (its `binds`, preferred first):
 * dashboard and workflow SQL is written with :name and rewritten to these.
 */
export const DIALECT_BIND_STYLE: Record<SqlDialect, BindStyle> = {
  snowflake: 'question',
  postgres: 'dollar',
  redshift: 'dollar',
  duckdb: 'dollar',
  sqlite: 'question',
  bigquery: 'at-name',
  databricks: 'colon-name',
  clickhouse: 'brace-typed',
  mysql: 'question',
  mariadb: 'question',
};

const isRangeParam = (name: string) => name === RANGE_START_PARAM || name === RANGE_END_PARAM;

/**
 * `expr` (a placeholder or a literal holding 'YYYY-MM-DD') as a date, as the
 * dashboard range binds it. Snowflake widget SQL casts it itself
 * (TO_DATE(:range_start)), so it is left alone there; elsewhere widgets write
 * `d BETWEEN :range_start AND :range_end` and the cast comes from here.
 */
export function castRangeDate(dialect: SqlDialect, expr: string): string {
  if (dialect === 'snowflake') return expr;
  // Excel dates are ISO text. CAST(... AS DATE) in SQLite returns only the year.
  if (dialect === 'sqlite') return `date(${expr})`;
  return `CAST(${expr} AS ${dialect === 'clickhouse' ? 'Date' : 'DATE'})`;
}

function clickhouseType(value: Bind | undefined): string {
  if (typeof value === 'boolean') return 'Bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Int64' : 'Float64';
  if (value === null || value === undefined) return 'Nullable(String)';
  return 'String';
}

/**
 * Substitutes named :param_name placeholders in a SQL query with the
 * dialect's bind placeholders (Snowflake and MySQL `?`, Postgres, Redshift and
 * DuckDB `$n`, BigQuery `@name`, Databricks `:name`, ClickHouse
 * `{name:Type}`) and builds the binds from the dashboard's current filter
 * values: an array for positional styles, an object for named ones.
 *
 * Only placeholders whose names appear in `queryParams` are substituted —
 * anything else (e.g. Snowflake session variables) is left as-is.
 *
 * Placeholders are only recognised in SQL code; see replaceParamPlaceholders.
 *
 * Array values (from multi_select filters) expand to a comma-separated list
 * of placeholders so `col IN (:param)` becomes `col IN (?, ?, ?)` (named
 * styles bind them as name__0, name__1, ...). Empty arrays expand to `NULL` so
 * `col IN (NULL)` matches no rows, on every engine.
 *
 * :range_start / :range_end bind as dates outside Snowflake (castRangeDate).
 */
export function parameterizeQuery(
  query: string,
  queryParams: Record<string, string>,
  filterValues: Record<string, unknown>,
): { sql: string; binds: Bind[] };
export function parameterizeQuery(
  query: string,
  queryParams: Record<string, string>,
  filterValues: Record<string, unknown>,
  dialect: SqlDialect,
): { sql: string; binds: QueryParams };
export function parameterizeQuery(
  query: string,
  queryParams: Record<string, string>,
  filterValues: Record<string, unknown>,
  dialect: SqlDialect = 'snowflake',
): { sql: string; binds: QueryParams } {
  const style = DIALECT_BIND_STYLE[dialect];
  const positional: QueryParamValue[] = [];
  const named: Record<string, QueryParamValue> = {};
  // `$n` per name, not per occurrence: Postgres plans $1 and $2 as different
  // expressions, so `GROUP BY date_trunc($2, d)` wouldn't match the SELECT's $1.
  const dollarIndex = new Map<string, number>();

  // `key` tells an array item (region[0]) from a declared param named region__0.
  const placeholder = (name: string, value: Bind, type?: string, key = name): string => {
    if (style === 'dollar') {
      let index = dollarIndex.get(key);
      if (index === undefined) {
        positional.push(value ?? null);
        index = positional.length;
        dollarIndex.set(key, index);
      }
      return `$${index}`;
    }
    if (style === 'question') {
      // A declared param with no filter value: Snowflake has always been sent undefined; mysql2 refuses it.
      positional.push(dialect === 'snowflake' ? value : (value ?? null));
      return '?';
    }
    named[name] = value ?? null;
    if (style === 'at-name') return `@${name}`;
    if (style === 'colon-name') return `:${name}`;
    return `{${name}:${type ?? clickhouseType(value)}}`;
  };

  const sql = replaceParamPlaceholders(
    query,
    (paramName) => Object.hasOwn(queryParams, paramName),
    (paramName) => {
      const value = filterValues[paramName];

      if (Array.isArray(value)) {
        if (value.length === 0) return 'NULL';
        return value
          .map((item, i) => {
            const name = `${paramName}__${i}`;
            if (style !== 'question' && style !== 'dollar' && Object.hasOwn(queryParams, name)) {
              throw new Error(`Can't bind :${paramName}: its values would be named like the declared param :${name}`);
            }
            return placeholder(name, item as Bind, undefined, `${paramName}[${i}]`);
          })
          .join(', ');
      }

      if (isRangeParam(paramName) && dialect !== 'snowflake') {
        return style === 'brace-typed' ? placeholder(paramName, value as Bind, 'Date') : castRangeDate(dialect, placeholder(paramName, value as Bind));
      }
      return placeholder(paramName, value as Bind);
    },
    dialect,
  );

  return { sql, binds: style === 'question' || style === 'dollar' ? positional : named };
}

/**
 * Replaces each :name placeholder in SQL code for which `isParam(name)` is
 * true with `replace(name)`; everything else is copied verbatim.
 *
 * Code is told from literals and comments by the dialect's lexer
 * (warehouse/sql-lexer.ts), so its quotes, escapes and comment styles apply:
 * Snowflake's backslash escapes and // comments, Postgres's dollar quotes and
 * nested comments, BigQuery's # comments and backticks, and so on. SQL the
 * lexer can't read one way only (an unterminated literal, or one that reads
 * differently under a server setting) is returned unchanged: the read-only
 * guard refuses it, with the reason.
 *
 * A placeholder never starts when the ':' follows ']', ')', a closing
 * identifier quote or another ':' — those are Snowflake variant paths
 * (`arr[0]:region`), Databricks JSON paths and casts (`col::region`). When the
 * ':' follows a name it is a path (`payload:region`) unless that word is a SQL
 * keyword (`BETWEEN:a AND:b`, `THEN:p`), in which case it is a placeholder.
 * Known trade-off: a column literally named like a keyword (e.g. `set:region`,
 * `top:region`) read as a variant path is mis-bound, but only when the path
 * segment is also a declared param name; quote the column (`"SET":region`) to
 * avoid it.
 */
export function replaceParamPlaceholders(
  query: string,
  isParam: (name: string) => boolean,
  replace: (name: string) => string,
  dialect: SqlDialect = 'snowflake',
): string {
  const { lex, lexVariants } = DIALECTS[dialect];
  const scanned = scanSqlWithVariants(query, lex, lexVariants);
  if (!scanned.ok) return query;
  const { scan } = scanned;
  const code = scan.masked;
  const namePart = namePartPattern(lex.identifier.part);
  const notBefore = new Set([']', ')', ':', ...lex.identQuotes]);

  let sql = '';
  let copied = 0;
  for (let m = 0; m < code.length; m++) {
    if (code[m] !== ':' || !canStartPlaceholder(code, m, namePart, notBefore)) continue;
    const name = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(code.slice(m + 1))?.[0];
    if (!name) continue;
    if (isParam(name)) {
      const at = sourceIndex(scan, m);
      // Keyword glued to the placeholder (BETWEEN:a): keep a space so an
      // inlined literal can't fuse with it (BETWEEN1 would be an identifier).
      sql += query.slice(copied, at) + (m > 0 && namePart.test(code[m - 1]) ? ' ' : '') + replace(name);
      copied = at + 1 + name.length;
    }
    m += name.length;
  }
  return sql + query.slice(copied);
}

const namePartPatterns = new Map<string, RegExp>();

function namePartPattern(part: string): RegExp {
  let pattern = namePartPatterns.get(part);
  if (!pattern) {
    pattern = new RegExp(`^[${part}]$`, 'u');
    namePartPatterns.set(part, pattern);
  }
  return pattern;
}

const SQL_KEYWORDS = new Set([
  'AND', 'OR', 'NOT', 'BETWEEN', 'THEN', 'ELSE', 'WHEN', 'CASE', 'IN', 'IS',
  'LIKE', 'ILIKE', 'RLIKE', 'SELECT', 'WHERE', 'ON', 'BY', 'HAVING', 'LIMIT',
  'OFFSET', 'RETURN', 'VALUES', 'SET', 'AS', 'INTERVAL', 'TOP', 'EXISTS', 'ANY',
  'ALL', 'SOME', 'USING',
]);

/** Whether a ':' at `i` in the lexer's masked code may open a placeholder rather than a path or cast. */
function canStartPlaceholder(code: string, i: number, namePart: RegExp, notBefore: Set<string>): boolean {
  if (i === 0) return true;
  const prev = code[i - 1];
  if (notBefore.has(prev)) return false;
  if (!namePart.test(prev)) return true;

  let start = i - 1;
  while (start > 0 && namePart.test(code[start - 1])) start--;
  // `a:and:x` / `t.on:x` are path segments / qualified names, not keywords.
  if (start > 0 && (code[start - 1] === ':' || code[start - 1] === '.')) return false;
  return SQL_KEYWORDS.has(code.slice(start, i).toUpperCase());
}
