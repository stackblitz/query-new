import { ClickHouseError } from '@clickhouse/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { isQueryInputError, WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { DatabricksError, QueryTimeoutError as DatabricksQueryTimeoutError } from './adapters/databricks';
import { SheetQueryError } from './adapters/spreadsheet';
import { ADAPTERS } from './connections';
import { QueryTimeoutError } from './errors';
import { QUERY_FAILED_MESSAGE, QUERY_INPUT_HIDDEN_MESSAGE, queryFailure, redactIdentifying } from './query-failure';
import { SqlRefusedError } from './read-only';
import type { ConnectionType } from './types';

// What the artifact and workflow app query routes answer a failed
// query with, on each engine's rule for an error the SQL caused.

const SECRET = 'pw-never-shown-0451';
const HOST = 'db.internal.acme.example';

/** A login or network failure as a driver words it: a host, a user, a secret. */
const connectFailure = () =>
  new Error(`Could not sign in to ${HOST}:5432 as "svc" with ${SECRET}: connection refused`, {
    cause: Object.assign(new Error(`connect ECONNREFUSED ${HOST}:5432`), { code: 'ECONNREFUSED' }),
  });

/** A driver's error as the adapters wrap it (wrapQueryError): the message prefixed, the driver's error as the cause. */
const wrapped = (message: string, cause: object) => new Error(`Query execution failed: ${message}`, { cause: Object.assign(new Error(message), cause) });

const engines = Object.keys(ADAPTERS) as ConnectionType[];

const rules = {} as Record<ConnectionType, (error: unknown) => boolean>;
const ruleOf = (type: ConnectionType) => rules[type];

// The adapters' imports (the Snowflake SDK's above all) can take seconds on a loaded runner: load them
// here, under their own timeout, not inside the first test that calls a rule.
beforeAll(async () => {
  for (const type of engines) {
    const adapter = await ADAPTERS[type]();
    rules[type] = (error: unknown) => adapter.isInputError(error);
  }
}, 120_000);

/** Engines that share a rule: Redshift and MotherDuck speak Postgres' protocol and read its SQLSTATEs. */
const FAMILY: Record<ConnectionType, string> = {
  snowflake: 'snowflake',
  mysql: 'mysql',
  postgres: 'postgres',
  redshift: 'postgres',
  motherduck: 'postgres',
  spreadsheet: 'sqlite',
  bigquery: 'bigquery',
  databricks: 'databricks',
  clickhouse: 'clickhouse',
};

/** Each family's error for SQL that doesn't compile, in its driver's shape, which its own rule counts as the SQL's. */
const SQL_ERRORS: Record<string, () => unknown> = {
  snowflake: () => wrapped("SQL compilation error: invalid identifier 'ARRR'", { sqlState: '42000', code: '000904' }),
  mysql: () => wrapped('You have an error in your SQL syntax', { errno: 1064, sqlState: '42000', code: 'ER_PARSE_ERROR' }),
  sqlite: () => new SheetQueryError('Use a read-only SELECT on main.sheet.'),
  postgres: () => wrapped('relation "fct_orderz" does not exist', { code: '42P01' }),
  bigquery: () => wrapped('Syntax error: Unexpected identifier', { errors: [{ reason: 'invalidQuery', message: 'Syntax error' }], code: 400 }),
  databricks: () => new DatabricksError('Query execution failed: [PARSE_SYNTAX_ERROR] Syntax error', { sqlState: '42601' }),
  clickhouse: () =>
    new Error('Query execution failed: Code: 62. DB::Exception: Syntax error', { cause: new ClickHouseError({ code: '62', type: 'SYNTAX_ERROR', message: 'Syntax error' }) }),
};

/** Errors no rule knows the shape of: a SQL state with no engine's code beside it, a plain message, not an Error. */
const UNKNOWN_SHAPES: [string, unknown][] = [
  ['a SQL state alone', new Error('Query execution failed: x', { cause: { sqlState: '42000' } })],
  ['a plain message', new Error('SQL compilation error: invalid identifier')],
  ['a plain object', { sqlState: '42000', code: '42P01', message: 'x' }],
  ['a string', 'syntax error'],
];

describe('queryFailure', () => {
  it('covers every engine', () => {
    expect([...engines].sort()).toEqual(['bigquery', 'clickhouse', 'databricks', 'motherduck', 'mysql', 'postgres', 'redshift', 'snowflake', 'spreadsheet']);
  });

  describe.each(engines)('on %s', (type) => {
    it('answers a login or network failure with a generic 502, whoever asks', async () => {
      const isInputError = await ruleOf(type);
      for (const showInputError of [true, false]) {
        const answer = queryFailure(connectFailure(), { isInputError, showInputError });
        expect(answer).toEqual({ status: 502, error: QUERY_FAILED_MESSAGE });
        expect(JSON.stringify(answer)).not.toMatch(new RegExp(`${SECRET}|${HOST}`));
      }
    });

    it("shows refused SQL's reason to an editor, and hides it from a viewer", async () => {
      const isInputError = await ruleOf(type);
      const refused = new SqlRefusedError('Only read-only queries can run');
      expect(queryFailure(refused, { isInputError })).toEqual({ status: 400, error: refused.message });
      expect(queryFailure(refused, { isInputError, showInputError: false })).toEqual({ status: 400, error: QUERY_INPUT_HIDDEN_MESSAGE });
    });

    it("answers a timeout with a 504 and a warehouse limit with the limit's 429", async () => {
      const isInputError = await ruleOf(type);
      expect(queryFailure(new QueryTimeoutError('timeout', 110_000), { isInputError })).toEqual({
        status: 504,
        error: 'Query timed out after 110s. Narrow the query and try again.',
      });
      // A timeout in the engine's own words, and a cancel, read as they are: their advice, if any, is their own.
      const starting = new DatabricksQueryTimeoutError('timeout', 110_000, 'PENDING');
      expect(queryFailure(starting, { isInputError })).toEqual({ status: 504, error: starting.message });
      expect(starting.message).toBe('Query timed out after 110s while the SQL warehouse was starting (a classic warehouse can take minutes). Try again shortly.');
      const statementTimeout = new QueryTimeoutError('timeout', 60_000, { message: "Query timed out after 60s at Snowflake's STATEMENT_TIMEOUT_IN_SECONDS" });
      expect(queryFailure(statementTimeout, { isInputError })).toEqual({ status: 504, error: statementTimeout.message });
      expect(queryFailure(new QueryTimeoutError('aborted', 110_000), { isInputError })).toEqual({ status: 504, error: 'Query cancelled' });
      const limit = new WarehouseLimitError('warehouseQueriesPerHour', 'Your organization has reached its hourly limit.');
      expect(queryFailure(limit, { isInputError, showInputError: false })).toEqual({ status: 429, error: limit.message });
    });

    it("shows its own engine's SQL error to an editor", async () => {
      const isInputError = await ruleOf(type);
      const error = SQL_ERRORS[FAMILY[type]]() as Error;
      expect(queryFailure(error, { isInputError })).toEqual({ status: 400, error: error.message });
    });

    it.each(UNKNOWN_SHAPES)('fails closed on an error of unknown shape: %s', async (_, error) => {
      const isInputError = await ruleOf(type);
      expect(queryFailure(error, { isInputError })).toEqual({ status: 502, error: QUERY_FAILED_MESSAGE });
    });

    it("fails closed on another engine's SQL error", async () => {
      const isInputError = await ruleOf(type);
      for (const [family, sqlError] of Object.entries(SQL_ERRORS)) {
        if (family === FAMILY[type]) continue;
        expect(queryFailure(sqlError(), { isInputError }), family).toEqual({ status: 502, error: QUERY_FAILED_MESSAGE });
      }
    });
  });

  it("does not count a failed Snowflake login (390100) as the SQL's", () => {
    const login = new Error('Failed to connect to Snowflake: Incorrect username or password was specified.', { cause: { code: '390100', sqlState: '08004' } });
    expect(queryFailure(login, { isInputError: isQueryInputError })).toEqual({ status: 502, error: QUERY_FAILED_MESSAGE });
  });

  it("does not count a failed Postgres login (28P01) as the SQL's", async () => {
    const login = new Error(`Could not sign in: password authentication failed for user "svc" at ${HOST}`, { cause: { code: '28P01' } });
    expect(queryFailure(login, { isInputError: await ruleOf('postgres') })).toEqual({ status: 502, error: QUERY_FAILED_MESSAGE });
  });

  // A tool widget passes its own generic message; only the generic 502 branch takes it.
  describe('failedMessage', () => {
    const TOOL = 'The tool is unavailable. Try again later.';
    it('replaces the generic 502 message for a failure that is not the input\'s', () => {
      expect(queryFailure(connectFailure(), { isInputError: () => false, failedMessage: TOOL })).toEqual({ status: 502, error: TOOL });
      // An error of no engine's shape still lands on the 502 branch.
      expect(queryFailure('a string', { isInputError: () => false, failedMessage: TOOL })).toEqual({ status: 502, error: TOOL });
    });
    it('leaves the 400, 429 and 504 branches to their own messages', () => {
      const refused = new SqlRefusedError('Only read-only queries can run');
      expect(queryFailure(refused, { isInputError: () => true, failedMessage: TOOL })).toEqual({ status: 400, error: refused.message });
      const limit = new WarehouseLimitError('warehouseQueriesPerHour', 'Your organization has reached its hourly limit.');
      expect(queryFailure(limit, { isInputError: () => false, failedMessage: TOOL })).toEqual({ status: 429, error: limit.message });
      expect(queryFailure(new QueryTimeoutError('timeout', 110_000), { isInputError: () => false, failedMessage: TOOL })).toEqual({
        status: 504,
        error: 'Query timed out after 110s. Narrow the query and try again.',
      });
    });
  });
});

// The SQL's own errors that name an account, a host or a path, as each engine words them.
describe('queryFailure: what a SQL error names', () => {
  it.each<[string, ConnectionType[], () => unknown, string]>([
    [
      "Snowflake's 42501 on a warehouse",
      ['snowflake'],
      () => wrapped("SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'", { sqlState: '42501', code: '003001' }),
      "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'",
    ],
    [
      "Snowflake's 42501 on an account",
      ['snowflake'],
      () => wrapped("SQL access control error: Insufficient privileges to operate on account 'ZZ_SECRET_ACCT'", { sqlState: '42501', code: '003001' }),
      "Query execution failed: SQL access control error: Insufficient privileges to operate on account '[redacted]'",
    ],
    [
      "MySQL's 1142, a table denied to an account",
      ['mysql'],
      () => wrapped("SELECT command denied to user 'zz_secret_svc'@'10.4.1.7' for table 'orders'", { errno: 1142, sqlState: '42000', code: 'ER_TABLEACCESS_DENIED_ERROR' }),
      "Query execution failed: SELECT command denied to user '[redacted]'@'[redacted]' for table 'orders'",
    ],
    [
      "MySQL's 1143, a column denied to an account on a named host",
      ['mysql'],
      () =>
        wrapped("SELECT command denied to user 'zz_secret_svc'@'app-1.zz-secret.internal' for column 'ssn' in table 'people'", {
          errno: 1143,
          sqlState: '42000',
          code: 'ER_COLUMNACCESS_DENIED_ERROR',
        }),
      "Query execution failed: SELECT command denied to user '[redacted]'@'[redacted]' for column 'ssn' in table 'people'",
    ],
    [
      "Postgres' 42501 on a file (file_fdw)",
      ['postgres', 'redshift', 'motherduck'],
      () => wrapped('could not open file "/srv/zz_secret/exports/x.csv" for reading: Permission denied', { code: '42501' }),
      'Query execution failed: could not open file "[redacted]" for reading: Permission denied',
    ],
    [
      "Postgres' 42704 on a role",
      ['postgres', 'redshift', 'motherduck'],
      () => wrapped('role "zz_secret_svc" does not exist', { code: '42704' }),
      'Query execution failed: role "[redacted]" does not exist',
    ],
    [
      "BigQuery's accessDenied on an external table",
      ['bigquery'],
      () =>
        wrapped('Access Denied: BigQuery BigQuery: Permission denied while globbing file pattern. zz-secret@acme-prod.iam.gserviceaccount.com does not have storage.objects.list access to gs://zz-secret-exports/x.csv.', {
          errors: [{ reason: 'accessDenied', message: 'Access Denied' }],
          code: 403,
        }),
      'Query execution failed: Access Denied: BigQuery BigQuery: Permission denied while globbing file pattern. [redacted] does not have storage.objects.list access to [redacted].',
    ],
    [
      "BigQuery's accessDenied on an object whose name has a space",
      ['bigquery'],
      () =>
        wrapped(
          'Access Denied: BigQuery BigQuery: Permission denied while globbing file pattern. zz-secret@acme-prod.iam.gserviceaccount.com does not have storage.objects.list access to gs://zz-secret-exports/Finance Team/payroll 2024.csv.',
          { errors: [{ reason: 'accessDenied', message: 'Access Denied' }], code: 403 },
        ),
      'Query execution failed: Access Denied: BigQuery BigQuery: Permission denied while globbing file pattern. [redacted] does not have storage.objects.list access to [redacted].',
    ],
    [
      "BigQuery's accessDenied on an external table whose object has a space",
      ['bigquery'],
      () =>
        wrapped(
          'Access Denied: BigQuery BigQuery: Permission denied while globbing file pattern. Please make sure gs://zz-secret-exports/Finance Team/payroll 2024.csv is accessible via appropriate IAM roles, e.g. Storage Object Viewer or Storage Object Creator.',
          { errors: [{ reason: 'accessDenied', message: 'Access Denied' }], code: 403 },
        ),
      'Query execution failed: Access Denied: BigQuery BigQuery: Permission denied while globbing file pattern. Please make sure [redacted] is accessible via appropriate IAM roles, e.g. Storage Object Viewer or Storage Object Creator.',
    ],
    [
      "BigQuery's accessDenied on a file whose name has a space",
      ['bigquery'],
      () =>
        wrapped('Access Denied: File gs://zz-secret-exports/Finance Team/payroll 2024.csv: Access Denied', {
          errors: [{ reason: 'accessDenied', message: 'Access Denied' }],
          code: 403,
        }),
      'Query execution failed: Access Denied: File [redacted]: Access Denied',
    ],
    [
      "Databricks' PATH_NOT_FOUND",
      ['databricks'],
      () => new DatabricksError('Query execution failed: [PATH_NOT_FOUND] Path does not exist: s3://zz-secret-lake/raw/x, dbfs:/mnt/zz_secret/y.', { sqlState: '42K03' }),
      'Query execution failed: [PATH_NOT_FOUND] Path does not exist: [redacted], [redacted].',
    ],
    [
      "ClickHouse's 497, which begins with the user",
      ['clickhouse'],
      () => {
        const message = "Code: 497. DB::Exception: zz_secret_svc: Not enough privileges. To execute this query, it's necessary to have the grant SELECT(id) ON shop.orders. (ACCESS_DENIED)";
        return new Error(`Query execution failed: ${message}`, { cause: new ClickHouseError({ code: '497', type: 'ACCESS_DENIED', message }) });
      },
      "Query execution failed: Code: 497. DB::Exception: [redacted]: Not enough privileges. To execute this query, it's necessary to have the grant SELECT(id) ON shop.orders. (ACCESS_DENIED)",
    ],
    [
      "Snowflake's 091003, a stage its IAM role may not list",
      ['snowflake'],
      () =>
        wrapped(
          'Failure using stage area. Cause: [User: arn:aws:sts::123456789012:assumed-role/zz-secret-role/snowflake is not authorized to perform: s3:ListBucket on resource: "arn:aws:s3:::zz-secret-lake" (Service: Amazon S3; Status Code: 403; Error Code: AccessDenied)]',
          { sqlState: '22000', code: '091003' },
        ),
      'Query execution failed: Failure using stage area. Cause: [User: [redacted] is not authorized to perform: s3:ListBucket on resource: "[redacted]" (Service: Amazon S3; Status Code: 403; Error Code: AccessDenied)]',
    ],
    [
      "ClickHouse's 164, which begins with the user, as its client keeps it",
      ['clickhouse'],
      () => {
        const message = 'zz_secret_svc: Cannot execute query in readonly mode. ';
        return new Error(`Query execution failed: ${message}`, { cause: new ClickHouseError({ code: '164', type: 'READONLY', message }) });
      },
      'Query execution failed: [redacted]: Cannot execute query in readonly mode. ',
    ],
    [
      "ClickHouse's 164 in the server's words",
      ['clickhouse'],
      () => {
        const message = 'Code: 164. DB::Exception: zz_secret_svc: Cannot execute query in readonly mode. (READONLY)';
        return new Error(`Query execution failed: ${message}`, { cause: new ClickHouseError({ code: '164', type: 'READONLY', message }) });
      },
      'Query execution failed: Code: 164. DB::Exception: [redacted]: Cannot execute query in readonly mode. (READONLY)',
    ],
    [
      "ClickHouse's 60 from a cluster's shard",
      ['clickhouse'],
      () => {
        const message = "Code: 60. DB::Exception: Received from chi-zz-secret-1-0:9000. DB::Exception: Table default.t doesn't exist. (UNKNOWN_TABLE)";
        return new Error(`Query execution failed: ${message}`, { cause: new ClickHouseError({ code: '60', type: 'UNKNOWN_TABLE', message }) });
      },
      "Query execution failed: Code: 60. DB::Exception: Received from [redacted]. DB::Exception: Table default.t doesn't exist. (UNKNOWN_TABLE)",
    ],
    [
      "Postgres 15's 42704, a foreign table's user mapping",
      ['postgres', 'redshift', 'motherduck'],
      () => wrapped('user mapping not found for "zz_secret_svc"', { code: '42704' }),
      'Query execution failed: user mapping not found for "[redacted]"',
    ],
    // A name with a space in it.
    [
      "Postgres' 42501 on a file whose path has a space",
      ['postgres', 'redshift', 'motherduck'],
      () => wrapped('could not open file "/srv/zz_secret exports/acme payroll.csv" for reading: Permission denied', { code: '42501' }),
      'Query execution failed: could not open file "[redacted]" for reading: Permission denied',
    ],
    [
      "Postgres' 42501 on a Windows file",
      ['postgres', 'redshift', 'motherduck'],
      () => wrapped('could not open file "C:\\Program Files\\PostgreSQL\\zz_secret\\payroll.csv" for reading: Permission denied', { code: '42501' }),
      'Query execution failed: could not open file "[redacted]" for reading: Permission denied',
    ],
    [
      "BigQuery's notFound on URIs with a space",
      ['bigquery'],
      () => wrapped('Not found: Uris gs://zz-secret-exports/Finance Team/payroll 2024.csv', { errors: [{ reason: 'notFound', message: 'Not found' }], code: 404 }),
      'Query execution failed: Not found: Uris [redacted]',
    ],
    [
      "BigQuery's notFound on files",
      ['bigquery'],
      () => wrapped('Not found: Files /bigstore/zz-secret-exports/Finance Team/payroll 2024.csv', { errors: [{ reason: 'notFound', message: 'Not found' }], code: 404 }),
      'Query execution failed: Not found: Files [redacted]',
    ],
    [
      "Databricks' PATH_NOT_FOUND on paths with a space",
      ['databricks'],
      () =>
        new DatabricksError('Query execution failed: [PATH_NOT_FOUND] Path does not exist: dbfs:/mnt/zz_secret/Finance Team/payroll 2024.csv, s3://zz-secret-lake/raw/Q3 report.csv. SQLSTATE: 42K03', {
          sqlState: '42K03',
        }),
      'Query execution failed: [PATH_NOT_FOUND] Path does not exist: [redacted], [redacted]. SQLSTATE: 42K03',
    ],
    [
      "MySQL's 1142 to an account with a space",
      ['mysql'],
      () => wrapped("SELECT command denied to user 'zz secret svc'@'app-1.zz-secret.internal' for table 'orders'", { errno: 1142, sqlState: '42000', code: 'ER_TABLEACCESS_DENIED_ERROR' }),
      "Query execution failed: SELECT command denied to user '[redacted]'@'[redacted]' for table 'orders'",
    ],
    [
      "ClickHouse's 497 to a user with a space",
      ['clickhouse'],
      () => {
        const message = "Code: 497. DB::Exception: zz secret svc: Not enough privileges. To execute this query, it's necessary to have the grant SELECT(id) ON shop.orders. (ACCESS_DENIED)";
        return new Error(`Query execution failed: ${message}`, { cause: new ClickHouseError({ code: '497', type: 'ACCESS_DENIED', message }) });
      },
      "Query execution failed: Code: 497. DB::Exception: [redacted]: Not enough privileges. To execute this query, it's necessary to have the grant SELECT(id) ON shop.orders. (ACCESS_DENIED)",
    ],
  ])('shows %s to an editor without the names', async (_, types, error, shown) => {
    for (const type of types) {
      expect(queryFailure(error(), { isInputError: await ruleOf(type) }), type).toEqual({ status: 400, error: shown });
    }
  });

  // A column named host, compared without spaces or aliased, in the SQL the engine quotes back.
  it.each<[string, ConnectionType[], () => Error]>([
    [
      "ClickHouse's 47",
      ['clickhouse'],
      () => {
        const message =
          "Code: 47. DB::Exception: Missing columns: 'hst' while processing query: 'SELECT hst FROM logs AS l INNER JOIN hosts AS h ON l.host=h.host WHERE l.ts > now() - 60', required columns: 'hst'. (UNKNOWN_IDENTIFIER)";
        return new Error(`Query execution failed: ${message}`, { cause: new ClickHouseError({ code: '47', type: 'UNKNOWN_IDENTIFIER', message }) });
      },
    ],
    [
      "MySQL's 1064",
      ['mysql'],
      () =>
        wrapped(
          "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'form logs l join hosts h on l.host=h.host' at line 1",
          { errno: 1064, sqlState: '42000', code: 'ER_PARSE_ERROR' },
        ),
    ],
    [
      "Databricks' PARSE_SYNTAX_ERROR",
      ['databricks'],
      () =>
        new DatabricksError(
          'Query execution failed: [PARSE_SYNTAX_ERROR] Syntax error at or near \'form\'. SQLSTATE: 42601 (line 1, pos 19)\n\n== SQL ==\nselect host "Host" form logs where host=hostname\n-------------------^^^\n',
          { sqlState: '42601' },
        ),
    ],
    // A quoted name divided by a number: the closing quote is not a quoted path's opening one.
    [
      "MySQL's 1064 on a quoted column divided",
      ['mysql'],
      () =>
        wrapped(
          "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'form orders where `amount`/100 > 1' at line 1",
          { errno: 1064, sqlState: '42000', code: 'ER_PARSE_ERROR' },
        ),
    ],
    [
      "ClickHouse's 62 on a quoted column divided",
      ['clickhouse'],
      () => {
        const message =
          'Code: 62. DB::Exception: Syntax error: failed at position 8 (\'form\') (line 1, col 8): form orders where "amount"/100 > 1. Expected one of: token, Comma, FROM, PREWHERE, WHERE. (SYNTAX_ERROR)';
        return new Error(`Query execution failed: ${message}`, { cause: new ClickHouseError({ code: '62', type: 'SYNTAX_ERROR', message }) });
      },
    ],
    [
      "Databricks' PARSE_SYNTAX_ERROR on a quoted column divided",
      ['databricks'],
      () =>
        new DatabricksError("Query execution failed: [PARSE_SYNTAX_ERROR] Syntax error at or near 'x'. SQLSTATE: 42601\n\n== SQL ==\nselect `Total Sales`/100 x form orders\n----^^^\n", {
          sqlState: '42601',
        }),
    ],
    // A struct's type, with a field named host.
    [
      "Databricks' DATATYPE_MISMATCH on a struct with a host field",
      ['databricks'],
      () =>
        new DatabricksError(
          'Query execution failed: [DATATYPE_MISMATCH.UNEXPECTED_INPUT_TYPE] Cannot resolve "upper(srv)" due to data type mismatch: The first parameter requires the "STRING" type, however "srv" has the type "STRUCT<host: STRING, port: INT>". SQLSTATE: 42K09\n\n== SQL ==\nselect upper(cast(srv as struct<host: string, port: int>)) from logs\n-------^^^\n',
          { sqlState: '42K09' },
        ),
    ],
  ])('shows the SQL that %s quotes back, whole', async (_, types, error) => {
    for (const type of types) {
      expect(queryFailure(error(), { isInputError: await ruleOf(type) }), type).toEqual({ status: 400, error: error().message });
    }
  });

  it("answers MySQL's 1226, an account's resource limit, with a generic 502", async () => {
    const error = wrapped("User 'zz_secret_svc' has exceeded the 'max_questions' resource (current value: 1000)", { errno: 1226, sqlState: '42000', code: 'ER_USER_LIMIT_REACHED' });
    expect(queryFailure(error, { isInputError: await ruleOf('mysql') })).toEqual({ status: 502, error: QUERY_FAILED_MESSAGE });
  });
});

describe('redactIdentifying', () => {
  it.each([
    "SQL compilation error: Object 'ANALYTICS.MARTS.FCT_ORDERS' does not exist or not authorized.",
    'relation "public.orders" does not exist',
    "SQL compilation error: error line 1 at position 9 invalid identifier 'O.AMOUNT'",
    'Division by zero in SELECT 1/0 /* checked */',
    "Numeric value '2024/01/02' is not recognized",
    'permission denied for table orders',
    // Schema names that are also domain labels.
    "SQL compilation error: Schema 'ANALYTICS.DEV' does not exist or not authorized.",
    "SQL compilation error: Object 'RAW.WINDOWS.SESSIONS' does not exist or not authorized.",
    "SQL compilation error: Object 'FINANCE.NET' does not exist or not authorized.",
    'relation "analytics.dev" does not exist',
    'relation "internal.org" does not exist',
    // Names in lower case whose last part is also a domain's.
    'column o.net does not exist',
    'relation "public.example" does not exist',
    'relation "finance.net" does not exist',
    'relation "analytics.io" does not exist',
    "Unknown column 'o.net' in 'field list'",
    "Table 'shop.example' doesn't exist",
    "Code: 47. DB::Exception: Missing columns: 'o.net' while processing query: 'SELECT o.net FROM orders AS o', required columns: 'o.net'. (UNKNOWN_IDENTIFIER)",
    'Table "acme-prod.analytics.cloud" must be qualified with a dataset',
    // Times, and what else reads like a host and a port.
    "Numeric value '2024-01-02T10:11:12.000-08:00' is not recognized",
    'invalid input syntax for type timestamp: "2024-01-02 10:11:12.5-08:00"',
    'Syntax error: Expected end of input but got keyword SELECT at [1:8]',
    'Code: 62. DB::Exception: Syntax error: failed at position 8',
    // A value with a colon and a number is not a host and its port.
    "Numeric value 'order:98765' is not recognized",
    "Numeric value 'user:12345' is not recognized",
    "Numeric value 'sku:4471' is not recognized",
    'invalid input syntax for type integer: "order:98765"',
    "Timestamp '2024-01-02 10:11:12 GMT-08:00' is not recognized",
    "Numeric value '(UTC-08:00) Pacific Time (US & Canada)' is not recognized",
    // A table or a grant on one, after a word that could precede a host.
    "Not enough privileges. To execute this query, it's necessary to have the grant SELECT(id) ON shop.orders. (ACCESS_DENIED)",
    "Unknown column 'host' in 'field list'",
    // A column named host in the SQL an engine quotes back.
    "Code: 47. DB::Exception: Missing columns: 'hst' while processing query: 'SELECT hst FROM logs AS l INNER JOIN hosts AS h ON l.host=h.host', required columns: 'hst'. (UNKNOWN_IDENTIFIER)",
    "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'form logs l join hosts h on l.host=h.host' at line 1",
    '== SQL ==\nselect host "Host", hostname "Name" form logs where host=hostname and host name=\'x\'',
    // Casts and other runs of hex and colons that are not an IPv6 address.
    'operator does not exist: text = integer in SELECT a::date, b::dec, 1::bigint',
    "Numeric value 'aa:bb:cc:dd:ee:ff' is not recognized",
    "Timestamp '(UTC-03:30) Newfoundland' is not recognized",
    'Code: 62. DB::Exception: Syntax error: failed at position 8 (line 1, col 8): 10:11:12',
    // A quoted name, a call or an element divided, and a struct's type with a field named host.
    "near 'form orders where `amount`/100 > 1' at line 1",
    'form orders where "amount"/100 > 1. Expected one of: token, Comma, FROM, PREWHERE, WHERE. (SYNTAX_ERROR)',
    '== SQL ==\nselect `Total Sales`/100 x form orders\n----^^^',
    'select a from t group by a having sum(a)/sum(b) > 1',
    'select (a+b)/2, count(*)/7, xs[1]/2 form t',
    'select `a`/100, "b"/2 form t',
    'however "srv" has the type "STRUCT<host: STRING, port: INT>". SQLSTATE: 42K09',
    'select cast(srv as struct<host: string, port: int>) form logs',
    // A quoted name that ends in a one-letter word, divided: its closing quote opens no string.
    'select x."Unit A"/y."Unit B" form t',
    'select "t.x"/2 from t where "y" = 1',
    'select "Plan E"/100, `Grade R`/2 form t',
    // A table or a column named server, and BigQuery's position after one.
    'Unrecognized name: server at [1:8]',
    'Function not found: server at [2:14]',
    "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'form logs l join server on server.id = l.server_id' at line 1",
    '== SQL ==\nselect * form logs l join server on server.id = l.server_id',
    "Code: 62. DB::Exception: Syntax error: failed at position 10 ('form') (line 1, col 10): form logs l join server on server.id = l.server_id. (SYNTAX_ERROR)",
  ])('keeps what the SQL names: %s', (message) => {
    expect(redactIdentifying(message)).toBe(message);
  });

  it('takes out hosts with a port, URLs and Windows paths', () => {
    expect(redactIdentifying('could not reach xy12345.us-east-1.snowflakecomputing.com:443 or 10.0.0.7:5432')).toBe('could not reach [redacted] or [redacted]');
    expect(redactIdentifying('cannot read https://acme.blob.core.windows.net/x and C:\\exports\\x.csv')).toBe('cannot read [redacted] and [redacted]');
    expect(redactIdentifying('cannot read ~/exports/x.csv')).toBe('cannot read [redacted]');
    expect(redactIdentifying('cannot reach db.internal:5432 or warehouse.acme.dev:8443')).toBe('cannot reach [redacted] or [redacted]');
    expect(redactIdentifying('cannot reach localhost:9000 or [::1]:9000')).toBe('cannot reach [redacted] or [redacted]');
  });

  it('takes out a quoted path or URL with a space in it, through its closing quote', () => {
    expect(redactIdentifying("Remote file 's3://zz-secret-lake/raw/Q3 report 2024.csv' was not found.")).toBe("Remote file '[redacted]' was not found.");
    expect(redactIdentifying('cannot read `~/zz secret/x.csv` or "dbfs:/mnt/zz secret/y"')).toBe('cannot read `[redacted]` or "[redacted]"');
    // After a string's one-letter prefix: Postgres' E'…', Databricks' r'…'.
    expect(redactIdentifying("invalid input syntax for type integer\nLINE 1: SELECT E'/srv/Finance Team/payroll.csv'::integer")).toBe(
      "invalid input syntax for type integer\nLINE 1: SELECT E'[redacted]'::integer",
    );
    expect(redactIdentifying("== SQL ==\nselect * from read_files(r'/Volumes/fin/payroll/2024.csv') form")).toBe("== SQL ==\nselect * from read_files(r'[redacted]') form");
    // After a quoted name that ends in a one-letter word, divided: the SQL between is kept.
    expect(redactIdentifying('LINE 1: select "Plan B"/100 from t where p = "/srv/zz-secret/x.csv"')).toBe('LINE 1: select "Plan B"/100 from t where p = "[redacted]"');
    expect(redactIdentifying('== SQL ==\nselect `Grade A`/100, `/Volumes/zz-secret/x` form t')).toBe('== SQL ==\nselect `Grade A`/100, `[redacted]` form t');
    expect(redactIdentifying("near 'select 'Plan B'/2, '/srv/zz x/y.csv' form t' at line 1")).toBe("near 'select 'Plan B'/2, '[redacted]' form t' at line 1");
    // Both in one statement: the prefix still opens a string.
    expect(redactIdentifying(`LINE 1: select "Plan B"/100, E'/srv/zz secret/x.csv' from t`)).toBe(`LINE 1: select "Plan B"/100, E'[redacted]' from t`);
    expect(redactIdentifying("== SQL ==\nselect `Grade A`/100, r'/Volumes/zz secret/x' form t")).toBe("== SQL ==\nselect `Grade A`/100, r'[redacted]' form t");
    // A quoted name read as a prefix (it ends in E) cuts the SQL after it, but the path after that is still taken out.
    expect(redactIdentifying("near 'select 'Plan E'/2, '/srv/zz x/y.csv' form t' at line 1")).toBe("near 'select 'Plan E'[redacted]'[redacted]' form t' at line 1");
  });

  // libpq's, MySQL's and Node's words for a host, with no port or URL around it.
  it.each([
    ['connection to server at "db.internal.acme.com" (10.2.3.4), port 5432 failed', 'connection to server at "[redacted]" ([redacted]), port 5432 failed'],
    ['could not translate host name "db.internal.acme.com" to address', 'could not translate host name "[redacted]" to address'],
    [
      'Is the server running on host "pg-prod.acme.corp" (10.2.3.4) and accepting TCP/IP connections on port 5432?',
      'Is the server running on host "[redacted]" ([redacted]) and accepting TCP/IP connections on port 5432?',
    ],
    ['host=ip-10-0-0-12.ec2.internal port=5432', 'host=[redacted] port=5432'],
    ["Can't connect to MySQL server on 'db.internal' (111)", "Can't connect to MySQL server on '[redacted]' (111)"],
    ["Unknown MySQL server host 'pg.acme.svc.cluster.local' (2)", "Unknown MySQL server host '[redacted]' (2)"],
    ["Host 'db.internal.acme.com' is not allowed to connect to this MySQL server", "Host '[redacted]' is not allowed to connect to this MySQL server"],
    [
      "There is no such grant defined for user 'zz_secret_svc' on host 'db.internal.acme.com'",
      "There is no such grant defined for user '[redacted]' on host '[redacted]'",
    ],
    ['getaddrinfo ENOTFOUND ep-zz-secret-123456.us-east-2.aws.neon.tech', 'getaddrinfo ENOTFOUND [redacted]'],
    ['connection to server at "fe80::1", port 5432 failed', 'connection to server at "[redacted]", port 5432 failed'],
    ['could not reach host chi-zz-secret-1-0:9000 or host db.internal.', 'could not reach host [redacted] or host [redacted].'],
    ['stage on myorg-my_account.snowflakecomputing.com', 'stage on [redacted]'],
    // Unquoted after server at or server on: taken out when it has a host's shape.
    ["Can't connect to MySQL server on db.internal:3306 (111)", "Can't connect to MySQL server on [redacted] (111)"],
    ['connection to server at 10.2.3.4, port 5432 failed', 'connection to server at [redacted], port 5432 failed'],
    ['dbname=analytics host=zz-secret-db', 'dbname=analytics host=[redacted]'],
    // Node's certificate check.
    [
      "Hostname/IP does not match certificate's altnames: Host: db.zz-secret.acme.com. is not in the cert's altnames: DNS:*.zz-secret-prod.internal, DNS:zz-secret-prod.internal",
      "Hostname/IP does not match certificate's altnames: Host: [redacted]. is not in the cert's altnames: [redacted]",
    ],
    ["Hostname/IP does not match certificate's altnames: Host: zz-secret-db. is not cert's CN: zz-secret-db.internal", "Hostname/IP does not match certificate's altnames: Host: [redacted]. is not cert's CN: [redacted]"],
    // A bare IPv6 address.
    ['connect ECONNREFUSED fd00:77::88:5432', 'connect ECONNREFUSED [redacted]'],
    ['connect ECONNREFUSED ::1:5432', 'connect ECONNREFUSED [redacted]'],
    ['connection to server at "db.internal.acme.com" (2600:1f18:4a2b:9c00::17), port 5432 failed', 'connection to server at "[redacted]" ([redacted]), port 5432 failed'],
    ['connect ETIMEDOUT 2001:db8:85a3:0:0:8a2e:370:7334:5432', 'connect ETIMEDOUT [redacted]'],
    // In libpq's words, an IPv6 address whose last group has no digit.
    ['connection to server at "db.internal.acme.com" (2600:1f18:4a2b:9c00::beef), port 5432 failed', 'connection to server at "[redacted]" ([redacted]), port 5432 failed'],
    [
      'Is the server running on host "pg-prod.acme.corp" (fe80::dead:beef) and accepting TCP/IP connections on port 5432?',
      'Is the server running on host "[redacted]" ([redacted]) and accepting TCP/IP connections on port 5432?',
    ],
    ['no pg_hba.conf entry for host "fd00::beef", user "svc", database "analytics", no encryption', 'no pg_hba.conf entry for host "[redacted]", user "[redacted]", database "analytics", no encryption'],
    // MySQL's 1129.
    [
      "Host 'app-1.acme.internal' is blocked because of many connection errors; unblock with 'mysqladmin flush-hosts'",
      "Host '[redacted]' is blocked because of many connection errors; unblock with 'mysqladmin flush-hosts'",
    ],
    // ClickHouse's socket errors, with a single-label host.
    ['Code: 198. DB::NetException: Not found address of host: chi-zz-secret-1-0. (DNS_ERROR)', 'Code: 198. DB::NetException: Not found address of host: [redacted]. (DNS_ERROR)'],
    ['Code: 210. DB::NetException: Connection refused (chi-zz-secret-1-0:9000). (NETWORK_ERROR)', 'Code: 210. DB::NetException: Connection refused ([redacted]). (NETWORK_ERROR)'],
    [
      'Code: 209. DB::NetException: Timeout exceeded while reading from socket (chi-zz-secret-1-0:9000, 30000 ms). (SOCKET_TIMEOUT)',
      'Code: 209. DB::NetException: Timeout exceeded while reading from socket ([redacted], 30000 ms). (SOCKET_TIMEOUT)',
    ],
    [
      'Code: 279. DB::NetException: All connection tries failed. Log: \n\nCode: 210. DB::NetException: Connection refused (chi-zz-secret-1-0:9000). (NETWORK_ERROR)\n',
      'Code: 279. DB::NetException: All connection tries failed. Log: \n\nCode: 210. DB::NetException: Connection refused ([redacted]). (NETWORK_ERROR)\n',
    ],
    // A user named without quotes.
    ["User zz_secret_svc already has more than 'max_user_connections' active connections", "User [redacted] already has more than 'max_user_connections' active connections"],
    [
      'Code: 202. DB::Exception: Too many simultaneous queries for user zz_secret_svc. Current: 10, maximum: 10. (TOO_MANY_SIMULTANEOUS_QUERIES)',
      'Code: 202. DB::Exception: Too many simultaneous queries for user [redacted]. Current: 10, maximum: 10. (TOO_MANY_SIMULTANEOUS_QUERIES)',
    ],
  ])('takes out the host in: %s', (message, shown) => {
    expect(redactIdentifying(message)).toBe(shown);
  });

  it.each([
    'a-',
    'a.',
    '1.',
    'a:',
    '[:',
    'a@',
    "'a'@",
    "'a b'@",
    '/a',
    '/a b ',
    'arn:a',
    'host a.',
    "user 'a",
    'Path does not exist: a, ',
    'host=a port=1 ',
    'host: a.',
    "cert's CN: ",
    '::1',
    'fd00:',
    'DB::NetException: (',
    '(a:9000 ',
    'User a ',
    'for user a.',
    // Each a start that once read to the end of the message, or the line.
    'host=',
    'DB::NetException: ',
    'does not have a.b access to /a ',
    'Please make sure /a ',
    'Access Denied: File /a ',
    'server at "a" (',
    'entry for host "a ',
    "Host 'a' ",
    '`a`/1 ',
  ])('redacts %j in time that grows with its length, with or without the cut', (unit) => {
    const message = (length: number) => `Query execution failed: Numeric value '${unit.repeat(Math.ceil(length / unit.length))}' is not recognized`;
    const shown = redactIdentifying(message(100_000));
    // Cut to 2,000 characters; [redacted] can be longer than the name it takes out.
    expect(shown.length).toBeLessThan(5_000);
    expect(shown.endsWith('…')).toBe(true);

    // The patterns alone, uncut, on the same number of characters: one message 32 times as long against the short
    // one 32 times. Linear, the two take about as long; a pattern that reads to the end from each start takes
    // about 32 times as long on the long one. No bound in ms: the CPU time of each (not the wall clock, which
    // counts the time a busy machine gives to others), in turn, and the median ratio of 5.
    const cpu = (text: string, times: number) => {
      const start = process.cpuUsage();
      for (let run = 0; run < times; run++) redactIdentifying(text, { maxShown: Infinity });
      const { user, system } = process.cpuUsage(start);
      return user + system;
    };
    const short = message(1_000);
    const long = message(32_000);
    cpu(short, 32);
    cpu(long, 1);
    const ratios = Array.from({ length: 5 }, () => cpu(long, 2) / Math.max(cpu(short, 64), 1)).sort((a, b) => a - b);
    expect(ratios[2]).toBeLessThan(4);
  }, 60_000);

  it('cuts a long message at a space, so a name is not shown in part', () => {
    const host = 'xy12345.us-east-1.snowflakecomputing.com';
    // The host begins before the 2,000th character and ends after it.
    const message = `${'x '.repeat(990)}stage on ${host} failed`;
    const shown = redactIdentifying(message);
    expect(shown).toBe(`${'x '.repeat(990)}stage on…`);
    expect(shown).not.toContain('xy12345');
  });

  it("takes out a cloud's host without a port", () => {
    expect(redactIdentifying('stage on xy12345.us-east-1.snowflakecomputing.com and acme.blob.core.windows.net')).toBe('stage on [redacted] and [redacted]');
  });
});
