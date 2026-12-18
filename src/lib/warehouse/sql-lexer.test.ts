import { describe, it, expect } from 'vitest';
import { DIALECTS } from './dialects';
import { scanSql, scanSqlWithVariants, sourceIndex } from './sql-lexer';
import type { SqlDialect } from './types';

const { postgres, bigquery, mysql, clickhouse, redshift, databricks, snowflake } = DIALECTS;

describe('scanSql', () => {
  it('empties literals, keeps their quotes, and turns comments into spaces', () => {
    const scan = scanSql(`SELECT 'a;b' AS "x;y" -- c;d\nFROM t /* e;f */`, postgres.lex)!;
    expect(scan.masked).toBe(`SELECT '' AS ""  \nFROM t  `);
    expect(scan.parseable).toBe(`SELECT 'a;b' AS "x;y"  \nFROM t  `);
  });

  it('keeps quoted identifier names in `unquoted`, so quoted function names are still seen', () => {
    const scan = scanSql(`SELECT "pg_advisory_lock"(1), 'pg_sleep(1)'`, postgres.lex)!;
    expect(scan.masked).toBe(`SELECT ""(1), ''`);
    expect(scan.unquoted).toBe(`SELECT pg_advisory_lock(1), ''`);
  });

  it('puts codeEnd before trailing comments and semicolons', () => {
    const sql = "SELECT 'x' ; -- done\n";
    expect(sql.slice(0, scanSql(sql, postgres.lex)!.codeEnd)).toBe("SELECT 'x'");
  });

  it('keeps an uncertain space in code only right after code (t\\u200b may be a name; ;\\u200b ends none)', () => {
    const end = (sql: string) => sql.slice(0, scanSql(sql, redshift.lex)!.codeEnd);
    expect(end('SELECT * FROM t\u200b\u200b;')).toBe('SELECT * FROM t\u200b\u200b');
    expect(end("SELECT 'x'\u00a0;")).toBe("SELECT 'x'\u00a0");
    for (const tail of [';\u00a0', ';\u200b', ';\n\u200b', ' \u200b', '/* c */\u200b', ';\u2060;\ufeff']) {
      expect(end(`SELECT * FROM t${tail}`), JSON.stringify(tail)).toBe('SELECT * FROM t');
    }
  });

  it('nests block comments only where the dialect does', () => {
    const sql = '/* a /* b */ c */ SELECT 1';
    expect(scanSql(sql, postgres.lex)!.masked).toBe('  SELECT 1');
    expect(scanSql(sql, mysql.lex)!.masked).toBe('  c */ SELECT 1');
  });

  it('reads dollar quotes, but not a $1 placeholder or a $ inside an identifier', () => {
    expect(scanSql("SELECT $tag$it's; fine$tag$, $1, a$b$", postgres.lex)!.masked).toBe("SELECT '', $1, a$b$");
    expect(scanSql('SELECT $$never closed', postgres.lex)).toBeNull();
  });

  it.each([128, 256, 512, 2000, 4000, 8000, 16000])('bounds Snowflake dollar-name scanning work for %i characters', (n) => {
    const sql = 'SELECT A' + '$'.repeat(n);
    let checks = 0;
    const rules = {
      ...snowflake.lex,
      get identifier() {
        // Abort on regression rather than letting a quadratic scan block the test worker.
        if (++checks > 10 * sql.length) throw new Error('SQL lexer exceeded linear identifier-check budget');
        return snowflake.lex.identifier;
      },
    };
    expect(scanSql(sql, rules)).toEqual({
      masked: sql, unquoted: sql, named: sql, parseable: sql, codeEnd: sql.length, offsets: [],
    });
  });

  it.each([
    ['A$$B', 'A$$B'],
    ['_$$0$', '_$$0$'],
    ['A$$$$, ?', 'A$$$$, NULL'],
    ["A$$'literal'", "A$$'literal'"],
    ['A$$/* comment */ + 1', 'A$$  + 1'],
    ['A$$-- comment\n + 1', 'A$$ \n + 1'],
    ['A$$; DELETE FROM t', 'A$$; DELETE FROM t'],
    ['A$$ \u200b', 'A$$ \u200b'],
  ])('keeps the boundary after Snowflake name %s', (tail, parseable) => {
    const sql = `SELECT ${tail}`;
    expect(scanSql(sql, snowflake.lex)).toEqual(scanSql(sql, { ...snowflake.lex, bareDollarQuotes: false }));
    expect(scanSql(sql, snowflake.lex)!.parseable).toBe(`SELECT ${parseable}`);
  });

  it('still reads standalone Snowflake dollar quotes and refuses ambiguous numeric prefixes', () => {
    expect(scanSql('SELECT $$literal$$', snowflake.lex)!.masked).toBe("SELECT ''");
    for (const tail of ['1$$x$$', '$1$$x$$', '$$open']) {
      expect(scanSql(`SELECT ${tail}`, snowflake.lex)).toBeNull();
    }
  });

  it('takes non-ASCII in a dollar-quote tag, as Postgres does', () => {
    expect(scanSql("SELECT $é$ $a$ $é$, f() --$a$", postgres.lex)!.masked).toBe("SELECT '', f()  ");
  });

  it("ends a name where the dialect does before a $ quote", () => {
    // Postgres names take any non-ASCII character, astral ones included: é$x$ and 𝐀$x$ are names, so the last $x$ opens a quote.
    expect(scanSql('SELECT é$x$ ; $x$', postgres.lex)).toBeNull();
    expect(scanSql('SELECT 𝐀$x$ ; $x$', postgres.lex)).toBeNull();
    // ClickHouse names are ASCII, so its heredoc starts right after é.
    expect(scanSql('SELECT é$x$ ; $x$', { ...clickhouse.lex, dollarQuotes: true })!.masked).toBe("SELECT é''");
  });

  it('keeps quoted names as written in `named`, and maps masked indexes back to the SQL', () => {
    const sql = `SELECT 'a;b', "x.csv" /* c */ FROM t LIMIT 5`;
    const scan = scanSql(sql, postgres.lex)!;
    expect(scan.named).toBe(`SELECT '', "x.csv"   FROM t LIMIT 5`);
    expect(sql[sourceIndex(scan, scan.masked.indexOf('5'))]).toBe('5');
    expect(sourceIndex(scan, scan.masked.indexOf('SELECT'))).toBe(0);
  });

  it("reads Postgres E'...' strings with backslash escapes", () => {
    expect(scanSql("SELECT E'it\\'s', 'plain'", postgres.lex)!.masked).toBe("SELECT E'', ''");
  });

  it('reads BigQuery raw and triple-quoted strings and # comments', () => {
    const scan = scanSql(`SELECT r'\\d+', """a "quoted" word""", 'it\\'s' # note`, bigquery.lex)!;
    expect(scan.masked).toBe(`SELECT r'', '', ''  `);
  });

  it('refuses a raw string with a backslash before its quote', () => {
    expect(scanSql("SELECT r'\\''", bigquery.lex)).toBeNull();
  });

  it('treats MySQL -- as a comment only before whitespace', () => {
    expect(scanSql('SELECT 1--1', mysql.lex)!.masked).toBe('SELECT 1--1');
    expect(scanSql('SELECT 1 -- note', mysql.lex)!.masked).toBe('SELECT 1  ');
  });

  it('reads MySQL -- before a Unicode space as code, and refuses -- before DEL', () => {
    expect(scanSql('SELECT 1 --\tnote', mysql.lex)!.masked).toBe('SELECT 1  ');
    for (const space of ['\u00a0', '\u2003', '\u3000', '\ufeff']) {
      expect(scanSql(`SELECT 1 --${space}FOR UPDATE`, mysql.lex)!.masked).toBe(`SELECT 1 --${space}FOR UPDATE`);
    }
    expect(scanSql('SELECT 1 --\u007fx', mysql.lex)).toBeNull();
  });

  it('refuses a Databricks -- comment that ends in a backslash before a newline', () => {
    expect(scanSql("SELECT 1 -- \\\n'\n, 2 --'", databricks.lex)).toBeNull();
    expect(scanSql('SELECT 1 -- \\ mid-line\n, 2', databricks.lex)).not.toBeNull();
  });

  it('refuses MySQL and MariaDB executable comments and optimizer hints', () => {
    expect(scanSql('SELECT 1 /*!50000 , 2 */', mysql.lex)).toBeNull();
    expect(scanSql('SELECT 1 /*M! , 2 */', mysql.lex)).toBeNull();
    // A hint can lift the time limit (MAX_EXECUTION_TIME) or set session variables (SET_VAR).
    expect(scanSql('SELECT /*+ MAX_EXECUTION_TIME(100000000) */ 1', mysql.lex)).toBeNull();
    expect(scanSql('SELECT /* a plain comment */ 1', mysql.lex)).not.toBeNull();
    // Elsewhere /*+ is just a comment.
    expect(scanSql('SELECT /*+ hint */ 1', postgres.lex)).not.toBeNull();
  });

  it('swaps ? binds for NULL in the parseable text where the dialect uses them', () => {
    expect(scanSql("SELECT ? , '?'", mysql.lex)!.parseable).toBe("SELECT NULL , '?'");
    expect(scanSql("SELECT meta ? 'k'", postgres.lex)!.parseable).toBe("SELECT meta ? 'k'");
  });

  it('refuses unterminated literals and comments, and odd line breaks in line comments', () => {
    expect(scanSql("SELECT 'open", postgres.lex)).toBeNull();
    expect(scanSql('SELECT 1 /* open', postgres.lex)).toBeNull();
    expect(scanSql('SELECT 1 -- a\u2028DELETE FROM t', postgres.lex)).toBeNull();
    expect(scanSql('SELECT 1 -- crlf\r\nFROM t', postgres.lex)).not.toBeNull();
  });

  it('reads ClickHouse # comments and backslash escapes', () => {
    expect(scanSql("SELECT 'it\\'s' # note", clickhouse.lex)!.masked).toBe("SELECT ''  ");
  });

  // Each engine's own lexer: Postgres scan.l, DuckDB's libpg_query scan.l (DuckDB 1.4.5), Redshift's docs,
  // ZetaSQL flex_tokenizer.l, Spark SqlBaseLexer.g4, ClickHouse Lexer.cpp (26.12 local), MySQL and MariaDB
  // sql_lex.cc, and Snowflake as the previous guard lexed it. 'comment' masks the form; 'code'
  // leaves it as code, so what follows it is still checked; 'refused' is SQL the guard won't run (a nesting
  // the dialect lists both ways, a hint read as code).
  describe('masks exactly the comment forms each engine lexes as comments', () => {
    type Reading = 'comment' | 'code' | 'refused';
    const forms: Record<string, [string, Record<SqlDialect, Reading>]> = {
      '--x': ['--x', { postgres: 'comment', redshift: 'comment', duckdb: 'comment', sqlite: 'comment', bigquery: 'comment', databricks: 'comment', clickhouse: 'comment', mysql: 'code', mariadb: 'code', snowflake: 'comment' }],
      '-- x': ['-- x', { postgres: 'comment', redshift: 'comment', duckdb: 'comment', sqlite: 'comment', bigquery: 'comment', databricks: 'comment', clickhouse: 'comment', mysql: 'comment', mariadb: 'comment', snowflake: 'comment' }],
      '#x': ['#x', { postgres: 'code', redshift: 'code', duckdb: 'code', sqlite: 'code', bigquery: 'comment', databricks: 'code', clickhouse: 'code', mysql: 'comment', mariadb: 'comment', snowflake: 'code' }],
      '#\\tx': ['#\tx', { postgres: 'code', redshift: 'code', duckdb: 'code', sqlite: 'code', bigquery: 'comment', databricks: 'code', clickhouse: 'code', mysql: 'comment', mariadb: 'comment', snowflake: 'code' }],
      '# x': ['# x', { postgres: 'code', redshift: 'code', duckdb: 'code', sqlite: 'code', bigquery: 'comment', databricks: 'code', clickhouse: 'comment', mysql: 'comment', mariadb: 'comment', snowflake: 'code' }],
      '#!x': ['#!x', { postgres: 'code', redshift: 'code', duckdb: 'code', sqlite: 'code', bigquery: 'comment', databricks: 'code', clickhouse: 'comment', mysql: 'comment', mariadb: 'comment', snowflake: 'code' }],
      '//x': ['//x', { postgres: 'code', redshift: 'code', duckdb: 'code', sqlite: 'code', bigquery: 'code', databricks: 'code', clickhouse: 'comment', mysql: 'code', mariadb: 'code', snowflake: 'comment' }],
      '/* x */': ['/* x */', { postgres: 'comment', redshift: 'comment', duckdb: 'comment', sqlite: 'comment', bigquery: 'comment', databricks: 'comment', clickhouse: 'comment', mysql: 'comment', mariadb: 'comment', snowflake: 'comment' }],
      '/*+ x */': ['/*+ x */', { postgres: 'comment', redshift: 'comment', duckdb: 'comment', sqlite: 'comment', bigquery: 'comment', databricks: 'refused', clickhouse: 'comment', mysql: 'refused', mariadb: 'refused', snowflake: 'comment' }],
      '/*! x */': ['/*! x */', { postgres: 'comment', redshift: 'comment', duckdb: 'comment', sqlite: 'comment', bigquery: 'comment', databricks: 'comment', clickhouse: 'comment', mysql: 'refused', mariadb: 'refused', snowflake: 'comment' }],
      '/*M! x */': ['/*M! x */', { postgres: 'comment', redshift: 'comment', duckdb: 'comment', sqlite: 'comment', bigquery: 'comment', databricks: 'comment', clickhouse: 'comment', mysql: 'refused', mariadb: 'refused', snowflake: 'comment' }],
    };
    for (const [label, [form, expected]] of Object.entries(forms)) {
      it(label, () => {
        for (const dialect of Object.keys(DIALECTS) as SqlDialect[]) {
          const d = DIALECTS[dialect];
          const sql = `SELECT 1 ${form}\n, 2`;
          const result = scanSqlWithVariants(sql, d.lex, d.lexVariants);
          const reading: Reading = !result.ok ? 'refused' : result.scan.masked === sql ? 'code' : 'comment';
          expect({ dialect, reading }).toEqual({ dialect, reading: expected[dialect] });
          if (reading === 'comment') expect(result.ok && result.scan.masked, dialect).toBe('SELECT 1  \n, 2');
        }
      });
    }

    it('nests /* */ only where the engine does', () => {
      const nested = '/* a /* b */ c */';
      const expected: Record<SqlDialect, string | null> = {
        postgres: 'SELECT 1   , 2',
        // Listed both ways (Redshift undocumented; DuckDB, Databricks and ClickHouse by version): refused.
        redshift: null, duckdb: null, databricks: null, clickhouse: null,
        sqlite: 'SELECT 1   c */ , 2',
        // ZetaSQL's cs_comment and MySQL's consume_comment(0) end at the first */.
        bigquery: 'SELECT 1   c */ , 2', mysql: 'SELECT 1   c */ , 2', mariadb: 'SELECT 1   c */ , 2',
        // Snowflake too (src/lib/warehouse/adapters/snowflake/queries.test.ts: no nesting).
        snowflake: 'SELECT 1   c */ , 2',
      };
      for (const dialect of Object.keys(DIALECTS) as SqlDialect[]) {
        const d = DIALECTS[dialect];
        const result = scanSqlWithVariants(`SELECT 1 ${nested} , 2`, d.lex, d.lexVariants);
        expect({ dialect, masked: result.ok ? result.scan.masked : null }).toEqual({ dialect, masked: expected[dialect] });
      }
    });

    it('ends a ClickHouse // or # line comment at the newline, and leaves a final # as code', () => {
      expect(scanSql("SELECT 1 // '\n, url(char(104)) AS x -- '", clickhouse.lex)!.masked).toBe('SELECT 1  \n, url(char(104)) AS x  ');
      expect(scanSql("SELECT 1 #! '\n, url(char(104)) AS x -- '", clickhouse.lex)!.masked).toBe('SELECT 1  \n, url(char(104)) AS x  ');
      expect(scanSql('SELECT 4//2', clickhouse.lex)!.masked).toBe('SELECT 4 ');
      expect(scanSql('SELECT 1 #', clickhouse.lex)!.masked).toBe('SELECT 1 #');
    });

    it('refuses a NUL in a line comment (it ends one in MySQL and MariaDB)', () => {
      for (const d of [mysql, postgres, clickhouse]) {
        expect(scanSql('SELECT * FROM t # \0\nLIMIT 5', { ...d.lex, hashComments: true, hashNeedsSpaceOrBang: false })).toBeNull();
        expect(scanSql('SELECT * FROM t -- \0\nLIMIT 5', d.lex)).toBeNull();
      }
    });
  });

  it('spells every string as \'\' in `named`, whatever its quote', () => {
    const sql = 'SELECT * FROM "s3://b/x.csv", `p.d.t`';
    const scan = scanSql(sql, bigquery.lex)!;
    expect(scan.masked).toBe('SELECT * FROM "", ``');
    expect(scan.named).toBe("SELECT * FROM '', `p.d.t`");
    // MySQL reads "..." both ways (ANSI_QUOTES is a setting): a string in one reading, a name in the other.
    const readings = scanSqlWithVariants(sql.replace('`p.d.t`', 't'), mysql.lex, mysql.lexVariants);
    expect(readings.ok && [...new Set(readings.readings.map((r) => r.named))]).toEqual(["SELECT * FROM '', t", 'SELECT * FROM "s3://b/x.csv", t']);
  });

  it('reads ClickHouse \u2018...\u2019 as a string and \u201c...\u201d as a quoted name, with no escapes', () => {
    const scan = scanSql("SELECT \u2018'\u2019, \u201cfile\u201d('x.csv'), \u2018\\\u2019 --'", clickhouse.lex)!;
    expect(scan.masked).toBe("SELECT '', \"\"(''), ''  ");
    expect(scan.unquoted).toBe("SELECT '', file(''), ''  ");
    expect(scan.named).toBe("SELECT '', \"file\"(''), ''  ");
    expect(scan.parseable).toBe("SELECT \u2018'\u2019, \u201cfile\u201d('x.csv'), \u2018\\\u2019  ");
    expect(scanSql('SELECT \u2018open', clickhouse.lex)).toBeNull();
    expect(scanSql('SELECT \u201copen', clickhouse.lex)).toBeNull();
    // Elsewhere they are code (name characters to Postgres, DuckDB and MySQL).
    expect(scanSql('SELECT \u2018x\u2019', postgres.lex)!.masked).toBe('SELECT \u2018x\u2019');
  });
});

describe('scanSqlWithVariants', () => {
  it('accepts SQL every reading agrees on', () => {
    const result = scanSqlWithVariants("SELECT 'C:\\temp', 'a''b'", postgres.lex, postgres.lexVariants);
    expect(result.ok).toBe(true);
  });

  it('refuses SQL two readings disagree on', () => {
    expect(scanSqlWithVariants("SELECT 'a\\'', 'b'", postgres.lex, postgres.lexVariants)).toMatchObject({ ok: false });
    expect(scanSqlWithVariants('SELECT $a$ x $a$', redshift.lex, redshift.lexVariants)).toMatchObject({ ok: false });
  });

  it('runs every combination of the variant features', () => {
    expect(redshift.lexVariants).toHaveLength(8);
    expect(postgres.lexVariants).toHaveLength(2);
    expect(mysql.lexVariants).toHaveLength(4);
  });

  it('returns every reading, so a MySQL "..." is seen as a string and as an ANSI_QUOTES identifier', () => {
    const result = scanSqlWithVariants(`SELECT "get_lock"('x', 1)`, mysql.lex, mysql.lexVariants);
    expect(result.ok && result.readings.map((s) => s.unquoted)).toEqual(expect.arrayContaining([`SELECT ""('', 1)`, `SELECT get_lock('', 1)`]));
  });
});
