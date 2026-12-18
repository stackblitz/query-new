import { describe, it, expect, vi, afterEach } from 'vitest';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { DIALECTS } from './dialects';
import { assertReadOnlySql, checkReadOnlySql, SqlRefusedError } from './read-only';
import type { SqlDialect } from './types';

const ALL = Object.keys(DIALECTS) as SqlDialect[];

function verdict(sql: string, dialect: SqlDialect) {
  return checkReadOnlySql(sql, DIALECTS[dialect], { quiet: true });
}

const accepts = (sql: string, dialect: SqlDialect) => verdict(sql, dialect).ok;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the Snowflake guard bypasses found in the engine spikes', () => {
  // Each of these passed the previous Snowflake guard, yet runs a DELETE (or
  // creates a table) on the engines listed. On other engines they are one
  // harmless statement, so only the dangerous dialects are asserted.
  const cases: { sql: string; dangerousOn: SqlDialect[] }[] = [
    // A backslash doesn't escape in a standard Postgres string.
    { sql: "SELECT 'a\\' AS x; DELETE FROM marts.fct_orders; --'", dangerousOn: ['postgres', 'redshift', 'duckdb', 'mysql', 'mariadb', 'databricks'] },
    // Dollar quoting hides the quote.
    { sql: "SELECT $a$'$a$; DELETE FROM marts.fct_orders; SELECT $a$'$a$", dangerousOn: ['postgres', 'redshift', 'duckdb', 'clickhouse'] },
    // # starts a comment (on ClickHouse only before a space or !: #' is a syntax error there).
    { sql: "SELECT 1 #'\n; DELETE FROM marts.fct_orders WHERE TRUE #'", dangerousOn: ['bigquery', 'mysql', 'mariadb'] },
    { sql: "SELECT 1 # '\n; DELETE FROM marts.fct_orders WHERE TRUE # '", dangerousOn: ['bigquery', 'mysql', 'mariadb', 'clickhouse'] },
    // So does // on ClickHouse.
    { sql: "SELECT 1 //'\n; DELETE FROM marts.fct_orders WHERE TRUE //'", dangerousOn: ['clickhouse'] },
    // Backticks quote identifiers.
    { sql: "SELECT `'` FROM t; DELETE FROM marts.fct_orders; SELECT `'` FROM t", dangerousOn: ['bigquery', 'databricks', 'clickhouse', 'mysql', 'mariadb'] },
    // SELECT INTO creates a table.
    { sql: 'SELECT * INTO marts.copy_of_orders FROM marts.fct_orders', dangerousOn: ALL },
    // A non-ASCII letter is an identifier character, so é$x$ is one name, not a dollar quote (ran a DELETE on PG 16).
    { sql: "SELECT 1 AS é$x$, 2; DELETE FROM marts.fct_orders; SELECT 3 AS é$x$", dangerousOn: ALL },
    { sql: "SELECT éE'\\'; DELETE FROM marts.fct_orders; --'", dangerousOn: ['postgres'] },
  ];
  for (const { sql, dangerousOn } of cases) {
    for (const dialect of dangerousOn) {
      it(`${dialect} refuses ${JSON.stringify(sql)}`, () => {
        expect(accepts(sql, dialect)).toBe(false);
      });
    }
  }
});

describe('writes and DDL', () => {
  const writes = [
    'INSERT INTO t (a) VALUES (1)',
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE',
    'CREATE TABLE t2 AS SELECT * FROM t',
    'DROP TABLE t',
    'TRUNCATE TABLE t',
    'ALTER TABLE t ADD COLUMN c INT',
    'GRANT SELECT ON t TO PUBLIC',
    'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
    'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
    "SELECT * FROM t INTO OUTFILE '/tmp/x.csv'",
    "COPY (SELECT 1) TO '/tmp/x.csv'",
    'CALL do_something()',
    'BEGIN',
    'SET search_path = evil',
    'SELECT 1; SELECT 2',
    '',
  ];
  for (const dialect of ALL) {
    it(`${dialect} refuses every write`, () => {
      const accepted = writes.filter((sql) => accepts(sql, dialect));
      expect(accepted).toEqual([]);
    });
  }
});

describe('valid read-only queries per dialect', () => {
  const valid: Record<SqlDialect, string[]> = {
    sqlite: ['SELECT sum(amount) FROM main.sheet', 'WITH s AS (SELECT * FROM sheet) SELECT * FROM s WHERE year = ?'],
    postgres: [
      "SELECT date_trunc('month', ordered_at) AS m, sum(amount)::numeric(12,2) FROM marts.fct_orders WHERE ordered_at >= now() - interval '30 days' GROUP BY 1 ORDER BY 1",
      'SELECT DISTINCT ON (customer_id) customer_id, ordered_at FROM marts.fct_orders ORDER BY customer_id, ordered_at DESC',
      "SELECT * FROM marts.fct_orders WHERE tags @> ARRAY['vip'] AND meta->>'channel' = 'web' AND meta ? 'utm'",
      'SELECT count(*) FILTER (WHERE amount > 100) FROM marts.fct_orders;',
      "SELECT E'\\\\d+' AS pattern, $$it's$$ AS dollars, 'C:\\temp' AS path",
      "SELECT \"Order Id\" FROM marts.\"Mixed Case\" -- trailing comment",
      "SELECT 1 AS café, 'x' AS été, $q$d$q$ AS d, \"a\\b\" FROM t",
      '/* leading /* nested */ comment */ SELECT 1',
      '(SELECT 1) UNION ALL (SELECT 2)',
      'SHOW search_path',
    ],
    redshift: [
      'SELECT DATEADD(day, -30, GETDATE()) AS d',
      "SELECT LISTAGG(name, ',') WITHIN GROUP (ORDER BY name) FROM marts.dim_customers",
      'SELECT APPROXIMATE COUNT(DISTINCT customer_id) FROM marts.fct_orders',
      'SELECT TOP 10 * FROM marts.fct_orders',
      "SELECT CONVERT_TIMEZONE('UTC', 'America/New_York', ordered_at) FROM marts.fct_orders",
    ],
    bigquery: [
      'SELECT DATE_TRUNC(order_date, MONTH) AS m, SUM(amount) FROM `proj.marts.fct_orders` WHERE order_date >= DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY) GROUP BY m',
      'SELECT * EXCEPT(meta) FROM marts.fct_orders QUALIFY ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY ordered_at DESC) = 1',
      'SELECT tag, COUNT(*) FROM marts.fct_orders, UNNEST(tags) AS tag GROUP BY tag',
      'SELECT * FROM `proj.marts.odd;name`',
      "SELECT 'it\\'s' AS a, \"double\" AS b, r'\\d+' AS c, '''triple ' quote''' AS d # comment",
      "SELECT * FROM `proj.marts.events_*` WHERE _TABLE_SUFFIX BETWEEN '20240101' AND '20240131'",
    ],
    databricks: [
      "SELECT date_trunc('MONTH', ordered_at) AS m, sum(amount) FROM main.marts.fct_orders GROUP BY ALL",
      'SELECT * FROM main.marts.fct_orders QUALIFY row_number() OVER (PARTITION BY customer_id ORDER BY ordered_at DESC) = 1',
      'SELECT meta:channel::string AS channel, `order id` FROM main.marts.fct_orders',
      'SELECT explode(tags) AS tag FROM main.marts.fct_orders',
      'SELECT t.text, main.delta.`orders`.id FROM main.delta.`orders` AS t',
      'DESCRIBE TABLE main.marts.fct_orders',
    ],
    clickhouse: [
      'SELECT toStartOfMonth(ordered_at) AS m, sum(amount) FROM marts.fct_orders GROUP BY m ORDER BY m',
      'SELECT uniqExact(customer_id), quantile(0.5)(amount) FROM marts.fct_orders',
      'SELECT database, name, comment FROM system.tables WHERE database = currentDatabase()',
      "SELECT 'it\\'s' AS a, `weird col` FROM marts.fct_orders FINAL # comment",
      'SELECT arrayJoin(tags) AS tag, count() FROM marts.fct_orders GROUP BY tag',
    ],
    duckdb: [
      "SELECT date_trunc('month', ordered_at) AS m, sum(amount) FROM fct_orders GROUP BY ALL",
      'FROM fct_orders SELECT customer_id LIMIT 5',
      'SELECT * EXCLUDE (meta) FROM fct_orders QUALIFY row_number() OVER (PARTITION BY customer_id ORDER BY ordered_at DESC) = 1',
      'SUMMARIZE fct_orders',
    ],
    mysql: [
      "SELECT DATE_FORMAT(ordered_at, '%Y-%m') AS m, SUM(amount) FROM fct_orders WHERE ordered_at >= NOW() - INTERVAL 30 DAY GROUP BY m",
      'SELECT `order_id`, IFNULL(amount, 0) FROM `marts`.`fct_orders` LIMIT 10',
      'SELECT REPLACE(name, \'a\', \'b\'), INSERT(name, 1, 1, \'z\') FROM t -- comment',
      'SELECT 1--1',
      'SELECT /* a plain comment */ * FROM t',
    ],
    mariadb: ['SELECT `order_id` FROM `fct_orders` # comment', 'SHOW TABLES'],
    snowflake: [
      'SELECT user_id, plan FROM subs QUALIFY ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC) = 1',
      'SELECT * FROM SEMANTIC_VIEW(marts.cube_accounts_daily DIMENSIONS customers.country_code METRICS metrics.metric_arr)',
      'SELECT payload:user.id::string AS user_id, f.value::string AS tag FROM events, LATERAL FLATTEN(input => tags) f',
      "SELECT 'it\\'s', $$a; DROP TABLE x$$ AS d, A$$B FROM t // comment",
      'SELECT GET(arr, 0), INSERT(name, 1, 1, ?), TRUNCATE(x, 2), FILTER(arr, a -> a > 1) FROM t',
      'SHOW TERSE OBJECTS IN SCHEMA marts',
      'DESCRIBE SEMANTIC VIEW marts.cube_accounts_daily',
    ],
  };
  for (const dialect of ALL) {
    it(`${dialect} accepts its own read-only queries`, () => {
      const refused = valid[dialect].map((sql) => ({ sql, verdict: verdict(sql, dialect) })).filter((r) => !r.verdict.ok);
      expect(refused).toEqual([]);
    });
  }
});

describe('Postgres SQL-from-string functions', () => {
  const refused: [string, string][] = [
    ['ts_stat', "SELECT * FROM ts_stat('select vector from documents')"],
    ['ts_stat', "SELECT * FROM ts_stat('select vector from documents', 'a')"],
    ['ts_stat', "SELECT * FROM pg_catalog.\"ts_stat\" /* comment */ ($sql$select vector from documents$sql$)"],
    ['ts_rewrite', "SELECT ts_rewrite(q, 'select target, substitute from aliases') FROM queries"],
    ['ts_rewrite', "SELECT pg_catalog.\"ts_rewrite\"(q, $sql$select target, substitute from aliases$sql$) FROM queries"],
    ['TS_STAT', "SELECT TS_STAT('select vector from documents')"],
    ['TS_REWRITE', "SELECT TS_REWRITE(q, 'select target, substitute from aliases') FROM queries"],
    ['crosstab', "SELECT * FROM crosstab('select ''a''::text, ''b''::text, set_config(''x'',''y'',false)') AS t(a text, b text)"],
    ['crosstab', "SELECT * FROM crosstab('select 1', 'select 2') AS t(a int, b int)"],
    ['crosstab2', "SELECT * FROM public.crosstab2('select 1')"],
    ['crosstab_hash', "SELECT * FROM crosstab_hash('select 1', 'select 2') AS t(a int, b int)"],
    ['connectby', "SELECT * FROM connectby('t', 'id', 'parent_id', '1', 0) AS c(id text, parent_id text, level int)"],
  ];
  for (const [fn, sql] of refused) {
    it(`refuses ${JSON.stringify(sql)} by function name`, () => {
      expect(verdict(sql, 'postgres')).toEqual({
        ok: false,
        reason: `it calls ${fn}(), which is not allowed`,
      });
    });
  }

  it.each([
    "SELECT to_tsvector('english', body) FROM documents",
    "SELECT to_tsquery('english', 'security & validation')",
    "SELECT ts_rank(vector, to_tsquery('security')) FROM documents",
    "SELECT * FROM documents WHERE vector @@ to_tsquery('security')",
  ])('accepts ordinary full-text search: %s', (sql) => {
    expect(accepts(sql, 'postgres')).toBe(true);
  });
});

describe('dialect-specific refusals', () => {
  const refused: [SqlDialect, string][] = [
    // Session state, locks and dynamic SQL from inside a SELECT.
    ['postgres', "SELECT set_config('transaction_read_only', 'off', true)"],
    ['postgres', 'SELECT pg_advisory_lock(1)'],
    ['postgres', 'SELECT pg_catalog.pg_try_advisory_lock(1)'],
    ['postgres', 'SELECT "pg_advisory_lock"(1)'],
    ['postgres', "SELECT query_to_xml('select 1', true, true, '')"],
    ['postgres', "SELECT nextval('orders_id_seq')"],
    ['postgres', 'SELECT * FROM t FOR UPDATE'],
    ['postgres', 'SELECT * FROM t FOR KEY SHARE'],
    ['postgres', 'SET TRANSACTION READ WRITE'],
    ['postgres', "SELECT * FROM dblink('host=evil', 'select 1') AS t(a int)"],
    // A U&"..." identifier spells a blocked name with escapes (ran set_config on PG 16).
    ['postgres', "SELECT U&\"set_c\\006Fnfig\"('default_transaction_read_only', 'off', false)"],
    ['postgres', "SELECT u&\"lo_\\0069mport\"('/etc/passwd')"],
    ['postgres', 'SELECT pg_stat_reset()'],
    ['postgres', 'SELECT pg_stat_statements_reset()'],
    ['redshift', "UNLOAD ('select 1') TO 's3://bucket/x'"],
    ['redshift', 'SELECT pg_terminate_backend(123)'],
    ['bigquery', "SELECT * FROM EXTERNAL_QUERY('conn', 'SELECT 1')"],
    ['bigquery', "EXPORT DATA OPTIONS(uri='gs://b/*', format='CSV') AS SELECT 1"],
    ['bigquery', 'DECLARE x INT64 DEFAULT 1; SELECT x'],
    ['bigquery', "SELECT r'\\'' AS raw_with_escaped_quote"],
    ['bigquery', "SELECT * FROM `EXTERNAL_QUER\\x59`('conn', 'SELECT 1')"],
    ['databricks', "SELECT * FROM read_files('s3://bucket/path')"],
    ['databricks', "SELECT secret('scope', 'key')"],
    ['databricks', "SELECT reflect('java.lang.Runtime', 'getRuntime')"],
    ['databricks', "COPY INTO t FROM 's3://bucket/path'"],
    ['databricks', 'OPTIMIZE main.marts.fct_orders'],
    ['databricks', 'SELECT * FROM text.`/etc/passwd`'],
    ['databricks', 'SELECT * FROM t JOIN csv . `s3://bucket/x` AS c ON true'],
    ['clickhouse', "SELECT * FROM url('http://169.254.169.254/latest/meta-data/', 'CSV')"],
    ['clickhouse', "SELECT * FROM remote('10.0.0.1:9000', system.one)"],
    ['clickhouse', "SELECT * FROM `file`('/etc/passwd', 'CSV')"],
    ['clickhouse', "SELECT * FROM `fil\\x65`('/etc/passwd', 'LineAsString')"],
    ['clickhouse', "SELECT * FROM \"ur\\x6c\"('http://169.254.169.254/', 'LineAsString')"],
    ['clickhouse', 'SYSTEM STOP MERGES'],
    ['clickhouse', 'KILL QUERY WHERE 1'],
    ['duckdb', "SELECT * FROM read_text('/proc/self/environ')"],
    ['duckdb', "SELECT getenv('HOME')"],
    ['duckdb', "SELECT * FROM query('SELECT 1')"],
    ['duckdb', "ATTACH 'evil.duckdb'"],
    ['duckdb', "INSTALL httpfs"],
    ['duckdb', "SELECT * FROM '/etc/passwd'"],
    ['duckdb', "SELECT * FROM t JOIN ('https://169.254.169.254/x.csv') USING (id)"],
    ['mysql', "SELECT LOAD_FILE('/etc/passwd')"],
    ['mysql', "SELECT GET_LOCK('x', 10)"],
    ['mysql', 'REPLACE INTO t VALUES (1)'],
    ['mysql', 'SELECT * FROM t LOCK IN SHARE MODE'],
    ['mysql', 'SELECT 1 /*! ; DELETE FROM t */'],
    ['mysql', 'SELECT /*+ MAX_EXECUTION_TIME(100000000) */ * FROM t'],
    ['mysql', "SELECT /*+ SET_VAR(sql_mode = 'NO_BACKSLASH_ESCAPES') */ * FROM t"],
    ['mariadb', 'SELECT 1 /*M! ; DELETE FROM t */'],
  ];
  for (const [dialect, sql] of refused) {
    it(`${dialect} refuses ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, dialect)).toBe(false);
    });
  }
});

describe('review findings on 94ec813e (#589, #590-#596)', () => {
  const refused: [SqlDialect, string][] = [
    // A blocked keyword directly before ( is refused unless the dialect has a function of that name.
    ['duckdb', "EXPLAIN ANALYZE COPY(SELECT 1) TO 's3://b/out.csv'"],
    ['duckdb', 'EXPLAIN ANALYZE SELECT 1'],
    ['postgres', "EXPLAIN ANALYZE COPY(SELECT 1) TO '/tmp/x'"],
    ['clickhouse', 'SELECT 1 FROM t WHERE 0 OR DELETE(1)'],
    // Dollar-quote tags take non-ASCII (took the advisory lock on PG 16, held after ROLLBACK).
    ['postgres', "SELECT $é$ $a$ $é$, pg_advisory_lock(1) --$a$"],
    ['postgres', "SELECT $日本$ $a$ $日本$, pg_advisory_lock(1) --$a$"],
    // MySQL starts a -- comment only before an ASCII space or control byte.
    ['mysql', 'SELECT * FROM t --\u00a0FOR UPDATE\n'],
    ['mysql', 'SELECT * FROM t --\u3000FOR UPDATE\n'],
    ['mariadb', 'SELECT * FROM t --\ufeffFOR UPDATE\n'],
    ['mysql', 'SELECT 1 --\u007f x'],
    // ANSI_QUOTES: "..." can be a quoted function name.
    ['mysql', `SELECT "get_lock"('x', 10)`],
    ['mariadb', `SELECT "load_file"('/etc/passwd')`],
    // DuckDB: a string, or a quoted path, in any table position.
    ['duckdb', "SELECT * FROM t, 'https://example.com/x.csv'"],
    ['duckdb', "SELECT * FROM t AS a, b, ('s3://bucket/x.parquet')"],
    ['duckdb', "SUMMARIZE 's3://bucket/x.parquet'"],
    ['duckdb', "DESCRIBE 's3://bucket/x.parquet'"],
    ['duckdb', "PIVOT 'x.csv' ON a USING sum(b)"],
    ['duckdb', "SELECT * FROM t JOIN LATERAL (SELECT * FROM 'x.csv') ON true"],
    ['duckdb', 'SELECT * FROM "x.csv"'],
    ['duckdb', 'SELECT * FROM t JOIN main."s3://b/x.parquet" USING (id)'],
    ['duckdb', 'SELECT * FROM t, "https://example.com/x.json"'],
    ['duckdb', "SELECT * FROM json_execute_serialized_sql(json_serialize_sql('SELECT * FROM read_csv(''s3://b/x.csv'')'))"],
    ['duckdb', "SELECT nextval('s')"],
    ['duckdb', 'SELECT md_interrupt_server_connection(1)'],
    ['duckdb', 'SELECT * FROM duckdb_secrets()'],
    ['duckdb', "SELECT which_secret('s3://b/x', 's3')"],
    ['duckdb', "SELECT current_setting('s3_secret_access_key')"],
    ['duckdb', 'SELECT * FROM load_aws_credentials()'],
    // Databricks.
    ['databricks', 'SELECT * FROM `parquet`.`s3://bucket/x`'],
    ['databricks', 'SELECT * FROM t JOIN `text` . `file:/etc/passwd`'],
    ['databricks', "SELECT try_reflect('java.lang.Runtime', 'getRuntime')"],
    ['databricks', "SELECT IDENTIFIER('secret')('scope', 'key')"],
    ['databricks', 'SELECT * FROM list_secrets()'],
    ['databricks', "SELECT * FROM read_state_metadata('/x')"],
    ['databricks', "SELECT 1 -- \\\n'\n, reflect('java.lang.Runtime', 'getRuntime') --'"],
    // MariaDB sequences and replication waits.
    ['mariadb', 'SELECT SETVAL(s, 1000000)'],
    ['mariadb', 'SELECT NEXTVAL(s)'],
    ['mariadb', 'SELECT NEXT VALUE FOR s'],
    ['mysql', "SELECT WAIT_FOR_EXECUTED_GTID_SET('3E11FA47-71CA-11E1-9E33-C80AA9429562:1-5')"],
    ['mariadb', "SELECT MASTER_GTID_WAIT('0-1-100')"],
    // Redshift WLM priorities.
    ['redshift', "SELECT change_session_priority(pg_backend_pid(), 'critical')"],
    ['redshift', "SELECT change_query_priority(123, 'highest')"],
    ['redshift', "SELECT change_user_priority('etl', 'highest')"],
    // ClickHouse s3 aliases and other network table functions.
    ['clickhouse', "SELECT * FROM oss('https://b.oss-cn-hangzhou.aliyuncs.com/x.csv', 'CSV')"],
    ['clickhouse', "SELECT * FROM cosn('https://b.cos.ap-beijing.myqcloud.com/x.csv', 'CSV')"],
    ['clickhouse', "SELECT * FROM s3Queue('https://b.s3.amazonaws.com/*', 'CSV')"],
    ['clickhouse', "SELECT * FROM arrowFlight('10.0.0.1:8815', 'dataset')"],
    ['clickhouse', "SELECT * FROM ytsaurus('http://proxy', '//t', 'tok', 'a Int32')"],
    ['clickhouse', "SELECT * FROM paimonS3('https://b/x')"],
    ['clickhouse', "SELECT * FROM prometheusQuery('http://10.0.0.1:9090', 'up')"],
    // A keyword right after a number literal starts a new token.
    ['postgres', 'SELECT 1.INTO newtab'],
    ['redshift', 'SELECT 1.INTO newtab'],
    // APPROXIMATE is beyond the grammar, so layers 1-3 alone decide.
    ['redshift', 'SELECT APPROXIMATE COUNT(DISTINCT a), 1INTO newtab FROM t'],
    ['redshift', 'SELECT APPROXIMATE COUNT(DISTINCT a), 1e5INTO newtab FROM t'],
    // BigQuery: pipe EXPORT DATA, paid model calls.
    ['bigquery', "SELECT 1 |> EXPORT DATA OPTIONS(uri='gs://b/*', format='CSV')"],
    ['bigquery', "SELECT * FROM ML.GENERATE_TEXT(MODEL `d.m`, (SELECT 'hi' AS prompt))"],
    ['bigquery', 'SELECT ml . generate_embedding(MODEL `d.m`, TABLE t)'],
    ['bigquery', "SELECT AI.GENERATE('hi', connection_id => 'us.c')"],
    ['bigquery', 'SELECT * FROM ML.PREDICT(MODEL `d.remote_model`, TABLE t)'],
  ];
  for (const [dialect, sql] of refused) {
    it(`${dialect} refuses ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, dialect)).toBe(false);
    });
  }

  const accepted: [SqlDialect, string][] = [
    ['mysql', "SELECT INSERT(name, 1, 1, 'z'), REPLACE(a, 'b', 'c'), TRUNCATE(1.25, 1) FROM t"],
    ['clickhouse', "SELECT count() FROM merge(currentDatabase(), '^events_') WHERE truncate(x) > 1"],
    ['mysql', 'SELECT 1 -- note\n, 2 --\tx\n'],
    ['mysql', 'SELECT "plain text" AS s FROM t'],
    ['postgres', 'SELECT 1.5 AS a, 2.5e3 AS b, 3. AS c, t.x1 FROM t'],
    ['redshift', 'SELECT 10 AS into_x, x.update1 FROM x'],
    ['duckdb', "SELECT 'a', 'b' FROM t WHERE x IN ('p', 'q') AND y = coalesce(z, 'w') ORDER BY a DESC, b"],
    ['duckdb', 'SELECT * FROM "Mixed Case" JOIN main."Other Table" USING (id)'],
    ['duckdb', "FROM t SELECT 'x', 'y'"],
    ['duckdb', "SELECT * FROM (VALUES (1, 'a'), (2, 'b')) v(id, s), t WHERE t.s = 'a.csv'"],
    ['duckdb', "SELECT * FROM t, range(3) r(i) WHERE s <> 'x' ORDER BY i, 'y'"],
    ['databricks', 'SELECT `try`, t.`text` FROM main.marts.t -- trailing \\ not at a line end'],
    ['databricks', 'SELECT 1 -- ends in a backslash \\'],
    ['bigquery', 'SELECT ml_score, ai FROM `proj.ml.scores`'],
  ];
  for (const [dialect, sql] of accepted) {
    it(`${dialect} still accepts ${JSON.stringify(sql)}`, () => {
      expect(verdict(sql, dialect)).toMatchObject({ ok: true });
    });
  }
});

describe('review findings on 723e2d3e (#589): prefixed strings in a table position', () => {
  // DuckDB 1.4.5 reads the file for FROM E'...' and SUMMARIZE E'...', as for a bare '...'.
  const refused = [
    "SELECT * FROM E's3://b/x.csv'",
    "SELECT * FROM e's3://b/x.csv'",
    "SELECT * FROM t, E'https://example.com/x.csv'",
    "SELECT * FROM t JOIN e's3://b/x.parquet' USING (id)",
    "SELECT * FROM t AS a, b, (E's3://bucket/x.parquet')",
    "SELECT * FROM t JOIN LATERAL (SELECT * FROM E'x.csv') ON true",
    "SUMMARIZE E's3://bucket/x.parquet'",
    "DESCRIBE e's3://bucket/x.parquet'",
    "PIVOT E'x.csv' ON a USING sum(b)",
    "SELECT * FROM U&'s3://b/x.csv'",
    "SELECT * FROM u&'s3://b/x.csv'",
    "SELECT * FROM N's3://b/x.csv'",
    "SELECT * FROM X'00'",
    "SELECT * FROM B'01'",
  ];
  for (const sql of refused) {
    it(`duckdb refuses ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, 'duckdb')).toBe(false);
    });
  }

  // The check reads string prefixes the same way for every dialect's lexer, so it holds wherever it is enabled.
  const elsewhere: [SqlDialect, string][] = [
    ['postgres', "SELECT * FROM E's3://b/x.csv'"],
    ['bigquery', "SELECT * FROM r's3://b/x.csv'"],
    ['bigquery', "SELECT * FROM rb's3://b/x.csv'"],
    ['bigquery', "SELECT * FROM b'x'"],
    ['bigquery', "SELECT * FROM '''s3://b/x.csv'''"],
    ['bigquery', "SELECT * FROM r'''s3://b/x.csv'''"],
    ['databricks', "SELECT * FROM R's3://b/x.csv'"],
    ['mysql', "SELECT * FROM _utf8mb4's3://b/x.csv'"],
    ['mysql', "SELECT * FROM N's3://b/x.csv'"],
    ['mysql', "SELECT * FROM X'00'"],
  ];
  for (const [dialect, sql] of elsewhere) {
    it(`${dialect} with the table-position check refuses ${JSON.stringify(sql)}`, () => {
      const withCheck = { ...DIALECTS[dialect], literalTableSources: true };
      expect(checkReadOnlySql(sql, withCheck, { quiet: true }).ok).toBe(false);
    });
  }

  const accepted = [
    "SELECT E'a\\nb' AS s FROM t WHERE x = e'y' AND z = U&'w'",
    'SELECT * FROM e',
    "SELECT * FROM e, x WHERE e.a = E'p.csv'",
    "SELECT * FROM t AS e, u WHERE u.s = N'a.csv'",
    "SELECT e.a FROM t e JOIN u USING (id) ORDER BY e.a, E'x'",
  ];
  for (const sql of accepted) {
    it(`duckdb still accepts ${JSON.stringify(sql)}`, () => {
      expect(verdict(sql, 'duckdb')).toMatchObject({ ok: true });
    });
  }
});

describe('review findings on ee797191 (#589): FROM-list positions and ClickHouse URL functions', () => {
  // DuckDB 1.4.5 reads x.csv for every one of these that parses (the rest still must not slip through).
  const refused: [SqlDialect, string][] = [
    // The list goes on after a join's USING (...) or a TABLESAMPLE clause.
    ['duckdb', "SELECT * FROM a JOIN b USING (id), 'https://example.com/x.csv'"],
    ['duckdb', "SELECT * FROM a TABLESAMPLE SYSTEM (100), 'x.csv'"],
    ['duckdb', "SELECT * FROM a TABLESAMPLE 100%, 'x.csv'"],
    ['duckdb', "SELECT * FROM t TABLESAMPLE reservoir(1 ROWS) REPEATABLE (1), 'x.csv'"],
    ['duckdb', "SELECT * FROM (SELECT 1) s TABLESAMPLE 100%, 'x.csv'"],
    ['duckdb', "SELECT * FROM a JOIN b USING (id) JOIN 'x.csv' c ON true"],
    ['duckdb', "SELECT * FROM a JOIN b ON a.id = b.id, 'x.csv'"],
    // A parenthesised FROM list, at any depth.
    ['duckdb', "SELECT * FROM (t, 'https://example.com/x.csv')"],
    ['duckdb', "SELECT * FROM ((t), ('x.csv'))"],
    ['duckdb', "SELECT * FROM (t JOIN b USING (id), 'x.csv')"],
    ['duckdb', "SELECT * FROM t, LATERAL (SELECT 1) l(x), 'x.csv'"],
    // A prefix alias keeps the table position.
    ['duckdb', "SELECT * FROM src: 'https://example.com/x.csv'"],
    ['duckdb', "SELECT * FROM src : 'x.csv'"],
    ['duckdb', `SELECT * FROM "src": 'x.csv'`],
    ['duckdb', "SELECT * FROM t, src: 'x.csv'"],
    ['duckdb', "SELECT * FROM t JOIN src: 'x.csv' ON true"],
    ['duckdb', "SELECT * FROM t, src: ('x.csv')"],
    ['duckdb', "SELECT * FROM src: E's3://b/x.csv'"],
    // A bracket closes before the list goes on.
    ['duckdb', "SELECT * FROM t JOIN u ON u.s IN ['x','y'], 'x.csv'"],
    ['duckdb', "SELECT * FROM t JOIN u ON u.id = {'a': 1, 'b': 2}.a, 'x.csv'"],
    // DuckDB takes these words as names, so they don't end the list.
    ['duckdb', "SELECT * FROM t JOIN u ON u.where = 1, 'x.csv'"],
    ['duckdb', "SELECT * FROM t JOIN u ON u.order = 1, 'x.csv'"],
    ['duckdb', "SELECT * FROM t values, 'x.csv'"],
    ['duckdb', "SELECT * FROM t sample, 'x.csv'"],
    ['duckdb', "SELECT * FROM t JOIN u ON t.id = sample, 'x.csv'"],
    // ClickHouse table functions that read files or reach other servers, or run SQL from a string.
    ['clickhouse', "SELECT * FROM url('http://169.254.169.254/', 'LineAsString')"],
    ['clickhouse', "SELECT * FROM URL('http://169.254.169.254/', 'LineAsString')"],
    ['clickhouse', "SELECT * FROM urlCluster('default', 'http://10.0.0.1/x.csv', 'CSV')"],
    ['clickhouse', "SELECT * FROM s3Cluster('default', 'https://b.s3.amazonaws.com/x.csv')"],
    ['clickhouse', "SELECT * FROM gcs('https://storage.googleapis.com/b/x.csv', 'CSV')"],
    ['clickhouse', "SELECT * FROM azureBlobStorage('DefaultEndpointsProtocol=https', 'c', 'x.csv')"],
    ['clickhouse', "SELECT * FROM azureBlobStorageCluster('default', 'conn', 'c', 'x.csv')"],
    ['clickhouse', "SELECT * FROM hdfs('hdfs://h:9000/x', 'TSV')"],
    ['clickhouse', "SELECT * FROM hdfsCluster('default', 'hdfs://h:9000/x', 'TSV')"],
    ['clickhouse', "SELECT * FROM remoteSecure('10.0.0.1:9440', system.one)"],
    ['clickhouse', "SELECT * FROM mysql('10.0.0.1:3306', 'db', 't', 'u', 'p')"],
    ['clickhouse', "SELECT * FROM postgresql('10.0.0.1:5432', 'db', 't', 'u', 'p')"],
    ['clickhouse', "SELECT * FROM jdbc('jdbc:mysql://h/db', 't')"],
    ['clickhouse', "SELECT * FROM odbc('DSN=x', 'db', 't')"],
    ['clickhouse', "SELECT * FROM mongodb('10.0.0.1:27017', 'db', 'c', 'u', 'p', 'a String')"],
    ['clickhouse', "SELECT * FROM redis('10.0.0.1:6379', 'k', 'k String')"],
    ['clickhouse', "SELECT * FROM file('/etc/passwd', 'LineAsString')"],
    ['clickhouse', "SELECT * FROM fileCluster('default', '/etc/passwd', 'LineAsString')"],
    ['clickhouse', "SELECT * FROM filesystem('/etc')"],
    ['clickhouse', "SELECT * FROM executable('x.sh', 'TSV', 'a String')"],
    ['clickhouse', "SELECT * FROM bigquery('proj', 'ds', 't')"],
    ['clickhouse', "SELECT * FROM elasticsearch('http://10.0.0.1:9200', 'idx')"],
    ['clickhouse', "SELECT * FROM eval('SELECT * FROM url(''http://10.0.0.1/'')')"],
    ['clickhouse', "SELECT * FROM sqlite('/var/lib/x.db', 't')"],
  ];
  for (const [dialect, sql] of refused) {
    it(`${dialect} refuses ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, dialect)).toBe(false);
    });
  }

  const accepted: [SqlDialect, string][] = [
    ['duckdb', "SELECT * FROM (VALUES ('x')) a(s) JOIN (VALUES (1)) b(i) ON a.s IN ['x','y']"],
    ['duckdb', "SELECT * FROM t JOIN u ON t.a IN ('x','y')"],
    ['duckdb', "SELECT * FROM t JOIN u ON u.id = {'a': 1, 'b': 'x'}.a WHERE u.s IN ['p', 'q.csv']"],
    ['duckdb', "SELECT * FROM a JOIN b USING (id) WHERE a.s = 'x' ORDER BY a.s, 'y'"],
    ['duckdb', "SELECT * FROM t TABLESAMPLE 10% WHERE s <> 'x.csv'"],
    ['duckdb', "SELECT * FROM t USING SAMPLE 10% ORDER BY 'x'"],
    ['duckdb', "SELECT * FROM (SELECT 'a', 'b' FROM t) s, (VALUES (1, 'c'), (2, 'd')) v(i, c)"],
    ['duckdb', "SELECT * FROM t, (FROM u SELECT 'a', 'b') s"],
    ['duckdb', "SELECT t.from, 'a', t.join, 'b' FROM t"],
    ['duckdb', "SELECT x: 1, y: 'a.csv' FROM t"],
    ['duckdb', "SELECT * FROM src: t, u WHERE u.s = 'x'"],
    ['duckdb', "SELECT s::VARCHAR, 'a' FROM t JOIN u ON u.s::VARCHAR = 'x'"],
    ['clickhouse', 'SELECT URLHierarchy(u), URLPathHierarchy(u), URLHash(u), cutURLParameter(u, \'a\') FROM t'],
    ['clickhouse', "SELECT domain(u), path(u), extractURLParameter(u, 'q') FROM t"],
  ];
  for (const [dialect, sql] of accepted) {
    it(`${dialect} still accepts ${JSON.stringify(sql)}`, () => {
      expect(verdict(sql, dialect)).toMatchObject({ ok: true });
    });
  }
});

describe('review findings on a2b93f30 (#589): number literals in and around a FROM list', () => {
  // DuckDB 1.4.5 parses each of these and reads x.csv (1. is DECIMAL(1,0), 1e5FROM is 1e5 FROM).
  const refused = [
    "SELECT 1. FROM 'x.csv'",
    "SELECT 1. FROM t, 'x.csv'",
    "SELECT * FROM t JOIN u ON t.a = 1. JOIN 'x.csv' ON true",
    "SELECT * FROM t JOIN u ON t.a = 1., 'x.csv'",
    "SELECT 1.FROM 'x.csv'",
    "SELECT 1e5FROM 'x.csv'",
    "SELECT 1.e5FROM 'x.csv'",
    "SELECT 1_000FROM 'x.csv'",
    "SELECT * FROM t JOIN u ON t.a = 1_000JOIN 'x.csv' ON true",
    "SELECT * FROM t JOIN u ON t.a = 1e1_0JOIN 'x.csv' ON true",
    "SELECT * FROM t JOIN u ON t.a = 1.5_5JOIN 'x.csv' ON true",
    // Already refused; they must stay so.
    "SELECT 1.0 FROM 'x.csv'",
    "SELECT .5FROM 'x.csv'",
    "SELECT 1.e5 FROM 'x.csv'",
    "SELECT 1.5e+5FROM 'x.csv'",
    "SELECT * FROM t JOIN u ON t.a = .5JOIN 'x.csv' ON true",
    "SELECT * FROM t JOIN u ON t.a = 1.e+5JOIN 'x.csv' ON true",
    "SELECT * FROM t JOIN u ON t.a = 1e5, 'x.csv'",
    "SELECT 1.x, 2 FROM t, 'x.csv'",
    "SELECT 0x1F FROM 'x.csv'",
    // A dot after a closing bracket or a quoted name is a field's, so the word after it is a name.
    "SELECT * FROM t JOIN u ON (u).where = 1, 'x.csv'",
    `SELECT * FROM t JOIN u ON "u".where = 1, 'x.csv'`,
    "SELECT * FROM t JOIN u ON {'where': 1}.where = 1, 'x.csv'",
  ];
  for (const sql of refused) {
    it(`duckdb refuses ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, 'duckdb')).toBe(false);
    });
  }

  const accepted = [
    "SELECT * FROM t JOIN u ON t.a = 1. ORDER BY t.a, 'x'",
    "SELECT * FROM t JOIN u ON t.a = 1.e5 ORDER BY t.a, 'x'",
    "SELECT * FROM t JOIN u ON t.a = 1_000 WHERE t.s = 'x'",
    "SELECT * FROM t JOIN u ON t.a = 1e5 ORDER BY 'x'",
    "SELECT 1.x, .5 AS h, 0x1F, t.from FROM t WHERE t.a = 1. ORDER BY 1., 'y'",
  ];
  for (const sql of accepted) {
    it(`duckdb still accepts ${JSON.stringify(sql)}`, () => {
      expect(verdict(sql, 'duckdb')).toMatchObject({ ok: true });
    });
  }
});

describe('review findings on b88f2cbb (#589): names spelled with non-ASCII characters', () => {
  // DuckDB 1.4.5 reads x.csv for each of these (checked locally): a name is a
  // name by DuckDB's rule (any non-ASCII but the spaces its parser blanks), so
  // ä.where is a field and the FROM list goes on.
  const where = (alias: string, dot = '.') =>
    `SELECT * FROM (SELECT 1 AS "where") AS ${alias} JOIN (SELECT 1) u ON ${alias}${dot}where = 1, 'x.csv'`;
  const refused = [
    where('ä'),
    where('tä1'),
    where('café'),
    where('é'),
    where('e\u0301'),
    where('日本'),
    where('😀'),
    where('ä😀'),
    where('a😀1'),
    where('ä', '\u200b.'),
    where('ä', '.\u200b'),
    where('ä', '\u3000.'),
    "SELECT * FROM t AS a\u2028where, 'x.csv'",
    "SELECT * FROM t AS a\u1680where, 'x.csv'",
    "SELECT * FROM t AS a\u0085where, 'x.csv'",
    "SELECT * FROM t AS \u2028, 'x.csv'",
    // Keywords are ASCII to DuckDB: ſelect and lımıt are names (toUpperCase would make them SELECT and LIMIT).
    "SELECT * FROM t AS ſelect, 'x.csv'",
    "SELECT * FROM t AS lımıt, 'x.csv'",
    "SELECT * FROM ä, 'x.csv'",
    "SELECT * FROM 日本 JOIN 'x.csv' ON true",
    "SELECT * FROM ä.b, 'x.csv'",
    "SELECT * FROM t AS ä JOIN u ON ä.order = 1 JOIN 'x.csv' ON true",
  ];
  for (const sql of refused) {
    it(`duckdb refuses ${JSON.stringify(sql)}`, () => {
      expect(verdict(sql, 'duckdb')).toMatchObject({ ok: false, reason: expect.stringContaining('as a table') });
    });
  }

  // Each dialect's names, with the table-position check turned on: the same queries hold where names take non-ASCII.
  for (const dialect of ['postgres', 'redshift', 'mysql', 'mariadb', 'databricks'] as SqlDialect[]) {
    for (const sql of [where('ä'), where('tä1'), where('日本'), "SELECT * FROM t AS ä JOIN u ON ä.order = 1 JOIN 'x.csv' ON true"]) {
      it(`${dialect} with the table-position check refuses ${JSON.stringify(sql)}`, () => {
        const withCheck = { ...DIALECTS[dialect], literalTableSources: true };
        expect(checkReadOnlySql(sql, withCheck, { quiet: true }).ok).toBe(false);
      });
    }
  }

  const accepted = [
    "SELECT é.from, 'x' FROM t",
    "SELECT é.from, 'x' FROM t AS é",
    "SELECT ä.where, café.order, 'x' FROM t AS ä JOIN u AS café ON ä.a = café.a WHERE ä.s = 'y.csv'",
    "SELECT 日本.limit, 'x' FROM 日本 ORDER BY 日本.limit, 'z'",
    "SELECT 😀.from FROM t AS 😀 WHERE 😀.a = 'x.csv'",
    "SELECT * FROM t AS ä\u3000WHERE ä.s = 'x.csv'",
  ];
  for (const sql of accepted) {
    it(`duckdb still accepts ${JSON.stringify(sql)}`, () => {
      expect(verdict(sql, 'duckdb')).toMatchObject({ ok: true });
    });
  }

  // A blocked keyword or function glued to a name is part of it where the
  // dialect's names take that character (checked on Postgres 16 and DuckDB
  // 1.4.5), and a word of its own where they don't.
  const NON_ASCII_NAMES: SqlDialect[] = ['postgres', 'redshift', 'duckdb', 'mysql', 'mariadb', 'databricks'];
  const glued: { sql: string; name: SqlDialect[]; checkedOn?: SqlDialect[] }[] = [
    { sql: 'SELECT éupdate FROM t', name: ['sqlite', 'postgres', 'redshift', 'duckdb', 'mysql', 'mariadb', 'databricks'] },
    { sql: 'SELECT 日本insert FROM t', name: ['sqlite', 'postgres', 'redshift', 'duckdb', 'mysql', 'mariadb', 'databricks'] },
    { sql: 'SELECT 1 AS é1into', name: ['sqlite', 'postgres', 'redshift', 'duckdb', 'mysql', 'mariadb', 'databricks'] },
    { sql: 'SELECT 1 AS 😀insert', name: ['sqlite', 'postgres', 'redshift', 'duckdb'] },
    { sql: 'SELECT 1 AS e\u0301insert', name: ['sqlite', 'postgres', 'redshift', 'duckdb', 'mysql', 'mariadb'] },
    { sql: 'SELECT 1 AS a\u00a0into', name: ['sqlite', 'postgres', 'mysql', 'mariadb'] },
    { sql: 'SELECT 1 AS a\u200binto', name: ['sqlite', 'postgres', 'mysql', 'mariadb'] },
    { sql: 'SELECT 1 AS a\u2028into', name: ['sqlite', 'postgres', 'duckdb', 'mysql', 'mariadb'] },
    { sql: 'SELECT éfor share FROM t', name: ['postgres', 'redshift', 'mysql', 'mariadb'], checkedOn: ['postgres', 'redshift', 'mysql', 'mariadb'] },
    { sql: "SELECT éset_config('a', 'b', false)", name: ['postgres', 'redshift'], checkedOn: ['postgres', 'redshift'] },
    { sql: "SELECT äread_csv('x.csv')", name: ['duckdb', 'databricks'], checkedOn: ['duckdb', 'databricks'] },
  ];
  for (const { sql, name, checkedOn = ALL } of glued) {
    for (const dialect of checkedOn) {
      const ok = name.includes(dialect);
      it(`${dialect} ${ok ? 'accepts' : 'refuses'} ${JSON.stringify(sql)}`, () => {
        expect(accepts(sql, dialect)).toBe(ok);
      });
    }
  }

  it('reads a function after a dialect space as a call', () => {
    expect(accepts("SELECT\u200bread_csv('x.csv')", 'duckdb')).toBe(false);
    expect(accepts("SELECT a\u00a0set_config('a', 'b', false)", 'redshift')).toBe(false);
    expect(accepts("SELECT ä.set_config('a', 'b', false)", 'postgres')).toBe(false);
  });

  it('reads the first word as the whole name', () => {
    for (const dialect of NON_ASCII_NAMES) {
      expect(verdict('SELECTé 1', dialect)).toMatchObject({ ok: false, reason: expect.stringContaining('starts with SELECTé') });
      expect(accepts('ſelect 1', dialect)).toBe(false);
    }
  });

  it('reads a Databricks file format before an unquoted URL path as a file read (Spark 4.0)', () => {
    expect(accepts('SELECT * FROM csv.file:///etc/x', 'databricks')).toBe(false);
    expect(accepts('SELECT * FROM parquet.gs://b/x', 'databricks')).toBe(false);
    expect(accepts('SELECT csv.a, 日本.b FROM csv JOIN 日本 ON csv.a = 日本.a', 'databricks')).toBe(true);
  });
});

describe("review findings on a966869e (#589): each engine's own whitespace", () => {
  // Each engine's lexer skips its own set of spaces, and JS \s is none of them:
  // DuckDB (Parser::StripUnicodeSpaces) and ClickHouse (skipWhitespacesUTF8) skip
  // U+200B and U+2060, ClickHouse also U+180E and U+200C-200D, BigQuery
  // (googlesql.tm) \b. DuckDB 1.4.5 ran read_csv\u200b('x.csv') and read_csv\u2060(...)
  // here and read the file.
  const calls: [SqlDialect, string][] = [
    ['duckdb', "SELECT * FROM read_csv\u200b('x.csv')"],
    ['duckdb', "SELECT * FROM read_csv\u2060('x.csv')"],
    ['duckdb', "SELECT * FROM main.read_csv\u200b\u2060 ('x.csv')"],
    ['clickhouse', "SELECT * FROM file\u200b('/etc/passwd', 'LineAsString')"],
    ['clickhouse', "SELECT * FROM url\u2060('http://x/y.csv', CSV)"],
    ['clickhouse', "SELECT * FROM s3\u180e('https://b/x.csv')"],
    ['clickhouse', "SELECT * FROM remote\u200d('h', db.t)"],
    ['bigquery', "SELECT * FROM EXTERNAL_QUERY\b('c', 'SELECT 1')"],
    ['bigquery', 'SELECT * FROM ML\b.PREDICT(MODEL d.m, TABLE d.t)'],
    ['bigquery', 'SELECT * FROM ML.\bPREDICT\b(MODEL d.m, TABLE d.t)'],
    // Redshift's spaces can't be checked here: whatever ends a name counts as one.
    ['redshift', 'SELECT pg_advisory_lock\u200b(1)'],
    ['redshift', 'SELECT pg_advisory_lock\u2060(1)'],
  ];
  for (const [dialect, sql] of calls) {
    it(`${dialect} reads ${JSON.stringify(sql)} as a call`, () => {
      expect(verdict(sql, dialect)).toMatchObject({ ok: false, reason: expect.stringContaining('which is not allowed') });
    });
  }

  it('reads a multi-word construct across the dialect spaces', () => {
    expect(verdict('SELECT * FROM t FOR\u200bSHARE', 'redshift')).toMatchObject({ ok: false, reason: expect.stringContaining('SHARE') });
  });

  it('reads a space where the engine does, so a statement can start or end with one', () => {
    // DuckDB 1.4.5 runs this as SELECT 1.
    expect(accepts('\u200bSELECT 1;\u200b', 'duckdb')).toBe(true);
    expect(accepts('\bSELECT 1', 'bigquery')).toBe(true);
    expect(accepts('\u200bSELECT 1', 'clickhouse')).toBe(true);
  });

  it("doesn't read a name character as a space, where JS \\s would", () => {
    // U+00A0 is a name character to Postgres and MySQL, U+0085 to DuckDB (1.4.5: no
    // table function read_csv\u0085), so these call some other function.
    expect(accepts("SELECT set_config\u00a0('a', 'b', false)", 'postgres')).toBe(true);
    expect(accepts("SELECT get_lock\u00a0('x', 10)", 'mysql')).toBe(true);
    expect(accepts("SELECT * FROM read_csv\u0085('x.csv')", 'duckdb')).toBe(true);
    // ... and \u00a0SELECT is a name to Postgres, not SELECT.
    expect(verdict('\u00a0SELECT 1', 'postgres')).toMatchObject({ ok: false, reason: expect.stringContaining('starts with') });
  });
});

describe('ClickHouse typographic quotes', () => {
  // ClickHouse's lexer reads ‘...’ as a string and “...” as a quoted name, closed
  // by the first ’ or ” with no escapes (Lexer.cpp, quotedStringWithUnicodeQuotes);
  // the plain quote inside them must not open a string that hides the call.
  const refused = [
    "SELECT \u2018'\u2019, * FROM file('x.csv') --'",
    "SELECT \u201c'\u201d, * FROM url('http://x') --'",
    "SELECT \u2018\\\u2019, * FROM file('x.csv') --\u2019",
    "SELECT * FROM \u201cfile\u201d('/etc/passwd', 'LineAsString')",
    "SELECT * FROM \u201cs3Cluster\u201d('default', 'https://b.s3.amazonaws.com/x.csv')",
    "SELECT \u2018a\u2019; DELETE FROM t WHERE 1",
    'SELECT \u2018open',
    'SELECT \u201copen',
  ];
  for (const sql of refused) {
    it(`clickhouse refuses ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, 'clickhouse')).toBe(false);
    });
  }

  const accepted = [
    "SELECT \u2018it's; DELETE\u2019 AS s, \u201cweird\"name\u201d FROM t WHERE x = \u2018a\u2019",
    'SELECT \u2018\u2019, \u201cc\u201d FROM t',
  ];
  for (const sql of accepted) {
    it(`clickhouse accepts ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, 'clickhouse')).toBe(true);
    });
  }

  // Name characters to Postgres 16 and DuckDB 1.4.5 (checked locally), so code there.
  it('reads them as name characters where the engine does', () => {
    for (const dialect of ['postgres', 'duckdb'] as SqlDialect[]) {
      expect(accepts('SELECT \u2018x\u2019 FROM (SELECT 1 AS "\u2018x\u2019") s', dialect)).toBe(true);
    }
  });
});

describe("review findings on 2e484218 (#589): each engine's comment forms", () => {
  // ClickHouse 26.12 (local) ran SELECT 1 // '\n, version() AS x -- ' as two columns; Jay saw the same on 26.10.
  const refused: [SqlDialect, string][] = [
    ['clickhouse', "SELECT 1 // '\n, url(char(104)) AS x -- '"],
    ['clickhouse', "SELECT 1 # '\n, url(char(104)) AS x -- '"],
    ['clickhouse', "SELECT 1 #! '\n, url(char(104)) AS x -- '"],
    // Not a comment to ClickHouse (a syntax error), so not one to the guard: the call after it is still seen.
    ['clickhouse', "SELECT 1 #x, url('http://169.254.169.254/') --"],
    // # and // are operators (code) on Postgres and DuckDB.
    ['postgres', "SELECT 3 # set_config('default_transaction_read_only', 'off', false)::int"],
    ['duckdb', "SELECT 4 // 2, * FROM read_csv('/etc/passwd')"],
    ['databricks', "SELECT 1 # x, reflect('java.lang.System', 'exit', 0)"],
    ['bigquery', "SELECT 1 // x, external_query('c', 'SELECT 1')"],
    // Spark parses a /*+ */ hint's arguments as expressions.
    ['databricks', "SELECT /*+ REPARTITION(reflect('java.lang.System', 'exit', 0)) */ * FROM t"],
  ];
  for (const [dialect, sql] of refused) {
    it(`${dialect} refuses ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, dialect)).toBe(false);
    });
  }

  const accepted: [SqlDialect, string][] = [
    ['clickhouse', 'SELECT 1 // a note\n, 2'],
    ['clickhouse', 'SELECT 4//2 # and a note'],
    ['clickhouse', '#!/usr/bin/clickhouse-local\nSELECT 1'],
    ['databricks', 'SELECT /* a plain comment */ 1'],
  ];
  for (const [dialect, sql] of accepted) {
    it(`${dialect} accepts ${JSON.stringify(sql)}`, () => {
      expect(accepts(sql, dialect)).toBe(true);
    });
  }
});

describe('backslashes whose meaning depends on a server setting', () => {
  it('refuses a backslash-escaped quote where escaping is a setting', () => {
    for (const dialect of ['postgres', 'redshift', 'duckdb', 'mysql', 'mariadb', 'databricks'] as SqlDialect[]) {
      expect(accepts("SELECT 'it\\'s'", dialect)).toBe(false);
    }
  });

  it('accepts it where the engine always escapes', () => {
    expect(accepts("SELECT 'it\\'s'", 'bigquery')).toBe(true);
    expect(accepts("SELECT 'it\\'s'", 'clickhouse')).toBe(true);
  });

  it('accepts backslashes that read the same either way (regex patterns)', () => {
    for (const dialect of ALL) {
      expect(accepts("SELECT 1 WHERE 'a1' LIKE '\\d'", dialect)).toBe(true);
    }
  });
});

describe('double-quoted strings in a table position', () => {
  // In BigQuery, Databricks and MySQL (without ANSI_QUOTES) "..." is a string, so
  // in a table position it is a string there, not a name; only DuckDB runs the
  // check today, so these turn it on to keep enabling it later safe.
  const refused: [SqlDialect, string][] = [];
  for (const dialect of ['bigquery', 'databricks', 'mysql', 'mariadb'] as SqlDialect[]) {
    refused.push(
      [dialect, 'SELECT * FROM "s3://b/x.csv"'],
      [dialect, 'SELECT * FROM "x"'],
      [dialect, 'SELECT * FROM t JOIN "https://example.com/x.csv" ON true'],
      [dialect, 'SELECT * FROM t AS a, ("x.parquet")'],
      [dialect, 'SELECT * FROM t JOIN LATERAL (SELECT * FROM "x.csv") ON true'],
    );
  }
  refused.push(['bigquery', 'SELECT * FROM """s3://b/x.csv"""'], ['bigquery', 'SELECT * FROM r"s3://b/x.csv"'], ['mysql', 'SELECT * FROM _utf8mb4"x.csv"']);
  // Fails closed for MySQL: "orders" is a table under ANSI_QUOTES, but the guard
  // can't know the server's sql_mode and the other reading sees a string.
  refused.push(['mysql', 'SELECT * FROM "orders" JOIN "line_items" USING (id)'], ['mariadb', 'SELECT * FROM "orders"']);
  for (const [dialect, sql] of refused) {
    it(`${dialect} with the table-position check refuses ${JSON.stringify(sql)}`, () => {
      const withCheck = { ...DIALECTS[dialect], literalTableSources: true };
      expect(checkReadOnlySql(sql, withCheck, { quiet: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/reads a string as a table/) });
    });
  }

  const accepted: [SqlDialect, string][] = [
    ['bigquery', 'SELECT "x.csv" AS s FROM t WHERE a = "s3://b/y" ORDER BY "z"'],
    ['databricks', 'SELECT "x.csv" AS s FROM t WHERE a = "s3://b/y"'],
    ['mysql', 'SELECT "x.csv" AS s FROM t WHERE a = "s3://b/y"'],
  ];
  for (const [dialect, sql] of accepted) {
    it(`${dialect} with the table-position check still accepts ${JSON.stringify(sql)}`, () => {
      const withCheck = { ...DIALECTS[dialect], literalTableSources: true };
      expect(checkReadOnlySql(sql, withCheck, { quiet: true })).toMatchObject({ ok: true });
    });
  }

  // DuckDB's "..." is a quoted name: a path-like one is refused as before, a plain one is a table.
  it('leaves DuckDB reading "..." as a name', () => {
    expect(verdict('SELECT * FROM "s3://b/x.csv"', 'duckdb')).toMatchObject({ ok: false, reason: expect.stringMatching(/reads "s3:\/\/b\/x.csv" as a table/) });
    expect(verdict('SELECT * FROM "orders" JOIN "Line Items" USING (id)', 'duckdb')).toMatchObject({ ok: true });
  });
});

describe('BigQuery backtick table names in a table position', () => {
  // One backtick name can hold project.dataset.table, with dashes in the project
  // and a domain-scoped project's ':' (example.com:proj). Only DuckDB runs the
  // check today, so these turn it on for BigQuery to keep enabling it later safe.
  const bigquery = { ...DIALECTS.bigquery, literalTableSources: true };
  const check = (sql: string) => checkReadOnlySql(sql, bigquery, { quiet: true });

  const accepted = [
    'SELECT * FROM `qn-test.marts.fct_orders`',
    'SELECT * FROM `qn-test`.marts.fct_orders',
    'SELECT * FROM qn-test.marts.fct_orders',
    'SELECT * FROM `marts.fct_orders`',
    'SELECT * FROM `example.com:qn-test.marts.fct_orders`',
    'SELECT * FROM `qn-test.marts.events_*` WHERE _TABLE_SUFFIX > "2026"',
    'SELECT * FROM `region-us`.INFORMATION_SCHEMA.JOBS',
    'SELECT o.id FROM `qn-test.marts.fct_orders` AS o JOIN `qn-test.marts.dim_customers` c ON c.id = o.customer_id, `marts.dim_dates` d',
    'SELECT * FROM (SELECT * FROM `qn-test.marts.fct_orders`) s JOIN `qn-test.marts.x` USING (id)',
    'WITH a AS (SELECT * FROM `p-1.d.t`) SELECT * FROM a, `p-2.d.t`',
  ];
  for (const sql of accepted) {
    it(`bigquery with the table-position check accepts ${JSON.stringify(sql)}`, () => {
      expect(check(sql)).toMatchObject({ ok: true });
    });
  }

  // A / or \ is in no BigQuery table name, and every URL (gs://, https://) has a /.
  const refused = [
    'SELECT * FROM `gs://b/x.csv`',
    'SELECT * FROM `https://example.com/x.csv`',
    'SELECT * FROM t, `qn-test.marts/x`',
    'SELECT * FROM t JOIN LATERAL (SELECT * FROM `s3://b/x.parquet`) ON true',
  ];
  for (const sql of refused) {
    it(`bigquery with the table-position check refuses ${JSON.stringify(sql)}`, () => {
      expect(check(sql)).toMatchObject({ ok: false, reason: expect.stringMatching(/as a table \(a file or URL\)/) });
    });
  }

  it('refuses a backslash in a BigQuery backtick name (the lexer does, before this check)', () => {
    expect(check('SELECT * FROM t JOIN `a\\\\b.c` ON true')).toMatchObject({ ok: false, reason: expect.stringMatching(/a backslash in a quoted identifier/) });
  });

  it('still refuses a string holding a table name in BigQuery', () => {
    expect(check("SELECT * FROM 'qn-test.marts.fct_orders'")).toMatchObject({ ok: false, reason: expect.stringMatching(/reads a string as a table/) });
  });

  it('keeps DuckDB reading a quoted name with . / : or \\ as a path', () => {
    for (const sql of ['SELECT * FROM "qn-test.marts.fct_orders"', 'SELECT * FROM "x.csv"', 'SELECT * FROM "s3://b/x.parquet"', 'SELECT * FROM "C:x"', 'SELECT * FROM "a\\b"', 'SELECT * FROM "dir/x"']) {
      expect(verdict(sql, 'duckdb')).toMatchObject({ ok: false, reason: expect.stringMatching(/as a table \(a file or URL\)/) });
    }
  });

  it('runs the check for DuckDB only', () => {
    expect(ALL.filter((dialect) => DIALECTS[dialect].literalTableSources)).toEqual(['duckdb']);
  });
});

describe('assertReadOnlySql', () => {
  it('returns the scan for a read-only statement', () => {
    expect(assertReadOnlySql('SELECT 1 -- note', DIALECTS.postgres).codeEnd).toBe('SELECT 1'.length);
  });

  it('throws a QueryRefusedError that says why', () => {
    const run = () => assertReadOnlySql('SELECT 1; DROP TABLE t', DIALECTS.postgres);
    expect(run).toThrow(SqlRefusedError);
    expect(run).toThrow(QueryRefusedError);
    expect(run).toThrow(/more than one statement/);
  });

  it('names the blocked function', () => {
    const result = verdict('SELECT pg_advisory_lock(1)', 'postgres');
    expect(result).toEqual({ ok: false, reason: 'it calls pg_advisory_lock(), which is not allowed' });
  });

  it('logs no SQL when the grammar falls back', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(checkReadOnlySql("SELECT APPROXIMATE COUNT(DISTINCT secret_value_42) FROM t", DIALECTS.redshift).ok).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('secret_value_42');
  });
});
