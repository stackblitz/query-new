import { describe, expect, it, vi } from 'vitest';
import { removeConnectionFromOrgYaml } from '@/lib/org-config/connection-yaml';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import type { SnowflakeClient } from './adapters/snowflake';
import {
  ConnectionToolError,
  RunConnections,
  loadRunConnections,
  parsePickedConnectionIds,
  pickedConnectionIdsFromMetadata,
  orgBeforePicks,
  pickedDefaultCatalog,
  pickedFromCount,
  pickedWithoutOrgDefault,
  runConnectionList,
  withPickedConnections,
  type RunConnectionsDeps,
} from './run-connections';
import type { WarehouseClient } from './types';

// loadRunConnections' Snowflake logins: no test here logs in.
const resolveWarehouse = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));

const SNOWFLAKE = `  finance:
    type: snowflake
    label: Finance
    description: The finance warehouse.
    default: true
    account: a
    username: u
    warehouse: w
    database: REPORTING
    schema: MARTS
    auth: { mode: pat, secretRef: secret:SF }
`;
const POSTGRES = `  app_db:
    type: postgres
    label: App database
    description: The live app database.
    host: db.example.com
    database: app
    user: reader
    schemas: [public, billing]
    auth: { mode: password, secretRef: secret:PG }
`;
const BIGQUERY = `  public:
    type: bigquery
    label: Public data
    description: Public datasets.
    projectId: my-billing
    location: US
    datasets: [bigquery-public-data.samples, marts]
    auth: { mode: service-account-json, secretRef: secret:BQ }
`;
const MARIADB = `  shop:
    type: mysql
    label: Shop
    description: The shop.
    enabled: false
    flavor: mariadb
    host: shop.example.com
    user: reader
    databases: [shop]
    auth: { mode: password, secretRef: secret:MY }
`;

const org = (...entries: string[]) => parseOrgConfigFiles({ orgYaml: `connections:\n${entries.join('')}` }).org;

const client = (name: string): WarehouseClient =>
  Object.assign(
    { runQuery: vi.fn(), errorCode: vi.fn(), listTables: vi.fn(), listSchemas: vi.fn(), describeTable: vi.fn(), snapshot: vi.fn(), close: vi.fn(async () => {}) },
    { toString: () => name },
  );

function deps(overrides: Partial<RunConnectionsDeps> = {}): RunConnectionsDeps {
  return {
    defaultSnowflake: client('default-snowflake') as unknown as SnowflakeClient,
    connectSnowflake: vi.fn(async (id: string) => client(`snowflake:${id}`) as unknown as SnowflakeClient),
    connectOther: vi.fn(async (id: string) => client(`other:${id}`)),
    ...overrides,
  };
}

describe('runConnectionList', () => {
  it('lists the enabled connections, default first, with their dialect and answer surface', () => {
    expect(runConnectionList(org(POSTGRES, BIGQUERY, SNOWFLAKE, MARIADB))).toEqual([
      { id: 'finance', label: 'Finance', type: 'snowflake', dialect: 'snowflake', description: 'The finance warehouse.', default: true, scope: ['REPORTING.MARTS'] },
      { id: 'app_db', label: 'App database', type: 'postgres', dialect: 'postgres', description: 'The live app database.', default: false, scope: ['public', 'billing'] },
      { id: 'public', label: 'Public data', type: 'bigquery', dialect: 'bigquery', description: 'Public datasets.', default: false, scope: ['bigquery-public-data.samples', 'marts'] },
    ]);
  });

  it("lists another connection's answerCatalog surface instead of its settings', as its engine names it", () => {
    const withCatalog = (entry: string, catalog: string) => entry.replace(/\n$/, `\n    answerCatalog:\n      answerSurface: ${catalog}\n`);
    const cfg = parseOrgConfigFiles({
      orgYaml: `connections:\n${SNOWFLAKE}${withCatalog(POSTGRES, '{ database: app, schemas: [marts] }')}${withCatalog(BIGQUERY, '{ database: data-proj, schemas: [events, marts] }')}`,
    });
    expect(runConnectionList(cfg.org).map((c) => [c.id, c.scope])).toEqual([
      ['finance', ['REPORTING.MARTS']],
      ['app_db', ['marts']],
      ['public', ['data-proj.events', 'data-proj.marts']],
    ]);
    // A pick promoted to default keeps its own: the top-level catalog is the org's default's.
    expect(runConnectionList(withPickedConnections(cfg, ['public', 'app_db'])!.org).map((c) => [c.id, c.default, c.scope])).toEqual([
      ['app_db', true, ['marts']],
      ['public', false, ['data-proj.events', 'data-proj.marts']],
    ]);
  });

  it('reads a warehouse section as its one Snowflake connection, and nothing stored as none', () => {
    const legacy = parseOrgConfigFiles({
      orgYaml: 'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:SF }\n',
    }).org;
    expect(runConnectionList(legacy)).toMatchObject([{ id: 'warehouse', type: 'snowflake', default: true }]);
    expect(runConnectionList(undefined)).toEqual([]);
  });
});

describe('RunConnections', () => {
  const both = () => runConnectionList(org(SNOWFLAKE, POSTGRES, BIGQUERY));

  it("reuses the run's Snowflake client for a Snowflake default, and connects another engine once per run", async () => {
    const d = deps();
    const connections = new RunConnections(both(), d);
    expect(connections.multi).toBe(true);
    expect((await connections.client()).client).toBe(d.defaultSnowflake);
    expect((await connections.client('finance')).client).toBe(d.defaultSnowflake);
    const first = await connections.client('app_db');
    expect(first.connection).toMatchObject({ id: 'app_db', dialect: 'postgres' });
    expect((await connections.client('app_db')).client).toBe(first.client);
    expect(d.connectOther).toHaveBeenCalledTimes(1);
    expect(d.connectSnowflake).not.toHaveBeenCalled();
  });

  it('connects a default of another engine through its adapter: a BigQuery-only org', async () => {
    const d = deps({ defaultSnowflake: null });
    const connections = new RunConnections(runConnectionList(org(BIGQUERY.replace('    label: Public data\n', '    label: Public data\n    default: true\n'))), d);
    expect(connections.multi).toBe(false);
    const { connection, client: c } = await connections.client();
    expect(connection).toMatchObject({ id: 'public', type: 'bigquery' });
    expect(String(c)).toBe('other:public');
  });

  it('isolates a failing connection: its error names it and where to fix it, the others keep working, and the run tries it only once', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const connectOther = vi.fn(async (id: string) => {
      if (id === 'app_db') throw Object.assign(new Error('password authentication failed for user "reader" at db.example.com:5432'), { code: '28P01' });
      return client(`other:${id}`);
    });
    const connections = new RunConnections(both(), deps({ connectOther }));
    // Not the driver's text, which names the login and the host: the tools return this to the agent.
    const unavailable = new ConnectionToolError('Connection "app_db" (App database) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.');
    await expect(connections.client('app_db')).rejects.toThrow(unavailable);
    expect(String((await connections.client('public')).client)).toBe('other:public');
    expect(await connections.client()).toBeDefined();
    await expect(connections.client('app_db')).rejects.toThrow(unavailable);
    // A bad password retried on every call can lock the user.
    expect(connectOther.mock.calls.filter(([id]) => id === 'app_db')).toHaveLength(1);
    // The adapter's code, once per attempt, never the text.
    expect(logged.mock.calls).toEqual([['[run-connections] Connection "app_db" could not connect: SQLSTATE 28P01 (Error)']]);
    logged.mockRestore();
  });

  it("logs a refused connect by its code and the error's class, without the address it names", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = Object.assign(new Error('127.0.0.1:1 refused the connection. Check the host and the port.'), { code: 'ECONNREFUSED' });
    const connections = new RunConnections(both(), deps({ connectOther: vi.fn(async () => Promise.reject(refused)) }));
    const error = await connections.client('public').catch((e: unknown) => e as Error);
    expect(error).toEqual(new ConnectionToolError('Connection "public" (Public data) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.'));
    expect(logged.mock.calls).toEqual([['[run-connections] Connection "public" could not connect: code ECONNREFUSED (Error)']]);
    // Something thrown that isn't an Error, of no engine's shape.
    logged.mockClear();
    await expect(new RunConnections(both(), deps({ connectOther: vi.fn(async () => Promise.reject('10.0.0.7:5432 is down')) })).client('app_db')).rejects.toThrow('it could not connect.');
    expect(logged.mock.calls).toEqual([['[run-connections] Connection "app_db" could not connect: no code (string)']]);
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/127\.0\.0\.1|10\.0\.0\.7/);
    logged.mockRestore();
  });

  it("logs a connection that can't be resolved by its message, which names no value, and still hands the agent the generic one", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ConnectionUnavailableError } = await import('./connections');
    const unresolved = new ConnectionUnavailableError('Connection "app_db": secret reference "secret:PG_PASSWORD" is not set');
    const error = await new RunConnections(both(), deps({ connectOther: vi.fn(async () => Promise.reject(unresolved)) })).client('app_db').catch((e: unknown) => e as Error);
    expect(error).toEqual(new ConnectionToolError('Connection "app_db" (App database) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.'));
    expect(logged.mock.calls).toEqual([['[run-connections] Connection "app_db" could not connect: Connection "app_db": secret reference "secret:PG_PASSWORD" is not set (ConnectionUnavailableError)']]);
    logged.mockRestore();
  });

  it('reopens a session that connected and later dropped, once per drop, and closes the dropped one', async () => {
    const opened: (WarehouseClient & { open: boolean })[] = [];
    const connectOther = vi.fn(async (id: string) => {
      const c = Object.assign(client(`other:${id}:${opened.length}`), { open: true, isOpen: () => c.open });
      opened.push(c);
      return c;
    });
    const connections = new RunConnections(both(), deps({ connectOther }));
    const first = (await connections.client('app_db')).client;
    expect((await connections.client('app_db')).client).toBe(first);
    opened[0].open = false;
    const second = (await connections.client('app_db')).client;
    expect(String(second)).toBe('other:app_db:1');
    expect(first.close).toHaveBeenCalledTimes(1);
    expect((await connections.client('app_db')).client).toBe(second);
    expect(connectOther).toHaveBeenCalledTimes(2);
  });

  it('does not retry a reopen that failed: a dropped session whose reconnect is refused stays unavailable for the run', async () => {
    let calls = 0;
    const connectOther = vi.fn(async (id: string) => {
      if (calls++ > 0) throw new Error('password authentication failed for user "reader"');
      return Object.assign(client(`other:${id}`), { isOpen: () => false });
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const connections = new RunConnections(both(), deps({ connectOther }));
    await expect(connections.client('app_db')).rejects.toThrow('Connection "app_db" (App database) is unavailable: it could not connect.');
    await expect(connections.client('app_db')).rejects.toThrow('Connection "app_db" (App database) is unavailable: it could not connect.');
    expect(connectOther).toHaveBeenCalledTimes(2);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it('says so for a Snowflake connection that could not log in, and logs in once per run', async () => {
    const connectSnowflake = vi.fn(async () => null);
    const connections = new RunConnections(runConnectionList(org(POSTGRES.replace('    label: App database\n', '    label: App database\n    default: true\n'), SNOWFLAKE.replace('    default: true\n', ''))), deps({ connectSnowflake }));
    const message = 'Connection "finance" (Finance) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.';
    await expect(connections.client('finance')).rejects.toThrow(message);
    await expect(connections.client('finance')).rejects.toThrow(message);
    expect(connectSnowflake).toHaveBeenCalledTimes(1);
    // A Snowflake default whose run login (resolveRunClient) failed: no second attempt.
    const noDefault = deps({ defaultSnowflake: null, connectSnowflake: vi.fn(async () => null) });
    await expect(new RunConnections(both(), noDefault).client()).rejects.toThrow('Connection "finance" (Finance) is unavailable: it could not connect.');
    expect(noDefault.connectSnowflake).not.toHaveBeenCalled();
  });

  it('refuses an unknown or disabled connection with a clear error', async () => {
    const connections = new RunConnections(both(), deps(), ['shop']);
    await expect(connections.client('nope')).rejects.toThrow('No connection "nope". Use one of: finance, app_db, public.');
    await expect(connections.client('shop')).rejects.toThrow('Connection "shop" is disabled. An org admin can enable it in Settings → Databases.');
  });

  it('keeps the env fallback (nothing stored) on the Snowflake client, as before connections', async () => {
    const d = deps();
    expect((await new RunConnections([], d).client()).client).toBe(d.defaultSnowflake);
    await expect(new RunConnections([], deps({ defaultSnowflake: null })).client()).rejects.toThrow('No Snowflake connection available');
  });

  it('closes the clients it opened, not the pooled Snowflake ones', async () => {
    const d = deps();
    const connections = new RunConnections(both(), d);
    const pg = (await connections.client('app_db')).client;
    await connections.client('finance');
    await connections.close();
    expect(pg.close).toHaveBeenCalledTimes(1);
    expect((d.defaultSnowflake as unknown as WarehouseClient).close).not.toHaveBeenCalled();
  });
});

// The connections a conversation picked in the composer's Sources.
describe('a run limited to the picked connections', () => {
  const three = () => org(SNOWFLAKE, POSTGRES, BIGQUERY, MARIADB);
  const CTX = { purpose: 'agent-run', orgId: 'org-1', requesterId: 'u-1', ownerId: 'u-1' } as const;
  const load = (picked?: string[], o = three()) => loadRunConnections(CTX, o, client('default-snowflake') as unknown as SnowflakeClient, { picked });
  const legacyWarehouse = () => parseOrgConfigFiles({ orgYaml: 'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:SF }\n' }).org;

  it('reads the picks /api/chat is sent: a list of connection ids, deduplicated; none is every connection', () => {
    expect(parsePickedConnectionIds(undefined)).toBeUndefined();
    expect(parsePickedConnectionIds(null)).toBeUndefined();
    expect(parsePickedConnectionIds([])).toBeUndefined();
    expect(parsePickedConnectionIds(['app_db', 'public', 'app_db'])).toEqual(['app_db', 'public']);
    expect(parsePickedConnectionIds('app_db')).toBeNull();
    expect(parsePickedConnectionIds([1])).toBeNull();
    expect(parsePickedConnectionIds(['App DB'])).toBeNull();
    expect(parsePickedConnectionIds(Array.from({ length: 51 }, (_, i) => `c${i}`))).toBeNull();
    expect(pickedConnectionIdsFromMetadata({ connection_ids: ['app_db'] })).toEqual(['app_db']);
    expect(pickedConnectionIdsFromMetadata({ connection_ids: 'app_db' })).toBeUndefined();
    expect(pickedConnectionIdsFromMetadata({ connection_ids: [] })).toBeUndefined();
    expect(pickedConnectionIdsFromMetadata({ connection_ids: ['app_db', 'Not an id', 7] })).toEqual(['app_db']);
    expect(pickedConnectionIdsFromMetadata(null)).toBeUndefined();
  });

  it('lists only the picked connections, and refuses a call naming another with a plain error', async () => {
    const connections = load(['app_db', 'public']);
    expect(connections.list.map((c) => c.id)).toEqual(['app_db', 'public']);
    expect(connections.limited).toBe(true);
    expect(connections.multi).toBe(true);
    await expect(connections.client('finance')).rejects.toThrow(
      new ConnectionToolError('This conversation is limited to the databases picked in the composer (app_db, public): "finance" isn\'t one of them. The user can add it in the composer\'s Sources.'),
    );
    // Disabled and unknown ids keep their own errors.
    await expect(connections.client('shop')).rejects.toThrow('Connection "shop" is disabled.');
    await expect(connections.client('nope')).rejects.toThrow('No connection "nope". Use one of: app_db, public.');
  });

  it("makes the first picked the run's default when the org's isn't picked, on its own client", async () => {
    const one = load(['app_db']);
    expect(one.multi).toBe(false);
    expect(one.defaultConnection).toMatchObject({ id: 'app_db', default: false });
    expect(load(['public', 'finance']).defaultConnection?.id).toBe('finance');
    // As loadRunConnections builds it: not the run's Snowflake client, which is the org default's.
    const d = deps();
    const limited = new RunConnections(runConnectionList(three()).filter((c) => c.id === 'app_db'), d, [], { picked: ['app_db'], unpicked: ['finance', 'public'] });
    expect(String((await limited.client()).client)).toBe('other:app_db');
    expect(d.connectOther).toHaveBeenCalledWith('app_db');
  });

  it('never falls back to the env (or another connection) when no pick is an enabled connection any more', async () => {
    const connections = load(['gone', 'shop']);
    expect(connections.list).toEqual([]);
    const message = 'None of the databases picked for this conversation (gone, shop) is available: they were removed or disabled. The user can pick others in the composer\'s Sources.';
    await expect(connections.client()).rejects.toThrow(message);
    await expect(connections.client('finance')).rejects.toThrow(message);
  });

  it("says why a tool that reads only the org's default can't run when it isn't picked, in the words a call naming it gets", async () => {
    const left = load(['app_db', 'public']);
    await expect(left.client('finance')).rejects.toThrow(left.orgDefaultRefusal);
    expect(left.orgDefaultRefusal).toBe('This conversation is limited to the databases picked in the composer (app_db, public): "finance" isn\'t one of them. The user can add it in the composer\'s Sources.');
    expect(load(['gone', 'shop']).orgDefaultRefusal).toBe('None of the databases picked for this conversation (gone, shop) is available: they were removed or disabled. The user can pick others in the composer\'s Sources.');
    for (const picked of [['finance'], ['public', 'finance'], undefined, ['finance', 'app_db', 'public']]) {
      expect(load(picked).orgDefaultRefusal, String(picked)).toBeUndefined();
    }
  });

  it("says why SQL can't be saved on the run's connection when every pick is stale, in the words the SQL tools refuse with", async () => {
    // The one connection left included: a widened run would save on it.
    for (const [picked, o] of [[['gone', 'shop'], three()], [['app_db'], org(SNOWFLAKE)]] as const) {
      const connections = load([...picked], o);
      expect(connections.stalePicksRefusal).toBe(`None of the databases picked for this conversation (${picked.join(', ')}) is available: they were removed or disabled. The user can pick others in the composer's Sources.`);
      await expect(connections.client()).rejects.toThrow(connections.stalePicksRefusal);
    }
    // A pick left (the org's default or not), or nothing limiting: the run has a connection to save on.
    for (const picked of [['app_db'], ['gone', 'public'], ['finance'], undefined, ['finance', 'app_db', 'public']]) {
      expect(load(picked).stalePicksRefusal, String(picked)).toBeUndefined();
    }
  });

  it("says the org has no default, not to add one in the composer, when the org has no enabled default", () => {
    // As loadRunConnections builds it for an org whose stored config has no default: the limit records none.
    const noDefault = runConnectionList(three()).map((c) => ({ ...c, default: false }));
    const limited = new RunConnections(noDefault.filter((c) => c.id !== 'finance'), deps(), [], { picked: ['app_db', 'public'], unpicked: ['finance'] });
    expect(limited.orgDefaultRefusal).toBe('The org has no default connection. An org admin can set one in Settings → Databases.');
  });

  it("limits nothing with every enabled connection picked (an org with one: that one), none picked, or a warehouse section's one picked", () => {
    expect(load(['finance', 'app_db', 'public']).limited).toBe(false);
    expect(load(['finance', 'app_db', 'public']).list).toHaveLength(3);
    expect(load(undefined).limited).toBe(false);
    const single = org(SNOWFLAKE);
    expect(load(['finance'], single).limited).toBe(false);
    expect(load(['finance', 'gone'], single).list.map((c) => c.id)).toEqual(['finance']);
    expect(load(['warehouse'], legacyWarehouse()).limited).toBe(false);
  });

  it('limits stale picks to nothing once the last connection is gone (no section, or nothing stored): never the env fallback', async () => {
    const env = client('env-snowflake') as unknown as SnowflakeClient;
    for (const o of [parseOrgConfigFiles({ orgYaml: removeConnectionFromOrgYaml(`connections:\n${POSTGRES}`, 'app_db') }).org, undefined]) {
      expect(o?.connections).toBeUndefined();
      const connections = loadRunConnections(CTX, o, env, { picked: ['app_db'] });
      expect(connections.limited).toBe(true);
      expect(connections.list).toEqual([]);
      const message = "None of the databases picked for this conversation (app_db) is available: they were removed or disabled. The user can pick others in the composer's Sources.";
      await expect(connections.client()).rejects.toThrow(message);
      await expect(connections.client('app_db')).rejects.toThrow(message);
    }
  });

  it('does not widen stale picks to the one connection left: removed, disabled with one other enabled, or a legacy warehouse section', async () => {
    const message = (picked: string) => `None of the databases picked for this conversation (${picked}) is available: they were removed or disabled. The user can pick others in the composer's Sources.`;
    // A warehouse section's one connection is the run's Snowflake client: load() passes one, so a widened run would get it.
    for (const [o, picked] of [[org(SNOWFLAKE), 'app_db'], [org(SNOWFLAKE, MARIADB), 'shop'], [legacyWarehouse(), 'app_db']] as const) {
      const connections = load([picked], o);
      expect(connections.limited).toBe(true);
      expect(connections.list).toEqual([]);
      await expect(connections.client()).rejects.toThrow(message(picked));
    }
  });

  it("narrows the config the prompt renders from the same way: the picked connections, the first the default when the org's isn't", () => {
    const cfg = parseOrgConfigFiles({ orgYaml: `connections:\n${SNOWFLAKE}${POSTGRES}${BIGQUERY}${MARIADB}` });
    const two = withPickedConnections(cfg, ['public', 'app_db'])!;
    expect(runConnectionList(two.org)).toMatchObject([{ id: 'app_db', default: true }, { id: 'public', default: false }]);
    expect(runConnectionList(two.org)[0].id).toBe(load(['public', 'app_db']).defaultConnection?.id);
    expect(pickedFromCount(two.org)).toBe(3);
    expect(withPickedConnections(cfg, ['finance', 'public'])!.org.connections).toEqual({ finance: cfg.org.connections!.finance, public: cfg.org.connections!.public });
    expect(cfg.org.connections!.app_db.default).toBe(false);
    for (const unchanged of [undefined, [], ['finance', 'app_db', 'public']]) {
      expect(withPickedConnections(cfg, unchanged)).toBe(cfg);
    }
    expect(pickedFromCount(cfg.org)).toBeUndefined();
    expect(withPickedConnections(undefined, ['app_db'])).toBeUndefined();
  });

  it("marks a narrowed config whose picks leave the org's default out, as orgDefaultRefusal refuses it", () => {
    const cfg = parseOrgConfigFiles({ orgYaml: `connections:\n${SNOWFLAKE}${POSTGRES}${BIGQUERY}${MARIADB}` });
    for (const picked of [['app_db'], ['public', 'app_db'], ['app_db', 'gone']]) {
      expect(pickedWithoutOrgDefault(withPickedConnections(cfg, picked)!.org), String(picked)).toBe(true);
      expect(load(picked).orgDefaultRefusal, String(picked)).toBeDefined();
    }
    // The default picked, or nothing limiting: not marked.
    for (const picked of [['finance'], ['finance', 'public'], undefined, ['finance', 'app_db', 'public']]) {
      expect(pickedWithoutOrgDefault(withPickedConnections(cfg, picked)!.org), String(picked)).toBe(false);
    }
    expect(pickedWithoutOrgDefault(undefined)).toBe(false);
  });

  it('narrows the config to no connection when no pick is an enabled one, as the tools have none', () => {
    const files = (orgYaml: string) => parseOrgConfigFiles({ orgYaml });
    const legacy = files('warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:SF }\n');
    // Removed or disabled picks; the one connection left, or a legacy warehouse section's, never stands in for them.
    for (const [cfg, picked] of [
      [files(`connections:\n${SNOWFLAKE}${POSTGRES}${BIGQUERY}${MARIADB}`), ['gone', 'shop']],
      [files(`connections:\n${SNOWFLAKE}`), ['app_db']],
      [files(`connections:\n${SNOWFLAKE}${MARIADB}`), ['shop']],
      [legacy, ['app_db']],
    ] as const) {
      const limited = withPickedConnections(cfg, [...picked])!;
      const tools = loadRunConnections(CTX, cfg.org, client('default-snowflake') as unknown as SnowflakeClient, { picked: [...picked] });
      expect(runConnectionList(limited.org), String(picked)).toEqual([]);
      expect(tools.list, String(picked)).toEqual([]);
      // check_data_availability: the prompt says it refuses, and it does.
      expect(pickedWithoutOrgDefault(limited.org), String(picked)).toBe(true);
      expect(tools.orgDefaultRefusal, String(picked)).toBeDefined();
      expect(orgBeforePicks(limited.org)).toBe(cfg.org);
    }
  });

  it("lets check_data_availability run, and hands the prompt that catalog, when the first pick has its own catalog", () => {
    const withCatalog = (entry: string, answerCatalog: string) => entry.replace('    auth:', `    answerCatalog:\n${answerCatalog}    auth:`);
    const cataloged = org(SNOWFLAKE, withCatalog(POSTGRES, '      answerSurface: { database: app, schemas: [marts] }\n'), withCatalog(BIGQUERY, '      calendarTable: my-billing.marts.dim_date\n'), MARIADB);
    for (const picked of [['app_db'], ['public', 'app_db']]) {
      expect(load(picked, cataloged).orgDefaultRefusal, String(picked)).toBeUndefined();
      expect(load(picked, cataloged).pickedDefaultCatalog, String(picked)).toBe(true);
      expect(pickedDefaultCatalog(withPickedConnections({ org: cataloged }, picked)!.org), String(picked)).toEqual({ id: 'app_db', catalog: cataloged.connections!.app_db.answerCatalog });
    }
    // A first pick whose catalog sets no answer surface: refused, as one without a catalog is.
    expect(load(['public'], cataloged).orgDefaultRefusal).toBeDefined();
    expect(load(['public'], cataloged).pickedDefaultCatalog).toBe(false);
    expect(pickedDefaultCatalog(withPickedConnections({ org: cataloged }, ['public'])!.org)).toBeUndefined();
    // The org's default picked, or nothing limiting: its catalog is the top-level one.
    for (const picked of [['finance', 'app_db'], undefined]) {
      expect(load(picked, cataloged).orgDefaultRefusal, String(picked)).toBeUndefined();
      expect(load(picked, cataloged).pickedDefaultCatalog, String(picked)).toBe(false);
      expect(pickedDefaultCatalog(withPickedConnections({ org: cataloged }, picked)!.org), String(picked)).toBeUndefined();
    }
    expect(pickedDefaultCatalog(undefined)).toBeUndefined();
  });

  it('gives back the org a narrowed config was narrowed from, for the prompt to place its catalog and cubes', () => {
    const cfg = parseOrgConfigFiles({ orgYaml: `connections:\n${SNOWFLAKE}${POSTGRES}${BIGQUERY}` });
    for (const picked of [['app_db'], ['finance', 'app_db']]) expect(orgBeforePicks(withPickedConnections(cfg, picked)!.org)).toBe(cfg.org);
    // Nothing narrowed: the org itself.
    expect(orgBeforePicks(withPickedConnections(cfg, undefined)!.org)).toBe(cfg.org);
    expect(orgBeforePicks(cfg.org)).toBe(cfg.org);
  });
});

// A stopped run stops waiting on a Snowflake login its tools started.
describe('loadRunConnections with the run signal', () => {
  it("waits on another Snowflake connection's login under the run's signal", async () => {
    const CTX = { purpose: 'agent-run', orgId: 'org-1', requesterId: 'u-1', ownerId: 'u-1' } as const;
    const SALES = SNOWFLAKE.replace('  finance:', '  sales:').replace('    default: true\n', '');
    const run = new AbortController();
    const connections = loadRunConnections(CTX, org(SNOWFLAKE, SALES), client('default-snowflake') as unknown as SnowflakeClient, { signal: run.signal });
    await expect(connections.client('sales')).rejects.toThrow('Connection "sales" (Finance) is unavailable: it could not connect.');
    expect(resolveWarehouse).toHaveBeenCalledExactlyOnceWith(CTX, 'sales', undefined, { deadline: { signal: run.signal } });
  });
});
