import { afterEach, describe, expect, it, vi } from 'vitest';
import { quoteIdent } from '@/lib/onboarding/collect';
import { stringLiteral } from '@/lib/warehouse/adapters/snowflake/queries';
import previousGuard from './__golden__/snowflake-previous-guard.json';
import { packReferenceSql } from './__fixtures__/pack-reference-sql';
import { DIALECTS } from './dialects';
import { checkReadOnlySql } from './read-only';
import { applyRowLimit } from './row-limit';
import { semanticViewsAsSubqueries } from './semantic-view';
import { scanSql } from './sql-lexer';

// The app's Snowflake path runs the shared guard and row cap (DIALECTS.snowflake).
// The guard it ran before is gone; its verdicts on
// the statements below are frozen in __golden__/snowflake-previous-guard.json, a
// subset of what its generator froze (the rest, and the generator, are in the
// private packs repo with the corpus they came from).
// The shared guard must refuse everything that one refused. Where it refuses more, it's listed.

const snowflake = DIALECTS.snowflake;
const shared = (sql: string) => checkReadOnlySql(sql, snowflake, { quiet: true }).ok;
const verdicts = previousGuard.verdicts as Record<string, 'accepted' | 'refused'>;
const previous = (sql: string) => {
  if (!Object.hasOwn(verdicts, sql)) {
    throw new Error(`no frozen verdict for ${JSON.stringify(sql)}: REFUSED, ACCEPTED and SNOWFLAKE_SPECIFICS are frozen; check a new case against the shared guard only`);
  }
  return verdicts[sql] === 'accepted';
};

afterEach(() => vi.restoreAllMocks());

// REFUSED, ACCEPTED and SNOWFLAKE_SPECIFICS are frozen: the generator read them at its pinned
// revision, so an entry added here has no verdict and nothing can add one. Check new
// Snowflake cases against the shared guard only, as PACK_SQL and the tests below do.

// What src/lib/snowflake/queries.test.ts asserted the previous guard refuses.
const REFUSED = [
  'INSERT INTO t VALUES (1)',
  'UPDATE t SET a = 1',
  'DELETE FROM t',
  'DROP TABLE t',
  'CREATE TABLE t (a int)',
  'ALTER TABLE t ADD COLUMN b int',
  'TRUNCATE TABLE t',
  'MERGE INTO t USING s ON t.id = s.id',
  'GRANT SELECT ON t TO r',
  'SELECT 1; DROP TABLE t',
  '-- sneaky\nDROP TABLE t',
  '-- nothing here',
  '/* unterminated',
  'SELECT 1; DROP TABLE x',
  'SELECT 1;DELETE FROM x',
  'SELECT 1;\nSELECT 2',
  'SELECT 1 /* ; */; /* x */ DELETE FROM x',
  'SELECT 1 -- note\n; DELETE FROM x',
  'SELECT 1 /*x*/;/*x*/DROP/**/TABLE x',
  "SELECT 'a\\''; DROP TABLE x --'",
  "SELECT 'open",
  'SELECT "open',
  'SELECT $$open',
  'SELECT 1 /* open',
  'SELECT 1 -- comment\r->> DELETE FROM t',
  'SELECT * FROM t SAMPLE (10) -- x\r; DROP TABLE t',
  'SELECT 1 // c\rDELETE FROM t',
  'SELECT 1 -- c\u2028; DROP TABLE t',
  'SELECT 1 -- c\u2029DELETE FROM t',
  'SELECT 1 -- c\u0085DELETE FROM t',
  'SELECT 1 -- c\vDELETE FROM t',
  'SELECT 1 -- c\fDELETE FROM t',
  "SELECT 1 -- a\r' \n DELETE FROM t --'",
  'SELECT 1$$ -- $$; DELETE FROM t',
  'SELECT $1$$ -- $$ DELETE FROM t',
  'SELECT 1$$x$$',
  'WITH "p" AS PROCEDURE() RETURNS INT LANGUAGE SQL AS $$ BEGIN DELETE FROM t; RETURN 1; END $$ CALL"p"()',
  'SELECT $$x$$ CALL"p"()',
  'SELECT $$x$$CALL p()',
  'WITH x AS (SELECT 1)DELETE FROM t',
  'WITH x AS (SELECT 1)INSERT INTO t SELECT 1',
  'SELECT 1 FROM t)TRUNCATE"t"',
  'SELECT 1 FROM "t"GET@~ file:///tmp',
  'SELECT 1 FROM "t"UPDATE"t" SET a=1',
  'SELECT 1 FROM "t"DROP"t"',
  'SELECT 1 FROM "t"MERGE"t"',
  'SELECT 1 ->>DELETE FROM t',
  'SELECT 1 ->> USE ROLE ACCOUNTADMIN',
  'SHOW TABLES ->>DROP TABLE t',
  'SELECT 1 ->> REMOVE @~/x',
  'SELECT 1 ->> SET x = 1',
  "WITH p AS PROCEDURE() RETURNS INT LANGUAGE SQL AS 'BEGIN RETURN 1; END' SELECT 1",
  'with p as procedure () returns int language sql as $$ begin return 1; end $$ select 1',
  'WITH p AS PROCEDURE(x INT) RETURNS INT LANGUAGE SQL AS $$BEGIN RETURN x; END$$ SELECT 1',
  'WITH p AS  PROCEDURE (x INT) RETURNS INT LANGUAGE SQL AS $$BEGIN RETURN x; END$$ SELECT 1',
  'WITH p AS/* c */PROCEDURE/**/(x INT) RETURNS INT LANGUAGE SQL AS $$BEGIN RETURN x; END$$ SELECT 1',
  'with p as -- c\nprocedure("x" int) returns int language sql as $$begin return x; end$$ select 1',
  'WITH x AS (SELECT 1 AS id) DELETE FROM t WHERE id IN (SELECT id FROM x)',
  'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
  'SELECT * INTO t2 FROM t',
];

// What it accepted. The packs' reference SQL is checked against the shared guard only: it has no frozen verdict.
const ACCEPTED = [
  'SELECT * FROM t',
  '  with x as (select 1) select * from x',
  'SHOW TABLES',
  'DESCRIBE TABLE t',
  'EXPLAIN SELECT 1',
  '-- what this does\nWITH a AS (SELECT 1) SELECT * FROM a',
  '-- one\n-- two\n/* three */\nSELECT 1',
  'SELECT 1;',
  'SELECT 1;  \n -- done\n',
  "SELECT 'a;b' AS x",
  "SELECT 'DROP TABLE x; DELETE FROM y' AS note",
  "SELECT 'it''s; DROP ' AS x",
  "SELECT 'it\\'s; DROP ' AS x",
  'SELECT "weird;DROP col" FROM t',
  'SELECT $$a; DROP TABLE x$$ AS x',
  'SELECT 1 -- then DROP TABLE x; DELETE FROM y',
  'SELECT 1 /* DROP TABLE x; */',
  'SELECT 1 // DROP TABLE x;',
  'SELECT A$$B FROM t',
  'SELECT T1$$X FROM t',
  'SELECT a -- note\r\nFROM t\r\nWHERE b = 1',
  '-- one\r\n// two\r\nSELECT 1\r\n',
  'SELECT GET(arr, 0) FROM t',
  "SELECT INSERT('abc', 1, 1, 'z')",
  'SELECT TRUNCATE(x, 2) FROM t',
  'SELECT t.update FROM t',
  'SELECT v:delete::string FROM t',
  'SELECT calls, description, updated_at, "DELETED", get_path(v, \'a\'), array_insert(a, 0, 1), object_delete(o, \'k\') FROM t',
  "SELECT 'a->>b' AS x",
  'SELECT "a->>b" FROM t',
  'SELECT FILTER(arr, a -> a > 1) FROM t',
  'SELECT user_id, plan FROM subs QUALIFY ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC) = 1',
  'SELECT * FROM SEMANTIC_VIEW(marts.cube_accounts_daily DIMENSIONS customers.country_code METRICS metrics.metric_arr)',
  'SELECT payload:user.id::string AS user_id, a:b::string FROM events',
  'SELECT f.value::string AS tag FROM t, LATERAL FLATTEN(input => t.tags) f',
  "SELECT DATE_TRUNC('month', created_at) AS m, COUNT(*) FROM users WHERE email ILIKE '%@example.com' GROUP BY 1",
  "SELECT * FROM t WHERE name ILIKE ANY ('%a%', '%b%')",
  'SELECT * FROM t WHERE a = ? AND b IN (?, ?)',
  'SELECT * RENAME (a AS b) FROM t',
  'SELECT * EXCLUDE (c) RENAME (a AS b) FROM t',
];
const PACK_SQL = packReferenceSql();

const SEMANTIC_VIEW_QUERIES = [
  'SELECT * FROM SEMANTIC_VIEW(marts.cube_accounts_daily DIMENSIONS customers.country_code METRICS metrics.metric_arr)',
  "SELECT * FROM SEMANTIC_VIEW(m.v METRICS m.arr DIMENSIONS c.country, c.plan WHERE c.country = 'DE') ORDER BY 2 DESC LIMIT 10",
  'select * from semantic_view(m.v facts f.amount dimensions c.country) sv join t on t.c = sv.country',
  'SELECT * FROM SEMANTIC_VIEW(\n  "DB"."S"."V"\n  DIMENSIONS c.country -- per country\n  METRICS m.arr, m.users\n  WHERE c.plan IN (SELECT plan FROM plans WHERE paid)\n)',
  'WITH s AS (SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr)) SELECT * FROM s WHERE arr > ?',
  'SELECT a.*, b.* FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr) a JOIN SEMANTIC_VIEW(m.w DIMENSIONS c.country METRICS m.users) b USING (country)',
];

// Snowflake constructs each guard must get right, beyond both test corpora.
const SNOWFLAKE_SPECIFICS = [
  ...SEMANTIC_VIEW_QUERIES,
  'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country); DROP TABLE t',
  'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country) ->> DELETE FROM t',
  'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country WHERE c.x IN (SELECT x FROM t)) /* ; DROP TABLE t */',
  'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS (DELETE FROM t))',
  'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS SYSTEM$WAIT(60))',
  'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country',
  // CALL
  'CALL p()',
  'CALL"p"()',
  'SELECT 1; CALL p()',
  'WITH x AS (SELECT 1) CALL p()',
  'SELECT * FROM TABLE(p())',
  // EXECUTE IMMEDIATE
  "EXECUTE IMMEDIATE 'DROP TABLE t'",
  'EXECUTE IMMEDIATE $$ BEGIN DELETE FROM t; END $$',
  "SELECT 1 ->> EXECUTE IMMEDIATE 'DROP TABLE t'",
  "SELECT 1; EXECUTE IMMEDIATE 'SELECT 1'",
  'EXECUTE TASK t',
  // $$ blocks
  'SELECT $$; DROP TABLE t; $$ AS x',
  'SELECT $$x$$; DROP TABLE t',
  'SELECT $$x$$DROP TABLE t',
  'SELECT $$ $$$$ DELETE FROM t $$',
  'SELECT $$ -- $$ || 1; DELETE FROM t',
  'SELECT 1 /* $$ */; DELETE FROM t --$$',
  'BEGIN DELETE FROM t; END',
  'DECLARE c INT; BEGIN RETURN 1; END',
  // Multiple statements
  'SELECT 1; SELECT 2',
  'SELECT 1;;SELECT 2',
  'SELECT 1 ; ; DELETE FROM t',
  ';;SELECT 1',
  'SELECT 1;\u200b',
  'SELECT 1;\u00a0',
  'SELECT 1;\u200bDELETE FROM t',
  'SELECT 1\u200b; DELETE FROM t',
  // USE, ALTER SESSION, SET
  'USE ROLE ACCOUNTADMIN',
  'USE WAREHOUSE big_wh',
  'USE SECONDARY ROLES ALL',
  'SELECT 1; USE ROLE ACCOUNTADMIN',
  "ALTER SESSION SET QUERY_TAG = 'x'",
  "SELECT 1 ->> ALTER SESSION SET TIMEZONE = 'UTC'",
  'SELECT 1; ALTER SESSION SET USE_CACHED_RESULT = FALSE',
  'SET x = 1',
  'UNSET x',
  'ALTER USER me SET DEFAULT_ROLE = ACCOUNTADMIN',
  // PUT, GET, stages
  'PUT file:///tmp/x.csv @~',
  'GET @~/x.csv file:///tmp/',
  'SELECT 1; PUT file:///tmp/x @~',
  'SELECT 1 FROM t GET @~/x file:///tmp',
  'REMOVE @~/x',
  'LIST @~',
  "SELECT GET(v, 0), GET_PATH(v, 'a') FROM t",
  // COPY INTO
  'COPY INTO @~/out FROM (SELECT * FROM t)',
  'COPY INTO t FROM @stage',
  'SELECT * FROM t ->> COPY INTO @~/x FROM t',
  'WITH x AS (SELECT 1) COPY INTO @~/x FROM x',
  // CREATE ... AS SELECT
  'CREATE TABLE t2 AS SELECT * FROM t',
  'CREATE OR REPLACE TEMPORARY TABLE t2 AS SELECT 1',
  'WITH x AS (SELECT 1) CREATE TABLE t2 AS SELECT * FROM x',
  'SELECT 1; CREATE TABLE t2 AS SELECT 1',
  'CREATE TEMP VIEW v AS SELECT 1',
  // Comments hiding statements
  'SELECT 1 /* */; DROP TABLE t',
  'SELECT 1 --\nDELETE FROM t',
  'SELECT 1 // x\nDELETE FROM t',
  'SELECT 1 /* nested /* */ ; DELETE FROM t */',
  '/*/ DELETE FROM t /*/ SELECT 1',
  'SELECT 1 -- \r\nDELETE FROM t',
  'SELECT 1 --\u2028DELETE FROM t',
  "SELECT '/*' ; DELETE FROM t -- */",
  '/* SELECT */ DELETE FROM t',
  '-- SELECT\nDROP TABLE t',
  // Quoted identifiers
  'SELECT "a;DROP TABLE t" FROM t',
  'SELECT 1 FROM "t";DROP TABLE "t"',
  'SELECT * FROM "DELETE"',
  'SELECT "x""; DELETE FROM t; --" FROM t',
  'SELECT 1 FROM "t"DELETE FROM t',
  'SELECT "SYSTEM$WAIT"(60)',
  '"SELECT" 1',
  'SELECT * FROM "db"."sch"."t"',
  // Identifiers with $
  'SELECT a$b, $1, t$delete, delete$ FROM t',
  'SELECT $x',
  'SELECT $1$$ DELETE FROM t $$',
  'SELECT $DELETE FROM t',
  'SELECT x$ FROM t; DELETE FROM t',
  'SELECT $$a$$DELETE FROM t',
  'SELECT a$ DELETE FROM t',
  'SELECT SYSTEM$TYPEOF(1)',
  // What opens the statement
  '\u200bSELECT 1',
  '\u00a0SELECT 1',
  '(SELECT 1)',
  '((SELECT 1)) UNION ALL (SELECT 2)',
  'SELECT\u200b1',
];

describe('the shared Snowflake guard against the previous one', () => {
  it('refuses every statement the previous guard refused, over both corpora and the Snowflake specifics', () => {
    const refused = Object.keys(verdicts).filter((sql) => !previous(sql));
    expect(refused.length).toBeGreaterThan(600);
    expect(refused.filter(shared)).toEqual([]);
  });

  it('has a frozen verdict for every statement listed here', () => {
    expect([...REFUSED, ...ACCEPTED, ...SNOWFLAKE_SPECIFICS].filter((sql) => !Object.hasOwn(verdicts, sql))).toEqual([]);
    for (const sql of ['constructor', 'toString', '__proto__']) expect(() => previous(sql), sql).toThrow(/no frozen verdict .*: REFUSED, ACCEPTED and SNOWFLAKE_SPECIFICS are frozen; check a new case against the shared guard only/);
  });

  it('refuses everything the previous guard was tested to refuse', () => {
    expect(REFUSED.filter(previous)).toEqual([]);
    expect(REFUSED.filter(shared)).toEqual([]);
  });

  it('accepts everything the previous guard was tested to accept, and the public packs\' reference SQL', () => {
    expect(PACK_SQL.length).toBeGreaterThanOrEqual(6);
    expect(ACCEPTED.filter((sql) => !previous(sql))).toEqual([]);
    expect([...ACCEPTED, ...PACK_SQL].filter((sql) => !shared(sql))).toEqual([]);
  });

  // Where the shared rules were laxer: the Snowflake dialect splits and opens statements as the previous guard did.
  it.each([
    ['(SELECT 1)', 'it has something before SELECT'],
    ['((SELECT 1)) UNION ALL (SELECT 2)', 'it has something before SELECT'],
    ['\u200bSELECT 1', 'it has something before SELECT'],
    ['SELECT 1;\u200b', 'it holds more than one statement'],
    ['\u200bSELECT 1;\u200b', 'it holds more than one statement'],
  ])('refuses %j, as the previous guard does', (sql, reason) => {
    expect(previous(sql)).toBe(false);
    expect(checkReadOnlySql(sql, snowflake)).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
  });

  it('still accepts what JS trim() strips around a statement, as the previous guard does', () => {
    for (const sql of ['\u00a0SELECT 1', 'SELECT 1;\u00a0', '\ufeffSELECT 1', ' \n\tSELECT 1 ;\n']) {
      expect(previous(sql), JSON.stringify(sql)).toBe(true);
      expect(shared(sql), JSON.stringify(sql)).toBe(true);
    }
  });

  // Where it is stricter, on purpose. Nothing in the prompts, packs or evals calls either.
  it('refuses SYSTEM$ functions and IDENTIFIER(), which the previous guard allows', () => {
    const stricter = ['SELECT SYSTEM$WAIT(60)', 'SELECT SYSTEM$CANCEL_ALL_QUERIES(123)', "SELECT * FROM IDENTIFIER('marts.fct_orders')", 'SELECT "SYSTEM$ABORT_SESSION"(1)', 'SELECT SYSTEM$TYPEOF(1)'];
    expect(stricter.filter((sql) => !previous(sql))).toEqual([]);
    expect(stricter.filter(shared)).toEqual([]);
  });

  it('accepts SELECT * RENAME, as the previous guard does, and refuses every other RENAME', () => {
    const renames = [
      'SELECT * RENAME (a AS b) FROM t',
      'SELECT * EXCLUDE (c) RENAME (a AS b) FROM t',
      'SELECT t.* RENAME a AS b FROM t',
      'select a, "s".t.* exclude (c, d) rename (x as "Y", e as f) from s.t',
      'SELECT DISTINCT * RENAME(a AS b) FROM t',
    ];
    expect(renames.filter((sql) => !previous(sql))).toEqual([]);
    expect(renames.filter((sql) => !shared(sql))).toEqual([]);
    for (const sql of ['SELECT rename FROM t', 'SELECT * RENAME FROM t', 'SELECT * RENAME a FROM t', 'SELECT a RENAME (a AS b) FROM t', 'SELECT a * RENAME (b) FROM t']) {
      expect(checkReadOnlySql(sql, snowflake), sql).toEqual({ ok: false, reason: 'it uses RENAME' });
    }
    for (const sql of ['ALTER TABLE t RENAME TO u', 'SELECT 1 ->> ALTER TABLE t RENAME TO u', 'SELECT * RENAME (a AS b) FROM t; ALTER TABLE t RENAME TO u']) {
      expect(previous(sql), sql).toBe(false);
      expect(shared(sql), sql).toBe(false);
    }
  });

  it('refuses an anonymous procedure however AS PROCEDURE( is spaced, commented or cased', () => {
    const spaces = [' ', '  ', '\n', '\t', '\r\n', '/**/', '/* x */', '-- c\n', '// c\n', '\u00a0', '\u200b'];
    const accepted: string[] = [];
    for (const words of ['AS PROCEDURE', 'as procedure', 'As pRoCeDuRe']) {
      const [as, procedure] = words.split(' ');
      for (const a of spaces) {
        for (const b of ['', ...spaces]) {
          for (const arg of ['', 'x INT', ' x INT', '"x" INT', '_x INT', '$1']) {
            const sql = `WITH p ${as}${a}${procedure}${b}(${arg}) RETURNS INT LANGUAGE SQL AS $$BEGIN RETURN 1; END$$ SELECT 1`;
            if (shared(sql)) accepted.push(sql);
          }
        }
      }
    }
    expect(accepted).toEqual([]);
    for (const sql of ['SELECT a AS procedure FROM t', 'SELECT a AS procedure_id, b FROM t']) expect(shared(sql), sql).toBe(true);
  });

  it('gives a reason, where the previous guard answers only yes or no', () => {
    expect(checkReadOnlySql('SELECT 1 ->> SELECT 2', snowflake)).toEqual({ ok: false, reason: 'it uses ->>' });
  });
});

describe('SEMANTIC_VIEW and the parser layer', () => {
  it('parses queries on semantic views rather than leaving them to the keyword checks', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const sql of SEMANTIC_VIEW_QUERIES) expect(checkReadOnlySql(sql, snowflake), sql).toMatchObject({ ok: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it('gives the parser each call as a subquery of its dimensions, metrics and facts', () => {
    const rewrite = (sql: string) => semanticViewsAsSubqueries(sql, scanSql(sql, snowflake.lex)!, snowflake.lex);
    expect(rewrite("SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country, c.plan METRICS m.arr WHERE c.country = 'DE') sv")).toBe(
      "SELECT * FROM (SELECT c.country, c.plan\n, m.arr\nFROM m.v\nWHERE (c.country = 'DE'\n)\n) sv",
    );
    expect(rewrite('SELECT * FROM semantic_view(m.v FACTS f.x) WHERE x = ?')).toBe('SELECT * FROM (SELECT f.x\nFROM m.v\n) WHERE x = NULL');
    expect(rewrite('SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS dimensions.x METRICS metrics.y, t.where)')).toBe(
      'SELECT * FROM (SELECT dimensions.x\n, metrics.y, t.where\nFROM m.v\n)',
    );
    // A line comment ends where it did.
    expect(rewrite('SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.x -- x\n METRICS m.y)')).toBe('SELECT * FROM (SELECT c.x  \n, m.y\nFROM m.v\n)');
    expect(rewrite('SELECT * FROM t')).toBeNull();
    expect(rewrite('SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country')).toBeNull();
    expect(rewrite('SELECT * FROM SEMANTIC_VIEW(DIMENSIONS c.country)')).toBeNull();
  });

  it('still falls back, logging no SQL, for a call it cannot take apart', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(checkReadOnlySql("SELECT * FROM SEMANTIC_VIEW(DIMENSIONS c.country) WHERE x = 'secret'", snowflake).ok).toBe(true);
    expect(warn).toHaveBeenCalledWith("[checkReadOnlySql] snowflake: the parser can't read this statement; checked by layers 1-3 only");
  });
});

describe('the Snowflake row cap', () => {
  const capped = (sql: string, limit = 101) => {
    const verdict = checkReadOnlySql(sql, snowflake, { quiet: true });
    if (!verdict.ok) throw new Error(verdict.reason);
    return applyRowLimit(sql, verdict.scan, snowflake, limit);
  };

  // [SQL, what the app's withRowLimit(sql, 101) sent with the previous guard]. The adapter's
  // keepOtherCap differed only on LIMIT NULL / ? / $n, below.
  const TODAY: [string, string][] = [
    ['SELECT * FROM t', 'SELECT * FROM t\nLIMIT 101'],
    ['SELECT 1 -- note', 'SELECT 1\nLIMIT 101'],
    ['SELECT 1;', 'SELECT 1\nLIMIT 101'],
    ['-- revenue by day\nSELECT * FROM t', '-- revenue by day\nSELECT * FROM t\nLIMIT 101'],
    ['SELECT * FROM t; -- done\n', 'SELECT * FROM t\nLIMIT 101'],
    ['SELECT * FROM t LIMIT 10', 'SELECT * FROM t LIMIT 10'],
    ['select * from t limit 10 offset 20', 'select * from t limit 10 offset 20'],
    ['SELECT * FROM t ORDER BY a LIMIT /* first page */ 10;', 'SELECT * FROM t ORDER BY a LIMIT /* first page */ 10;'],
    ['SELECT a FROM x UNION ALL SELECT b FROM y LIMIT 10', 'SELECT a FROM x UNION ALL SELECT b FROM y LIMIT 10'],
    ['SELECT * FROM t ORDER BY a FETCH FIRST 10 ROWS ONLY', 'SELECT * FROM t ORDER BY a FETCH FIRST 10 ROWS ONLY'],
    ['SELECT * FROM t OFFSET 5 FETCH NEXT 10 ROWS', 'SELECT * FROM t OFFSET 5 FETCH NEXT 10 ROWS'],
    ['SELECT * FROM t FETCH 10', 'SELECT * FROM t FETCH 10'],
    ['SELECT TOP 10 * FROM t', 'SELECT TOP 10 * FROM t'],
    ['SELECT TOP 10 except FROM t', 'SELECT TOP 10 except FROM t'],
    ['SELECT a FROM x LIMIT 10 UNION ALL SELECT b FROM y', 'SELECT a FROM x LIMIT 10 UNION ALL SELECT b FROM y\nLIMIT 101'],
    ['SELECT TOP 10 a FROM x EXCEPT SELECT b FROM y', 'SELECT TOP 10 a FROM x EXCEPT SELECT b FROM y\nLIMIT 101'],
    ['SELECT limit, top, fetch FROM t', 'SELECT limit, top, fetch FROM t\nLIMIT 101'],
    ['SELECT v:limit, t.top FROM t', 'SELECT v:limit, t.top FROM t\nLIMIT 101'],
    ['SELECT * FROM t LIMIT 500', 'SELECT * FROM t LIMIT 500'],
    ['SELECT * FROM t ORDER BY a LIMIT 500 OFFSET 10', 'SELECT * FROM t ORDER BY a LIMIT 500 OFFSET 10'],
    ['SELECT TOP 500 * FROM t ORDER BY a', 'SELECT TOP 500 * FROM t ORDER BY a'],
    ['SELECT * FROM t ORDER BY a FETCH FIRST 500 ROWS ONLY', 'SELECT * FROM t ORDER BY a FETCH FIRST 500 ROWS ONLY'],
    ['SELECT * FROM t ORDER BY a FETCH 500', 'SELECT * FROM t ORDER BY a FETCH 500'],
    ['SHOW TABLES', 'SHOW TABLES\nLIMIT 101'],
    ['SHOW TABLES LIMIT 10', 'SHOW TABLES LIMIT 10'],
    ['EXPLAIN SELECT * FROM t', 'EXPLAIN SELECT * FROM t\nLIMIT 101'],
    ['SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr)', 'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr)\nLIMIT 101'],
    [
      "SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr WHERE c.country = 'DE') ORDER BY 2 DESC LIMIT 10",
      "SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr WHERE c.country = 'DE') ORDER BY 2 DESC LIMIT 10",
    ],
    ['SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr) ORDER BY 2 DESC', 'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr) ORDER BY 2 DESC\nLIMIT 101'],
    ['SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr) LIMIT 500', 'SELECT * FROM SEMANTIC_VIEW(m.v DIMENSIONS c.country METRICS m.arr) LIMIT 500'],
  ];

  it.each(TODAY)('sends %j as the app did', (sql, sent) => {
    expect(capped(sql).sql).toBe(sent);
  });

  // The cases src/lib/warehouse/adapters/snowflake/queries.ts's runQuery was tested on with a cap of 100, through this applyRowLimit,
  // until its cap went with client.app, the one caller that asked for it.
  it.each([
    'SELECT * FROM t LIMIT 10',
    'select * from t limit 10 offset 20',
    'SELECT * FROM t ORDER BY a LIMIT /* first page */ 10;',
    'WITH a AS (SELECT 1 AS x) SELECT * FROM a LIMIT 10',
    'SELECT a FROM x UNION ALL SELECT b FROM y LIMIT 10',
    'SELECT * FROM t ORDER BY a FETCH FIRST 10 ROWS ONLY',
    'SELECT * FROM t OFFSET 5 FETCH NEXT 10 ROWS',
    'SELECT * FROM t FETCH 10',
    'SELECT TOP 10 * FROM t',
    'WITH a AS (SELECT 1 AS x) SELECT DISTINCT TOP 10 x FROM a',
    'SELECT TOP 10 except FROM t',
    'SELECT TOP 10 a, except FROM t WHERE except > 0',
    // Not a number: a second LIMIT would be a syntax error, and the fetch stops at the cap anyway.
    'SELECT * FROM t LIMIT NULL',
    // A block comment ends at its first */, as Snowflake ends it (no nesting).
    'SELECT * FROM t /* /* */ LIMIT 10',
  ])("honours the outer query's own cap in %j", (sql) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(capped(sql, 100).sql).toBe(sql);
  });

  it.each([
    'SELECT * FROM t -- LIMIT 10\nWHERE a = 1',
    'SELECT * FROM t /* LIMIT 10 */ WHERE a = 1',
    "SELECT * FROM t WHERE note = 'LIMIT 10'",
    'SELECT * FROM t WHERE note = $$ LIMIT 10 $$',
    'SELECT "LIMIT 10" FROM t',
    'WITH a AS (SELECT * FROM t LIMIT 10) SELECT * FROM a, big',
    'SELECT * FROM big WHERE id IN (SELECT id FROM t LIMIT 10)',
    'SELECT * FROM (SELECT TOP 10 * FROM t) JOIN big USING (id)',
    'SELECT a FROM x LIMIT 10 UNION ALL SELECT b FROM y',
    'SELECT TOP 10 a FROM x UNION ALL SELECT b FROM y',
    'SELECT a FROM x UNION ALL SELECT TOP 10 b FROM y',
    'SELECT a FROM x EXCEPT SELECT TOP 10 b FROM y',
    'SELECT TOP 10 a FROM x EXCEPT /* not y */ SELECT b FROM y',
    'SELECT TOP 10 a FROM x EXCEPT (SELECT b FROM y)',
    'SELECT TOP 10 a FROM x MINUS SELECT b FROM y',
    'SELECT a FROM big EXCEPT WITH c AS (SELECT 1 AS x) SELECT TOP 10 x FROM c',
    'SELECT limit, top, fetch FROM t',
    'SELECT v:limit, t.top FROM t',
  ])('caps %j, whose outer query has no cap of its own', (sql) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(capped(sql, 100).sql).toBe(`${sql}\nLIMIT 100`);
  });

  it.each([
    ['SELECT * FROM t -- every row', 'SELECT * FROM t\nLIMIT 100'],
    ['SELECT * FROM t -- LIMIT 10', 'SELECT * FROM t\nLIMIT 100'],
    ["SELECT 'a;b' FROM t /* end */ ;", "SELECT 'a;b' FROM t\nLIMIT 100"],
  ])('puts the cap before the trailing comments and semicolons of %j, which would otherwise swallow it', (sql, expected) => {
    expect(capped(sql, 100).sql).toBe(expected);
  });

  // The app path appended a second LIMIT to these (a syntax error); the adapter kept them, as both do now.
  it.each(['SELECT * FROM t LIMIT NULL', 'SELECT * FROM t LIMIT ?', 'SELECT * FROM t LIMIT $n'])('keeps the cap of %j that is not a number', (sql) => {
    expect(capped(sql)).toEqual({ sql, mode: 'kept' });
  });

  // Snowflake takes no SHOW LIMIT past 10,000, and bounds a SHOW without one itself (SHOW TABLES of more rows fails):
  // a widget's 100,001 (SAVED_SQL_MAX_ROWS + 1) is left off, and the stream still stops at it.
  it('appends no LIMIT to SHOW above its 10,000 ceiling', () => {
    expect(capped('SHOW TABLES IN SCHEMA a.b', 10_000)).toEqual({ sql: 'SHOW TABLES IN SCHEMA a.b\nLIMIT 10000', mode: 'appended' });
    expect(capped('SHOW TABLES IN SCHEMA a.b', 10_001)).toEqual({ sql: 'SHOW TABLES IN SCHEMA a.b', mode: 'kept' });
    expect(capped('show terse tables', 100_001)).toEqual({ sql: 'show terse tables', mode: 'kept' });
    expect(capped(';SHOW TABLES', 100_001)).toEqual({ sql: 'SHOW TABLES', mode: 'kept' });
    expect(capped('SHOW TABLES LIMIT 50', 100_001)).toEqual({ sql: 'SHOW TABLES LIMIT 50', mode: 'kept' });
    // Only SHOW: EXPLAIN's LIMIT caps the explained query, and a query's has no ceiling.
    expect(capped('EXPLAIN SELECT * FROM t', 100_001).sql).toBe('EXPLAIN SELECT * FROM t\nLIMIT 100001');
    expect(capped('SELECT * FROM t', 100_001).sql).toBe('SELECT * FROM t\nLIMIT 100001');
  });

  // DESCRIBE and most SHOW commands have no LIMIT clause, so the one the app appended (DESCRIBE TABLE t
  // LIMIT 101) failed. They're sent as written, and the stream still stops at the cap. SHOW GRANTS takes an optional
  // LIMIT but no more than 10,000 rows' bound, so it needs none either.
  it.each([
    'DESCRIBE TABLE t',
    'desc view v',
    'DESCRIBE SEMANTIC VIEW m.v',
    "SHOW PARAMETERS LIKE 'TIMEZONE' IN ACCOUNT",
    'SHOW GRANTS TO ROLE analyst',
    'SHOW FUNCTIONS IN SCHEMA a.b',
    'SHOW MATERIALIZED VIEWS',
    'SHOW TERSE PRIMARY KEYS IN TABLE t',
  ])('sends %j as written: it takes no LIMIT', (sql) => {
    expect(capped(sql)).toEqual({ sql, mode: 'kept' });
    expect(capped(sql, 100_001)).toEqual({ sql, mode: 'kept' });
  });

  it('drops leading empty statements of a statement sent as written', () => {
    expect(capped(';DESCRIBE TABLE t;')).toEqual({ sql: 'DESCRIBE TABLE t;', mode: 'kept' });
  });

  // These take a LIMIT, and most fail past 10,000 rows without one: the cap's is appended, as before.
  it.each([
    'SHOW OBJECTS IN SCHEMA PROD.MARTS',
    'show terse tables history',
    'SHOW /* all */ TERSE  VIEWS IN DATABASE d',
    'SHOW SEMANTIC VIEWS IN SCHEMA a.b',
    'SHOW SEMANTIC METRICS IN m.v',
    'SHOW DYNAMIC TABLES',
    'SHOW SCHEMAS IN DATABASE d',
    'SHOW DATABASES',
    'SHOW USERS',
    'SHOW ROLES',
    'SHOW DBT PROJECTS IN ACCOUNT',
  ])('appends a LIMIT to %j, which lists objects and takes one', (sql) => {
    expect(capped(sql)).toEqual({ sql: `${sql}\nLIMIT 101`, mode: 'appended' });
  });

  it('never wraps: Snowflake drops a subquery ORDER BY, and a wrap loses duplicate column names', () => {
    for (const sql of ['SELECT a.id, b.id FROM a JOIN b USING (k) ORDER BY 1 FETCH 500', 'SELECT * FROM t ORDER BY a LIMIT 1+1', 'SELECT * FROM t\u00a0LIMIT 5']) {
      expect(capped(sql).sql, sql).not.toContain('qn_row_limit');
    }
  });

  // Only some SHOW commands have a LIMIT clause (SHOW OBJECTS, SHOW TABLES, SHOW SEMANTIC VIEWS); SHOW
  // COLUMNS has none, so it is sent as written and the adapter's stream stops at the cap.
  it.each([
    ['SHOW COLUMNS IN SCHEMA PROD.MARTS', 'SHOW COLUMNS IN SCHEMA PROD.MARTS'],
    ['show columns in table t', 'show columns in table t'],
    ['SHOW /* all */ COLUMNS LIKE \'%id%\'', 'SHOW /* all */ COLUMNS LIKE \'%id%\''],
    [';SHOW COLUMNS;', 'SHOW COLUMNS;'],
  ])('sends %j as written: SHOW COLUMNS takes no LIMIT', (sql, sent) => {
    expect(capped(sql)).toEqual({ sql: sent, mode: 'kept' });
  });

  it('still appends a LIMIT to the SHOW commands that take one', () => {
    expect(capped('SHOW OBJECTS IN SCHEMA PROD.MARTS')).toEqual({ sql: 'SHOW OBJECTS IN SCHEMA PROD.MARTS\nLIMIT 101', mode: 'appended' });
    expect(capped('SHOW SEMANTIC VIEWS IN SCHEMA PROD.MARTS LIMIT 10000', 10_001)).toEqual({ sql: 'SHOW SEMANTIC VIEWS IN SCHEMA PROD.MARTS LIMIT 10000', mode: 'kept' });
  });
});

describe('the Snowflake dialect quoting', () => {
  it('quotes as the app does', () => {
    expect(snowflake.quoteIdentifier('My "odd" name')).toBe(quoteIdent('My "odd" name'));
    for (const value of ["it's", "ends in \\'", 'a\\b', '']) expect(snowflake.stringLiteral(value), value).toBe(stringLiteral(value));
  });
});
