import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDbtManifest } from '@/lib/onboarding/dbt-manifest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { pooledSnowflakeClient, SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { pgErrorCode } from '@/lib/warehouse/adapters/postgres';
import { QUERY_FAILED_MESSAGE } from '@/lib/warehouse/query-failure';
import { loadRunConnections } from '@/lib/warehouse/run-connections';
import type { WarehouseClient } from '@/lib/warehouse/types';
import { withConnectionTools } from '../tools/connections';
import { scopingTools } from '../tools/scoping';
import type { ConnectorContext, ConnectorType } from './types';

// Every Snowflake client's SHOWs run through its runQuery, never snowflake/connection's executeQuery.
vi.mock('@/lib/warehouse/adapters/snowflake/connection', () => ({
  executeQuery: vi.fn(),
  createConnection: vi.fn(),
  destroyConnection: vi.fn(),
}));
// The connection loaders loadRunConnections calls: a fake client for another engine's connection, any Snowflake one connects.
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({ ...(await importOriginal<object>()), connectOtherEngine: vi.fn() }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', async (importOriginal) => ({ ...(await importOriginal<object>()), resolveWarehouse: vi.fn(async () => ({})) }));
// The query history's writes and the org's warehouse limits: the real withQueryLog in between.
const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  // A draft insert reads its id back with returning().
  db: { insert: () => ({ values: (row: Record<string, unknown>) => (inserted.push(row), Object.assign(Promise.resolve(), { returning: async () => [{ id: 'draft-1' }] })) }) },
}));
// Connection health from query outcomes is query-health.test.ts's.
vi.mock('@/lib/warehouse/query-health', () => ({ trackQueryHealth: () => async () => {} }));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
const assertTableAccess = vi.hoisted(() => vi.fn(async (_log: unknown, _sql: string) => {}));
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess }));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({ admitWarehouseQuery: vi.fn(async () => {}), noteWarehouseQueryDuration: () => {} }));
const scope = vi.hoisted(() => ({ source: 'org-config' as 'org-config' | 'env', own: {} as Record<string, { database: string; schemas: string[] }> }));
vi.mock('@/lib/org-config/catalog', () => ({
  // Another connection's: its own answerCatalog, none unless a test sets one.
  getCatalogScope: async (_orgId: string, connectionId?: string) =>
    connectionId === undefined
      ? { source: scope.source, database: 'REPORTING', schemas: ['marts'] }
      : scope.own[connectionId]
        ? { source: 'org-config', ...scope.own[connectionId] }
        : { source: 'default', database: '', schemas: [] },
}));
vi.mock('../tools/github', () => ({
  executeGetMetricsDocs: vi.fn(async () => '# Metrics\n\n## 1.1 ARR (Annual Recurring Revenue)\n\nSee the cube.\n'),
  getDbtManifest: vi.fn(async () => ({
    source: 'test',
    manifest: parseDbtManifest(
      JSON.stringify({
        nodes: {
          'model.p.int_web_sessions': { resource_type: 'model', name: 'int_web_sessions', database: 'INTERMEDIATE', schema: 'WEB', fqn: ['p', 'int_web_sessions'] },
        },
      }),
    ),
  })),
}));

const { scopingConnector } = await import('./scoping');
const { RunConnections } = await import('@/lib/warehouse/run-connections');
const { executeGetMetricsDocs, getDbtManifest } = await import('../tools/github');
const { connectOtherEngine } = await import('@/lib/warehouse/saved-sql');
const { admitWarehouseQuery } = await import('@/lib/warehouse/warehouse-limits');
const { WarehouseLimitError } = await import('@/lib/warehouse/query-errors');
const { executeQuery } = await import('@/lib/warehouse/adapters/snowflake/connection');

// The scope check's catalog: one marts table with an ARR column, and nothing about web sessions.
const showQuery = vi.spyOn(SnowflakeClient.prototype, 'runQuery').mockImplementation(async (sql) => ({
  columns: [],
  rows: sql.startsWith('SHOW OBJECTS')
    ? [{ name: 'CUBE_ACCOUNTS_DAILY', schema_name: 'MARTS', kind: 'VIEW' }]
    : sql.startsWith('SHOW COLUMNS')
      ? [{ table_name: 'CUBE_ACCOUNTS_DAILY', schema_name: 'MARTS', column_name: 'METRIC_ARR' }]
      : [],
  truncated: false,
  usage: { durationMs: 1 },
}));

const ORG = 'org-a';
const ctx = (...enabled: ConnectorType[]): ConnectorContext => ({
  orgId: ORG,
  connectors: { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: new Set<ConnectorType>(['scoping', ...enabled]) },
  snowflakeConnection: pooledSnowflakeClient({} as never),
});
const check = async (concepts: string[], context: ConnectorContext) => {
  const result = await scopingConnector.execute('check_data_availability', { question: 'q', concepts }, context);
  return result.type === 'data' ? (result.data as { verdict: string; matched: unknown[] }) : result;
};

beforeEach(() => {
  scope.source = 'org-config';
  scope.own = {};
  vi.mocked(executeGetMetricsDocs).mockClear();
  vi.mocked(getDbtManifest).mockClear();
  vi.mocked(admitWarehouseQuery).mockReset().mockResolvedValue(undefined);
  inserted.length = 0;
});

describe('check_data_availability, as the scoping connector runs it', () => {
  it('matches concepts with the metrics doc synonyms when the dbt tools are on', async () => {
    expect(await check(['annual recurring revenue'], ctx('dbt'))).toMatchObject({ verdict: 'available', matched: [{ matched_via: 'ARR' }] });
    expect(executeGetMetricsDocs).toHaveBeenCalledWith(ORG, { topics: undefined });
  });

  it('reads no metrics doc without the dbt tools', async () => {
    expect(await check(['annual recurring revenue'], ctx())).toMatchObject({ verdict: 'unavailable' });
    expect(executeGetMetricsDocs).not.toHaveBeenCalled();
  });

  it('looks missing items up in the dbt manifest when dbt lineage is on', async () => {
    expect(await check(['web sessions'], ctx('dbt', 'dbt-lineage'))).toMatchObject({ verdict: 'upstream_only', upstream_checked: true });
    expect(getDbtManifest).toHaveBeenCalledWith(ORG);
  });

  it('reads no manifest without dbt lineage', async () => {
    expect(await check(['web sessions'], ctx('dbt'))).toMatchObject({ verdict: 'unavailable' });
    expect(getDbtManifest).not.toHaveBeenCalled();
  });
});

describe('check_data_availability on a default connection of another engine', () => {
  const postgres = { id: 'app_db', label: 'App database', type: 'postgres' as const, dialect: 'postgres' as const, default: true, scope: ['marts'] };
  function postgresRun(client: Partial<WarehouseClient> = {}) {
    const fake: WarehouseClient = {
      listTables: vi.fn(async () => [{ schema: 'marts', name: 'orders', kind: 'TABLE' as const }]),
      listSchemas: vi.fn(async () => ({ schemas: [{ name: 'marts', tableCount: 1 }], complete: true })),
      describeTable: vi.fn(async (table) => ({ table, columns: [{ name: 'ordered_on', type: 'date', nullable: false }] })),
      runQuery: vi.fn(async () => ({ columns: ['latest'], rows: [{ latest: '2026-11-27' }], truncated: false, usage: { durationMs: 1 } })),
      snapshot: vi.fn(),
      close: vi.fn(async () => {}),
      errorCode: pgErrorCode,
      ...client,
    };
    const connectOther = vi.fn(async () => fake);
    const connections = new RunConnections([postgres], { defaultSnowflake: null, connectSnowflake: async () => null, connectOther });
    const context: ConnectorContext = { ...ctx(), snowflakeConnection: undefined, connections };
    return { fake, connectOther, context };
  }

  it("reads the Postgres default's catalog through its adapter and reports freshness, with no Snowflake client", async () => {
    const { fake, connectOther, context } = postgresRun();
    const result = await scopingConnector.execute('check_data_availability', { question: 'orders this week', candidate_tables: ['orders'] }, context);
    expect(result).toEqual({
      type: 'data',
      data: { verdict: 'available', matched: [{ table: 'marts.orders', matched_on: 'orders', kind: 'table', freshness: { column: 'ordered_on', latest: '2026-11-27' } }], missing: [] },
    });
    expect(connectOther).toHaveBeenCalledWith('app_db');
    expect(fake.runQuery).toHaveBeenCalledWith('SELECT MAX("ordered_on") AS latest FROM "marts"."orders"', expect.objectContaining({ maxRows: 1 }));
    // What is left of the freshness budget: the metadata deadline, less the time already spent.
    expect(vi.mocked(fake.runQuery).mock.calls[0][1].timeoutMs).toBeGreaterThan(0);
    expect(vi.mocked(fake.runQuery).mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(60_000);
  });

  it("passes the run's signal to every lookup, so a stopped run cancels them", async () => {
    const { fake, context } = postgresRun();
    const run = new AbortController();
    await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, { ...context, signal: run.signal });
    expect(fake.listTables).toHaveBeenCalledWith({}, { timeoutMs: 60_000, signal: run.signal });
    expect(vi.mocked(fake.runQuery).mock.calls[0][1]).toMatchObject({ signal: run.signal });
  });

  it("returns the connection's error when it can't connect", async () => {
    const { context } = postgresRun();
    const connections = new RunConnections([postgres], { defaultSnowflake: null, connectSnowflake: async () => null, connectOther: async () => Promise.reject(new Error('ECONNREFUSED')) });
    const result = await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, { ...context, connections });
    expect(result).toEqual({ type: 'error', error: 'Connection "app_db" (App database) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.' });
  });

  // A failed listing is worded on the default's own engine's rule. Snowflake's rule would read every
  // Postgres error as not the SQL's, so the permission error below would turn generic.
  it("words a failed listing on the Postgres default's rule: its own SQL error readable but redacted, a login or network failure generic", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // As the adapter's wrapQueryError throws them: our message, the driver's error as the cause.
    const wrapped = (message: string, code: string) => new Error(`Query execution failed: ${message}`, { cause: Object.assign(new Error(message), { code }) });
    const cases = [
      [wrapped('permission denied for schema marts: user "svc_reader"', '42501'), 'Query execution failed: permission denied for schema marts: user "[redacted]"', 'SQLSTATE 42501'],
      [wrapped('password authentication failed for user "svc_reader"', '28P01'), QUERY_FAILED_MESSAGE, 'SQLSTATE 28P01'],
      [wrapped('connect ECONNREFUSED 10.0.0.7:5432', 'ECONNREFUSED'), QUERY_FAILED_MESSAGE, 'code ECONNREFUSED'],
    ] as const;
    for (const [failure, error, code] of cases) {
      const { context } = postgresRun({ listTables: vi.fn(async () => Promise.reject(failure)) });
      const result = await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, context);
      expect(result).toEqual({ type: 'data', data: { verdict: 'error', matched: [], missing: [], error } });
      expect(logged).toHaveBeenLastCalledWith(`[check_data_availability] catalog listing failed: ${code}`);
    }
    logged.mockRestore();
  });

  // The MAX() reads the customer's table, so it is in the org's query history; the lookups are metadata.
  it("records each freshness query in the org's query history, as the run's on the default connection, and no lookup", async () => {
    const { context } = postgresRun();
    await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, { ...context, userId: 'user-1', runId: 'run-1' });
    expect(admitWarehouseQuery).toHaveBeenCalledWith(ORG);
    expect(inserted).toEqual([
      expect.objectContaining({ orgId: ORG, userId: 'user-1', runId: 'run-1', purpose: 'agent-run', connectionId: 'app_db', sqlText: 'SELECT MAX("ordered_on") AS latest FROM "marts"."orders"', rowCount: 1, errorCode: null }),
    ]);
  });

  // Under the engine's own code, as its adapter reads it. Snowflake's rule recorded this one as 'code 42P01'.
  it("records a failed freshness query under the Postgres default's own error code", async () => {
    // As the adapter's wrapQueryError throws it: our message, the driver's error as the cause.
    const failure = new Error('Query execution failed: relation "marts.orders" does not exist', { cause: Object.assign(new Error('relation "marts.orders" does not exist'), { code: '42P01' }) });
    const { context } = postgresRun({ runQuery: vi.fn(async () => Promise.reject(failure)) });
    await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, context);
    expect(inserted).toEqual([
      expect.objectContaining({ connectionId: 'app_db', sqlText: 'SELECT MAX("ordered_on") AS latest FROM "marts"."orders"', rowCount: null, errorCode: 'SQLSTATE 42P01' }),
    ]);
  });

  // The MAX() reads the table, so the org's tableAccess rules apply to it as to run_sql.
  it("checks them against the user's table access: refused, the query doesn't run and its freshness says why", async () => {
    const { TableAccessRefusedError } = await import('@/lib/warehouse/table-access');
    assertTableAccess.mockRejectedValueOnce(new TableAccessRefusedError('the member role may not read app.marts.orders on connection "app_db" (tableAccess denies *.marts.orders)'));
    const { fake, context } = postgresRun();
    const result = await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, { ...context, userId: 'user-1' });
    expect(result).toMatchObject({
      data: { verdict: 'available', matched: [{ table: 'marts.orders', freshness: { column: 'ordered_on', error: 'Not read: Table access refused: the member role may not read app.marts.orders on connection "app_db" (tableAccess denies *.marts.orders)' } }] },
    });
    expect(assertTableAccess).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, userId: 'user-1', connectionId: 'app_db' }), 'SELECT MAX("ordered_on") AS latest FROM "marts"."orders"');
    expect(fake.runQuery).not.toHaveBeenCalled();
  });

  it("counts them against the org's warehouse limits: over one, the query doesn't run, its freshness says why, and the verdict stands", async () => {
    const message = 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.';
    vi.mocked(admitWarehouseQuery).mockRejectedValue(new WarehouseLimitError('warehouseQueriesPerHour', message));
    const { fake, context } = postgresRun();
    const result = await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, { ...context, runId: 'run-1' });
    expect(result).toEqual({
      type: 'data',
      data: { verdict: 'available', matched: [{ table: 'marts.orders', matched_on: 'orders', kind: 'table', freshness: { column: 'ordered_on', error: `Not read: ${message}` } }], missing: [] },
    });
    expect(fake.runQuery).not.toHaveBeenCalled();
    expect(inserted).toEqual([expect.objectContaining({ orgId: ORG, runId: 'run-1', purpose: 'agent-run', connectionId: 'app_db', errorCode: 'refused-by-limit' })]);
  });

  it('refuses, reading nothing, without catalog.answerSurface: the ANSWER_SURFACE_* env names Snowflake objects', async () => {
    scope.source = 'env';
    const { connectOther, context } = postgresRun();
    const result = await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'] }, context);
    expect(result).toMatchObject({ type: 'error', error: expect.stringContaining('catalog.answerSurface') });
    expect(connectOther).not.toHaveBeenCalled();
  });

  it("refuses another connection that names nothing it answers from, connecting to nothing", async () => {
    const snowflake = { ...postgres, id: 'finance', type: 'snowflake' as const, dialect: 'snowflake' as const };
    const connectOther = vi.fn();
    const connections = new RunConnections([snowflake, { ...postgres, default: false, scope: [] }], { defaultSnowflake: null, connectSnowflake: async () => null, connectOther });
    const result = await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'], connection: 'app_db' }, { ...ctx(), connections });
    expect(result).toEqual({ type: 'error', error: 'check_data_availability can\'t check "app_db": it names no schemas, datasets or databases it answers from. An org admin can set them in Settings → Databases.' });
    expect(connectOther).not.toHaveBeenCalled();
  });

  it('checks another connection on its own answerCatalog when it has one, whatever its settings name', async () => {
    scope.own.app_db = { database: 'app', schemas: ['marts'] };
    const snowflake = { ...postgres, id: 'finance', type: 'snowflake' as const, dialect: 'snowflake' as const };
    const connectOther = vi.fn(async () => postgresRun().fake);
    const connections = new RunConnections([snowflake, { ...postgres, default: false, scope: [] }], { defaultSnowflake: null, connectSnowflake: async () => null, connectOther });
    const result = await scopingConnector.execute('check_data_availability', { question: 'q', candidate_tables: ['orders'], connection: 'app_db' }, { ...ctx(), connections });
    expect(result).toMatchObject({ type: 'data', data: { verdict: 'available', matched: [{ table: 'marts.orders' }] } });
    expect(connectOther).toHaveBeenCalledWith('app_db');
  });

  it('keeps the SHOW path on a Snowflake default when the run has connections', async () => {
    const snowflake = { ...postgres, id: 'finance', type: 'snowflake' as const, dialect: 'snowflake' as const };
    const connectOther = vi.fn();
    const connections = new RunConnections([snowflake, { ...postgres, default: false }], { defaultSnowflake: null, connectSnowflake: async () => null, connectOther });
    expect(await check(['annual recurring revenue'], { ...ctx('dbt'), connections })).toMatchObject({ verdict: 'available', matched: [{ table: 'CUBE_ACCOUNTS_DAILY', matched_via: 'ARR' }] });
    expect(connectOther).not.toHaveBeenCalled();
  });
});

// A conversation limited to the connections picked in the composer: the lookups run on the org's
// default connection, of whatever engine, on its own path (SHOW on Snowflake, the adapter on another), and
// only when that one was picked. Never one engine's lookups against the answer surface of another's.
describe('check_data_availability in a conversation limited to picked connections', () => {
  const finance = (isDefault: boolean) => `  finance:
    type: snowflake
    label: Finance
    description: The finance warehouse.
    default: ${isDefault}
    account: a
    username: u
    warehouse: w
    database: REPORTING
    schema: MARTS
    auth: { mode: pat, secretRef: secret:SF }
`;
  const appDb = (isDefault: boolean) => `  app_db:
    type: postgres
    label: App database
    description: The live app database.
    default: ${isDefault}
    host: db.example.com
    database: app
    user: reader
    schemas: [marts]
    auth: { mode: password, secretRef: secret:PG }
`;
  const publicData = `  public:
    type: bigquery
    label: Public data
    description: Public datasets.
    projectId: my-billing
    location: US
    datasets: [marts]
    auth: { mode: service-account-json, secretRef: secret:BQ }
`;
  const snowflakeDefault = `connections:\n${finance(true)}${appDb(false)}${publicData}`;
  const postgresDefault = `connections:\n${finance(false)}${appDb(true)}${publicData}`;
  // In the words a call naming the org's default gets, so the user learns to add it in Sources.
  const refusal = (picked: string[], orgDefault: string) => ({
    type: 'error',
    error: `check_data_availability looks tables up on the org's default connection only. ${
      picked[0] === 'gone'
        ? `None of the databases picked for this conversation (gone) is available: they were removed or disabled. The user can pick others in the composer's Sources.`
        : `This conversation is limited to the databases picked in the composer (${picked.join(', ')}): "${orgDefault}" isn't one of them. The user can add it in the composer's Sources.`
    }`,
  });

  // The run for `picked` (undefined: nothing picked), as run.ts loads it. `client`: the run's Snowflake client
  // records that it is finance, records no connection, or there is none. `show` spies on its SHOWs.
  function run(orgYaml: string, picked: string[] | undefined, client: 'finance' | 'unrecorded' | 'none' = 'finance') {
    const snowflakeConnection = client === 'none' ? undefined : new SnowflakeClient({} as never, true, client === 'finance' ? 'finance' : undefined);
    // Its runQuery is the prototype's showQuery, which vi.spyOn would return as is, shared by every client:
    // an own method in front of it gets this client a spy of its own.
    if (snowflakeConnection) snowflakeConnection.runQuery = SnowflakeClient.prototype.runQuery.bind(snowflakeConnection);
    const show = snowflakeConnection ? vi.spyOn(snowflakeConnection, 'runQuery') : vi.fn();
    const org = parseOrgConfigFiles({ orgYaml }).org;
    const connections = loadRunConnections({ purpose: 'agent-run', orgId: ORG, requesterId: 'u', ownerId: 'u' }, org, snowflakeConnection ?? null, { picked });
    const context: ConnectorContext = { ...ctx('dbt'), snowflakeConnection, connections };
    return { context, show };
  }
  const postgresLookup = (context: ConnectorContext) => scopingConnector.execute('check_data_availability', { question: 'orders this week', candidate_tables: ['orders'] }, context);

  beforeEach(() => {
    const fake: WarehouseClient = {
      listTables: vi.fn(async () => [{ schema: 'marts', name: 'orders', kind: 'TABLE' as const }]),
      listSchemas: vi.fn(async () => ({ schemas: [{ name: 'marts', tableCount: 1 }], complete: true })),
      describeTable: vi.fn(async (table) => ({ table, columns: [{ name: 'ordered_on', type: 'date', nullable: false }] })),
      runQuery: vi.fn(async () => ({ columns: ['latest'], rows: [{ latest: '2026-11-27' }], truncated: false, usage: { durationMs: 1 } })),
      snapshot: vi.fn(),
      close: vi.fn(async () => {}),
      errorCode: pgErrorCode,
    };
    vi.mocked(connectOtherEngine).mockReset().mockResolvedValue({ client: fake } as never);
  });

  it("runs the adapter's lookups on a picked Postgres default, with or without a Snowflake client, and no SHOW", async () => {
    for (const client of ['finance', 'none'] as const) {
      vi.mocked(connectOtherEngine).mockClear();
      const { context, show } = run(postgresDefault, ['app_db'], client);
      expect(context.connections?.limited).toBe(true);
      expect(await postgresLookup(context)).toMatchObject({ type: 'data', data: { verdict: 'available', matched: [{ table: 'marts.orders', freshness: { latest: '2026-11-27' } }] } });
      expect(connectOtherEngine).toHaveBeenCalledWith(ORG, 'app_db', undefined);
      expect(show).not.toHaveBeenCalled();
    }
  });

  it('refuses on an unpicked Postgres default with a picked Snowflake connection and its client, running no SHOW', async () => {
    for (const picked of [['finance'], ['finance', 'public'], ['gone']]) {
      const { context, show } = run(postgresDefault, picked);
      expect(await check(['annual recurring revenue'], context)).toEqual(refusal(picked, 'app_db'));
      expect(await postgresLookup(context)).toEqual(refusal(picked, 'app_db'));
      expect(show).not.toHaveBeenCalled();
    }
    expect(connectOtherEngine).not.toHaveBeenCalled();
  });

  it("runs SHOW on a picked Snowflake default, whether or not its client records the connection, and refuses when it isn't picked", async () => {
    for (const client of ['finance', 'unrecorded'] as const) {
      const { context, show } = run(snowflakeDefault, ['finance', 'app_db'], client);
      expect(await check(['annual recurring revenue'], context)).toMatchObject({ verdict: 'available', matched: [{ table: 'CUBE_ACCOUNTS_DAILY', matched_via: 'ARR' }] });
      expect(show).toHaveBeenCalled();
    }
    for (const picked of [['app_db'], ['app_db', 'public'], ['gone']]) {
      const { context, show } = run(snowflakeDefault, picked);
      expect(await check(['annual recurring revenue'], context)).toEqual(refusal(picked, 'finance'));
      expect(show).not.toHaveBeenCalled();
    }
    expect(connectOtherEngine).not.toHaveBeenCalled();
  });

  // A first pick with its own catalog stands in for the unpicked default, checked on that catalog on its own engine's path.
  it("checks the first pick on its own catalog when the org's default isn't picked, never on the default's", async () => {
    const answerCatalog = (database: string, schema: string) => `    answerCatalog:\n      answerSurface: { database: ${database}, schemas: [${schema}] }\n`;
    scope.own.app_db = { database: 'app', schemas: ['marts'] };
    const appDbCataloged = `connections:\n${finance(true)}${appDb(false).replace('    auth:', `${answerCatalog('app', 'marts')}    auth:`)}${publicData}`;
    for (const picked of [['app_db'], ['app_db', 'public']]) {
      vi.mocked(connectOtherEngine).mockClear();
      const { context, show } = run(appDbCataloged, picked);
      expect(context.connections?.orgDefaultRefusal).toBeUndefined();
      expect(await postgresLookup(context)).toMatchObject({ type: 'data', data: { verdict: 'available', matched: [{ table: 'marts.orders', freshness: { latest: '2026-11-27' } }] } });
      expect(connectOtherEngine).toHaveBeenCalledWith(ORG, 'app_db', undefined);
      expect(show).not.toHaveBeenCalled();
    }
    // A Snowflake pick: SHOW on its own client, not the run's, which is the org default's.
    scope.own.finance = { database: 'REPORTING', schemas: ['MARTS'] };
    vi.mocked(connectOtherEngine).mockClear();
    const financeCataloged = `connections:\n${finance(false).replace('    auth:', `${answerCatalog('REPORTING', 'MARTS')}    auth:`)}${appDb(true)}${publicData}`;
    const { context, show } = run(financeCataloged, ['finance']);
    expect(await check(['annual recurring revenue'], context)).toMatchObject({ verdict: 'available', matched: [{ table: 'CUBE_ACCOUNTS_DAILY', matched_via: 'ARR' }] });
    expect(show).not.toHaveBeenCalled();
    expect(connectOtherEngine).not.toHaveBeenCalled();
  });

  // The tool the model sees offers the second pick, whose catalog the prompt lists under it, and a call naming it checks it.
  it('offers the other pick as connection when the first stands in for the default, and checks the one a call names', async () => {
    const answerCatalog = (database: string, schema: string) => `    answerCatalog:\n      answerSurface: { database: ${database}, schemas: [${schema}] }\n`;
    scope.own.app_db = { database: 'app', schemas: ['marts'] };
    scope.own.ops = { database: 'ops', schemas: ['marts'] };
    const ops = appDb(false).replace('  app_db:', '  ops:').replace('    auth:', `${answerCatalog('ops', 'marts')}    auth:`);
    const orgYaml = `connections:\n${finance(true)}${appDb(false).replace('    auth:', `${answerCatalog('app', 'marts')}    auth:`)}${ops}`;
    const { context } = run(orgYaml, ['app_db', 'ops']);
    const runConnections = context.connections!;
    const [tool] = withConnectionTools(scopingTools, runConnections.list, { orgDefaultRefusal: runConnections.orgDefaultRefusal, pickedDefaultCatalog: runConnections.pickedDefaultCatalog });
    expect(tool.input_schema.properties).toMatchObject({ connection: { enum: ['app_db', 'ops'] } });
    for (const id of ['ops', 'app_db']) {
      vi.mocked(connectOtherEngine).mockClear();
      const result = await scopingConnector.execute('check_data_availability', { question: 'orders this week', candidate_tables: ['orders'], connection: id }, context);
      expect(result, id).toMatchObject({ type: 'data', data: { verdict: 'available' } });
      expect(vi.mocked(connectOtherEngine).mock.calls, id).toEqual([[ORG, id, undefined]]);
    }
  });

  // `connection` names another of the run's connections, checked across what it answers from (its own
  // configured schemas, datasets or databases), on its own engine's path; one that isn't the run's is refused.
  describe('naming another connection', () => {
    const named = (connection: string, context: ConnectorContext, input: Record<string, unknown> = { candidate_tables: ['orders'] }) =>
      scopingConnector.execute('check_data_availability', { question: 'orders this week', ...input, connection }, context);
    const unpicked = (picked: string[], id: string) => ({
      type: 'error',
      error: `This conversation is limited to the databases picked in the composer (${picked.join(', ')}): "${id}" isn't one of them. The user can add it in the composer's Sources.`,
    });

    it("checks another engine's connection through its adapter, on what it answers from, with freshness logged on it, and no SHOW", async () => {
      for (const [id, picked] of [['app_db', undefined], ['public', undefined], ['app_db', ['finance', 'app_db']]] as const) {
        vi.mocked(connectOtherEngine).mockClear();
        inserted.length = 0;
        const { context, show } = run(snowflakeDefault, picked as string[] | undefined);
        expect(await named(id, { ...context, runId: 'run-1' })).toEqual({
          type: 'data',
          data: { verdict: 'available', matched: [{ table: 'marts.orders', matched_on: 'orders', kind: 'table', freshness: { column: 'ordered_on', latest: '2026-11-27' } }], missing: [] },
        });
        expect(connectOtherEngine).toHaveBeenCalledWith(ORG, id, undefined);
        expect(show).not.toHaveBeenCalled();
        expect(inserted).toEqual([expect.objectContaining({ runId: 'run-1', purpose: 'agent-run', connectionId: id })]);
      }
    });

    it("checks another Snowflake connection with SHOW on its own client, in its database.schema, without the run's", async () => {
      showQuery.mockClear();
      const stop = new AbortController();
      const { context } = run(postgresDefault, undefined, 'none');
      expect(await named('finance', { ...context, signal: stop.signal }, { concepts: ['annual recurring revenue'] })).toMatchObject({ type: 'data', data: { verdict: 'available', matched: [{ table: 'CUBE_ACCOUNTS_DAILY', matched_via: 'ARR' }] } });
      expect(showQuery.mock.calls.map((c) => c[0])).toEqual(['SHOW OBJECTS IN SCHEMA REPORTING.MARTS', 'SHOW SEMANTIC VIEWS IN SCHEMA REPORTING.MARTS', 'SHOW COLUMNS IN SCHEMA REPORTING.MARTS']);
      // Each SHOW: up to Snowflake's own 10,000 rows, the metadata deadline, and the run's signal.
      for (const [, options] of showQuery.mock.calls) expect(options).toEqual({ maxRows: 10_000, timeoutMs: 60_000, signal: stop.signal });
      expect(executeQuery).not.toHaveBeenCalled();
      expect(connectOtherEngine).not.toHaveBeenCalled();
    });

    it("checks another Snowflake connection's own answerCatalog, not its settings' database.schema", async () => {
      showQuery.mockClear();
      scope.own.finance = { database: 'ANALYTICS', schemas: ['CORE', 'FINANCE'] };
      const { context } = run(postgresDefault, undefined, 'none');
      await named('finance', context, { concepts: ['annual recurring revenue'] });
      expect(showQuery.mock.calls.map((c) => c[0])).toEqual([
        'SHOW OBJECTS IN SCHEMA ANALYTICS.CORE',
        'SHOW OBJECTS IN SCHEMA ANALYTICS.FINANCE',
        'SHOW SEMANTIC VIEWS IN SCHEMA ANALYTICS.CORE',
        'SHOW SEMANTIC VIEWS IN SCHEMA ANALYTICS.FINANCE',
        'SHOW COLUMNS IN SCHEMA ANALYTICS.CORE',
        'SHOW COLUMNS IN SCHEMA ANALYTICS.FINANCE',
      ]);
    });

    // The log says where to fix a name SHOW can't take, the connection's settings when it has no answerCatalog.
    it("sends no SHOW for another Snowflake connection's name that isn't a Snowflake name, and logs where it is set", async () => {
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const [orgYaml, own, namesFrom] of [
        [postgresDefault.replace('schema: MARTS', 'schema: MARTS-2'), undefined, "connections.finance's database and schema settings"],
        [postgresDefault, { database: 'ANALYTICS', schemas: ['CORE', 'sales v2'] }, 'connections.finance.answerCatalog'],
      ] as const) {
        showQuery.mockClear();
        warned.mockClear();
        scope.own = own ? { finance: { database: own.database, schemas: [...own.schemas] } } : {};
        const { context } = run(orgYaml, undefined, 'none');
        expect(await named('finance', context, { concepts: ['annual recurring revenue'] })).toMatchObject({ type: 'data', data: { verdict: 'error' } });
        expect(showQuery).not.toHaveBeenCalled();
        expect(warned).toHaveBeenCalledWith(`[check_data_availability] SHOW OBJECTS not sent: the database or a schema set in ${namesFrom} is not a Snowflake name`);
      }
      warned.mockRestore();
      logged.mockRestore();
    });

    it("names the connection, not prod marts, in what is missing and in the stored data-team draft", async () => {
      const { context } = run(snowflakeDefault, undefined);
      const result = await named('app_db', { ...context, userId: 'user-1', runId: 'run-1' }, { candidate_tables: ['orders', 'refunds'], concepts: ['web sessions'] });
      const description = [
        '**Request**',
        'orders this week',
        '',
        '**Not available in `app_db` (App database)**',
        '- refunds — Not found in `app_db` (App database).',
        '- web sessions — No matching table, column, or description found in `app_db` (App database).',
        '',
        '**Closest existing in `app_db` (App database)**',
        '- `marts.orders` (table)',
        '',
        'Note: this reflects `app_db` (App database) only; dbt models were not checked.',
      ].join('\n');
      expect(result).toMatchObject({
        type: 'data',
        data: {
          verdict: 'partial',
          missing: [
            { concept_or_table: 'refunds', reason: 'Not found in `app_db` (App database).' },
            { concept_or_table: 'web sessions', reason: 'No matching table, column, or description found in `app_db` (App database).' },
          ],
          data_team_request: { title: 'Data request: orders this week', description, draft_id: 'draft-1' },
        },
      });
      expect(inserted).toContainEqual(expect.objectContaining({ runId: 'run-1', userId: 'user-1', title: 'Data request: orders this week', description }));
      expect(description).not.toMatch(/prod.marts/);
    });

    it("looks nothing up in the dbt manifest there: its marts are the default's", async () => {
      const { context } = run(snowflakeDefault, undefined);
      const lineage: ConnectorContext = { ...context, connectors: { ...context.connectors, enabled: new Set<ConnectorType>(['scoping', 'dbt', 'dbt-lineage']) } };
      expect(await named('app_db', lineage, { concepts: ['web sessions'] })).toMatchObject({ type: 'data', data: { verdict: 'unavailable' } });
      expect(getDbtManifest).not.toHaveBeenCalled();
    });

    it("is the default's check when it names the default", async () => {
      const { context, show } = run(snowflakeDefault, undefined);
      expect(await named('finance', context, { concepts: ['annual recurring revenue'] })).toMatchObject({ type: 'data', data: { verdict: 'available', matched: [{ matched_via: 'ARR' }] } });
      expect(show).toHaveBeenCalled();
      expect(connectOtherEngine).not.toHaveBeenCalled();
    });

    it("refuses a connection the conversation didn't pick, or the org doesn't have, reading nothing", async () => {
      const cases: [string[] | undefined, string, unknown][] = [
        [['finance', 'app_db'], 'public', unpicked(['finance', 'app_db'], 'public')],
        // One pick: `connection` isn't offered, but naming another is still refused.
        [['finance'], 'app_db', unpicked(['finance'], 'app_db')],
        [['finance', 'app_db'], 'nope', { type: 'error', error: 'No connection "nope". Use one of: finance, app_db.' }],
        [undefined, 'nope', { type: 'error', error: 'No connection "nope". Use one of: finance, app_db, public.' }],
      ];
      for (const [picked, id, refusal] of cases) {
        const { context, show } = run(snowflakeDefault, picked);
        expect(await named(id, context), `${picked} ${id}`).toEqual(refusal);
        expect(show).not.toHaveBeenCalled();
      }
      expect(connectOtherEngine).not.toHaveBeenCalled();
    });
  });

  it("is unchanged when nothing limits the run: nothing picked, or every connection picked, runs on the org's default", async () => {
    for (const picked of [undefined, ['finance', 'app_db', 'public']]) {
      const pg = run(postgresDefault, picked);
      expect(pg.context.connections?.limited).toBe(false);
      expect(await postgresLookup(pg.context)).toMatchObject({ type: 'data', data: { verdict: 'available', matched: [{ table: 'marts.orders' }] } });
      expect(pg.show).not.toHaveBeenCalled();
      const sf = run(snowflakeDefault, picked);
      expect(sf.context.connections?.limited).toBe(false);
      expect(await check(['annual recurring revenue'], sf.context)).toMatchObject({ verdict: 'available', matched: [{ matched_via: 'ARR' }] });
      expect(sf.show).toHaveBeenCalled();
    }
    expect(connectOtherEngine).toHaveBeenCalledTimes(2);
  });
});
