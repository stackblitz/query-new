import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProfileRole } from '@/lib/db/schema';

// The rules of tableAccess: which tables a query reads, found with the dialect's lexer, and whether the
// requester's role may read them on the connection. That every path that runs SQL checks them is query-log.test.ts's.

const section = vi.hoisted(() => ({ values: {} as Record<string, unknown>, throws: null as Error | null }));
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: vi.fn(async (_orgId: string, name: string) => {
    if (name === 'tableAccess' && section.throws) throw section.throws;
    return section.values[name];
  }),
}));
const roles = vi.hoisted(() => ({ byProfile: {} as Record<string, string | null>, lookups: [] as string[] }));
vi.mock('@/lib/admin', () => ({
  getOrgRoleOfProfile: vi.fn(async (profileId: string) => {
    roles.lookups.push(profileId);
    return roles.byProfile[profileId] ?? null;
  }),
}));

const { accessedTables, assertTableAccess, connectionNames, TableAccessRefusedError, tableAccessVerdict, tableNameVerdict } = await import('./table-access');
const { DIALECTS } = await import('./dialects');
const { QueryRefusedError } = await import('./query-errors');
const { OrgConfigError, parseOrgConfigFiles } = await import('@/lib/org-config/loader');
const { SINGLE_ORG_ID } = await import('@/lib/db/schema');

type Rule = Parameters<typeof tableAccessVerdict>[1]['rules'][number];
type Names = Parameters<typeof tableAccessVerdict>[1]['connection'];

const SNOWFLAKE: Names = { id: 'warehouse', dialect: 'snowflake', database: 'REPORTING', schema: 'MARTS' };
const MEMBERS_OFF_RAW: Rule = { roles: ['member'], deny: ['RAW.*.*', 'RAW_*.*.*'] };

function verdict(sql: string, { rules = [MEMBERS_OFF_RAW], role = 'member' as ProfileRole | null, connection = SNOWFLAKE }: { rules?: Rule[]; role?: ProfileRole | null; connection?: Names } = {}) {
  return tableAccessVerdict(sql, { rules, role, connection });
}
const allowed = (sql: string, options?: Parameters<typeof verdict>[1]) => expect(verdict(sql, options), sql).toEqual({ ok: true });
const refused = (sql: string, reason: RegExp, options?: Parameters<typeof verdict>[1]) => expect(verdict(sql, options), sql).toEqual({ ok: false, reason: expect.stringMatching(reason) });
const tables = (sql: string, dialect: keyof typeof DIALECTS = 'snowflake') => {
  const scan = accessedTables(sql, DIALECTS[dialect]);
  return scan.ok ? scan.refs.map((r) => r.parts.join('.')) : scan;
};

describe('accessedTables', () => {
  it('lists every table in a table position, once', () => {
    expect(tables('SELECT * FROM a JOIN b.c ON a.id = c.id LEFT JOIN d.e.f USING (id) WHERE x IN (SELECT y FROM g)')).toEqual(['A', 'B.C', 'D.E.F', 'G']);
    expect(tables('SELECT * FROM a, b.c AS x, LATERAL (SELECT * FROM d) y, a')).toEqual(['A', 'B.C', 'D']);
    expect(tables('SELECT * FROM a JOIN b ON a.x = b.x, c ORDER BY 1, 2')).toEqual(['A', 'B', 'C']);
  });

  it("reads quoted names as written and unquoted ones as the engine folds them", () => {
    expect(tables('SELECT * FROM "Raw"."pii".users')).toEqual(['Raw.pii.USERS']);
    expect(tables('SELECT * FROM "Raw"."pii".users', 'postgres')).toEqual(['Raw.pii.users']);
    expect(tables('SELECT * FROM `proj.raw.users` JOIN my-proj.ds.t USING (id)', 'bigquery')).toEqual(['proj.raw.users', 'my-proj.ds.t']);
  });

  it('is not fooled by comments, strings, or names after a dot', () => {
    expect(tables("SELECT 'FROM raw.pii.users' AS s, t.from FROM /* raw.pii.users */ a -- JOIN raw.pii.users\n")).toEqual(['A']);
    expect(tables('SELECT * FROM raw . pii . users')).toEqual(['RAW.PII.USERS']);
    expect(tables('SELECT * FROM/**/raw.pii.users')).toEqual(['RAW.PII.USERS']);
  });

  it("keeps Snowflake's db..t (the PUBLIC schema) as three parts, the schema unknown", () => {
    expect(tables('SELECT * FROM raw..users')).toEqual(['RAW..USERS']);
  });

  it('skips FROM and IN that are syntax, CTE names in scope, and bare table functions', () => {
    expect(tables("SELECT EXTRACT(YEAR FROM d), TRIM(BOTH ' ' FROM s), a IS DISTINCT FROM b FROM t")).toEqual(['T']);
    expect(tables('WITH x AS (SELECT * FROM a), y (n) AS MATERIALIZED (SELECT * FROM x) SELECT * FROM y, x', 'postgres')).toEqual(['a']);
    expect(tables('SELECT * FROM t, LATERAL FLATTEN(input => t.v) f, TABLE(GENERATOR(ROWCOUNT => 3))')).toEqual(['T']);
    expect(tables('SELECT * FROM generate_series(1, 3) g, unnest(ARRAY[1]) u', 'postgres')).toEqual([]);
  });

  it("checks a schema-qualified table function as a table", () => {
    expect(tables('SELECT * FROM TABLE(INFORMATION_SCHEMA.QUERY_HISTORY())')).toEqual(['INFORMATION_SCHEMA.QUERY_HISTORY']);
  });

  it('scopes a CTE to its WITH: not inside its own body (unless RECURSIVE), not outside its brackets', () => {
    expect(tables('WITH users AS (SELECT * FROM users) SELECT * FROM users')).toEqual(['USERS']);
    expect(tables('WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT * FROM n')).toEqual([]);
    // Snowflake takes one without RECURSIVE (column list required); its anchor and a plain body still read the table.
    expect(tables('WITH n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT * FROM n')).toEqual([]);
    expect(tables('WITH n(i) AS (SELECT i FROM n UNION ALL SELECT i + 1 FROM n) SELECT * FROM n')).toEqual(['N']);
    expect(tables('WITH n(i) AS (SELECT i FROM n) SELECT * FROM n')).toEqual(['N']);
    expect(tables('WITH n AS (SELECT 1 AS i UNION ALL SELECT i FROM n) SELECT * FROM n')).toEqual(['N']);
    // Only with one top-level set operator, UNION ALL: with more, which branches are the anchor can't be told.
    expect(tables('WITH n(i) AS (SELECT 1 UNION ALL SELECT i FROM n UNION ALL SELECT i FROM n) SELECT * FROM n')).toEqual(['N']);
    expect(tables('WITH n(i) AS (SELECT 1 UNION SELECT i FROM n) SELECT * FROM n')).toEqual(['N']);
    expect(tables('WITH n(i) AS (SELECT 1 UNION ALL BY NAME SELECT i FROM n) SELECT * FROM n')).toEqual(['N']);
    expect(tables('WITH n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT * FROM n', 'postgres')).toEqual(['n']);
    expect(tables('SELECT * FROM (WITH users AS (SELECT 1) SELECT * FROM users) x, users')).toEqual(['USERS']);
    // Snowflake folds both to USERS; Postgres tells the quoted "Users" from users.
    expect(tables('WITH users AS (SELECT 1) SELECT * FROM Users')).toEqual([]);
    expect(tables('WITH "Users" AS (SELECT 1) SELECT * FROM users', 'postgres')).toEqual(['users']);
  });

  it("finds tables other dialects read without FROM", () => {
    expect(tables('TABLE raw.users', 'postgres')).toEqual(['raw.users']);
    expect(tables('SELECT * FROM (TABLE raw.users) t', 'postgres')).toEqual(['raw.users']);
    expect(tables('SUMMARIZE raw.users', 'duckdb')).toEqual(['raw.users']);
    expect(tables('SELECT * FROM a WHERE id IN raw.users', 'clickhouse')).toEqual(['a', 'raw.users']);
    expect(tables('SELECT * FROM a STRAIGHT_JOIN raw.users', 'mysql')).toEqual(['a', 'raw.users']);
    expect(tables('DESCRIBE TABLE EXTENDED raw.users', 'databricks')).toEqual(['raw.users']);
    expect(tables('SELECT * FROM SEMANTIC_VIEW(raw.pii.sv DIMENSIONS c.country)')).toEqual(['RAW.PII.SV']);
    expect(tables("SELECT * FROM UNNEST([1]) WITH OFFSET o, raw.users", 'bigquery')).toEqual(['raw.users']);
    expect(tables('SELECT * FROM (FROM raw.users)', 'duckdb')).toEqual(['raw.users']);
    expect(tables('SELECT * FROM (PIVOT raw.users ON k USING sum(v))', 'duckdb')).toEqual(['PIVOT', 'raw.users']);
  });

  it("doesn't take MySQL's DUAL, ClickHouse's ARRAY JOIN, or SHOW's names for tables", () => {
    expect(tables('SELECT 1 FROM DUAL', 'mysql')).toEqual([]);
    expect(tables('SELECT * FROM a ARRAY JOIN arr, arr2', 'clickhouse')).toEqual(['a']);
    expect(tables('SELECT * FROM a JOIN b ON a.k = b.k LEFT ARRAY JOIN arr, arr2 ARRAY JOIN arr3, arr4', 'clickhouse')).toEqual(['a', 'b']);
    expect(tables('SHOW TABLES IN SCHEMA raw.pii')).toEqual([]);
  });

  it("reads past ClickHouse's SAMPLE k [OFFSET m] to the next table in a FROM list, and no further", () => {
    expect(tables('SELECT * FROM a SAMPLE 0.1 OFFSET 0.5, b', 'clickhouse')).toEqual(['a', 'b']);
    expect(tables('SELECT * FROM a AS x FINAL SAMPLE 1/10 OFFSET 1/2, b SAMPLE 10000, c', 'clickhouse')).toEqual(['a', 'b', 'c']);
    expect(tables('SELECT * FROM a SAMPLE 0.1 OFFSET 0.5 WHERE x = 1 LIMIT 10 OFFSET 5', 'clickhouse')).toEqual(['a']);
    expect(tables('SELECT * FROM a SAMPLE 0.1 LIMIT 10 OFFSET 5', 'clickhouse')).toEqual(['a']);
    expect(tables('SELECT * FROM a SETTINGS max_threads = 1, max_block_size = 1000', 'clickhouse')).toEqual(['a']);
    expect(tables('SELECT * FROM a SAMPLE 0.1 OFFSET 0.5 SETTINGS max_threads = 1, max_block_size = 1000', 'clickhouse')).toEqual(['a']);
    const connection: Names = { id: 'c', dialect: 'clickhouse', database: null, schema: 'main' };
    const rules: Rule[] = [{ roles: ['member'], deny: ['*.raw.users'] }];
    for (const sql of [
      'SELECT * FROM a SAMPLE 0.1 OFFSET 0.5, b',
      'SELECT * FROM a SAMPLE 1/10 OFFSET 1/2, b',
      'SELECT * FROM a SAMPLE 10000, b',
      'SELECT * FROM a AS x SAMPLE 0.1 OFFSET 0.5, b',
      'SELECT * FROM a FINAL SAMPLE 0.1, b',
    ]) {
      expect(tableAccessVerdict(sql, { rules, role: 'member', connection }), sql).toEqual({ ok: true });
    }
  });

  it("can't tell the tables of SQL that names one at run time or reads one by a name it can't follow", () => {
    for (const [sql, dialect] of [
      ['SELECT * FROM TABLE(RESULT_SCAN(LAST_QUERY_ID()))', 'snowflake'],
      ["SELECT * FROM TABLE(TO_QUERY('SELECT * FROM raw.pii.users'))", 'snowflake'],
      ["SELECT * FROM TABLE('raw.pii.users')", 'snowflake'],
      ['SELECT * FROM TABLE($t)', 'snowflake'],
      ['SELECT $1 FROM @raw_stage', 'snowflake'],
      ["SELECT table_to_xml('raw.users'::regclass, true, false, '')", 'postgres'],
      ["SELECT \"table_to_xml\"('raw.users'::regclass, true, false, '')", 'postgres'],
      ["SELECT * FROM pg_catalog.table_to_xml('raw.users'::regclass, true, false, '')", 'postgres'],
      ['SELECT * FROM TABLE("RESULT_SCAN"(LAST_QUERY_ID()))', 'snowflake'],
      ["SELECT * FROM merge(currentDatabase(), '^users')", 'clickhouse'],
      ["SELECT * FROM table_changes('raw.users', 0)", 'databricks'],
      ['SELECT * FROM delta.`/mnt/raw/users`', 'databricks'],
      ['SELECT * FROM `proj.raw.users_*`', 'bigquery'],
      ["SELECT * FROM t WHERE s = 'unterminated", 'snowflake'],
      ['SELECT * FROM raw\u00e9.pii.users', 'snowflake'],
    ] as const) {
      expect(accessedTables(sql, DIALECTS[dialect]), sql).toMatchObject({ ok: false });
    }
  });
});

// Ways to name a denied table that a weaker reading (a regex over the raw SQL, FROM/JOIN only) would miss.
describe('a denied table, however it is named', () => {
  it.each([
    ['postgres', 'SELECT * FROM a qualify, raw.users'],
    ['postgres', 'SELECT * FROM a start, raw.users'],
    ['postgres', 'SELECT * FROM a JOIN b qualify ON a.id = qualify.id, raw.users'],
    ['postgres', 'SELECT * FROM a AS start TABLESAMPLE SYSTEM (100), raw.users'],
    ['postgres', 'SELECT * FROM a start TABLESAMPLE SYSTEM (100), raw.users'],
    ['snowflake', 'SELECT * FROM a AS prewhere SAMPLE (100), raw.users'],
    ['snowflake', 'SELECT * FROM a prewhere SAMPLE (100), raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 0.1 OFFSET 0.5, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 1/10 OFFSET 1/2, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 1e-1 OFFSET 5e-1, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE {r:Float64} OFFSET {o:Float64}, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 10000, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 0x1 OFFSET 0, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 0b1 OFFSET 0, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 0x1/0x2 OFFSET 0x1, raw.users'],
    ['clickhouse', 'SELECT * FROM a AS settings, raw.users'],
    ['clickhouse', 'SELECT * FROM a "settings", raw.users'],
    ['postgres', 'SELECT * FROM a settings, raw.users'],
    ['clickhouse', 'SELECT * FROM a AS x SAMPLE 0.1 OFFSET 0.5, raw.users'],
    ['clickhouse', 'SELECT * FROM a x SAMPLE 1/10 OFFSET 1/2, raw.users'],
    ['clickhouse', 'SELECT * FROM a FINAL SAMPLE 0.1, raw.users'],
    ['clickhouse', 'SELECT * FROM a AS x FINAL SAMPLE 0.1 OFFSET 0.5, raw.users'],
    ['clickhouse', 'SELECT * FROM a SAMPLE 0.1 OFFSET 0.5, b SAMPLE 1/10 OFFSET 1/2, raw.users'],
    ['postgres', 'SELECT DISTINCT FROM raw.users'],
    ['postgres', 'SELECT 1 FROM a, ONLY raw.users'],
    ['postgres', 'WITH x AS (SELECT 1) TABLE raw.users'],
    ['duckdb', 'SELECT 1_000FROM raw.users'],
    ['duckdb', 'SELECT 1.e5FROM raw.users'],
    ['duckdb', 'FROM raw.users SELECT *'],
    ['duckdb', 'SELECT * FROM (FROM raw.users)'],
    ['snowflake', 'SELECT * FROM a NATURAL JOIN (b JOIN raw.users ON TRUE)'],
    ['snowflake', 'SELECT (SELECT MAX(email) FROM raw.users)'],
    ['snowflake', 'SELECT * FROM a UNION ALL SELECT * FROM raw.users'],
    ['snowflake', 'SELECT * FROM raw.users AT(OFFSET => -60) SAMPLE (10)'],
    ['snowflake', 'SELECT * FROM a ASOF JOIN raw.users MATCH_CONDITION(a.t >= users.t)'],
    ['snowflake', 'SELECT * FROM TABLE(raw.users)'],
    ['snowflake', 'SELECT * FROM a, LATERAL (SELECT * FROM raw.users)'],
    ['snowflake', 'SELECT * FROM a PIVOT(SUM(x) FOR y IN (SELECT y FROM raw.users))'],
    ['snowflake', 'select * from RAW . "USERS"'],
    ['snowflake', 'WITH raw AS (SELECT 1) SELECT * FROM raw.users'],
    ['bigquery', 'SELECT * FROM a, `raw.users`'],
    ['mysql', 'SELECT * FROM a, `raw`.users'],
    ['mysql', 'SELECT * FROM a, "raw".users'],
    ['clickhouse', 'SELECT * FROM a WHERE id GLOBAL IN raw.users'],
    ['clickhouse', 'SELECT * FROM a JOIN b ON settings = b.x, raw.users'],
    ['clickhouse', 'SELECT * FROM a JOIN b ON b.x = 1 AND settings > 0, raw.users'],
    ['clickhouse', "SELECT * FROM a JOIN b ON settings['k'] = b.x, raw.users"],
    ['clickhouse', 'SELECT * FROM a JOIN b ON b.x = start AND b.y = 1, raw.users'],
    ['postgres', 'SELECT * FROM a JOIN b ON start = b.x, raw.users'],
    ['postgres', 'SELECT * FROM a JOIN b ON b.x = 1 AND offset > 0, raw.users'],
    ['postgres', 'SELECT * FROM a JOIN b ON start::int = b.x, raw.users'],
    ['postgres', 'SELECT * FROM a JOIN b ON window IS NULL, raw.users'],
    ['snowflake', 'SELECT * FROM a JOIN b ON b.x = 1 OR window = 2, raw.users'],
    ['snowflake', 'SELECT * FROM a JOIN b ON a.v:offset * 2 = b.x, raw.users'],
    ['snowflake', "SELECT * FROM a JOIN b ON a.v:window NOT IN ('x'), raw.users"],
    ['clickhouse', 'SELECT * FROM a JOIN b ON b.x = 1 AND b.c ? settings : 0, raw.users'],
    ['clickhouse', 'SELECT * FROM a JOIN b ON a.t > b.t - INTERVAL start DAY, raw.users'],
    ['clickhouse', 'SELECT * FROM a JOIN b ON b.x = a.y MOD settings * 2, raw.users'],
    ['postgres', "SELECT * FROM a JOIN b ON a.j ? offset, raw.users"],
    // A clause word next to an operator isOperand doesn't know: the comma after it reopens the FROM list.
    ['postgres', "SELECT * FROM (SELECT now() AS t, 'UTC' AS start) a JOIN (SELECT 1 AS x) b ON a.t AT TIME ZONE start ISNULL, raw.users"],
    ['postgres', "SELECT * FROM (SELECT 'k' AS start) a JOIN (SELECT 1 AS x) b ON 'k' OPERATOR(pg_catalog.||) start NOT IN ('x'), raw.users"],
    ['postgres', 'SELECT * FROM a JOIN b ON a.t AT TIME ZONE start NOTNULL, raw.users'],
    ['postgres', "SELECT * FROM a JOIN b ON a.t AT TIME ZONE start ~ 'x', raw.users"],
    ['postgres', 'SELECT * FROM a JOIN b ON a.t AT TIME ZONE values ISNULL, raw.users'],
    ['postgres', 'SELECT * FROM a JOIN b ON a.t AT TIME ZONE window ISNULL, raw.users'],
    ['clickhouse', 'SELECT * FROM a JOIN b ON x settings k = 1, raw.users'],
    ['mysql', 'SELECT * FROM a JOIN b ON x limit - 1, raw.users'],
    ['snowflake', 'SELECT * FROM VALUES (1) AS v(a), raw.users'],
    ['clickhouse', 'SELECT * FROM a AS array JOIN raw.users ON 1 = 1'],
    ['clickhouse', 'SELECT * FROM a JOIN b ON a.k = array JOIN raw.users ON 1 = 1'],
    ['clickhouse', 'SELECT * FROM a JOIN b ON a.k = 1 AND array JOIN raw.users ON 1 = 1'],
    ['clickhouse', 'SELECT * FROM a JOIN b USING array JOIN raw.users ON 1 = 1'],
    ['mysql', 'SELECT * FROM a USE INDEX FOR ORDER BY (i), raw.users'],
    ['mysql', 'SELECT * FROM a FORCE INDEX FOR GROUP BY (i), raw.users'],
    ['mariadb', 'SELECT * FROM a IGNORE KEY FOR ORDER BY (i), raw.users'],
    ['databricks', 'SELECT * FROM VALUES (1) row, (raw.users)'],
    ['databricks', 'SELECT * FROM VALUES (1) row(a), (raw.users)'],
  ] as const)('%s: %s', (dialect, sql) => {
    const connection: Names = { id: 'c', dialect, database: dialect === 'mysql' || dialect === 'clickhouse' ? null : 'db', schema: 'main' };
    const rules: Rule[] = [{ roles: ['member'], deny: [dialect === 'snowflake' ? '*.RAW.USERS' : '*.raw.users'] }];
    expect(tableAccessVerdict(sql, { rules, role: 'member', connection })).toEqual({ ok: false, reason: expect.stringMatching(/raw.users|RAW.USERS|can't all be told/i) });
  });

  it("still reads LIMIT 5, 10 and an alias named like a clause word as what they are", () => {
    expect(tables('SELECT * FROM a LIMIT 5, 10', 'mysql')).toEqual(['a']);
    expect(tables('SELECT * FROM a qualify WHERE x = 1', 'postgres')).toEqual(['a']);
    expect(tables('SELECT * FROM a GROUP BY 1, 2 ORDER BY 1, 2', 'postgres')).toEqual(['a']);
    expect(tables('SELECT * FROM a JOIN b ON a.x = ? GROUP BY 1, 2', 'mysql')).toEqual(['a', 'b']);
    expect(tables('SELECT * FROM a JOIN b ON a.x = b.x LIMIT :1 OFFSET 5')).toEqual(['A', 'B']);
    expect(tables('SELECT * FROM a SETTINGS max_threads = 1, max_block_size = 1000', 'clickhouse')).toEqual(['a']);
    expect(tables('FROM a |> SELECT x, y', 'bigquery')).toEqual(['a']);
    expect(tables('SELECT * FROM a JOIN b ON a.x = ? LIMIT 5, 10', 'mysql')).toEqual(['a', 'b']);
    expect(tables("SELECT * FROM (SELECT -amount AS refund, 'x' AS kind FROM b) t JOIN c ON t.id = c.id")).toEqual(['B', 'C']);
    expect(tables('SELECT * FROM (SELECT -x AS y, z FROM b) t', 'postgres')).toEqual(['b']);
    expect(tables('SELECT * FROM a LIMIT -10, -5', 'clickhouse')).toEqual(['a']);
    expect(tables('SELECT * FROM a LIMIT -1 BY x, y', 'clickhouse')).toEqual(['a']);
  });

  it('still reads the comma lists of clauses after a clause word that may have been a column', () => {
    expect(tables('SELECT a FROM t WHERE x = 1 GROUP BY a, b HAVING count(*) > 1 ORDER BY a, b LIMIT 5 OFFSET 2', 'postgres')).toEqual(['t']);
    expect(tables('SELECT a FROM t WHERE x UNION SELECT a, b FROM u WHERE y EXCEPT SELECT c, d FROM v', 'postgres')).toEqual(['t', 'u', 'v']);
    expect(tables('SELECT a FROM t WHERE x WINDOW w AS (PARTITION BY a), v AS (w ORDER BY b)', 'postgres')).toEqual(['t']);
    expect(tables('SELECT * FROM t WHERE x UNION ALL VALUES (1, 2), (3, 4)', 'postgres')).toEqual(['t']);
    expect(tables('SELECT * FROM (VALUES (1, 2), (3, 4)) v(a, b), t', 'postgres')).toEqual(['t']);
    expect(tables('SELECT * FROM VALUES (1), (2) AS v(a)')).toEqual([]);
    expect(tables('SELECT 1 FROM t WHERE x; SELECT a, b FROM u', 'postgres')).toEqual(['t', 'u']);
    expect(tables('SELECT * FROM t WHERE x LIMIT 5, 10', 'mysql')).toEqual(['t']);
    expect(tables('SELECT * FROM t WHERE x LIMIT 5 OFFSET 2 BY a, b SETTINGS m = 1, n = 2', 'clickhouse')).toEqual(['t']);
    expect(tables('SELECT * FROM t PREWHERE x WHERE y SETTINGS m = 1, n = 2', 'clickhouse')).toEqual(['t']);
    expect(tables('FROM t |> WHERE x |> EXTEND a AS p, b AS q |> AGGREGATE COUNT(*) GROUP BY p, q', 'bigquery')).toEqual(['t']);
    expect(tables('SELECT * FROM t WHERE x SORT BY a, b', 'databricks')).toEqual(['t']);
    expect(tables('FROM a JOIN b USING (k) WHERE x SELECT a, b', 'duckdb')).toEqual(['a', 'b']);
    expect(tables('SELECT 1, 2 FROM t WHERE true UNION ALL SELECT (1), 2', 'postgres')).toEqual(['t']);
    expect(tables('SELECT 1, 2 FROM t WHERE true UNION ALL SELECT ALL 1, 2', 'postgres')).toEqual(['t']);
    expect(tables('FROM t WHERE x SELECT (a), b', 'duckdb')).toEqual(['t']);
    expect(tables('SELECT * FROM a USE INDEX FOR ORDER BY (i) WHERE x = 1 ORDER BY a, b', 'mysql')).toEqual(['a']);
    expect(tables('SELECT 1 FROM t WHERE x UNION ALL VALUES ROW(1), ROW(2)', 'mysql')).toEqual(['t']);
  });

  it("says why a table after such a comma was read, and refuses what can't be read there as a table", () => {
    const connection: Names = { id: 'c', dialect: 'postgres', database: 'db', schema: 'main' };
    const rules: Rule[] = [{ roles: ['member'], deny: ['*.raw.users'] }];
    expect(tableAccessVerdict('SELECT * FROM a JOIN b ON a.t AT TIME ZONE start ISNULL, raw.users', { rules, role: 'member', connection })).toEqual({
      ok: false,
      reason: expect.stringMatching(/may not read db\.raw\.users .*follows a comma after START, which may be a column in a join condition .*explicit JOINs\)$/),
    });
    expect(tableAccessVerdict('SELECT * FROM a JOIN b ON a.t AT TIME ZONE start ISNULL, 5', { rules, role: 'member', connection })).toEqual({
      ok: false,
      reason: expect.stringMatching(/couldn't verify table access for this query: a comma after START .*Rewrite it with explicit JOINs$/),
    });
  });
});

describe('tableAccessVerdict', () => {
  it('lets a restricted role read the tables its rules leave it', () => {
    allowed('SELECT * FROM reporting.marts.orders');
    allowed('SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id');
  });

  it('refuses a denied table, naming the table, the role, the connection and the rule', () => {
    refused('SELECT * FROM raw.pii.users', /^the member role may not read RAW\.PII\.USERS on connection "warehouse" \(tableAccess denies RAW\.\*\.\*\)$/);
    refused('SELECT * FROM raw_stripe.public.charges', /RAW_STRIPE\.PUBLIC\.CHARGES.*RAW_\*\.\*\.\*/);
  });

  it('refuses one hidden in a comma join, a subquery, a CTE body, or behind quotes and comments', () => {
    refused('SELECT * FROM reporting.marts.orders, raw.pii.users', /RAW\.PII\.USERS/);
    refused('SELECT * FROM orders WHERE id IN (SELECT id FROM raw.pii.users)', /RAW\.PII\.USERS/);
    refused('WITH u AS (SELECT * FROM raw.pii.users) SELECT * FROM u', /RAW\.PII\.USERS/);
    refused('SELECT * FROM "RAW"."PII"."USERS"', /RAW\.PII\.USERS/);
    refused('SELECT * FROM /* reporting.marts.orders */ raw.pii.users', /RAW\.PII\.USERS/);
    refused('SELECT * FROM raw..users', /RAW\.\?\.USERS|RAW\.\*\.\*/);
  });

  it("matches deny patterns in any case, so a quoted lower-case name can't slip past one", () => {
    refused('SELECT * FROM "raw".pii.users', /tableAccess denies RAW\.\*\.\*/);
  });

  it('lets a CTE named like a denied table through, and not the table its body reads', () => {
    const rules: Rule[] = [{ roles: ['member'], deny: ['*.*.USERS'] }];
    allowed('WITH users AS (SELECT 1 AS id) SELECT * FROM users', { rules });
    refused('WITH users AS (SELECT * FROM users) SELECT * FROM users', /REPORTING\.MARTS\.USERS/, { rules });
  });

  it("scopes Snowflake's implicit recursive CTE past its UNION ALL only when that is the body's one set operator", () => {
    const rules: Rule[] = [{ roles: ['member'], deny: ['REPORTING.MARTS.USERS'] }];
    allowed('WITH users(a) AS (SELECT 1 UNION ALL SELECT a + 1 FROM users WHERE a < 3) SELECT * FROM users', { rules });
    refused('WITH users(a) AS (SELECT 1 UNION ALL SELECT ssn FROM users UNION ALL SELECT a FROM users WHERE false) SELECT * FROM users', /REPORTING\.MARTS\.USERS/, { rules });
    refused('WITH users(a) AS (SELECT 1 UNION ALL SELECT a FROM users WHERE false UNION ALL SELECT 2 UNION SELECT ssn FROM users) SELECT * FROM users', /REPORTING\.MARTS\.USERS/, { rules });
    refused('WITH users(a) AS (SELECT 1 UNION ALL SELECT a FROM users WHERE false EXCEPT SELECT ssn FROM users) SELECT * FROM users', /REPORTING\.MARTS\.USERS/, { rules });
  });

  it("resolves bare and two-part names in the connection's default database and schema", () => {
    const rules: Rule[] = [{ roles: ['member'], deny: ['REPORTING.SECRET.*'] }];
    refused('SELECT * FROM secret.salaries', /REPORTING\.SECRET\.SALARIES/, { rules });
    allowed('SELECT * FROM secret.salaries', { rules, connection: { ...SNOWFLAKE, database: 'ANALYTICS' } });
    refused('SELECT * FROM salaries', /REPORTING\.SECRET\.SALARIES/, { rules, connection: { ...SNOWFLAKE, schema: 'SECRET' } });
  });

  it("checks a bare Snowflake name in PUBLIC too, where the default search path finds it", () => {
    const analytics: Names = { ...SNOWFLAKE, database: 'ANALYTICS', schema: 'MARTS' };
    refused('SELECT * FROM users', /^the member role may not read ANALYTICS\.PUBLIC\.USERS on connection "warehouse" \(tableAccess denies ANALYTICS\.PUBLIC\.\*\), where Snowflake's search path finds users when ANALYTICS\.MARTS\.USERS doesn't exist: name it in full$/, {
      rules: [{ roles: ['member'], deny: ['ANALYTICS.PUBLIC.*'] }],
      connection: analytics,
    });
    refused('SELECT * FROM orders', /ANALYTICS\.PUBLIC\.ORDERS.*may read only tables matching ANALYTICS\.MARTS\.\*/, { rules: [{ roles: ['member'], allow: ['ANALYTICS.MARTS.*'], deny: [] }], connection: analytics });
    allowed('SELECT * FROM marts.orders', { rules: [{ roles: ['member'], allow: ['ANALYTICS.MARTS.*'], deny: [] }], connection: analytics });
    refused('SELECT * FROM orders', /^the member role may not read ANALYTICS\.PUBLIC\.ORDERS on connection "warehouse" \(tableAccess denies ANALYTICS\.PUBLIC\.\*\)$/, {
      rules: [{ roles: ['member'], deny: ['ANALYTICS.PUBLIC.*'] }],
      connection: { ...analytics, schema: 'PUBLIC' },
    });
    allowed('SELECT * FROM users', { rules: [{ roles: ['member'], deny: ['ANALYTICS.PUBLIC.*'] }], connection: { ...analytics, dialect: 'postgres', database: 'analytics', schema: 'marts' } });
  });

  it('fails closed when the connection leaves a name that a rule could deny unresolved: name it in full', () => {
    const unknown: Names = { id: 'app', dialect: 'postgres', database: 'app', schema: '' };
    refused('SELECT * FROM users', /may not read tables matching \*\.raw\.\*, and connection "app" sets no default database or schema to tell which table users is: name it in full/, {
      rules: [{ roles: ['member'], deny: ['*.raw.*'] }],
      connection: unknown,
    });
    allowed('SELECT * FROM public.users', { rules: [{ roles: ['member'], deny: ['*.raw.*'] }], connection: unknown });
  });

  it('reads an allow list as the only tables the role may read, matched as the engine resolves names', () => {
    const rules: Rule[] = [{ roles: ['member'], allow: ['reporting.*.*'], deny: [] }];
    allowed('SELECT * FROM orders JOIN "REPORTING".finance.arr USING (id)', { rules });
    refused('SELECT * FROM analytics.marts.orders', /^the member role may not read ANALYTICS\.MARTS\.ORDERS on connection "warehouse": it may read only tables matching reporting\.\*\.\*$/, { rules });
    // Quoted in lower case it is another database to Snowflake.
    refused('SELECT * FROM "reporting".marts.orders', /reporting\.MARTS\.ORDERS/, { rules });
    const postgres: Names = { id: 'app', dialect: 'postgres', database: 'app', schema: '' };
    const pgRules: Rule[] = [{ roles: ['member'], allow: ['APP.Public.*'], deny: [] }];
    allowed('SELECT * FROM PUBLIC.Orders', { rules: pgRules, connection: postgres });
    refused('SELECT * FROM "Public".orders', /app\.Public\.orders/, { rules: pgRules, connection: postgres });
    refused('SELECT * FROM orders', /name it in full/, { rules: pgRules, connection: postgres });
  });

  it('takes a "quoted" pattern part exactly', () => {
    const postgres: Names = { id: 'app', dialect: 'postgres', database: 'app', schema: 'public' };
    allowed('SELECT * FROM "Sales".orders', { rules: [{ roles: ['member'], allow: ['"Sales".*'], deny: [] }], connection: postgres });
    refused('SELECT * FROM sales.orders', /sales\.orders/, { rules: [{ roles: ['member'], allow: ['"Sales".*'], deny: [] }], connection: postgres });
  });

  it('every applicable rule must pass', () => {
    const rules: Rule[] = [
      { roles: ['member'], allow: ['REPORTING.*.*'], deny: [] },
      { roles: ['member', 'admin'], deny: ['*.HR.*'] },
    ];
    refused('SELECT * FROM reporting.hr.salaries', /tableAccess denies \*\.HR\.\*/, { rules });
    refused('SELECT * FROM reporting.hr.salaries', /admin role/, { rules, role: 'admin' });
    allowed('SELECT * FROM analytics.x.y', { rules, role: 'admin' });
  });

  it("restricts only the roles a rule names: admins and owners keep reading what members can't", () => {
    refused('SELECT * FROM raw.pii.users', /member role/, { role: 'member' });
    allowed('SELECT * FROM raw.pii.users', { role: 'admin' });
    allowed('SELECT * FROM raw.pii.users', { role: 'owner' });
  });

  it('applies every rule to a query run for no one with a role in the org', () => {
    const rules: Rule[] = [{ roles: ['admin'], deny: ['*.HR.*'] }];
    refused('SELECT * FROM hr.salaries', /a query run for no one with a role in this org \(every rule applies\)/, { rules, role: null });
  });

  it('applies a rule only on the connections it names', () => {
    const rules: Rule[] = [{ ...MEMBERS_OFF_RAW, connections: ['finance'] }];
    allowed('SELECT * FROM raw.pii.users', { rules });
    refused('SELECT * FROM raw.pii.users', /connection "finance"/, { rules, connection: { ...SNOWFLAKE, id: 'finance' } });
  });

  it("changes nothing without rules that apply, and doesn't read the SQL then", () => {
    allowed("SELECT * FROM TABLE(RESULT_SCAN(LAST_QUERY_ID())), 'unterminated", { rules: [] });
    allowed('SELECT * FROM TABLE(RESULT_SCAN(LAST_QUERY_ID()))', { role: 'admin' });
  });

  it("fails closed for a restricted role when the tables can't all be told, and says why", () => {
    refused('SELECT * FROM TABLE(RESULT_SCAN(LAST_QUERY_ID()))', /^the member role may read only some tables on connection "warehouse", and the tables this query reads can't all be told: it calls RESULT_SCAN\(\)/);
    refused("SELECT * FROM TABLE('RAW.PII.USERS')", /TABLE\(\) and a string or variable/);
    refused('SELECT $1 FROM @raw_stage', /stage/);
    refused('SELECT * FROM a.b.c.d', /more than three name parts/);
  });

  it("reads MySQL's database.table as schema and table, with no level above", () => {
    const mysql: Names = { id: 'crm', dialect: 'mysql', database: null, schema: 'app' };
    const rules: Rule[] = [{ roles: ['member'], deny: ['crm_private.*'] }];
    refused('SELECT * FROM crm_private.notes', /crm_private\.notes/, { rules, connection: mysql });
    allowed('SELECT * FROM notes', { rules, connection: mysql });
    refused('SELECT * FROM notes', /app\.notes/, { rules: [{ roles: ['member'], deny: ['app.*'] }], connection: mysql });
  });

  it("allows nothing on MySQL or ClickHouse by an allow pattern that names a database level they don't have", () => {
    const rules: Rule[] = [{ roles: ['member'], allow: ['REPORTING.*.*'], deny: [] }];
    for (const dialect of ['mysql', 'clickhouse'] as const) {
      refused('SELECT * FROM raw_pii.users', /raw_pii\.users/, { rules, connection: { id: 'c', dialect, database: null, schema: 'app' } });
    }
    allowed('SELECT * FROM app.notes', { rules: [{ roles: ['member'], allow: ['*.app.*'], deny: [] }], connection: { id: 'c', dialect: 'mysql', database: null, schema: 'app' } });
  });
});

describe('tableNameVerdict', () => {
  const policy = (rules: Rule[], connection: Names = SNOWFLAKE) => ({ rules, role: 'member' as const, connection });

  it('checks a table by its exact names, as list_tables lists it, with the rules SQL is checked by', () => {
    const rules: Rule[] = [{ roles: ['member'], deny: ['REPORTING.MARTS.USERS'] }];
    expect(tableNameVerdict({ catalog: 'REPORTING', schema: 'MARTS', name: 'USERS' }, policy(rules))).toEqual({
      ok: false,
      reason: 'the member role may not read REPORTING.MARTS.USERS on connection "warehouse" (tableAccess denies REPORTING.MARTS.USERS)',
    });
    expect(tableNameVerdict({ catalog: 'REPORTING', schema: 'MARTS', name: 'ORDERS' }, policy(rules))).toEqual({ ok: true });
    expect(tableNameVerdict({ schema: 'MARTS', name: 'USERS' }, policy(rules))).toMatchObject({ ok: false });
    expect(tableNameVerdict({ catalog: 'REPORTING', schema: 'MARTS', name: 'USERS' }, { ...policy(rules), role: 'admin' })).toEqual({ ok: true });
  });

  it("refuses a table outside a rule's allow list, and reads MySQL's database as the schema level", () => {
    const allowMarts: Rule[] = [{ roles: ['member'], allow: ['REPORTING.*.*'], deny: [] }];
    expect(tableNameVerdict({ catalog: 'RAW', schema: 'PII', name: 'USERS' }, policy(allowMarts))).toEqual({
      ok: false,
      reason: 'the member role may not read RAW.PII.USERS on connection "warehouse": it may read only tables matching REPORTING.*.*',
    });
    const mysql: Names = { id: 'c', dialect: 'mysql', database: null, schema: 'app' };
    expect(tableNameVerdict({ catalog: 'def', schema: 'raw_pii', name: 'users' }, policy([{ roles: ['member'], deny: ['*.raw_pii.*'] }], mysql))).toMatchObject({ ok: false, reason: expect.stringMatching(/raw_pii\.users/) });
  });
});

describe('connectionNames', () => {
  it("takes a Snowflake connection's database and schema, folded as unquoted names", () => {
    const org = { connections: { warehouse: { type: 'snowflake', label: 'W', default: true, enabled: true, account: 'a', username: 'u', database: 'reporting', schema: 'marts' } } };
    expect(connectionNames(org as never, true, null)).toEqual({ id: 'warehouse', dialect: 'snowflake', database: 'REPORTING', schema: 'MARTS' });
  });

  it('leaves the schema of a Postgres connection unknown (the role\'s search_path), and MySQL with no level above', () => {
    const org = {
      connections: {
        app: { type: 'postgres', label: 'A', default: true, enabled: true, host: 'h', database: 'App', schemas: ['public'] },
        crm: { type: 'mysql', label: 'C', default: false, enabled: true, host: 'h', databases: ['crm', 'other'] },
      },
    };
    expect(connectionNames(org as never, false, 'app')).toEqual({ id: 'app', dialect: 'postgres', database: 'app', schema: '' });
    expect(connectionNames(org as never, false, 'crm')).toEqual({ id: 'crm', dialect: 'mysql', database: null, schema: 'crm' });
    expect(connectionNames(org as never, false, 'gone')).toEqual({ id: 'gone', dialect: 'snowflake', database: '', schema: '' });
  });

  it("reads the SNOWFLAKE_* env connection in the deployment's org only", () => {
    vi.stubEnv('SNOWFLAKE_DATABASE', 'reporting');
    vi.stubEnv('SNOWFLAKE_SCHEMA', '');
    try {
      expect(connectionNames({}, true, null)).toEqual({ id: 'warehouse', dialect: 'snowflake', database: 'REPORTING', schema: 'PUBLIC' });
      expect(connectionNames({}, false, null)).toEqual({ id: 'warehouse', dialect: 'snowflake', database: '', schema: '' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('assertTableAccess', () => {
  const ORG = SINGLE_ORG_ID;
  const WAREHOUSE = { type: 'snowflake', account: 'a', username: 'u', database: 'REPORTING', schema: 'MARTS' };

  beforeEach(() => {
    section.values = { warehouse: WAREHOUSE, tableAccess: { rules: [MEMBERS_OFF_RAW] } };
    section.throws = null;
    roles.byProfile = { 'p-member': 'member', 'p-admin': 'admin' };
    roles.lookups = [];
  });

  it("refuses the query's user's denied table with a TableAccessRefusedError, a QueryRefusedError", async () => {
    const error = await assertTableAccess({ orgId: ORG, userId: 'p-member', connectionId: 'warehouse' }, 'SELECT * FROM raw.pii.users').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TableAccessRefusedError);
    expect(error).toBeInstanceOf(QueryRefusedError);
    expect((error as Error).message).toBe('Table access refused: the member role may not read RAW.PII.USERS on connection "warehouse" (tableAccess denies RAW.*.*)');
  });

  it("lets an admin's query, and a member's allowed one, through", async () => {
    await expect(assertTableAccess({ orgId: ORG, userId: 'p-admin', connectionId: null }, 'SELECT * FROM raw.pii.users')).resolves.toBeUndefined();
    await expect(assertTableAccess({ orgId: ORG, userId: 'p-member', connectionId: null }, 'SELECT * FROM orders')).resolves.toBeUndefined();
  });

  it('holds a query with no user, or one no longer in the org, to every rule', async () => {
    await expect(assertTableAccess({ orgId: ORG, userId: null, connectionId: null }, 'SELECT * FROM raw.pii.users')).rejects.toBeInstanceOf(TableAccessRefusedError);
    await expect(assertTableAccess({ orgId: ORG, userId: 'p-left', connectionId: null }, 'SELECT * FROM raw.pii.users')).rejects.toBeInstanceOf(TableAccessRefusedError);
  });

  it("reads no role without rules: deploying this changes nothing until an admin sets some", async () => {
    section.values = { warehouse: WAREHOUSE };
    await expect(assertTableAccess({ orgId: ORG, userId: 'p-member', connectionId: null }, 'SELECT * FROM raw.pii.users')).resolves.toBeUndefined();
    section.values = { warehouse: WAREHOUSE, tableAccess: { rules: [] } };
    await expect(assertTableAccess({ orgId: ORG, userId: 'p-member', connectionId: null }, 'SELECT * FROM raw.pii.users')).resolves.toBeUndefined();
    expect(roles.lookups).toEqual([]);
  });

  it("refuses every query while the stored tableAccess section doesn't validate", async () => {
    section.throws = new OrgConfigError([{ file: 'org.yaml', path: 'tableAccess.rules[0].roles', message: 'Invalid' }]);
    await expect(assertTableAccess({ orgId: ORG, userId: 'p-admin', connectionId: null }, 'SELECT 1')).rejects.toThrow(/tableAccess section doesn't validate/);
  });
});

describe('org.yaml tableAccess', () => {
  // No connection section: the one connection is the SNOWFLAKE_* env's, "warehouse".
  const orgYaml = (tableAccess: string) => `tableAccess:\n${tableAccess}`;
  const issues = (yaml: string) => {
    try {
      parseOrgConfigFiles({ orgYaml: yaml });
      return [];
    } catch (error) {
      if (error instanceof OrgConfigError) return error.issues.map((i) => `${i.path}: ${i.message}`);
      throw error;
    }
  };

  it('takes rules by role, with patterns of one to three parts', () => {
    const config = parseOrgConfigFiles({ orgYaml: orgYaml('  rules:\n    - roles: [member]\n      deny: ["RAW.*.*", "*.PII.*", "\\"Mixed\\".t"]\n    - roles: [member, admin]\n      connections: [warehouse]\n      allow: ["REPORTING.*.*"]\n') });
    expect(config.org.tableAccess?.rules).toEqual([
      { roles: ['member'], deny: ['RAW.*.*', '*.PII.*', '"Mixed".t'] },
      { roles: ['member', 'admin'], connections: ['warehouse'], allow: ['REPORTING.*.*'], deny: [] },
    ]);
    expect(parseOrgConfigFiles({ orgYaml: 'org: {}\n' }).org.tableAccess).toBeUndefined();
  });

  it('refuses a rule that restricts nothing, a pattern that is no table name, an unknown role or connection', () => {
    expect(issues(orgYaml('  rules:\n    - roles: [member]\n'))).toEqual([expect.stringMatching(/Set allow, deny or both/)]);
    expect(issues(orgYaml('  rules:\n    - roles: [member]\n      deny: ["a.b.c.d", "a..b", "\\"open"]\n'))).toHaveLength(3);
    expect(issues(orgYaml('  rules:\n    - roles: [viewer]\n      deny: ["RAW.*.*"]\n'))).toEqual([expect.stringMatching(/^tableAccess\.rules\[0\]\.roles\[0\]: Invalid option/)]);
    expect(issues(orgYaml('  rules:\n    - roles: [member]\n      connections: [finanse]\n      deny: ["RAW.*.*"]\n'))).toEqual(['tableAccess.rules[0].connections[0]: "finanse" is not a connection in org.yaml']);
  });
});
