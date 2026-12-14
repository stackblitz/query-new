import dns from 'node:dns';
import net, { type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import { clickhouseAdapter, ClickHouseSettingsSchema } from './adapters/clickhouse';
import { createDatabricksAdapter, databricksAdapter, DatabricksSettingsSchema } from './adapters/databricks';
import { motherDuckAdapter, MotherDuckSettingsSchema } from './adapters/motherduck';
import { mysqlAdapter, MysqlSettingsSchema } from './adapters/mysql';
import { postgresAdapter, PostgresSettingsSchema } from './adapters/postgres';
import { redshiftAdapter, RedshiftSettingsSchema } from './adapters/redshift';
import type { ConnectionTestResult, WarehouseAdapter } from './types';

// Every adapter's connect and test, through the real drivers, with
// DNS answered here and sockets stubbed: a refused host never opens one.

const TENANT = '00000000-0000-0000-0000-0000000000b2';
const INTERNAL = /a loopback, link-local, cloud metadata or other internal address/;
const UNREACHABLE = /could not be reached. Check the host and use a public endpoint./;
const MD_HOST = 'pg.us-east-1-aws.motherduck.com';

interface Engine {
  name: string;
  adapter: WarehouseAdapter<unknown>;
  /** Settings for `host` (MotherDuck's host is fixed: it ignores the argument). */
  settings(host: string, port?: number): unknown;
  secrets: Record<string, string>;
  /** IP literals the settings accept, each refused without DNS. */
  literals: string[];
}

const ENGINES: Engine[] = [
  {
    name: 'postgres',
    adapter: postgresAdapter as WarehouseAdapter<unknown>,
    settings: (host, port = 5432) =>
      PostgresSettingsSchema.parse({ host, port, database: 'app', user: 'u', schemas: ['marts'], ssl: { mode: 'disable' }, auth: { mode: 'password', secretRef: 'secret:PG_PASSWORD' } }),
    secrets: { password: 'pw-never-shown' },
    // A socket directory such as /var/run/postgresql is a path, which the settings refuse.
    literals: ['2130706433', '0x7f.1', '0177.0.0.1', '169.254.169.254', '::ffff:169.254.169.254', '::1'],
  },
  {
    name: 'redshift',
    adapter: redshiftAdapter as WarehouseAdapter<unknown>,
    settings: (host, port = 5439) =>
      RedshiftSettingsSchema.parse({ host, port, user: 'qn_reader', schemas: ['analytics'], ssl: { mode: 'require' }, auth: { mode: 'password', secretRef: 'secret:RS_PASSWORD' } }),
    secrets: { password: 'pw-never-shown' },
    literals: ['2130706433', '0x7f.1', '0177.0.0.1', '169.254.169.254'],
  },
  {
    name: 'motherduck',
    adapter: motherDuckAdapter as WarehouseAdapter<unknown>,
    settings: () => MotherDuckSettingsSchema.parse({ host: MD_HOST, database: 'analytics', auth: { mode: 'token', secretRef: 'secret:MD_TOKEN' } }),
    secrets: { token: 'md-never-shown' },
    literals: [],
  },
  {
    name: 'mysql',
    adapter: mysqlAdapter as WarehouseAdapter<unknown>,
    settings: (host, port = 3306) =>
      MysqlSettingsSchema.parse({ host, port, databases: ['app'], user: 'qn_reader', ssl: { mode: 'disable' }, auth: { mode: 'password', secretRef: 'secret:MYSQL_PASSWORD' } }),
    secrets: { password: 'pw-never-shown' },
    literals: ['2130706433', '0x7f.1', '0177.0.0.1', '169.254.169.254', '::ffff:7f00:1', 'fe80::1'],
  },
  {
    name: 'clickhouse',
    adapter: clickhouseAdapter as WarehouseAdapter<unknown>,
    settings: (host, port = 8123) =>
      ClickHouseSettingsSchema.parse({
        url: `http://${net.isIPv6(host) ? `[${host}]` : host}:${port}`,
        databases: ['analytics'],
        username: 'qn_reader',
        auth: { mode: 'password', secretRef: 'secret:CH_PASSWORD' },
      }),
    secrets: { password: 'pw-never-shown' },
    // The URL parser turns 2130706433 and 0x7f.1 into 127.0.0.1; both still refused.
    literals: ['2130706433', '0x7f.1', '0177.0.0.1', '169.254.169.254', '::ffff:169.254.169.254', '::1'],
  },
  {
    name: 'databricks',
    adapter: databricksAdapter as WarehouseAdapter<unknown>,
    settings: (host) =>
      DatabricksSettingsSchema.parse({ host, httpPath: '/sql/1.0/warehouses/abc123', catalog: 'main', schemas: ['marts'], auth: { mode: 'pat', secretRef: 'secret:DATABRICKS_TOKEN' } }),
    secrets: { token: 'dapi-never-shown' },
    // The host must have a dot, so no bare 2130706433.
    literals: ['0x7f.1', '0177.0.0.1', '169.254.169.254'],
  },
];

/** Answers every DNS lookup (callback and promise forms) from `table`; returns the names asked. */
function answerDns(table: Record<string, string | (() => string)>): string[] {
  const asked: string[] = [];
  const answer = (hostname: string): dns.LookupAddress[] => {
    asked.push(hostname);
    const entry = table[hostname];
    if (entry === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname });
    const address = typeof entry === 'function' ? entry() : entry;
    return [{ address, family: net.isIP(address) }];
  };
  vi.spyOn(dns.promises, 'lookup').mockImplementation((async (hostname: string, options?: { all?: boolean }) => {
    const all = answer(hostname);
    return options?.all ? all : all[0];
  }) as never);
  vi.spyOn(dns, 'lookup').mockImplementation(((hostname: string, options: unknown, callback?: (...args: unknown[]) => void) => {
    const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
    const all = (options as { all?: boolean } | undefined)?.all;
    try {
      const addresses = answer(hostname);
      if (all) cb(null, addresses);
      else cb(null, addresses[0].address, addresses[0].family);
    } catch (error) {
      cb(error);
    }
  }) as never);
  return asked;
}

/** Stubs every socket's connect: records it and fails it, so nothing reaches the network. */
function stubSockets(): unknown[][] {
  const opened: unknown[][] = [];
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    opened.push(args);
    process.nextTick(() => this.destroy(Object.assign(new Error('connect ECONNREFUSED (stub)'), { code: 'ECONNREFUSED' })));
    return this;
  } as never);
  return opened;
}

const connectCheck = (result: ConnectionTestResult) => result.checks.find((c) => c.id === 'connect');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(ENGINES)('$name', (engine) => {
  const host = (name: string) => (engine.name === 'motherduck' ? MD_HOST : name);
  let opened: unknown[][];

  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
    opened = stubSockets();
  });

  it('refuses a host that resolves to the cloud metadata address, before any socket opens', async () => {
    const asked = answerDns({ [host('evil.example.com')]: '169.254.169.254' });
    const settings = engine.settings(host('evil.example.com'));

    const result = await engine.adapter.test(settings, engine.secrets, { timeoutMs: 5000 });
    expect(result.ok).toBe(false);
    expect(connectCheck(result)).toMatchObject({ status: 'fail', message: expect.stringMatching(UNREACHABLE) });
    expect(connectCheck(result)?.message).not.toContain('169.254');
    expect(JSON.stringify(result)).not.toMatch(/never-shown/);

    await expect(engine.adapter.connect(settings, engine.secrets)).rejects.toThrow(UNREACHABLE);
    expect(asked).toContain(host('evil.example.com'));
    expect(opened).toEqual([]);
  });

  it('refuses a private address for a tenant org, before any socket opens', async () => {
    answerDns({ [host('db.example.com')]: '10.0.0.5' });
    const settings = engine.settings(host('db.example.com'));
    const hostPolicy = hostPolicyForOrg(TENANT);

    const result = await engine.adapter.test(settings, engine.secrets, { timeoutMs: 5000, hostPolicy });
    expect(connectCheck(result)).toMatchObject({ status: 'fail', message: expect.stringMatching(UNREACHABLE) });
    await expect(engine.adapter.connect(settings, engine.secrets, { hostPolicy })).rejects.toThrow(UNREACHABLE);
    // No policy passed: the tenant default.
    await expect(engine.adapter.connect(settings, engine.secrets)).rejects.toThrow(UNREACHABLE);
    expect(opened).toEqual([]);
  });

  it("lets the deployment's own org reach a 10.x address", async () => {
    answerDns({ [host('db.example.com')]: '10.0.0.5' });
    const result = await engine.adapter.test(engine.settings(host('db.example.com')), engine.secrets, { timeoutMs: 5000, hostPolicy: hostPolicyForOrg(SINGLE_ORG_ID) });
    expect(connectCheck(result)?.message ?? '').not.toMatch(/private network|internal address/);
    expect(opened.length).toBeGreaterThan(0);
  });

  it.each(['100.100.100.200', 'fd00:ec2::254'])("refuses metadata endpoint %s inside a private range for the deployment's own org too", async (address) => {
    answerDns({ [host('db.example.com')]: address });
    const settings = engine.settings(host('db.example.com'));
    for (const orgId of [TENANT, SINGLE_ORG_ID]) {
      const hostPolicy = hostPolicyForOrg(orgId);
      const result = await engine.adapter.test(settings, engine.secrets, { timeoutMs: 5000, hostPolicy });
      const message = orgId === TENANT ? UNREACHABLE : INTERNAL;
      expect(connectCheck(result), orgId).toMatchObject({ status: 'fail', message: expect.stringMatching(message) });
      await expect(engine.adapter.connect(settings, engine.secrets, { hostPolicy })).rejects.toThrow(message);
    }
    expect(opened).toEqual([]);
  });

  it.skipIf(engine.literals.length === 0)('refuses internal IP literals in every form without DNS', async () => {
    const asked = answerDns({});
    for (const literal of engine.literals) {
      const result = await engine.adapter.test(engine.settings(literal), engine.secrets, { timeoutMs: 5000, hostPolicy: hostPolicyForOrg(SINGLE_ORG_ID) });
      expect(connectCheck(result), literal).toMatchObject({ status: 'fail', message: expect.stringMatching(INTERNAL) });
    }
    expect(asked).toEqual([]);
    expect(opened).toEqual([]);
  });
});

describe('DNS rebinding: public when checked, loopback when connecting', () => {
  let server: net.Server;
  let port: number;
  let accepted = 0;

  beforeAll(async () => {
    server = net.createServer((socket) => {
      accepted++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // Real sockets here: the refusal must come from the socket's own lookup.
  it.each(ENGINES.filter((e) => e.name !== 'databricks' && e.name !== 'motherduck'))('$name refuses at connect time', async (engine) => {
    let answers = 0;
    answerDns({ 'rebind.example.com': () => (answers++ === 0 ? '203.0.113.10' : '127.0.0.1') });
    const before = accepted;
    const result = await engine.adapter.test(engine.settings('rebind.example.com', port), engine.secrets, { timeoutMs: 3000 });
    expect(connectCheck(result)).toMatchObject({ status: 'fail', message: expect.stringMatching(UNREACHABLE) });
    expect(accepted).toBe(before);
  });

  // The check before each request passes, then the request's own socket lookup gets loopback.
  it('databricks refuses at connect time', async () => {
    let answers = 0;
    // connect()'s check, then the query request's check: public. Its socket's lookup: loopback.
    const asked = answerDns({ 'rebind.example.com': () => (answers++ < 2 ? '203.0.113.10' : '127.0.0.1') });
    const adapter = createDatabricksAdapter({ baseUrl: (host) => `http://${host}:${port}`, pollIntervalMs: 10 });
    const before = accepted;
    const client = await adapter.connect(DatabricksSettingsSchema.parse({ host: 'rebind.example.com', httpPath: '/sql/1.0/warehouses/abc123', catalog: 'main', schemas: ['marts'], auth: { mode: 'pat', secretRef: 'secret:DATABRICKS_TOKEN' } }), { token: 'dapi-never-shown' });
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 3000 })).rejects.toThrow(UNREACHABLE);
    expect(asked).toEqual(['rebind.example.com', 'rebind.example.com', 'rebind.example.com']);
    expect(accepted).toBe(before);
  });

  // /api/health's ping goes through the same checked, pinned fetch.
  it('databricks ping refuses a host whose socket lookup changed', async () => {
    let answers = 0;
    const asked = answerDns({ 'rebind.example.com': () => (answers++ < 2 ? '203.0.113.10' : '127.0.0.1') });
    const adapter = createDatabricksAdapter({ baseUrl: (host) => `http://${host}:${port}`, pollIntervalMs: 10 });
    const before = accepted;
    const client = await adapter.connect(DatabricksSettingsSchema.parse({ host: 'rebind.example.com', httpPath: '/sql/1.0/warehouses/abc123', catalog: 'main', schemas: ['marts'], auth: { mode: 'pat', secretRef: 'secret:DATABRICKS_TOKEN' } }), { token: 'dapi-never-shown' });
    await expect(client.ping({ timeoutMs: 3000 })).rejects.toThrow(UNREACHABLE);
    expect(asked).toEqual(['rebind.example.com', 'rebind.example.com', 'rebind.example.com']);
    expect(accepted).toBe(before);
  });

  it('databricks checks again before every request', async () => {
    const opened = stubSockets();
    let answers = 0;
    answerDns({ 'rebind.cloud.databricks.com': () => (answers++ === 0 ? '203.0.113.10' : '169.254.169.254') });
    const client = await databricksAdapter.connect(DatabricksSettingsSchema.parse({ host: 'rebind.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc123', catalog: 'main', schemas: ['marts'], auth: { mode: 'pat', secretRef: 'secret:DATABRICKS_TOKEN' } }), { token: 'dapi-never-shown' });
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 3000 })).rejects.toThrow(UNREACHABLE);
    expect(opened).toEqual([]);
  });
});
