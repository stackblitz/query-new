import { describe, expect, it, vi } from 'vitest';
import { pooledSnowflakeClient, type SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { ListingTooLargeError, ObjectNameError, QueryTimeoutError } from '@/lib/warehouse/errors';
import { SqlRefusedError } from '@/lib/warehouse/read-only';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { removeConnectionFromOrgYaml } from '@/lib/org-config/connection-yaml';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { RunConnections, loadRunConnections, pickedConnectionIdsFromMetadata, type RunConnection, type RunConnectionsLimit } from '@/lib/warehouse/run-connections';
import { filterTables } from '@/lib/warehouse/checks';
import type { QueryResult, TableInfo, WarehouseClient } from '@/lib/warehouse/types';
import { QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import { QUERY_FAILED_MESSAGE } from '@/lib/warehouse/query-failure';
import { scopingConnector } from './scoping';
import { snowflakeConnector } from './snowflake';
import type { ConnectorContext } from './types';

// The run's signal: run_sql passes it to every engine's adapter, and so do list_tables and describe_table.
const RUN_SIGNAL = new AbortController().signal;
const METADATA = { timeoutMs: QUERY_DEADLINES_MS.metadata, signal: RUN_SIGNAL };

// The tableAccess policy per connection, without org config or a DB; null (no rules) unless a test sets one.
const access = vi.hoisted(() => ({ policies: {} as Record<string, unknown>, calls: [] as { userId: string | null; connectionId: string | null }[], error: null as Error | null }));
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()),
  tableAccessPolicy: async (log: { userId: string | null; connectionId: string | null }) => {
    access.calls.push({ userId: log.userId, connectionId: log.connectionId });
    if (access.error) throw access.error;
    return access.policies[log.connectionId ?? ''] ?? null;
  },
}));

// The query history's context for each run_sql, without its DB write.
const logged = vi.hoisted(() => [] as { connectionId: string | null }[]);
vi.mock('@/lib/warehouse/query-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/query-log')>()),
  withQueryLog: async (log: { connectionId: string | null } | undefined, _sql: string, run: () => Promise<unknown>) => {
    if (log) logged.push(log);
    return run();
  },
}));

// The SQL tools over a run's connections (W.9), with stand-in clients: the
// Snowflake path keeps its SHOW/DESCRIBE queries, another engine goes through
// its adapter's WarehouseClient, and results say where they came from.

const conn = (id: string, type: RunConnection['type'], isDefault = false): RunConnection => ({
  id,
  label: id.toUpperCase(),
  type,
  dialect: type === 'motherduck' ? 'duckdb' : type === 'spreadsheet' ? 'sqlite' : type,
  default: isDefault,
  scope: [],
});

const RESULT: QueryResult = { columns: ['n'], rows: [{ n: 1 }], truncated: false, usage: { durationMs: 3 } };

function snowflake() {
  return {
    runQuery: vi.fn(async () => RESULT),
    listTablesChecked: vi.fn(async () => ({ tables: [{ catalog: 'PROD', schema: 'MARTS', name: 'FCT_ARR', kind: 'TABLE', engineKind: 'TABLE', rowEstimate: 10 }], cut: [] as string[] })),
    // A name as SQL wrote it resolves in the session's PROD.MARTS, as SHOW OBJECTS would name it.
    describeTable: vi.fn(async (table: { sql?: string }) => ({
      table,
      kind: 'TABLE',
      description: null,
      columns: [],
      ...(table.sql !== undefined && { resolved: { catalog: 'PROD', schema: 'MARTS', name: table.sql.split('.').pop()!.toUpperCase() } }),
    })),
  } as unknown as SnowflakeClient & { runQuery: ReturnType<typeof vi.fn> };
}

const TABLES: TableInfo[] = [
  { schema: 'public', name: 'users', kind: 'TABLE', rowEstimate: 42, description: 'One row per user' },
  { schema: 'billing', name: 'users', kind: 'VIEW' },
  { schema: 'public', name: 'orders', kind: 'TABLE', rowEstimate: null },
  { schema: 'public', name: 'fct_orders', kind: 'TABLE', rowEstimate: null },
  { schema: 'public', name: 'fctxorders', kind: 'TABLE', rowEstimate: null },
];

function postgres() {
  return {
    runQuery: vi.fn(async () => RESULT),
    // As the adapters filter (checks.ts), so a pattern is read the way theirs is.
    listTables: vi.fn(async ({ pattern }: { pattern?: string } = {}) => filterTables(TABLES, pattern)),
    listSchemas: vi.fn(async () => ({ schemas: [{ name: 'public', tableCount: TABLES.length }], complete: true })),
    describeTable: vi.fn(async (table) => ({
      table,
      kind: 'TABLE' as const,
      description: 'One row per user',
      columns: [{ name: 'id', type: 'bigint', nullable: false }, { name: 'email', type: 'text', nullable: true, comment: 'Lower-cased' }],
    })),
    snapshot: vi.fn(async () => {
      throw new Error('not used by the tools');
    }),
    close: vi.fn(async () => {}),
    errorCode: vi.fn(() => 'no code'),
  } satisfies WarehouseClient;
}

function setup(list: RunConnection[], others: Record<string, WarehouseClient | Error>, limit?: RunConnectionsLimit) {
  const sf = snowflake();
  const connections = new RunConnections(list, {
    defaultSnowflake: sf,
    connectSnowflake: async () => sf,
    connectOther: async (id) => {
      const c = others[id];
      if (c instanceof Error) throw c;
      return c;
    },
  }, [], limit);
  const ctx: ConnectorContext = { connectors: {} as never, connections, snowflakeConnection: sf, signal: RUN_SIGNAL };
  return { sf, ctx, run: (name: string, input: Record<string, unknown>) => snowflakeConnector.execute(name, input, ctx) };
}

describe('the SQL tools across connections', () => {
  const two = [conn('finance', 'snowflake', true), conn('app_db', 'postgres'), conn('public', 'bigquery')];

  it("runs run_sql on the connection it names, through its adapter, with the run's deadline and signal, and says where it ran", async () => {
    const pg = postgres();
    const { sf, run } = setup(two, { app_db: pg });
    const result = await run('run_sql', { connection: 'app_db', sql: 'SELECT 1 AS n', limit: 5 });
    expect(pg.runQuery).toHaveBeenCalledWith('SELECT 1 AS n', { maxRows: 5, timeoutMs: QUERY_DEADLINES_MS['agent-run'], signal: RUN_SIGNAL });
    expect(sf.runQuery).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'data', data: { connection: 'app_db', columns: ['n'], row_count: 1 }, modelData: { connection: 'app_db' } });

    await run('run_sql', { connection: 'finance', sql: 'SELECT 1 AS n' });
    expect(sf.runQuery).toHaveBeenCalledWith('SELECT 1 AS n', { maxRows: 500, timeoutMs: QUERY_DEADLINES_MS['agent-run'], signal: RUN_SIGNAL });
  });

  it("records each run_sql in the query history under the connection it ran on, not the run's default", async () => {
    const { ctx, run } = setup(two, { app_db: postgres() });
    Object.assign(ctx, { orgId: 'org-1', connectionId: 'finance' });
    logged.length = 0;
    await run('run_sql', { connection: 'app_db', sql: 'SELECT 1 AS n' });
    await run('run_sql', { connection: 'finance', sql: 'SELECT 1 AS n' });
    expect(logged.map((l) => l.connectionId)).toEqual(['app_db', 'finance']);
  });

  it('lists every connection without `connection`, each row tagged; one that fails is reported beside the others', async () => {
    const { run } = setup(two, { app_db: postgres(), public: new Error('the key in "secret:BQ" is not a service account key') });
    const result = await run('list_tables', {});
    expect(result.type).toBe('data');
    const data = (result as { data: { tables: Record<string, unknown>[]; count: number; unavailable: unknown[] } }).data;
    expect(data.tables.map((t) => [t.connection, t.table_schema, t.table_name])).toEqual([
      ['finance', 'MARTS', 'FCT_ARR'],
      ['app_db', 'public', 'users'],
      ['app_db', 'billing', 'users'],
      ['app_db', 'public', 'orders'],
      ['app_db', 'public', 'fct_orders'],
      ['app_db', 'public', 'fctxorders'],
    ]);
    expect(data.tables[1]).toEqual({ connection: 'app_db', table_name: 'users', table_schema: 'public', object_type: 'TABLE', row_count: 42, description: 'One row per user' });
    expect(data.unavailable).toEqual([
      { connection: 'public', error: 'Connection "public" (PUBLIC) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.' },
    ]);
  });

  it("says which connection's Snowflake listing was cut at SHOW's row cap, alone or across connections", async () => {
    const { sf, run } = setup(two, { app_db: postgres(), public: postgres() });
    const cut = { tables: [], cut: ['SHOW OBJECTS IN DATABASE returned 10,000 objects.'] };
    vi.mocked(sf.listTablesChecked).mockResolvedValueOnce(cut);
    expect(await run('list_tables', {})).toMatchObject({ type: 'data', data: { truncated: true, truncated_reason: 'Connection "finance": SHOW OBJECTS IN DATABASE returned 10,000 objects.' } });
    vi.mocked(sf.listTablesChecked).mockResolvedValueOnce(cut);
    const one = { connection: 'finance', truncated: true, truncated_reason: 'SHOW OBJECTS IN DATABASE returned 10,000 objects.' };
    expect(await run('list_tables', { connection: 'finance' })).toMatchObject({ type: 'data', data: one, modelData: one });
    expect(await run('list_tables', {})).toMatchObject({ type: 'data', data: { count: 11 } });
    expect(((await run('list_tables', {})) as { data: object }).data).not.toHaveProperty('truncated');
  });

  it('describes a table on another engine by schema.name, or by a bare name when exactly one schema has it', async () => {
    const pg = postgres();
    const { run } = setup(two, { app_db: pg });
    const described = await run('describe_table', { connection: 'app_db', table: 'orders' });
    expect(pg.describeTable).toHaveBeenLastCalledWith(expect.objectContaining({ schema: 'public', name: 'orders' }), METADATA);
    expect(pg.listTables).toHaveBeenLastCalledWith({ pattern: 'orders' }, METADATA);
    expect(described).toMatchObject({ type: 'data', data: { connection: 'app_db', table: 'orders', object_type: 'TABLE' } });
    expect((described as { modelData: { columns: unknown[] } }).modelData.columns).toEqual([
      { column_name: 'id', data_type: 'bigint', is_nullable: false },
      { column_name: 'email', data_type: 'text', comment: 'Lower-cased' },
    ]);
    // An underscore is a LIKE wildcard: the exact name still decides, so fctxorders isn't a second match.
    await run('describe_table', { connection: 'app_db', table: 'fct_orders' });
    expect(pg.describeTable).toHaveBeenLastCalledWith(expect.objectContaining({ schema: 'public', name: 'fct_orders' }), METADATA);
    await run('describe_table', { connection: 'app_db', table: '"billing".users' });
    expect(pg.describeTable).toHaveBeenLastCalledWith({ schema: 'billing', name: 'users' }, METADATA);
    expect(await run('describe_table', { connection: 'app_db', table: 'users' })).toEqual({ type: 'error', error: '"users" is in more than one schema (public, billing): qualify it as <schema>.<name>.' });
    expect(await run('describe_table', { connection: 'app_db', table: 'nope' })).toEqual({ type: 'error', error: 'Table "nope" not found. Qualify it as <schema>.<name>, or use list_tables to find it.' });
  });

  it("leaves the tables tableAccess refuses the run's user out of list_tables, and refuses describe_table before DESCRIBE or COUNT(*)", async () => {
    const pg = postgres();
    const { sf, ctx, run } = setup(two, { app_db: pg, public: new Error('unused') });
    Object.assign(ctx, { orgId: 'org-1', userId: 'u-1', connectionId: 'finance' });
    access.calls.length = 0;
    access.policies = {
      finance: { rules: [{ roles: ['member'], deny: ['PROD.MARTS.FCT_ARR'] }], role: 'member', connection: { id: 'finance', dialect: 'snowflake', database: 'PROD', schema: 'MARTS' } },
      app_db: { rules: [{ roles: ['member'], deny: ['*.public.users', '*.public.orders'] }], role: 'member', connection: { id: 'app_db', dialect: 'postgres', database: 'app', schema: '' } },
    };
    try {
      const every = (await run('list_tables', {})) as { data: { tables: Record<string, unknown>[]; count: number } };
      expect(every.data.tables.map((t) => [t.connection, t.table_schema, t.table_name])).toEqual([
        ['app_db', 'billing', 'users'],
        ['app_db', 'public', 'fct_orders'],
        ['app_db', 'public', 'fctxorders'],
      ]);
      expect(await run('list_tables', { connection: 'finance' })).toMatchObject({ type: 'data', data: { tables: [], count: 0 } });
      expect(access.calls).toEqual(expect.arrayContaining([{ userId: 'u-1', connectionId: 'finance' }, { userId: 'u-1', connectionId: 'app_db' }]));

      // Snowflake: the name as written, as DESCRIBE and COUNT(*) would read it in the session's PROD.MARTS.
      expect(await run('describe_table', { connection: 'finance', table: 'fct_arr', include_stats: true })).toEqual({
        type: 'error',
        error: 'Table access refused: the member role may not read PROD.MARTS.FCT_ARR on connection "finance" (tableAccess denies PROD.MARTS.FCT_ARR)',
      });
      expect(sf.describeTable).not.toHaveBeenCalled();
      // Another engine: the table a bare name resolved to by listing, and a qualified one.
      expect(await run('describe_table', { connection: 'app_db', table: 'orders' })).toEqual({
        type: 'error',
        error: 'Table access refused: the member role may not read app.public.orders on connection "app_db" (tableAccess denies *.public.orders)',
      });
      expect(await run('describe_table', { connection: 'app_db', table: 'public.users' })).toMatchObject({ type: 'error', error: expect.stringMatching(/may not read app\.public\.users/) });
      expect(pg.describeTable).not.toHaveBeenCalled();
      expect(await run('describe_table', { connection: 'app_db', table: 'fct_orders' })).toMatchObject({ type: 'data' });
    } finally {
      access.policies = {};
    }
  });

  it("resolves a bare name in describe_table among the tables tableAccess lets the run's user read only", async () => {
    const pg = postgres();
    const { ctx, run } = setup(two, { app_db: pg });
    Object.assign(ctx, { orgId: 'org-1', userId: 'u-1' });
    const deny = (pattern: string) => ({ rules: [{ roles: ['member'], deny: [pattern] }], role: 'member', connection: { id: 'app_db', dialect: 'postgres', database: 'app', schema: '' } });
    try {
      // users is in public and billing: a denied one neither makes the name ambiguous nor is named, and the other is described.
      access.policies = { app_db: deny('app.billing.*') };
      expect(await run('describe_table', { connection: 'app_db', table: 'users' })).toMatchObject({ type: 'data', data: { table: 'users' } });
      expect(pg.describeTable).toHaveBeenLastCalledWith(expect.objectContaining({ schema: 'public', name: 'users' }), METADATA);
      access.policies = { app_db: deny('app.public.*') };
      expect(await run('describe_table', { connection: 'app_db', table: 'users' })).toMatchObject({ type: 'data' });
      expect(pg.describeTable).toHaveBeenLastCalledWith(expect.objectContaining({ schema: 'billing', name: 'users' }), METADATA);
      // Neither readable: refused by name, nothing described.
      pg.describeTable.mockClear();
      access.policies = { app_db: deny('app.*.users') };
      expect(await run('describe_table', { connection: 'app_db', table: 'users' })).toEqual({
        type: 'error',
        error: 'Table access refused: the member role may not read app.public.users on connection "app_db" (tableAccess denies app.*.users)',
      });
      expect(pg.describeTable).not.toHaveBeenCalled();
    } finally {
      access.policies = {};
    }
  });

  it('refuses describe_table by the table the adapter read, not only by the name as written', async () => {
    const pg = postgres();
    // As the Postgres adapter does: the catalog is dropped, the table read is in the connection's database.
    pg.describeTable.mockImplementation(async (table) => ({ table: { schema: table.schema, name: table.name }, kind: 'TABLE' as const, description: 'One row per user', columns: [{ name: 'ssn', type: 'text', nullable: true }] }));
    const bq = postgres();
    // As the BigQuery adapter does: a dataset configured in another project, found without one or under its label.
    bq.describeTable.mockImplementation(async (table) => ({ table: { catalog: 'other-proj', schema: 'public_ref', name: table.name }, kind: 'TABLE' as const, description: 'One row per country', columns: [{ name: 'code', type: 'STRING', nullable: true }] }));
    const { ctx, run } = setup(two, { app_db: pg, public: bq });
    Object.assign(ctx, { orgId: 'org-1', userId: 'u-1' });
    access.policies = {
      app_db: { rules: [{ roles: ['member'], deny: ['app.pii.*'] }], role: 'member', connection: { id: 'app_db', dialect: 'postgres', database: 'app', schema: '' } },
      public: { rules: [{ roles: ['member'], deny: ['other-proj.*.*'] }], role: 'member', connection: { id: 'public', dialect: 'bigquery', database: 'billing-proj', schema: '' } },
    };
    try {
      expect(await run('describe_table', { connection: 'app_db', table: 'bogus.pii.users' })).toEqual({
        type: 'error',
        error: 'Table access refused: the member role may not read app.pii.users on connection "app_db" (tableAccess denies app.pii.*)',
      });
      for (const table of ['public_ref.countries', '`other-proj.public_ref`.countries']) {
        expect(await run('describe_table', { connection: 'public', table })).toMatchObject({ type: 'error', error: expect.stringMatching(/may not read other-proj\.public_ref\.countries .*denies other-proj\.\*\.\*/) });
      }
    } finally {
      access.policies = {};
    }
  });

  it("refuses list_tables and describe_table when the stored tableAccess section doesn't validate", async () => {
    const { TableAccessRefusedError } = await import('@/lib/warehouse/table-access');
    const pg = postgres();
    const { ctx, run } = setup(two, { app_db: pg, public: pg });
    Object.assign(ctx, { orgId: 'org-1', userId: 'u-1' });
    access.error = new TableAccessRefusedError("org config's tableAccess section doesn't validate, so no query runs until an org admin fixes it");
    try {
      const refusal = { type: 'error', error: expect.stringMatching(/^Table access refused: org config's tableAccess section doesn't validate/) };
      expect(await run('list_tables', { connection: 'app_db' })).toEqual(refusal);
      expect(await run('describe_table', { connection: 'app_db', table: 'public.orders' })).toEqual(refusal);
      expect(pg.describeTable).not.toHaveBeenCalled();
      expect(await run('list_tables', {})).toMatchObject({ type: 'error', error: expect.stringMatching(/Table access refused/) });
    } finally {
      access.error = null;
    }
  });

  it('returns a plain tool error for a connection that is unknown or fails, naming it', async () => {
    const { run } = setup(two, { app_db: new Error('connect ECONNREFUSED') });
    expect(await run('run_sql', { connection: 'nope', sql: 'SELECT 1' })).toEqual({ type: 'error', error: 'No connection "nope". Use one of: finance, app_db, public.' });
    expect(await run('run_sql', { connection: 'app_db', sql: 'SELECT 1' })).toEqual({
      type: 'error',
      error: 'Connection "app_db" (APP_DB) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.',
    });
  });

  it("never hands a connect failure's host, port or login to the agent: every SQL tool gets the connection's name, and the code is logged", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const login = Object.assign(new Error('password authentication failed for user "svc_reader" on db-zz.internal:5432'), { code: '28P01' });
    const { run } = setup(two, { app_db: login, public: Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:443'), { code: 'ECONNREFUSED' }) });
    const unavailable = { type: 'error', error: 'Connection "app_db" (APP_DB) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.' };
    expect(await run('run_sql', { connection: 'app_db', sql: 'SELECT 1' })).toEqual(unavailable);
    expect(await run('list_tables', { connection: 'app_db' })).toEqual(unavailable);
    expect(await run('describe_table', { connection: 'app_db', table: 'users' })).toEqual(unavailable);
    const every = await run('list_tables', {});
    expect(every).toMatchObject({ type: 'data', data: { unavailable: [{ connection: 'app_db', error: unavailable.error }, { connection: 'public', error: expect.stringContaining('it could not connect.') }] } });
    expect(JSON.stringify(every)).not.toMatch(/svc_reader|db-zz|10\.0\.0\.7|5432/);
    expect(logged.mock.calls).toEqual([
      ['[run-connections] Connection "app_db" could not connect: SQLSTATE 28P01 (Error)'],
      ['[run-connections] Connection "public" could not connect: code ECONNREFUSED (Error)'],
    ]);
    logged.mockRestore();
  });

  it("never hands a listing failure's host or login to the agent: list_tables across connections names the one that failed in plain words, and logs the code", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pg = postgres();
    pg.listTables.mockRejectedValueOnce(Object.assign(new Error('Connection terminated: db-zz.internal:5432 closed the session of "svc_reader"'), { code: 'ECONNRESET' }));
    const { sf, run } = setup(two, { app_db: pg, public: postgres() });
    vi.mocked(sf.listTablesChecked).mockRejectedValueOnce(new Error('Could not reach xy12345.snowflakecomputing.com', { cause: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) }));
    const every = await run('list_tables', {});
    expect(every).toMatchObject({
      type: 'data',
      data: {
        unavailable: [
          { connection: 'finance', error: `Connection "finance" (FINANCE) could not be listed: ${QUERY_FAILED_MESSAGE}` },
          { connection: 'app_db', error: `Connection "app_db" (APP_DB) could not be listed: ${QUERY_FAILED_MESSAGE}` },
        ],
      },
    });
    expect(JSON.stringify(every)).not.toMatch(/svc_reader|db-zz|xy12345|5432/);
    expect(logged.mock.calls.map(([line]) => line).sort()).toEqual([
      '[list_tables] listing connection "app_db" failed: code ECONNRESET',
      '[list_tables] listing connection "finance" failed: code ETIMEDOUT',
    ]);
    logged.mockRestore();
  });

  it('hands a listing too large to the agent in our words across connections, naming the connection', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pg = postgres();
    const tooLarge = new ListingTooLargeError("More than 10,000 tables in main.marts: an incomplete list isn't returned. Configure fewer schemas.");
    pg.listTables.mockRejectedValueOnce(tooLarge);
    const { run } = setup(two, { app_db: pg, public: postgres() });
    expect(await run('list_tables', {})).toMatchObject({
      type: 'data',
      data: { unavailable: [{ connection: 'app_db', error: `Connection "app_db" (APP_DB) could not be listed: ${tooLarge.message}` }] },
    });
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('adds no `connection` to results with one connection, and runs on it whatever a call names', async () => {
    const pg = postgres();
    const { run } = setup([conn('app_db', 'postgres', true)], { app_db: pg });
    const result = await run('run_sql', { connection: 'elsewhere', sql: 'SELECT 1 AS n' });
    expect(pg.runQuery).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      type: 'data',
      data: { columns: ['n'], rows: [{ n: 1 }], row_count: 1, execution_time_ms: 3 },
      modelData: { columns: ['n'], rows: [[1]], row_count: 1 },
    });
  });
});

// A call that connected and then failed. The driver's text can name the host, the account or the user,
// and the result reaches the run's events: only the SQL's own error is shown, redacted; our own words pass as they are.
describe('the SQL tools when a connected call fails', () => {
  // As the Postgres adapter's wrapQueryError throws them: our message, the driver's error as the cause.
  const pgError = (message: string, code: string) => new Error(`Query execution failed: ${message}`, { cause: Object.assign(new Error(message), { code }) });
  // As connection.ts throws Snowflake's: our message, the SDK's error (numeric code, SQLSTATE) as the cause.
  const sfError = (message: string, code: string, sqlState?: string) => new Error(`Query execution failed: ${message}`, { cause: Object.assign(new Error(message), { code, sqlState }) });

  it("words another engine's failure on its rule: the SQL's error readable but redacted, a login or network failure generic, the code logged", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pg = postgres();
    const { run } = setup([conn('finance', 'snowflake', true), conn('app_db', 'postgres')], { app_db: pg });
    pg.runQuery.mockRejectedValueOnce(pgError('column "emial" does not exist', '42703'));
    expect(await run('run_sql', { connection: 'app_db', sql: 'SELECT emial FROM users' })).toEqual({ type: 'error', error: 'Query execution failed: column "emial" does not exist' });
    pg.runQuery.mockRejectedValueOnce(pgError('permission denied for table users: user "svc_reader"', '42501'));
    expect(await run('run_sql', { connection: 'app_db', sql: 'SELECT 1' })).toEqual({ type: 'error', error: 'Query execution failed: permission denied for table users: user "[redacted]"' });
    pg.runQuery.mockRejectedValueOnce(pgError('password authentication failed for user "svc_reader"', '28P01'));
    expect(await run('run_sql', { connection: 'app_db', sql: 'SELECT 1' })).toEqual({ type: 'error', error: QUERY_FAILED_MESSAGE });
    pg.listTables.mockRejectedValueOnce(Object.assign(new Error('Connection terminated: db-zz.internal:5432 closed the session of "svc_reader"'), { code: 'ECONNRESET' }));
    expect(await run('list_tables', { connection: 'app_db' })).toEqual({ type: 'error', error: QUERY_FAILED_MESSAGE });
    pg.describeTable.mockRejectedValueOnce(pgError('connect ECONNREFUSED 10.0.0.7:5432', 'ECONNREFUSED'));
    expect(await run('describe_table', { connection: 'app_db', table: 'public.users' })).toEqual({ type: 'error', error: QUERY_FAILED_MESSAGE });
    expect(logged.mock.calls).toEqual([
      ['[run_sql] connection "app_db" failed: SQLSTATE 42703'],
      ['[run_sql] connection "app_db" failed: SQLSTATE 42501'],
      ['[run_sql] connection "app_db" failed: SQLSTATE 28P01'],
      ['[list_tables] connection "app_db" failed: code ECONNRESET'],
      ['[describe_table] connection "app_db" failed: code ECONNREFUSED'],
    ]);
    logged.mockRestore();
  });

  it("words a MySQL failure on MySQL's own rule: the SQL's error readable but redacted, a login failure generic", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // As the MySQL adapter's wrapQueryError throws them: our message, mysql2's error (errno, SQL state) as the cause.
    const mysqlError = (message: string, errno: number, sqlState: string) => new Error(`Query execution failed: ${message}`, { cause: Object.assign(new Error(message), { errno, sqlState }) });
    const my = postgres();
    const { run } = setup([conn('finance', 'snowflake', true), conn('shop', 'mysql')], { shop: my });
    my.runQuery.mockRejectedValueOnce(mysqlError("Unknown column 'emial' in 'field list'", 1054, '42S22'));
    expect(await run('run_sql', { connection: 'shop', sql: 'SELECT emial FROM users' })).toEqual({ type: 'error', error: "Query execution failed: Unknown column 'emial' in 'field list'" });
    my.runQuery.mockRejectedValueOnce(mysqlError("SELECT command denied to user 'svc_reader'@'10.0.0.7' for table 'users'", 1142, '42000'));
    const denied = await run('run_sql', { connection: 'shop', sql: 'SELECT * FROM users' });
    expect(denied).toMatchObject({ type: 'error', error: expect.stringMatching(/^Query execution failed: SELECT command denied to user .* for table 'users'$/) });
    expect(JSON.stringify(denied)).not.toMatch(/svc_reader|10\.0\.0\.7/);
    my.runQuery.mockRejectedValueOnce(mysqlError("Access denied for user 'svc_reader'@'10.0.0.7' (using password: YES)", 1045, '28000'));
    expect(await run('run_sql', { connection: 'shop', sql: 'SELECT 1' })).toEqual({ type: 'error', error: QUERY_FAILED_MESSAGE });
    expect(logged.mock.calls.map(([line]) => line)).toEqual([
      '[run_sql] connection "shop" failed: SQLSTATE 42S22',
      '[run_sql] connection "shop" failed: SQLSTATE 42000',
      '[run_sql] connection "shop" failed: SQLSTATE 28000',
    ]);
    logged.mockRestore();
  });

  it("words the run's Snowflake client's failure on Snowflake's rule, with no connections stored", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sf = snowflake();
    const run = (name: string, input: Record<string, unknown>) => snowflakeConnector.execute(name, input, { connectors: {} as never, snowflakeConnection: sf, signal: RUN_SIGNAL });
    sf.runQuery.mockRejectedValueOnce(sfError("SQL compilation error: error line 1 at position 7\ninvalid identifier 'EMIAL'", '000904', '42000'));
    expect(await run('run_sql', { sql: 'SELECT emial FROM users' })).toEqual({ type: 'error', error: "Query execution failed: SQL compilation error: error line 1 at position 7\ninvalid identifier 'EMIAL'" });
    sf.runQuery.mockRejectedValueOnce(sfError('Authentication token has expired. The user must authenticate again. (account xy12345)', '390114', '08001'));
    expect(await run('run_sql', { sql: 'SELECT 1' })).toEqual({ type: 'error', error: QUERY_FAILED_MESSAGE });
    vi.mocked(sf.listTablesChecked).mockRejectedValueOnce(sfError('Request to https://xy12345.snowflakecomputing.com/queries/v1/query-request failed', '401001'));
    expect(await run('list_tables', {})).toEqual({ type: 'error', error: QUERY_FAILED_MESSAGE });
    vi.mocked(sf.describeTable).mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND xy12345.snowflakecomputing.com'));
    expect(await run('describe_table', { table: 'MARTS.DIM_USERS' })).toEqual({ type: 'error', error: QUERY_FAILED_MESSAGE });
    expect(logged.mock.calls.map(([line]) => line)).toEqual([
      "[run_sql] the run's Snowflake connection failed: SQLSTATE 42000",
      "[run_sql] the run's Snowflake connection failed: SQLSTATE 08001",
      "[list_tables] the run's Snowflake connection failed: code 401001",
      "[describe_table] the run's Snowflake connection failed: no code",
    ]);
    logged.mockRestore();
  });

  it('hands our own words to the agent as they are: the read-only refusal, a warehouse limit, a deadline, a listing too large, a table not found', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pg = postgres();
    const { run } = setup([conn('app_db', 'postgres', true)], { app_db: pg });
    const own = [
      new SqlRefusedError("it calls pg_read_file('/etc/passwd')"),
      new WarehouseLimitError('warehouseQueriesPerHour', 'This org has run 500 warehouse queries in the last hour, its limit. Try again later.'),
      new QueryTimeoutError('timeout', QUERY_DEADLINES_MS['agent-run']),
      new QueryTimeoutError('aborted', QUERY_DEADLINES_MS['agent-run']),
    ];
    for (const error of own) {
      pg.runQuery.mockRejectedValueOnce(error);
      expect(await run('run_sql', { sql: 'SELECT 1' })).toEqual({ type: 'error', error: error.message });
    }
    pg.listTables.mockRejectedValueOnce(new QueryTimeoutError('timeout', QUERY_DEADLINES_MS.metadata));
    expect(await run('list_tables', {})).toEqual({ type: 'error', error: 'Query timed out after 60s' });
    const tooLarge = new ListingTooLargeError("More than 10,000 tables in main.marts: an incomplete list isn't returned. Configure fewer schemas.");
    pg.listTables.mockRejectedValueOnce(tooLarge);
    expect(await run('list_tables', {})).toEqual({ type: 'error', error: tooLarge.message });
    // describe_table's unqualified lookup lists too (resolveTableRef).
    pg.listTables.mockRejectedValueOnce(tooLarge);
    expect(await run('describe_table', { table: 'users' })).toEqual({ type: 'error', error: tooLarge.message });
    // A qualified name goes straight to the adapter, whose not-found names only what it was given.
    const notFound = new ObjectNameError('Table public.userz not found (or not visible to this user)');
    pg.describeTable.mockRejectedValueOnce(notFound);
    expect(await run('describe_table', { table: 'public.userz' })).toEqual({ type: 'error', error: notFound.message });
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("hands Snowflake's own lookup words to the agent: a name it can't use, an object not found", async () => {
    // A connection whose SHOW OBJECTS finds nothing: describe_table's lookup (queries.ts resolveObject) says so.
    const connection = {
      execute: (options: { sqlText: string; complete: (err: undefined, stmt: unknown, rows: unknown[]) => void }) => {
        queueMicrotask(() => options.complete(undefined, { getColumns: () => [] }, options.sqlText.startsWith('SHOW PARAMETERS') ? [{ value: '172800' }] : []));
        return { cancel: () => {} };
      },
    };
    const sf = pooledSnowflakeClient(connection as never);
    const run = (name: string, input: Record<string, unknown>) => snowflakeConnector.execute(name, input, { connectors: {} as never, snowflakeConnection: sf, signal: RUN_SIGNAL });
    expect(await run('describe_table', { table: 'MARTS.DIM_USRES' })).toEqual({
      type: 'error',
      error: "Object 'MARTS.DIM_USRES' not found in \"MARTS\". Qualify it as <schema>.<name>, or use list_tables to find it.",
    });
    expect(await run('list_tables', { schema: 'MARTS; DROP TABLE x' })).toMatchObject({ type: 'error', error: expect.stringMatching(/^Invalid schema: expected a Snowflake name like/) });
  });
});

// A conversation limited to the connections picked in the composer: the run's list holds only those.
describe('the SQL tools in a conversation limited to picked connections', () => {
  const appDb = conn('app_db', 'postgres');
  const pub = conn('public', 'bigquery');
  const LIMITED = 'This conversation is limited to the databases picked in the composer';

  it('refuses a call naming an unpicked connection with one picked, though `connection` is not in its schema, and runs the rest on the picked one', async () => {
    const pg = postgres();
    const { sf, run } = setup([appDb], { app_db: pg }, { picked: ['app_db'], unpicked: ['finance', 'public'] });
    for (const [name, input] of [['run_sql', { sql: 'SELECT 1' }], ['describe_table', { table: 'orders' }], ['list_tables', {}]] as const) {
      expect(await run(name, { ...input, connection: 'finance' })).toEqual({
        type: 'error',
        error: `${LIMITED} (app_db): "finance" isn't one of them. The user can add it in the composer's Sources.`,
      });
    }
    expect(sf.runQuery).not.toHaveBeenCalled();
    expect(sf.listTablesChecked).not.toHaveBeenCalled();
    expect(await run('run_sql', { sql: 'SELECT 1 AS n' })).toMatchObject({ type: 'data', data: { row_count: 1 } });
    expect(await run('run_sql', { connection: 'app_db', sql: 'SELECT 1 AS n' })).toMatchObject({ type: 'data' });
    expect(pg.runQuery).toHaveBeenCalledTimes(2);
  });

  it('searches only the picked connections with list_tables and no `connection`', async () => {
    const pg = postgres();
    const { sf, run } = setup([appDb, pub], { app_db: pg, public: postgres() }, { picked: ['app_db', 'public'], unpicked: ['finance'] });
    const result = (await run('list_tables', {})) as { data: { tables: { connection: string }[] } };
    expect(new Set(result.data.tables.map((t) => t.connection))).toEqual(new Set(['app_db', 'public']));
    expect(sf.listTablesChecked).not.toHaveBeenCalled();
    expect(await run('run_sql', { connection: 'finance', sql: 'SELECT 1' })).toMatchObject({ type: 'error', error: expect.stringContaining(`${LIMITED} (app_db, public)`) });
  });

  it("refuses every SQL tool, never on the env's Snowflake login, when a queued message's pick was the deployment org's last connection", async () => {
    // An admin deleted app_db, the last connection: the section goes with it (removeConnectionFromOrgYaml).
    const orgYaml = removeConnectionFromOrgYaml('connections:\n  app_db:\n    type: postgres\n    label: App database\n    host: db.example.com\n    database: app\n    user: reader\n    auth: { mode: password, secretRef: secret:PG }\n', 'app_db');
    const org = parseOrgConfigFiles({ orgYaml }).org;
    expect(org.connections).toBeUndefined();
    const picked = pickedConnectionIdsFromMetadata({ connection_ids: ['app_db'] });
    // The SNOWFLAKE_* env client resolveRunClient gives the deployment org with no connection stored.
    const env = snowflake();
    const connections = loadRunConnections({ purpose: 'agent-run', orgId: SINGLE_ORG_ID, requesterId: 'u-1', ownerId: 'u-1' }, org, env, { picked });
    const ctx: ConnectorContext = { orgId: SINGLE_ORG_ID, connectors: { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: new Set(['snowflake', 'scoping']) }, connections, snowflakeConnection: env, signal: RUN_SIGNAL };
    const error = "None of the databases picked for this conversation (app_db) is available: they were removed or disabled. The user can pick others in the composer's Sources.";
    for (const [name, input] of [['run_sql', { sql: 'SELECT 1' }], ['describe_table', { table: 'orders' }], ['list_tables', {}]] as const) {
      expect(await snowflakeConnector.execute(name, input, ctx)).toEqual({ type: 'error', error });
      expect(await snowflakeConnector.execute(name, { ...input, connection: 'app_db' }, ctx)).toEqual({ type: 'error', error });
    }
    expect(await scopingConnector.execute('check_data_availability', { question: 'q', concepts: ['arr'] }, ctx)).toEqual({
      type: 'error',
      error: `check_data_availability looks tables up on the org's default connection only. ${error}`,
    });
    expect(env.runQuery).not.toHaveBeenCalled();
    expect(env.listTablesChecked).not.toHaveBeenCalled();
    expect(env.describeTable).not.toHaveBeenCalled();
  });
});

// semantic.yaml's retired tables in discovery: list_tables and describe_table mark one with its replacement,
// on the connection the entry names only; an unnamed entry everywhere, as the dashboard check reads it.
describe('retired tables in list_tables and describe_table', () => {
  const both = [conn('app_db', 'postgres', true), conn('replica', 'postgres')];
  const RETIRED = [{ name: 'public.orders', replacement: 'public.fct_orders', connection: 'app_db' }];
  const orders = (tables: Record<string, unknown>[], on?: string) =>
    tables.find((t) => t.table_name === 'orders' && (on === undefined || t.connection === on));

  it('marks a retired table on its connection and not on another, across connections and on one', async () => {
    const { ctx, run } = setup(both, { app_db: postgres(), replica: postgres() });
    ctx.retiredTables = RETIRED;
    const every = (await run('list_tables', {})) as { data: { tables: Record<string, unknown>[] } };
    expect(orders(every.data.tables, 'app_db')).toMatchObject({ retired: true, replacement: 'public.fct_orders' });
    expect(orders(every.data.tables, 'replica')).not.toHaveProperty('retired');
    expect(every.data.tables.filter((t) => t.retired)).toHaveLength(1);

    const onApp = (await run('list_tables', { connection: 'app_db' })) as { data: { tables: Record<string, unknown>[] }; modelData: { tables: Record<string, unknown>[] } };
    expect(orders(onApp.data.tables)).toMatchObject({ retired: true, replacement: 'public.fct_orders' });
    expect(orders(onApp.modelData.tables)).toMatchObject({ retired: true, replacement: 'public.fct_orders' });
    const onReplica = (await run('list_tables', { connection: 'replica' })) as { data: { tables: Record<string, unknown>[] } };
    expect(onReplica.data.tables.some((t) => 'retired' in t)).toBe(false);

    expect(await run('describe_table', { connection: 'app_db', table: 'public.orders' })).toMatchObject({ data: { retired: true, replacement: 'public.fct_orders' }, modelData: { retired: true } });
    expect((await run('describe_table', { connection: 'replica', table: 'public.orders' })) as { data: object }).not.toHaveProperty('data.retired');
  });

  it('marks an unnamed entry on every connection, by its name from the right, case-insensitively', async () => {
    const { ctx, run } = setup([conn('finance', 'snowflake', true), conn('app_db', 'postgres')], { app_db: postgres() });
    ctx.retiredTables = [{ name: 'ORDERS' }, { name: 'prod.marts.fct_arr' }, { name: 'billing.fct_orders' }];
    const every = (await run('list_tables', {})) as { data: { tables: Record<string, unknown>[] } };
    expect(every.data.tables.filter((t) => t.retired).map((t) => [t.connection, t.table_schema, t.table_name])).toEqual([
      ['finance', 'MARTS', 'FCT_ARR'],
      ['app_db', 'public', 'orders'],
    ]);
    // No replacement: none is made up.
    expect(orders(every.data.tables)).not.toHaveProperty('replacement');
    expect(await run('describe_table', { connection: 'finance', table: 'FCT_ARR' })).toMatchObject({ data: { retired: true } });
    expect((await run('describe_table', { connection: 'app_db', table: 'public.fct_orders' })) as { data: object }).not.toHaveProperty('data.retired');
  });

  it("marks describe_table's table as it resolved, not the bare name as written: billing.fct_orders doesn't retire public.fct_orders", async () => {
    const { ctx, run } = setup([conn('app_db', 'postgres', true)], { app_db: postgres() });
    ctx.retiredTables = [{ name: 'billing.fct_orders', replacement: 'billing.fct_orders_v2' }];
    const bare = (await run('describe_table', { table: 'fct_orders' })) as { data: object; modelData: object };
    expect(bare.data).not.toHaveProperty('retired');
    expect(bare.modelData).not.toHaveProperty('retired');
    // The schema it resolved to is the one retired: marked.
    ctx.retiredTables = [{ name: 'public.fct_orders', replacement: 'public.fct_orders_v2' }];
    expect(await run('describe_table', { table: 'fct_orders' })).toMatchObject({ data: { retired: true, replacement: 'public.fct_orders_v2' } });
  });

  it("marks a bare name on Snowflake by the schema SHOW OBJECTS found it in, not by its last part", async () => {
    // The session's schema is PROD.PUBLIC: SHOW OBJECTS finds FCT_ORDERS there.
    const connection = {
      execute: (options: { sqlText: string; complete: (err: undefined, stmt: unknown, rows: unknown[]) => void }) => {
        const rows = options.sqlText.startsWith('SHOW PARAMETERS')
          ? [{ value: '172800' }]
          : options.sqlText.startsWith('SHOW OBJECTS')
            ? [{ name: 'FCT_ORDERS', database_name: 'PROD', schema_name: 'PUBLIC', kind: 'TABLE' }]
            : [];
        queueMicrotask(() => options.complete(undefined, { getColumns: () => [] }, rows));
        return { cancel: () => {} };
      },
    };
    const ctx: ConnectorContext = { connectors: {} as never, snowflakeConnection: pooledSnowflakeClient(connection as never), signal: RUN_SIGNAL };
    ctx.retiredTables = [{ name: 'billing.fct_orders', replacement: 'billing.fct_orders_v2' }];
    expect((await snowflakeConnector.execute('describe_table', { table: 'fct_orders' }, ctx)) as { data: object }).not.toHaveProperty('data.retired');
    ctx.retiredTables = [{ name: 'public.fct_orders', replacement: 'public.fct_orders_v2' }];
    expect(await snowflakeConnector.execute('describe_table', { table: 'fct_orders' }, ctx)).toMatchObject({ data: { retired: true, replacement: 'public.fct_orders_v2' } });
  });

  it('looks a bare Snowflake name up in the session schema, not the first same-named object in the database', async () => {
    // Session in PROD.PUBLIC; PROD.BILLING.FCT_ORDERS also exists. Unscoped, SHOW OBJECTS covers the
    // whole database and may list BILLING's; IN SCHEMA lists only the current schema's, as DESCRIBE resolves it.
    const connection = {
      execute: (options: { sqlText: string; complete: (err: undefined, stmt: unknown, rows: unknown[]) => void }) => {
        const billing = { name: 'FCT_ORDERS', database_name: 'PROD', schema_name: 'BILLING', kind: 'TABLE' };
        const publicRow = { name: 'FCT_ORDERS', database_name: 'PROD', schema_name: 'PUBLIC', kind: 'TABLE' };
        const rows = options.sqlText.startsWith('SHOW PARAMETERS')
          ? [{ value: '172800' }]
          : options.sqlText.startsWith('SHOW OBJECTS')
            ? options.sqlText.endsWith(' IN SCHEMA') ? [publicRow] : [billing]
            : [];
        queueMicrotask(() => options.complete(undefined, { getColumns: () => [] }, rows));
        return { cancel: () => {} };
      },
    };
    const ctx: ConnectorContext = { connectors: {} as never, snowflakeConnection: pooledSnowflakeClient(connection as never), signal: RUN_SIGNAL };
    ctx.retiredTables = [{ name: 'billing.fct_orders', replacement: 'billing.fct_orders_v2' }];
    expect((await snowflakeConnector.execute('describe_table', { table: 'fct_orders' }, ctx)) as { data: object }).not.toHaveProperty('data.retired');
    ctx.retiredTables = [{ name: 'public.fct_orders', replacement: 'public.fct_orders_v2' }];
    expect(await snowflakeConnector.execute('describe_table', { table: 'fct_orders' }, ctx)).toMatchObject({ data: { retired: true, replacement: 'public.fct_orders_v2' } });
  });

  it('marks nothing without retired tables', async () => {
    const { run } = setup(both, { app_db: postgres(), replica: postgres() });
    const every = (await run('list_tables', {})) as { data: { tables: Record<string, unknown>[] } };
    expect(every.data.tables.some((t) => 'retired' in t || 'replacement' in t)).toBe(false);
  });
});

