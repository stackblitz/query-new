import { describe, it, expect } from 'vitest';
import { DIALECTS } from './dialects';
import { assertReadOnlySql, checkReadOnlySql, SqlRefusedError } from './read-only';
import { applyRowLimit, topLevelRowLimit } from './row-limit';
import type { SqlDialect } from './types';

function limit(sql: string, dialect: SqlDialect, rows: number) {
  const d = DIALECTS[dialect];
  return applyRowLimit(sql, assertReadOnlySql(sql, d), d, rows);
}

function own(sql: string, dialect: SqlDialect) {
  const d = DIALECTS[dialect];
  return topLevelRowLimit(assertReadOnlySql(sql, d).masked, d);
}

describe('topLevelRowLimit', () => {
  it('reads plain caps', () => {
    expect(own('SELECT * FROM t ORDER BY a LIMIT 10', 'postgres')).toEqual({ kind: 'capped', rows: 10, span: [33, 35] });
    expect(own('SELECT * FROM t LIMIT 10 OFFSET 5', 'duckdb')).toMatchObject({ kind: 'capped', rows: 10 });
    expect(own('SELECT * FROM t FETCH FIRST 3 ROWS ONLY', 'postgres')).toMatchObject({ kind: 'capped', rows: 3 });
    expect(own('SELECT * FROM t FETCH FIRST ROW ONLY', 'postgres')).toEqual({ kind: 'capped', rows: 1 });
    expect(own('SELECT TOP 7 * FROM t', 'redshift')).toMatchObject({ kind: 'capped', rows: 7 });
    expect(own('SELECT * FROM t LIMIT 20, 5', 'mysql')).toMatchObject({ kind: 'capped', rows: 5 });
    expect(own('(SELECT * FROM t LIMIT 5);', 'postgres')).toEqual({ kind: 'none' });
  });

  it('reads a cap as a plain number only when the clause ends right after it', () => {
    const other = [
      ['SELECT * FROM t LIMIT 10%', 'duckdb'],
      ['SELECT * FROM t LIMIT 10 PERCENT', 'duckdb'],
      ['SELECT * FROM t LIMIT 1+1000000000', 'redshift'],
      ['SELECT * FROM t LIMIT 1e9', 'redshift'],
      ['SELECT * FROM t LIMIT 0x7fffffff', 'clickhouse'],
      ['SELECT * FROM t LIMIT 5, 1e9', 'clickhouse'],
      ['SELECT * FROM t LIMIT 5 OFFSET 2 BY k', 'clickhouse'],
      ['SELECT * FROM t LIMIT 5 SETTINGS max_threads = 1', 'clickhouse'],
      ['SELECT * FROM t LIMIT 5 OFFSET 1 ROWS', 'postgres'],
      ['SELECT * FROM t FETCH FIRST 1e9 ROWS ONLY', 'postgres'],
      ['SELECT TOP 10 PERCENT * FROM t', 'redshift'],
    ] as const;
    for (const [sql, dialect] of other) expect({ sql, own: own(sql, dialect) }).toEqual({ sql, own: { kind: 'other' } });
    expect(own('SELECT * FROM t LIMIT 5 OFFSET 10;', 'duckdb')).toMatchObject({ kind: 'capped', rows: 5 });
  });

  it('ignores caps inside subqueries, CTEs, literals and comments', () => {
    expect(own("WITH x AS (SELECT * FROM t LIMIT 1) SELECT * FROM x WHERE n <> 'LIMIT 5' -- LIMIT 9", 'postgres')).toEqual({ kind: 'none' });
    // ClickHouse's ‘...’ and “...”.
    expect(own('SELECT * FROM t WHERE n <> \u2018LIMIT 5\u2019', 'clickhouse')).toEqual({ kind: 'none' });
    expect(limit('SELECT \u201cx LIMIT 5\u201d FROM t', 'clickhouse', 101)).toMatchObject({ mode: 'appended' });
  });

  it('treats a cap before a set operator as one branch only', () => {
    expect(own('SELECT 1 LIMIT 1 UNION ALL SELECT 2', 'postgres')).toEqual({ kind: 'none' });
  });

  it('flags caps that are not a plain number', () => {
    expect(own('SELECT * FROM t LIMIT ALL', 'postgres')).toEqual({ kind: 'other' });
    expect(own('SELECT * FROM t LIMIT $1', 'postgres')).toEqual({ kind: 'other' });
    expect(own('SELECT * FROM t ORDER BY a FETCH FIRST 5 ROWS WITH TIES', 'postgres')).toEqual({ kind: 'other' });
    expect(own('SELECT * FROM t ORDER BY a LIMIT 5 WITH TIES', 'clickhouse')).toEqual({ kind: 'other' });
    expect(own('SELECT * FROM t LIMIT 1 BY user_id', 'clickhouse')).toEqual({ kind: 'other' });
  });

  it("ignores a column named like the keyword", () => {
    expect(own('SELECT t.limit, top FROM t', 'redshift')).toEqual({ kind: 'none' });
  });

  it('reads a keyword glued to a non-ASCII name as part of the name, as the dialect does', () => {
    expect(own('SELECT élimit FROM t', 'redshift')).toEqual({ kind: 'none' });
    expect(own('SELECT * FROM t AS élimit', 'postgres')).toEqual({ kind: 'none' });
    // Keywords are ASCII: lımıt is a name, not LIMIT.
    expect(own('SELECT * FROM t AS lımıt', 'redshift')).toEqual({ kind: 'none' });
    expect(own('SELECT TOP 5 percenté FROM t', 'redshift')).toMatchObject({ kind: 'capped', rows: 5 });
    expect(own('SELECT * FROM t AS é LIMIT 5', 'redshift')).toMatchObject({ kind: 'capped', rows: 5 });
    expect(own('SELECT * FROM t AS é LIMIT 5 OFFSET 2', 'clickhouse')).toMatchObject({ kind: 'capped', rows: 5 });
    expect(limit('SELECT 日本 FROM t AS 日本 ORDER BY 日本 LIMIT 500', 'redshift', 11)).toEqual({
      sql: 'SELECT 日本 FROM t AS 日本 ORDER BY 日本 LIMIT 11',
      mode: 'replaced',
    });
  });
});

describe('applyRowLimit', () => {
  it('appends a LIMIT after the last code, keeping ORDER BY', () => {
    expect(limit('SELECT * FROM t ORDER BY a; -- done', 'postgres', 101)).toEqual({ sql: 'SELECT * FROM t ORDER BY a\nLIMIT 101', mode: 'appended' });
  });

  it('leaves a query alone when its own cap is within the limit', () => {
    expect(limit('SELECT * FROM t LIMIT 50', 'clickhouse', 101)).toEqual({ sql: 'SELECT * FROM t LIMIT 50', mode: 'unchanged' });
  });

  it('replaces a larger plain cap in place, so no subquery is needed (MySQL ER 1060 on duplicate names)', () => {
    expect(limit('SELECT a.id, b.id FROM a JOIN b ON a.id = b.id LIMIT 5000', 'mysql', 1001)).toEqual({
      sql: 'SELECT a.id, b.id FROM a JOIN b ON a.id = b.id LIMIT 1001',
      mode: 'replaced',
    });
    expect(limit('SELECT * FROM t LIMIT 20, 5000', 'mariadb', 101).sql).toBe('SELECT * FROM t LIMIT 20, 101');
    expect(limit('SELECT TOP 100000 * FROM t', 'redshift', 101).sql).toBe('SELECT TOP 101 * FROM t');
    expect(limit('SELECT * FROM t FETCH FIRST 5000 ROWS ONLY', 'postgres', 101).sql).toBe('SELECT * FROM t FETCH FIRST 101 ROWS ONLY');
    // Literals and comments before the cap change the masked text's length, not where the number is.
    expect(limit("SELECT 'it''s', $q$x$q$ /* LIMIT 1 */ FROM t LIMIT 5000 OFFSET 2 -- end", 'postgres', 101).sql).toBe(
      "SELECT 'it''s', $q$x$q$ /* LIMIT 1 */ FROM t LIMIT 101 OFFSET 2 -- end",
    );
  });

  it('wraps a query whose own cap is not a plain number', () => {
    expect(limit('SELECT * FROM t LIMIT 10%', 'duckdb', 101)).toEqual({
      sql: 'SELECT * FROM (\nSELECT * FROM t LIMIT 10%\n) AS qn_row_limit\nLIMIT 101',
      mode: 'wrapped',
    });
    expect(limit('SELECT * FROM t LIMIT 10 PERCENT', 'duckdb', 101).mode).toBe('wrapped');
    expect(limit('SELECT * FROM t LIMIT 1+1000000000', 'redshift', 1001).mode).toBe('wrapped');
    expect(limit('SELECT * FROM t LIMIT 1e9', 'redshift', 1001).mode).toBe('wrapped');
    expect(limit('SELECT * FROM t LIMIT 0x7fffffff', 'clickhouse', 1001).mode).toBe('wrapped');
    expect(limit('SELECT * FROM t LIMIT 1 BY user_id', 'clickhouse', 101).mode).toBe('wrapped');
  });

  it("reads the dialect's spaces, and only those, as spaces", () => {
    // ClickHouse skips U+200B: this is UNION ALL, so a trailing LIMIT would cap one branch only.
    expect(limit('SELECT * FROM t LIMIT 1 UNION\u200bALL SELECT * FROM big', 'clickhouse', 1001)).toEqual({
      sql: 'SELECT * FROM (\nSELECT * FROM t LIMIT 1 UNION\u200bALL SELECT * FROM big\n) AS qn_row_limit\nLIMIT 1001',
      mode: 'wrapped',
    });
    expect(limit('SELECT * FROM t LIMIT\u200b5000', 'duckdb', 1001)).toEqual({ sql: 'SELECT * FROM t LIMIT\u200b1001', mode: 'replaced' });
    // U+00A0 is part of the name t\u00a0 to MySQL, not a trailing space: the LIMIT goes after it.
    expect(limit('SELECT * FROM t\u00a0', 'mysql', 1001)).toEqual({ sql: 'SELECT * FROM t\u00a0\nLIMIT 1001', mode: 'appended' });
  });

  it('wraps Redshift SQL with a space it may read as a name character, so either reading is capped', () => {
    // Postgres 16 reads LIMIT\u200b1 as an alias and returns every row; Redshift may too.
    for (const space of ['\u200b', '\u2060', '\ufeff', '\u00a0', '\u3000']) {
      for (const sql of [`SELECT * FROM big LIMIT${space}5`, `SELECT TOP${space}5 * x FROM big`, `SELECT * FROM big LIMIT 5${space}`]) {
        expect({ sql, mode: limit(sql, 'redshift', 101) }).toEqual({
          sql,
          mode: { sql: `SELECT * FROM (\n${sql}\n) AS qn_row_limit\nLIMIT 101`, mode: 'wrapped' },
        });
      }
    }
    // A trailing one stays: the table may be named t\u200b.
    expect(limit('SELECT * FROM t\u200b', 'redshift', 101).sql).toBe('SELECT * FROM (\nSELECT * FROM t\u200b\n) AS qn_row_limit\nLIMIT 101');
    expect(limit('SELECT * FROM big LIMIT\u200b5', 'postgres', 101)).toEqual({ sql: 'SELECT * FROM big LIMIT\u200b5\nLIMIT 101', mode: 'appended' });
    // Inside a literal, quoted name or comment it reads one way only.
    expect(limit('SELECT \'a\u200b\' AS "b\u200b" FROM big /* \u200b */ LIMIT 5', 'redshift', 101).mode).toBe('unchanged');
  });

  it("refuses statements it can't cap rather than run them uncapped", () => {
    const refused: [SqlDialect, string][] = [
      ['mysql', 'SHOW TABLES'],
      ['mariadb', 'DESCRIBE t'],
      ['redshift', 'SHOW TABLES FROM SCHEMA d.s'],
      ['redshift', 'EXPLAIN SELECT * FROM big'],
      ['clickhouse', 'SHOW TABLES'],
      ['clickhouse', 'EXISTS t'],
      ['duckdb', 'EXPLAIN SELECT * FROM big'],
    ];
    for (const [dialect, sql] of refused) {
      expect(() => limit(sql, dialect, 101), `${dialect} ${sql}`).toThrow(SqlRefusedError);
    }
  });

  it('wraps DuckDB statements that take no LIMIT but work as a subquery', () => {
    expect(limit('PIVOT fct_orders ON tag USING sum(amount);', 'duckdb', 101)).toEqual({
      sql: 'SELECT * FROM (\nPIVOT fct_orders ON tag USING sum(amount)\n) AS qn_row_limit\nLIMIT 101',
      mode: 'wrapped',
    });
    // DuckDB 1.4.5 ran each of these wrapped.
    for (const sql of ['SUMMARIZE fct_orders', 'SHOW TABLES', 'SHOW fct_orders', 'DESCRIBE fct_orders', 'DESC SELECT 1']) {
      expect(limit(sql, 'duckdb', 101), sql).toEqual({ sql: `SELECT * FROM (\n${sql}\n) AS qn_row_limit\nLIMIT 101`, mode: 'wrapped' });
    }
  });

  it('skips leading empty statements, which the guard skips too (Postgres 16 runs ;SELECT 1 as SELECT 1)', () => {
    expect(limit(';SELECT x::super FROM big', 'redshift', 101)).toEqual({ sql: 'SELECT x::super FROM big\nLIMIT 101', mode: 'appended' });
    expect(limit(';SELECT approximate count(distinct a) FROM big', 'redshift', 101).sql).toBe('SELECT approximate count(distinct a) FROM big\nLIMIT 101');
    expect(limit(' ;; /* c */ ;\n-- c\nSELECT TOP 5000 * FROM big', 'redshift', 101)).toEqual({ sql: 'SELECT TOP 101 * FROM big', mode: 'replaced' });
    expect(limit(';(SELECT * FROM t LIMIT 10%)', 'duckdb', 101).sql).toBe('(SELECT * FROM t LIMIT 10%)\nLIMIT 101');
    expect(limit(';SELECT * FROM t LIMIT 10%', 'duckdb', 101).sql).toBe('SELECT * FROM (\nSELECT * FROM t LIMIT 10%\n) AS qn_row_limit\nLIMIT 101');
    expect(limit(';SHOW TABLES', 'duckdb', 101).sql).toBe('SELECT * FROM (\nSHOW TABLES\n) AS qn_row_limit\nLIMIT 101');
    // A cap within the limit is a cap: the SQL goes as written.
    expect(limit(';SELECT TOP 5 * FROM big', 'redshift', 101)).toEqual({ sql: 'SELECT TOP 5 * FROM big', mode: 'unchanged' });
    expect(() => limit(';SHOW TABLES', 'redshift', 101)).toThrow(SqlRefusedError);
  });

  it('keeps comments before the first code when no empty statement is among them', () => {
    expect(limit('-- revenue by day\nSELECT * FROM big', 'postgres', 101)).toEqual({ sql: '-- revenue by day\nSELECT * FROM big\nLIMIT 101', mode: 'appended' });
    expect(limit('/* c */ SELECT * FROM t LIMIT 10%', 'duckdb', 101).sql).toBe('SELECT * FROM (\n/* c */ SELECT * FROM t LIMIT 10%\n) AS qn_row_limit\nLIMIT 101');
    expect(limit('-- c\nSELECT TOP 5 * FROM big', 'redshift', 101)).toEqual({ sql: '-- c\nSELECT TOP 5 * FROM big', mode: 'unchanged' });
    expect(limit('-- c\n;SELECT TOP 5 * FROM big', 'redshift', 101)).toEqual({ sql: 'SELECT TOP 5 * FROM big', mode: 'unchanged' });
  });

  it('drops leading empty statements when the SQL goes as written too (ClickHouse rejects ;SELECT 1 with Code 62)', () => {
    const all = Object.keys(DIALECTS) as SqlDialect[];
    const cases: [string, string, readonly SqlDialect[]][] = [
      [';SELECT * FROM t LIMIT 5', 'SELECT * FROM t LIMIT 5', all],
      [' ;; /* c */ ;\nSELECT * FROM t LIMIT 5;', 'SELECT * FROM t LIMIT 5;', all],
      [';SELECT TOP 5 * FROM t', 'SELECT TOP 5 * FROM t', ['redshift']],
      [';SELECT * FROM t FETCH FIRST 5 ROWS ONLY', 'SELECT * FROM t FETCH FIRST 5 ROWS ONLY', ['postgres']],
      [';SELECT * FROM t LIMIT 2, 5', 'SELECT * FROM t LIMIT 2, 5', ['clickhouse', 'mysql', 'mariadb']],
    ];
    const accepted: string[] = [];
    for (const dialect of all) {
      const d = DIALECTS[dialect];
      for (const [sql, expected] of cases.filter(([, , dialects]) => dialects.includes(dialect))) {
        // Some grammars refuse an empty statement (Postgres ;SELECT 1): the guard fails closed there.
        const verdict = checkReadOnlySql(sql, d, { quiet: true });
        if (!verdict.ok) continue;
        expect({ dialect, sql, result: applyRowLimit(sql, verdict.scan, d, 101) }).toEqual({ dialect, sql, result: { sql: expected, mode: 'unchanged' } });
        accepted.push(`${dialect} ${sql}`);
      }
    }
    expect(accepted).toEqual(expect.arrayContaining(['clickhouse ;SELECT * FROM t LIMIT 5', 'clickhouse ;SELECT * FROM t LIMIT 2, 5', 'redshift ;SELECT TOP 5 * FROM t']));
    expect(new Set(accepted.map((c) => c.split(' ')[0])).size).toBeGreaterThanOrEqual(4);
  });

  it('wraps a top-level set operation where a trailing LIMIT caps the last branch only', () => {
    // ClickHouse 26.10 (play.clickhouse.com): two numbers(200) UNION ALL'd under LIMIT 101 returned 301 rows.
    for (const op of ['UNION ALL', 'UNION DISTINCT', 'UNION', 'INTERSECT', 'EXCEPT', 'INTERSECT DISTINCT', 'EXCEPT DISTINCT']) {
      for (const sql of [
        `SELECT * FROM a ${op} SELECT * FROM b`,
        `SELECT * FROM a ${op} SELECT * FROM b LIMIT 5`,
        `SELECT * FROM a ${op} SELECT * FROM b LIMIT 5000`,
        `SELECT * FROM a LIMIT 5 ${op} SELECT * FROM b`,
        `(SELECT * FROM a) ${op} (SELECT * FROM b) LIMIT 5`,
        `WITH x AS (SELECT 1) SELECT * FROM x ${op} SELECT * FROM b ORDER BY 1 LIMIT 5`,
      ]) {
        expect(limit(sql, 'clickhouse', 101), sql).toEqual({ sql: `SELECT * FROM (\n${sql}\n) AS qn_row_limit\nLIMIT 101`, mode: 'wrapped' });
        expect(limit(`;${sql};`, 'clickhouse', 101).sql, sql).toBe(`SELECT * FROM (\n${sql}\n) AS qn_row_limit\nLIMIT 101`);
      }
    }
    // By the keyword, whatever form the next branch takes: ClickHouse 26.12 (local) returned 990 rows for the
    // EXCEPT FROM ... SELECT form under an appended LIMIT 101, and 995 for its LIMIT 5 form.
    for (const sql of [
      'SELECT number FROM numbers(1000) EXCEPT FROM numbers(10) SELECT number',
      'SELECT number FROM numbers(1000) EXCEPT FROM numbers(10) SELECT number LIMIT 5',
      'SELECT number FROM numbers(1000) UNION ALL FROM numbers(10) SELECT number',
      'SELECT 1 UNION ALL VALUES (2)',
    ]) {
      expect(limit(sql, 'clickhouse', 101), sql).toEqual({ sql: `SELECT * FROM (\n${sql}\n) AS qn_row_limit\nLIMIT 101`, mode: 'wrapped' });
    }
    // A comment's LIMIT or UNION is no cap or branch: // is a comment on ClickHouse (it returned 1000 and 301 rows).
    expect(limit('SELECT number FROM numbers(1000) // LIMIT 5', 'clickhouse', 101)).toEqual({ sql: 'SELECT number FROM numbers(1000)\nLIMIT 101', mode: 'appended' });
    expect(limit('SELECT number FROM numbers(200) // (\nUNION ALL SELECT number FROM numbers(200)', 'clickhouse', 101).mode).toBe('wrapped');
    expect(limit('SELECT number FROM numbers(1000) # LIMIT 5', 'clickhouse', 101).mode).toBe('appended');
    // A set operation inside a subquery or CTE is capped by the outer LIMIT.
    expect(limit('SELECT * FROM (SELECT 1 UNION ALL SELECT 2) LIMIT 5', 'clickhouse', 101).mode).toBe('unchanged');
    expect(limit('SELECT * FROM t LIMIT 5000', 'clickhouse', 101).mode).toBe('replaced');
    // Elsewhere a trailing LIMIT caps the whole set operation (Postgres 16 and DuckDB 1.4.5 returned 101 rows for
    // UNION ALL, INTERSECT ALL, EXCEPT ALL; BigQuery, Databricks, Redshift, MySQL and MariaDB document the same).
    for (const dialect of ['postgres', 'redshift', 'duckdb', 'bigquery', 'databricks', 'mysql', 'mariadb'] as const) {
      expect(limit('SELECT * FROM a UNION ALL SELECT * FROM b', dialect, 101), dialect).toEqual({
        sql: 'SELECT * FROM a UNION ALL SELECT * FROM b\nLIMIT 101',
        mode: 'appended',
      });
      expect(limit('SELECT * FROM a UNION ALL SELECT * FROM b LIMIT 5', dialect, 101).mode, dialect).toBe('unchanged');
      expect(limit('SELECT * FROM a UNION ALL SELECT * FROM b LIMIT 5000', dialect, 101).sql, dialect).toBe('SELECT * FROM a UNION ALL SELECT * FROM b LIMIT 101');
    }
  });

  // Every statement start a dialect allows, behind any run of empty statements
  // and followed by any of them, with every kind of space: the result is
  // refused, or it holds the cap with no ';' before it (inside a wrap, or
  // between the query and an appended LIMIT).
  // Each dialect puts 5106 statements through the full read-only guard, which lexes
  // each in every reading (Redshift: 8) and parses most it accepts, so a case takes
  // seconds of CPU.
  describe('caps every statement the guard accepts, whatever spaces and empty statements surround it', { timeout: 30_000 }, () => {
    const spaces = ['\t', '\n', '\v', '\f', '\r', ' ', '\b', '\u0085', '\u00a0', '\u1680', '\u180e', '\u2000', '\u2007', '\u200a', '\u200b', '\u200c', '\u200d', '\u2028', '\u2029', '\u202f', '\u205f', '\u2060', '\u3000', '\ufeff'];
    const statements = [
      'SELECT 1', 'SELECT * FROM t', 'SELECT * FROM t\u200b', 'SELECT * FROM t LIMIT 5000', 'SELECT * FROM t LIMIT 1+1e9', 'SELECT TOP 5000 * FROM t',
      'SELECT * FROM t FETCH FIRST 5000 ROWS ONLY', 'WITH a AS (SELECT 1) SELECT * FROM a', 'VALUES (1)', 'TABLE t', 'FROM t', 'SHOW TABLES',
      'DESCRIBE t', 'DESC t', 'SUMMARIZE t', 'EXPLAIN SELECT 1', 'PIVOT t ON a USING sum(b)', 'UNPIVOT t ON a INTO NAME k VALUE v', 'EXISTS t',
      'SELECT * FROM t LIMIT 5', 'SELECT 1 UNION ALL SELECT 2', 'SELECT 1 UNION ALL SELECT 2 LIMIT 5', 'SELECT 1 UNION ALL SELECT 2 LIMIT 5000',
    ];
    const prefixes = ['', ';', ';;', ' ; /* c */ ;\n', ...spaces.flatMap((s) => [`;${s}`, `${s};`, `${s};${s};${s}`])];
    const suffixes = ['', ';', ...spaces.flatMap((s) => [`;${s}`, `;${s}${s}`, `;\n${s}`, `${s};${s}`, `;${s};`, `;${s}-- c`])];
    for (const dialect of Object.keys(DIALECTS) as SqlDialect[]) {
      it(dialect, () => {
        const d = DIALECTS[dialect];
        let capped = 0;
        for (const statement of statements) {
          for (const sql of [...prefixes.map((p) => p + statement), ...suffixes.map((s) => statement + s)]) {
            const verdict = checkReadOnlySql(sql, d, { quiet: true });
            if (!verdict.ok) continue;
            let result;
            try {
              result = applyRowLimit(sql, verdict.scan, d, 101);
            } catch (error) {
              expect(error, JSON.stringify(sql)).toBeInstanceOf(SqlRefusedError);
              continue;
            }
            // 'kept' (Snowflake) leaves the SQL's own cap, whatever its number: its last digit. A statement that takes
            // no LIMIT (DESCRIBE, RowLimitSyntax.appendLimitStarts) has none, the stream is its cap: its first word.
            const kept = /\d/.test(statement) ? result.sql.search(/\d\D*$/) : result.sql.search(/[A-Z]/);
            const at = result.mode === 'kept' ? kept : result.sql.lastIndexOf(result.mode === 'unchanged' ? '5' : '101');
            const lastBranchOnly = d.rowLimit.limitBindsLastSetBranch === true && /UNION/.test(sql) && result.mode !== 'wrapped';
            expect({ sql, result: result.sql, capped: at !== -1 && !result.sql.slice(0, at).includes(';') && !lastBranchOnly }).toMatchObject({ capped: true });
            capped++;
          }
        }
        expect(capped).toBeGreaterThan(100);
      });
    }
  });

  it('rejects a nonsensical limit', () => {
    expect(() => limit('SELECT 1', 'postgres', 0)).toThrow(/Invalid row limit/);
  });
});
