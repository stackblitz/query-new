import https from 'node:https';
import { Readable } from 'node:stream';
import { ClickHouseError, ClickHouseLogLevel, ResultSet, type CommandParams, type PingParams, type PingResult, type ResponseHeaders } from '@clickhouse/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { MAX_EXECUTION_TIME_S } from '../guides/clickhouse';
import { SqlRefusedError } from '../read-only';
import {
  clickHouseAgent,
  clickHouseClientConfig,
  clickHouseDateTimeToJson,
  clickHouseErrorCode,
  clickhouseAdapter,
  ClickHouseSettingsSchema,
  clickHouseValueToJson,
  createClickHouseAdapter,
  describeClickHouseConnectError,
  ClickHouseProfileError,
  excessGrants,
  isClickHouseInputError,
  OVERFLOW_MODES,
  parseTypeName,
  QueryTimeoutError,
  topLevelClause,
  type ClickHouseClientLike,
  type ClickHouseQueryArgs,
  type ClickHouseResultSetLike,
  type ClickHouseSettings,
} from './clickhouse';

// The adapter against a fake @clickhouse/client: what each request sends
// (readonly=1, the caps, the number formats), what comes back and how it is
// converted, and the failure paths. clickhouse.db.test.ts runs the same
// adapter against a real server.

const PASSWORD = 'pw-never-shown-0451';
const SECRETS = { password: PASSWORD };

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function settings(overrides: Record<string, unknown> = {}): ClickHouseSettings {
  return ClickHouseSettingsSchema.parse({
    url: 'https://abc.eu-west-1.aws.clickhouse.cloud:8443',
    databases: ['analytics', 'marts'],
    username: 'qn_reader',
    auth: { mode: 'password', secretRef: 'secret:CH_PASSWORD' },
    ...overrides,
  });
}

type Reply = ClickHouseResultSetLike | Error | Promise<ClickHouseResultSetLike>;

/** A response body as the driver's own ResultSet reads it: `chunks` as they arrive, failing as they do. Read once, like a real one. */
function body(chunks: Iterable<string> | AsyncIterable<string>, headers: ResponseHeaders = {}): ClickHouseResultSetLike {
  return ResultSet.instance({
    stream: Readable.from(chunks, { objectMode: false }),
    format: 'JSONCompactEachRowWithNamesAndTypes',
    query_id: 'fake',
    log_error: () => {},
    response_headers: headers,
  });
}

const line = (values: unknown[]) => `${JSON.stringify(values)}\n`;

function rs(names: string[], types: string[], rows: unknown[][] = [], summary?: Record<string, string>): ClickHouseResultSetLike {
  return body([names, types, ...rows].map(line), summary ? { 'x-clickhouse-summary': JSON.stringify(summary) } : {});
}

/** The readonly probe's answer: the profile's readonly level and its overflow modes, all 'throw' unless overridden. */
const ALL_THROW: Record<string, string> = Object.fromEntries(OVERFLOW_MODES.map((name) => [name, 'throw']));
const probeAnswer = (readonly: string, overflow: unknown = ALL_THROW) => rs(['readonly', 'overflow'], ['String', 'Map(String, String)'], [[readonly, overflow]]);

const chError = (code: string, type: string, message = `Code: ${code}. DB::Exception: ${type}`) => new ClickHouseError({ code, type, message });

/**
 * A stand-in for the driver: records every call, answers with `reply`.
 * The read of max_execution_time from system.settings is answered from
 * `executionTime` and recorded apart, in `settingsReads`, and a request over its
 * `max` or under its `min`, or with any value under `readonly` (a CONST constraint), is refused as the server's constraint refuses it.
 */
class FakeClient implements ClickHouseClientLike {
  queries: ClickHouseQueryArgs[] = [];
  settingsReads: ClickHouseQueryArgs[] = [];
  /**
   * The profile's max_execution_time as system.settings shows it: its default, its constraint's MAX (null: none) and MIN (null or absent: none),
   * readonly ('1' under CONST), and changeableInReadonly (a CHANGEABLE_IN_READONLY constraint, which a readonly=1 profile doesn't hide);
   * or the read's failure, or its own answer.
   */
  executionTime: { value: string; max: string | null; min?: string | null; readonly?: '1'; changeableInReadonly?: true } | Error | ((args: ClickHouseQueryArgs) => Promise<ClickHouseResultSetLike>) = { value: '0', max: null };
  /**
   * A readonly=1 profile: ClickHouse's READONLY checker makes every setting CONST then, so system.settings shows
   * readonly=1 and no MIN or MAX whatever the constraint in `executionTime` is (unless it is CHANGEABLE_IN_READONLY), and no constraint refuses (the reply answers 164).
   */
  readonlyProfile = false;
  commands: CommandParams[] = [];
  pings: (PingParams | undefined)[] = [];
  closed = false;
  pingResult: PingResult = { success: true };

  constructor(private readonly reply: (args: ClickHouseQueryArgs) => Reply = () => rs(['x'], ['UInt8'], [[1]])) {}

  async query(args: ClickHouseQueryArgs): Promise<ClickHouseResultSetLike> {
    const executionTime = this.executionTime;
    const read = /^SELECT (.+) FROM system\.settings WHERE name = 'max_execution_time'$/.exec(args.query);
    if (read) {
      this.settingsReads.push(args);
      if (executionTime instanceof Error) throw executionTime;
      if (typeof executionTime === 'function') return executionTime(args);
      const columns = read[1].split(',').map((c) => c.trim() as 'value' | 'min' | 'max' | 'readonly');
      const shown = this.readonlyProfile && !executionTime.changeableInReadonly ? { value: executionTime.value, min: null, max: null, readonly: '1' } : executionTime;
      return rs(
        columns,
        columns.map((c) => (c === 'readonly' ? 'UInt8' : 'Nullable(String)')),
        [columns.map((c) => (c === 'readonly' ? Number(shown.readonly ?? 0) : (shown[c] ?? null)))],
      );
    }
    this.queries.push(args);
    const sent = args.clickhouse_settings?.max_execution_time;
    const constraint = executionTime instanceof Error || typeof executionTime === 'function' || this.readonlyProfile ? undefined : executionTime;
    if (constraint?.readonly === '1' && sent !== undefined) {
      throw chError('452', 'SETTING_CONSTRAINT_VIOLATION', 'Code: 452. DB::Exception: Setting max_execution_time should not be changed. (SETTING_CONSTRAINT_VIOLATION)');
    }
    if (constraint && constraint.max !== null && sent !== undefined && Number(sent) > Number(constraint.max)) {
      throw chError('452', 'SETTING_CONSTRAINT_VIOLATION', `Code: 452. DB::Exception: Setting max_execution_time shouldn't be greater than ${constraint.max}. (SETTING_CONSTRAINT_VIOLATION)`);
    }
    if (constraint?.min != null && sent !== undefined && Number(sent) < Number(constraint.min)) {
      throw chError('452', 'SETTING_CONSTRAINT_VIOLATION', `Code: 452. DB::Exception: Setting max_execution_time shouldn't be less than ${constraint.min}. (SETTING_CONSTRAINT_VIOLATION)`);
    }
    const r = this.reply(args);
    if (r instanceof Error) throw r;
    return r;
  }

  async command(params: CommandParams): Promise<unknown> {
    this.commands.push(params);
    return {};
  }

  async ping(params?: PingParams): Promise<PingResult> {
    this.pings.push(params);
    return this.pingResult;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function adapterWith(fake: FakeClient, options: { timeoutGraceMs?: number } = {}) {
  return createClickHouseAdapter({ ...options, createClient: () => fake, hostGuard: ANY_HOST });
}

async function connected(fake: FakeClient, overrides: Record<string, unknown> = {}, options: { timeoutGraceMs?: number } = {}) {
  return adapterWith(fake, options).connect(settings(overrides), SECRETS);
}

const RUN = { maxRows: 100, timeoutMs: 10_000 };

/** A query that never answers until its abort_signal fires. */
function hanging(args: ClickHouseQueryArgs): Promise<ClickHouseResultSetLike> {
  return new Promise((_, reject) => args.abort_signal?.addEventListener('abort', () => reject(new Error('The user aborted a request.'))));
}

/** AbortSignal.timeout on vi's fake clock, which doesn't fake it; the spy records each limit asked for. */
function fakeAbortSignalTimeout() {
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
    return controller.signal;
  });
}

/** A call's outcome, and whether it has one yet. */
function track(call: Promise<unknown>) {
  const tracked = { settled: false, outcome: call.catch((e: unknown) => e) };
  void tracked.outcome.finally(() => (tracked.settled = true));
  return tracked;
}

describe('settings', () => {
  it('parses a Cloud connection and names its secrets', () => {
    const s = settings({ tls: { caRef: 'secret:CH_CA' }, maxBytesToRead: 1e9, maxRowsToRead: 1e6 });
    expect(clickhouseAdapter.secretRefs(s)).toEqual({ password: 'secret:CH_PASSWORD', ca: 'secret:CH_CA' });
    expect(clickhouseAdapter.secretRefs(settings())).toEqual({ password: 'secret:CH_PASSWORD' });
    expect(settings({ url: 'http://10.0.0.5:8123' }).url).toBe('http://10.0.0.5:8123');
    expect(settings({ url: 'https://host:8443/' }).url).toBe('https://host:8443/');
  });

  it.each([
    ['no databases', { databases: [] }],
    ['credentials in the url', { url: 'https://u:p@host:8443' }],
    ['a query string in the url', { url: 'https://host:8443/?password=x' }],
    ['another protocol', { url: 'tcp://host:9000' }],
    ['no protocol', { url: 'host:8443' }],
    ['an unknown field', { database: 'x' }],
    ['an inline password', { auth: { mode: 'password', secretRef: 'hunter2' } }],
    // The url is the config's choice: a deployment env var must never be sent there as a password.
    ['an env: password ref', { auth: { mode: 'password', secretRef: 'env:SNOWFLAKE_TOKEN' } }],
    ['a CA with http', { url: 'http://host:8123', tls: { caRef: 'secret:CH_CA' } }],
    // @clickhouse/client reads a path as the database, overriding `databases`.
    ['a path in the url (the client reads it as the database)', { url: 'https://host:8443/analytics' }],
    ['a proxy path in the url', { url: 'https://host:8443/clickhouse/' }],
    ['a zero read cap', { maxBytesToRead: 0 }],
    ['a fractional read cap', { maxRowsToRead: 1.5 }],
  ])('refuses %s', (_, overrides) => {
    expect(() => settings(overrides)).toThrow();
  });

  it('builds the client config: first database, app name, no driver logging, the CA', () => {
    const config = clickHouseClientConfig(settings(), PASSWORD, 'PEM');
    expect(config).toMatchObject({
      url: 'https://abc.eu-west-1.aws.clickhouse.cloud:8443',
      username: 'qn_reader',
      password: PASSWORD,
      database: 'analytics',
      application: 'query.new',
      log: { level: ClickHouseLogLevel.OFF },
    });
    expect((config.tls as { ca_cert: Buffer }).ca_cert.toString()).toBe('PEM');
    expect(clickHouseClientConfig(settings(), PASSWORD).tls).toBeUndefined();
  });

  it('hands the client the host-policy agent, which carries the CA itself (the client ignores tls with an agent)', async () => {
    const hosts = { guard: ANY_HOST, policy: { allowPrivate: false } };
    const agent = await clickHouseAgent(settings(), 'PEM', hosts);
    expect(agent).toBeInstanceOf(https.Agent);
    // Node keeps the constructor's options on the agent (untyped).
    const options = (a: object) => (a as { options: Record<string, unknown> }).options;
    expect(options(agent)).toMatchObject({ keepAlive: true, ca: 'PEM', lookup: expect.any(Function) });
    const config = clickHouseClientConfig(settings(), PASSWORD, 'PEM', agent);
    expect(config.http_agent).toBe(agent);
    expect(config.tls).toBeUndefined();

    const plain = await clickHouseAgent(settings({ url: 'http://ch.example.com:8123' }), undefined, hosts);
    expect(plain).not.toBeInstanceOf(https.Agent);
    expect(options(plain)).toMatchObject({ keepAlive: true, lookup: expect.any(Function) });
  });
});

describe('connect', () => {
  it('checks the sign-in with SELECT ping and no settings', async () => {
    const fake = new FakeClient();
    await connected(fake);
    expect(fake.pings[0]).toMatchObject({ select: true });
    expect(fake.pings[0]).not.toHaveProperty('clickhouse_settings');
  });

  it('fails in plain words, closes the client, and never shows the password', async () => {
    const fake = new FakeClient();
    fake.pingResult = { success: false, error: chError('516', 'AUTHENTICATION_FAILED', `bad password ${PASSWORD}`) };
    const error = await adapterWith(fake).connect(settings(), SECRETS).catch((e: Error) => e);
    expect((error as Error).message).toBe('Authentication failed for user "qn_reader": wrong password, or no such user.');
    expect(fake.closed).toBe(true);
    expect(clickhouseAdapter.isInputError(error)).toBe(false);
  });

  it('needs the password', async () => {
    await expect(adapterWith(new FakeClient()).connect(settings(), {})).rejects.toThrow(/secret:CH_PASSWORD/);
  });
});

describe('runQuery', () => {
  it.each([
    ['a write', 'INSERT INTO t VALUES (1)'],
    ['two statements', 'SELECT 1; SELECT 2'],
    ['a table function', "SELECT * FROM url('http://x', CSV)"],
    ['KILL', 'KILL QUERY WHERE 1'],
    ['a SETTINGS clause', 'SELECT 1 SETTINGS readonly = 0'],
    ['a FORMAT clause', 'SELECT 1 FORMAT TSV'],
    ['FORMAT then SETTINGS', 'SELECT 1 FORMAT JSON SETTINGS max_threads = 1'],
  ])('refuses %s before anything reaches the server', async (_, sql) => {
    const fake = new FakeClient();
    const client = await connected(fake);
    const error = await client.runQuery(sql, RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SqlRefusedError);
    expect(clickhouseAdapter.errorCode(error)).toBe('refused');
    expect(clickhouseAdapter.isInputError(error)).toBe(true);
    expect(fake.queries).toHaveLength(0);
  });

  it('sends readonly=1, the time limit, the caps and the number formats with every request', async () => {
    const fake = new FakeClient();
    const client = await connected(fake, { maxBytesToRead: 5_000_000_000, maxRowsToRead: 1_000_000 });
    await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 2_500, params: { id: 7 } });
    const [args] = fake.queries;
    expect(args.clickhouse_settings).toEqual({
      readonly: '1',
      max_execution_time: 3,
      max_bytes_to_read: '5000000000',
      max_rows_to_read: '1000000',
      max_result_bytes: '16777216',
      // A profile's 'break' (or 'any' for GROUP BY) would return a partial result for a capped query.
      read_overflow_mode: 'throw',
      read_overflow_mode_leaf: 'throw',
      timeout_overflow_mode: 'throw',
      timeout_overflow_mode_leaf: 'throw',
      result_overflow_mode: 'throw',
      group_by_overflow_mode: 'throw',
      sort_overflow_mode: 'throw',
      distinct_overflow_mode: 'throw',
      set_overflow_mode: 'throw',
      join_overflow_mode: 'throw',
      transfer_overflow_mode: 'throw',
      output_format_json_quote_64bit_integers: 1,
      output_format_json_quote_decimals: 1,
      wait_end_of_query: 1,
    });
    expect(args.format).toBe('JSONCompactEachRowWithNamesAndTypes');
    expect(args.query_params).toEqual({ id: 7 });
    expect(args.query_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(args.abort_signal).toBeInstanceOf(AbortSignal);

    // No caps of ours unless configured; never a 0 time limit (0 is unlimited).
    const plain = await connected(fake);
    await plain.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 1 });
    expect(fake.queries[1].clickhouse_settings).toMatchObject({ max_execution_time: 1 });
    expect(fake.queries[1].clickhouse_settings).not.toHaveProperty('max_bytes_to_read');
    expect(fake.queries[1].clickhouse_settings).not.toHaveProperty('max_rows_to_read');
    expect(fake.queries[1].query_id).not.toBe(args.query_id);
  });

  it("cuts a call's time limit to the guide profile's MAX for max_execution_time", async () => {
    const fake = new FakeClient(() => chError('159', 'TIMEOUT_EXCEEDED', 'Timeout exceeded: elapsed 300 seconds'));
    const client = await connected(fake);
    const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 3_600_000 }).catch((e: unknown) => e);
    expect(MAX_EXECUTION_TIME_S).toBe(300);
    expect(fake.queries[0].clickhouse_settings).toMatchObject({ max_execution_time: 300 });
    expect(error).toMatchObject({ name: 'QueryTimeoutError', message: 'Query timed out after 300s' });
  });

  describe("never above the profile's MAX for max_execution_time", () => {
    it('sends a lower MAX in place of the deadline, reads it once, and reports it when the server stops the query', async () => {
      const fake = new FakeClient(() => chError('159', 'TIMEOUT_EXCEEDED', 'Timeout exceeded: elapsed 60 seconds'));
      // A default below the MAX isn't a limit: the MAX is.
      fake.executionTime = { value: '30', max: '60' };
      const client = await connected(fake);
      const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 110_000 }).catch((e: unknown) => e);
      expect(fake.queries[0].clickhouse_settings).toMatchObject({ readonly: '1', max_execution_time: 60 });
      expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 60s' });
      // A call shorter than the MAX keeps its own limit.
      await client.listTables({}, { timeoutMs: 2_500 }).catch(() => {});
      expect(fake.queries[1].clickhouse_settings).toMatchObject({ max_execution_time: 3 });
      // Read once per client, plainly: per-request settings would change what it reads, or be refused.
      expect(fake.settingsReads).toHaveLength(1);
      expect(fake.settingsReads[0]).toMatchObject({ query: "SELECT value, min, max, readonly FROM system.settings WHERE name = 'max_execution_time'" });
      expect(fake.settingsReads[0].clickhouse_settings).toBeUndefined();
    });

    it("doesn't take the profile's default as a limit: the setup guide's 60 MIN 1 MAX 300 gets a route query's 110s", async () => {
      const fake = new FakeClient();
      fake.executionTime = { value: '60', max: '300' };
      const result = await (await connected(fake)).runQuery('SELECT 1 AS x', { maxRows: 10, timeoutMs: 110_000 });
      expect(fake.queries[0].clickhouse_settings).toMatchObject({ max_execution_time: 110 });
      expect(result.rows).toEqual([{ x: 1 }]);
    });

    it.each([
      ['a fractional MAX, rounded down', '1.5', 1],
      ['no constraint', null, 110],
      ['a MAX of 0', '0', 110],
      ['a MAX below 1s, which no whole second fits', '0.5', 110],
      ['an unreadable MAX', 'unlimited', 110],
    ])('sends %s as the time limit it allows', async (_, max, sent) => {
      const fake = new FakeClient();
      fake.executionTime = { value: '0', max };
      await (await connected(fake)).runQuery('SELECT 1', { maxRows: 10, timeoutMs: 110_000 }).catch(() => {});
      expect(fake.queries[0].clickhouse_settings).toMatchObject({ max_execution_time: sent });
    });

    it.each([
      ['a fixed value below the deadline is the limit', '60', '60s'],
      ['a fixed value above the deadline leaves the deadline', '600', '110s'],
      ['a fixed 0 (no limit) leaves the deadline', '0', '110s'],
    ])('runs queries under a CONST constraint without sending max_execution_time: %s', async (_, value, reported) => {
      const fake = new FakeClient((args) => (args.query.includes('sleep(3)') ? chError('159', 'TIMEOUT_EXCEEDED', 'Timeout exceeded: elapsed 60 seconds') : rs(['x'], ['UInt8'], [[1]])));
      // CONST shows no MAX in system.settings, and refuses every value sent, even its own.
      fake.executionTime = { value, max: null, readonly: '1' };
      const client = await connected(fake);
      expect((await client.runQuery('SELECT 1 AS x', { maxRows: 10, timeoutMs: 110_000 })).rows).toEqual([{ x: 1 }]);
      await client.listTables({}, { timeoutMs: 60_000 });
      const error = await client.runQuery('SELECT sleep(3)', { maxRows: 10, timeoutMs: 110_000 }).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: `Query timed out after ${reported}` });
      expect(fake.queries).toHaveLength(3);
      for (const q of fake.queries) {
        expect(q.clickhouse_settings).toMatchObject({ readonly: '1', timeout_overflow_mode: 'throw' });
        expect(q.clickhouse_settings).not.toHaveProperty('max_execution_time');
      }
      expect(fake.settingsReads).toHaveLength(1);
    });

    it("sends at least the profile's MIN, so a call shorter than it runs instead of being refused", async () => {
      const fake = new FakeClient();
      fake.executionTime = { value: '120', min: '120', max: '300' };
      const client = await connected(fake);
      // A 60s metadata lookup, a 110s route query and a call longer than the MIN.
      await client.listTables({}, { timeoutMs: 60_000 });
      expect((await client.runQuery('SELECT 1 AS x', { maxRows: 10, timeoutMs: 110_000 })).rows).toEqual([{ x: 1 }]);
      await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 200_000 });
      expect(fake.queries.map((q) => q.clickhouse_settings?.max_execution_time)).toEqual([120, 120, 200]);
      // A fractional MIN is rounded up: 1 would be below 1.5.
      const fractional = new FakeClient();
      fractional.executionTime = { value: '0', min: '1.5', max: null };
      await (await connected(fractional)).runQuery('SELECT 1', { maxRows: 10, timeoutMs: 500 });
      expect(fractional.queries[0].clickhouse_settings).toMatchObject({ max_execution_time: 2 });
    });

    it("sends no max_execution_time under a CONST constraint that also shows a MIN above the call's limit", async () => {
      const fake = new FakeClient((args) => (args.query.includes('sleep(3)') ? chError('159', 'TIMEOUT_EXCEEDED', 'Timeout exceeded: elapsed 60 seconds') : rs(['x'], ['UInt8'], [[1]])));
      // CONST refuses any value sent, the MIN included; the fixed value is still the limit.
      fake.executionTime = { value: '60', min: '120', max: null, readonly: '1' };
      const client = await connected(fake);
      await client.listTables({}, { timeoutMs: 30_000 });
      expect((await client.runQuery('SELECT 1 AS x', { maxRows: 10, timeoutMs: 110_000 })).rows).toEqual([{ x: 1 }]);
      const error = await client.runQuery('SELECT sleep(3)', { maxRows: 10, timeoutMs: 110_000 }).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 60s' });
      expect(fake.queries).toHaveLength(3);
      for (const q of fake.queries) expect(q.clickhouse_settings).not.toHaveProperty('max_execution_time');
    });

    it("still stops a call shorter than the profile's MIN at its own deadline, and reports that limit", async () => {
      const fake = new FakeClient(hanging);
      fake.executionTime = { value: '120', min: '120', max: null };
      const client = await connected(fake, {}, { timeoutGraceMs: 10 });
      vi.useFakeTimers();
      const call = track(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 60_000 }));
      await vi.advanceTimersByTimeAsync(60_009);
      expect(call.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await call.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 60s' });
      expect(fake.queries[0].clickhouse_settings).toMatchObject({ max_execution_time: 120 });
      expect(fake.commands[0]).toMatchObject({ query: 'KILL QUERY WHERE query_id = {id:String} ASYNC', query_params: { id: fake.queries[0].query_id } });
    });

    it("keeps today's limit when the MAX can't be read, asking again only after a failure the server didn't answer", async () => {
      const refused = new FakeClient();
      refused.executionTime = chError('60', 'UNKNOWN_TABLE', 'Code: 60. DB::Exception: Unknown table system.settings. (UNKNOWN_TABLE)');
      const client = await connected(refused);
      for (let i = 0; i < 2; i++) await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 3_600_000 });
      expect(refused.queries.map((q) => q.clickhouse_settings?.max_execution_time)).toEqual([300, 300]);
      expect(refused.settingsReads).toHaveLength(1);

      const dropped = new FakeClient();
      dropped.executionTime = new Error('socket hang up');
      const retried = await connected(dropped);
      await retried.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 110_000 });
      dropped.executionTime = { value: '60', max: '60' };
      await retried.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 110_000 }).catch(() => {});
      await retried.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 110_000 }).catch(() => {});
      expect(dropped.queries.map((q) => q.clickhouse_settings?.max_execution_time)).toEqual([110, 60, 60]);
      expect(dropped.settingsReads).toHaveLength(2);
    });

    it.each([
      ['after the MAX is learned', ['answer', 'error']],
      ['before the MAX is learned', ['error', 'answer']],
    ] as const)("keeps the MAX one concurrent first call learned when another's read fails on the server %s", async (_, order) => {
      const fake = new FakeClient();
      const reads: { resolve: (r: ClickHouseResultSetLike) => void; reject: (e: unknown) => void }[] = [];
      fake.executionTime = () => new Promise((resolve, reject) => reads.push({ resolve, reject }));
      const client = await connected(fake);
      const calls = [0, 1].map(() => client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 110_000 }));
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      for (const [i, outcome] of order.entries()) {
        if (outcome === 'answer') reads[i].resolve(rs(['max'], ['Nullable(String)'], [['60']]));
        else reads[i].reject(chError('202', 'TOO_MANY_SIMULTANEOUS_QUERIES', 'Code: 202. DB::Exception: Too many simultaneous queries. (TOO_MANY_SIMULTANEOUS_QUERIES)'));
        await new Promise((r) => setTimeout(r, 0));
      }
      await Promise.all(calls);
      await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 110_000 });
      // The call whose read failed first has nothing learned yet and keeps today's limit; after that, the 60 holds.
      expect(fake.queries.map((q) => q.clickhouse_settings?.max_execution_time)).toEqual(order[0] === 'answer' ? [60, 60, 60] : [110, 60, 60]);
      expect(fake.settingsReads).toHaveLength(2);
    });

    it("reads within the call's deadline and signal, and on its own limit for a long call", async () => {
      const fake = new FakeClient();
      fake.executionTime = hanging;
      const client = await connected(fake);
      vi.useFakeTimers();
      const short = track(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 100 }));
      await vi.advanceTimersByTimeAsync(99);
      expect(short.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await short.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 100ms' });
      expect(fake.settingsReads[0].abort_signal?.aborted).toBe(true);
      expect(fake.queries).toHaveLength(0);

      const controller = new AbortController();
      const aborted = track(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 60_000, signal: controller.signal }));
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(await aborted.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
      expect(fake.queries).toHaveLength(0);

      // 10s for the read, then the query with today's limit.
      const long = track(client.runQuery('SELECT 1 AS x', { maxRows: 1, timeoutMs: 60_000 }));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(fake.queries).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(await long.outcome).toMatchObject({ rows: [{ x: 1 }] });
      expect(fake.queries[0].clickhouse_settings).toMatchObject({ max_execution_time: 60 });
      expect(fake.settingsReads).toHaveLength(3);
    });

    it("counts the read's time against the call's deadline: the query gets what is left, not a fresh limit", async () => {
      const fake = new FakeClient(hanging);
      // The read answers (no constraint) after 4s of a 10s call.
      fake.executionTime = () => new Promise((resolve) => setTimeout(() => resolve(rs(['max'], ['Nullable(String)'], [[null]])), 4_000));
      const client = await connected(fake, {}, { timeoutGraceMs: 10 });
      vi.useFakeTimers();
      const call = track(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 10_000 }));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(fake.queries).toHaveLength(1);
      // 10s from the call's start plus the grace period, not 10s from the query's.
      await vi.advanceTimersByTimeAsync(6_009);
      expect(call.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await call.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 10s' });
    });

    it('stops asking once the session knows the profile is readonly=1', async () => {
      const fake = new FakeClient((args) => {
        if (args.query.includes("getSetting('readonly')")) return probeAnswer('1');
        if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
        return rs(['n'], ['UInt64'], [[42]]);
      });
      // A dropped read leaves the MAX unknown: only the readonly=1 profile keeps the next call from asking again.
      fake.executionTime = new Error('socket hang up');
      const client = await connected(fake);
      for (let i = 0; i < 2; i++) expect((await client.runQuery('SELECT 1 AS n', RUN)).rows).toEqual([{ n: 42 }]);
      expect(fake.settingsReads).toHaveLength(1);
    });
  });

  it('keeps both values of same-named columns (SELECT a.id, b.id) under deduped names', async () => {
    const fake = new FakeClient(() => rs(['id', 'id', 'id_2'], ['UInt64', 'UInt64', 'String'], [['1', '2', 'x']]));
    const client = await connected(fake);
    const result = await client.runQuery('SELECT a.id, b.id, a.label AS id_2 FROM a JOIN b ON a.k = b.k', RUN);
    expect(result.columns).toEqual(['id', 'id_3', 'id_2']);
    expect(result.rows).toEqual([{ id: 1, id_3: 2, id_2: 'x' }]);
  });

  it('caps rows with an appended LIMIT and reports truncation', async () => {
    const fake = new FakeClient(() => rs(['n'], ['UInt64'], [['1'], ['2'], ['3'], ['4']], { read_rows: '100000', read_bytes: '800000' }));
    const client = await connected(fake);
    const result = await client.runQuery('SELECT number AS n FROM numbers(10) ORDER BY n -- the first few', { maxRows: 3, timeoutMs: 5_000 });
    expect(fake.queries[0].query).toBe('SELECT number AS n FROM numbers(10) ORDER BY n\nLIMIT 4');
    expect(result.rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(result.columns).toEqual(['n']);
    expect(result.truncated).toBe(true);
    expect(result.usage).toMatchObject({ bytesProcessed: 800000, rowsRead: 100000 });
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);

    const exact = await client.runQuery('SELECT number AS n FROM numbers(10)', { maxRows: 4, timeoutMs: 5_000 });
    expect(exact.truncated).toBe(false);
    expect(exact.rows).toHaveLength(4);
  });

  it('wraps a LIMIT BY, leaves a smaller own LIMIT (minus leading and trailing ; and comments), and refuses what it cannot cap', async () => {
    const fake = new FakeClient();
    const client = await connected(fake);
    await client.runQuery('SELECT k, v FROM t ORDER BY v LIMIT 1 BY k', { maxRows: 5, timeoutMs: 5_000 });
    expect(fake.queries[0].query).toBe('SELECT * FROM (\nSELECT k, v FROM t ORDER BY v LIMIT 1 BY k\n) AS qn_row_limit\nLIMIT 6');
    await client.runQuery('SELECT * FROM t LIMIT 2; -- done', { maxRows: 5, timeoutMs: 5_000 });
    expect(fake.queries[1].query).toBe('SELECT * FROM t LIMIT 2');
    await client.runQuery(';SELECT * FROM t LIMIT 2; -- done', { maxRows: 5, timeoutMs: 5_000 });
    expect(fake.queries[2].query).toBe('SELECT * FROM t LIMIT 2');
    // A SHOW, DESCRIBE or EXPLAIN result can't be capped in SQL, so it never reaches the server.
    for (const sql of ['SHOW TABLES', 'DESCRIBE TABLE t', 'EXPLAIN SELECT 1', 'EXISTS TABLE t']) {
      await expect(client.runQuery(sql, { maxRows: 5, timeoutMs: 5_000 })).rejects.toThrow(SqlRefusedError);
    }
    expect(fake.queries).toHaveLength(3);
  });

  it('wraps a top-level UNION, INTERSECT or EXCEPT: ClickHouse applies a trailing LIMIT to the last query only', async () => {
    const fake = new FakeClient();
    const client = await connected(fake);
    const run = (sql: string) => client.runQuery(sql, { maxRows: 5, timeoutMs: 5_000 });
    await run('SELECT * FROM big UNION ALL SELECT 1');
    expect(fake.queries[0].query).toBe('SELECT * FROM (\nSELECT * FROM big UNION ALL SELECT 1\n) AS qn_row_limit\nLIMIT 6');
    // Its own LIMIT 2 caps the last query, not the result.
    await run('SELECT a FROM big UNION DISTINCT (SELECT a FROM t) LIMIT 2;');
    expect(fake.queries[1].query).toBe('SELECT * FROM (\nSELECT a FROM big UNION DISTINCT (SELECT a FROM t) LIMIT 2\n) AS qn_row_limit\nLIMIT 6');
    await run('WITH x AS (SELECT 1 UNION ALL SELECT 2) SELECT * FROM x EXCEPT SELECT 1');
    expect(fake.queries[2].query).toMatch(/^SELECT \* FROM \(\nWITH x[\s\S]*\n\) AS qn_row_limit\nLIMIT 6$/);
    // A UNION inside a subquery is not combining the result; the EXCEPT column transformer costs a wrap, which still caps.
    await run('SELECT a FROM (SELECT 1 AS a UNION ALL SELECT 3)');
    expect(fake.queries[3].query).toBe('SELECT a FROM (SELECT 1 AS a UNION ALL SELECT 3)\nLIMIT 6');
    await run('SELECT * EXCEPT (b) FROM (SELECT 1 AS a, 2 AS b UNION ALL SELECT 3, 4)');
    expect(fake.queries[4].query).toBe('SELECT * FROM (\nSELECT * EXCEPT (b) FROM (SELECT 1 AS a, 2 AS b UNION ALL SELECT 3, 4)\n) AS qn_row_limit\nLIMIT 6');
  });

  it('takes named params only', async () => {
    const fake = new FakeClient();
    const client = await connected(fake);
    await expect(client.runQuery('SELECT {a:UInt8}', { ...RUN, params: [1] })).rejects.toThrow(/named parameters/);
    expect(fake.queries).toHaveLength(0);
  });

  it('falls back to no per-request settings when the profile is readonly=1', async () => {
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) return probeAnswer('1');
      if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
      return rs(['n'], ['UInt64'], [[42]]);
    });
    const client = await connected(fake);
    const first = await client.runQuery('SELECT count() AS n FROM t', RUN);
    expect(first.rows).toEqual([{ n: 42 }]);
    expect(fake.queries.map((q) => Boolean(q.clickhouse_settings))).toEqual([true, false, false]);
    expect(fake.queries[1].clickhouse_settings).toBeUndefined();
    // Remembered: later calls send no settings at all, and keep the LIMIT.
    await client.runQuery('SELECT * FROM t', RUN);
    expect(fake.queries[3].clickhouse_settings).toBeUndefined();
    expect(fake.queries[3].query).toBe('SELECT * FROM t\nLIMIT 101');
  });

  it("refuses, rather than drops, configured read caps a readonly=1 profile won't take", async () => {
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) return probeAnswer('1');
      if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
      return rs(['n'], ['UInt64'], [[42]]);
    });
    const client = await connected(fake, { maxRowsToRead: 100 });
    for (let i = 0; i < 2; i++) {
      const error = await client.runQuery('SELECT count() AS n FROM t', RUN).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ClickHouseProfileError);
      expect((error as Error).message).toMatch(/readonly=1.*maxRowsToRead can't be applied/);
      expect(clickhouseAdapter.isInputError(error)).toBe(false);
      expect(clickhouseAdapter.errorCode(error)).toBe('profile');
    }
    // Never sent without the caps.
    expect(fake.queries.filter((q) => !q.clickhouse_settings && !q.query.includes('getSetting'))).toEqual([]);
  });

  it("refuses to run under a readonly=1 profile whose overflow modes can't be pinned to 'throw'", async () => {
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) {
        return probeAnswer('1', { ...ALL_THROW, group_by_overflow_mode: 'any', sort_overflow_mode: 'break' });
      }
      if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
      return rs(['n'], ['UInt64'], [[42]]);
    });
    const client = await connected(fake);
    for (let i = 0; i < 2; i++) {
      const error = await client.runQuery('SELECT customer_id, count() AS n FROM t GROUP BY customer_id', RUN).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ClickHouseProfileError);
      expect((error as Error).message).toMatch(/readonly=1.*group_by_overflow_mode = 'any', sort_overflow_mode = 'break'.*partial result/);
      expect(clickhouseAdapter.errorCode(error)).toBe('profile');
      expect(clickhouseAdapter.isInputError(error)).toBe(false);
    }
    // Never sent under the profile's modes.
    expect(fake.queries.filter((q) => !q.clickhouse_settings && !q.query.includes('getSetting'))).toEqual([]);
  });

  it("refuses under a readonly=1 profile whose overflow modes can't be read (a server before 23.11), saying so", async () => {
    const fake = new FakeClient((args) => {
      if (args.query.includes('timeout_overflow_mode_leaf')) return chError('115', 'UNKNOWN_SETTING', "Unknown setting 'timeout_overflow_mode_leaf'");
      if (args.query.includes("getSetting('readonly')")) return rs(['readonly'], ['String'], [['1']]);
      if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
      return rs(['n'], ['UInt64'], [[42]]);
    });
    const error = await (await connected(fake)).runQuery('SELECT 1', RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClickHouseProfileError);
    expect((error as Error).message).toMatch(/overflow modes couldn't be read.*23\.11 or later/);
    expect(fake.queries.filter((q) => !q.clickhouse_settings && !q.query.includes('getSetting'))).toEqual([]);

    const result = await adapterWith(fake).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toMatch(/23\.11 or later/);
    expect(readOnly.fix).toBe('-- Upgrade the server to ClickHouse 23.11 or later.');
  });

  it("reads a readonly=1 profile's overflow modes in every shape its output settings give the map", async () => {
    const breakAt = { ...ALL_THROW, result_overflow_mode: 'break' };
    const shapes = (modes: Record<string, string>) => [
      modes,
      // output_format_json_map_as_array_of_tuples = 1, with and without output_format_json_named_tuples_as_objects.
      Object.entries(modes).map(([keys, values]) => ({ keys, values })),
      Object.entries(modes),
      JSON.stringify(modes),
      JSON.stringify(Object.entries(modes)),
    ];
    const under = async (overflow: unknown) => {
      const fake = new FakeClient((args) => {
        if (args.query.includes("getSetting('readonly')")) return probeAnswer('1', overflow);
        if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
        return rs(['n'], ['UInt64'], [[42]]);
      });
      return (await connected(fake)).runQuery('SELECT count() AS n FROM t', RUN).catch((e: unknown) => e);
    };
    for (const overflow of shapes(breakAt)) {
      const error = await under(overflow);
      expect(error).toBeInstanceOf(ClickHouseProfileError);
      expect((error as Error).message).toMatch(/readonly=1.*\(result_overflow_mode = 'break'\).*partial result/);
    }
    for (const overflow of shapes(ALL_THROW)) expect(await under(overflow)).toMatchObject({ rows: [{ n: 42 }] });
  });

  it("refuses under a readonly=1 profile when the probe's answer lacks an overflow mode or can't be parsed", async () => {
    const { join_overflow_mode: _, ...withoutJoin } = ALL_THROW;
    const answers = [withoutJoin, Object.entries(withoutJoin), null, 'not json', 42, [['read_overflow_mode']], [{ key: 'read_overflow_mode', value: 'throw' }], { ...ALL_THROW, join_overflow_mode: 1 }].map((overflow) => probeAnswer('1', overflow));
    // No overflow column at all.
    answers.push(rs(['readonly'], ['String'], [['1']]));
    for (const answer of answers) {
      const fake = new FakeClient((args) => {
        if (args.query.includes("getSetting('readonly')")) return answer;
        if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
        return rs(['n'], ['UInt64'], [[42]]);
      });
      const error = await (await connected(fake)).runQuery('SELECT 1', RUN).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ClickHouseProfileError);
      expect((error as Error).message).toMatch(/join_overflow_mode \(unreadable\).*partial result/);
      expect((error as ClickHouseProfileError).fix).toContain("MODIFY SETTING join_overflow_mode = 'throw';");
      // Never sent under the profile's modes.
      expect(fake.queries.filter((q) => !q.clickhouse_settings && !q.query.includes('getSetting'))).toEqual([]);
    }
  });

  it('asks for readonly alone only when the server lacks a setting (115); another probe failure is retried on the next call', async () => {
    let failProbe = true;
    const fake = new FakeClient((args) => {
      if (args.query.includes('_overflow_mode') && failProbe) {
        failProbe = false;
        return chError('241', 'MEMORY_LIMIT_EXCEEDED', 'Code: 241. DB::Exception: Memory limit exceeded. (MEMORY_LIMIT_EXCEEDED)');
      }
      if (args.query.includes("getSetting('readonly')")) return probeAnswer('1');
      if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
      return rs(['n'], ['UInt64'], [[42]]);
    });
    const client = await connected(fake);
    const error = await client.runQuery('SELECT count() AS n FROM t', RUN).catch((e: unknown) => e);
    // The original refusal, not "upgrade to 23.11".
    expect(error).not.toBeInstanceOf(ClickHouseProfileError);
    expect(clickHouseErrorCode(error)).toBe('code 164');
    expect(fake.queries.filter((q) => q.query.includes("getSetting('readonly')") && !q.query.includes('_overflow_mode'))).toEqual([]);
    const second = await client.runQuery('SELECT count() AS n FROM t', RUN);
    expect(second.rows).toEqual([{ n: 42 }]);
  });

  it("keeps the call's deadline and signal across the readonly probe and the retry", async () => {
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) return hanging(args);
      // The refusal takes 30ms, so the probe has 70ms of the call's 100ms left.
      return new Promise((_, reject) => setTimeout(() => reject(chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode")), 30));
    });
    const client = await connected(fake);
    vi.useFakeTimers();
    const timeouts = fakeAbortSignalTimeout();
    const timedOut = track(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(99);
    expect(timedOut.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // The probe got what was left of the call's deadline, not its own 10 s or a fresh 100ms.
    expect(timeouts.mock.calls).toEqual([[70]]);
    expect(await timedOut.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 100ms' });

    const controller = new AbortController();
    const aborted = track(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 60_000, signal: controller.signal }));
    // Past the 30ms refusal, so the abort lands during the probe.
    await vi.advanceTimersByTimeAsync(50);
    expect(aborted.settled).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted.settled).toBe(true);
    expect(await aborted.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
  });

  it("times out when the call's deadline stops the probe, even if Date.now() hasn't reached it", async () => {
    // Under load the probe's timer can fire a moment before Date.now() reaches the deadline; a frozen clock makes that every run.
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) return hanging(args);
      return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
    });
    const client = await connected(fake);
    const error = await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 20 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 20ms' });
  });

  it("times out when the probe's limit is exactly what is left of the call's deadline", async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) return hanging(args);
      return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
    });
    const client = await connected(fake);
    const error = await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 10_000 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 10s' });
  }, 20_000);

  it('gives the retry under a readonly=1 profile only what is left of the time limit', async () => {
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) return new Promise((resolve) => setTimeout(() => resolve(probeAnswer('1')), 60));
      if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
      return hanging(args);
    });
    const client = await connected(fake);
    vi.useFakeTimers();
    fakeAbortSignalTimeout();
    const run = track(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(60);
    // The probe answered at 60ms: the retry, sent without settings, has the 40ms left (no grace without max_execution_time).
    expect(fake.queries.map((q) => [q.query.includes('getSetting'), q.clickhouse_settings !== undefined])).toEqual([
      [false, true],
      [true, false],
      [false, false],
    ]);
    await vi.advanceTimersByTimeAsync(39);
    expect(run.settled).toBe(false);
    expect(fake.queries[2].abort_signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.queries[2].abort_signal?.aborted).toBe(true);
    expect(await run.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 100ms' });
  });

  it("treats a 164 as the SQL's fault when the profile isn't read-only", async () => {
    const fake = new FakeClient((args) => {
      if (args.query.includes("getSetting('readonly')")) return rs(['readonly'], ['String'], [['0']]);
      if (args.query.includes('SETTINGS')) return chError('164', 'READONLY', "Cannot modify 'max_threads' setting in readonly mode");
      return rs(['x'], ['UInt8'], [[1]]);
    });
    const client = await connected(fake);
    const error = await client.runQuery('SELECT * FROM (SELECT 1 SETTINGS max_threads = 1)', RUN).catch((e: unknown) => e);
    expect(clickhouseAdapter.errorCode(error)).toBe('code 164');
    expect(clickhouseAdapter.isInputError(error)).toBe(true);
    await client.runQuery('SELECT 1', RUN);
    expect(fake.queries.at(-1)?.clickhouse_settings).toMatchObject({ readonly: '1' });
  });

  it('refuses to run under a readonly=2 profile', async () => {
    const fake = new FakeClient((args) =>
      args.query.includes("getSetting('readonly')") ? rs(['readonly'], ['String'], [['2']]) : chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode"),
    );
    const client = await connected(fake);
    const error = await client.runQuery('SELECT 1', RUN).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/readonly=2/);
    // A 164 inside, but no SQL rewrite can fix the profile.
    expect(clickhouseAdapter.isInputError(error)).toBe(false);
    expect(clickhouseAdapter.errorCode(error)).toBe('profile');
    expect(fake.queries.every((q) => q.query.includes('getSetting') || q.clickhouse_settings)).toBe(true);
  });

  it('aborts the request and kills the query at the time limit', async () => {
    const fake = new FakeClient(hanging);
    const client = await connected(fake, {}, { timeoutGraceMs: 10 });
    vi.useFakeTimers();
    const run = track(client.runQuery('SELECT sleep(3)', { maxRows: 1, timeoutMs: 50 }));
    // The limit plus the grace period for the server's own max_execution_time.
    await vi.advanceTimersByTimeAsync(59);
    expect(fake.queries[0].abort_signal?.aborted).toBe(false);
    expect(fake.commands).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await run.outcome;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect((error as Error).message).toBe('Query timed out after 50ms');
    expect(fake.queries[0].abort_signal?.aborted).toBe(true);
    expect(fake.commands[0]).toMatchObject({ query: 'KILL QUERY WHERE query_id = {id:String} ASYNC', query_params: { id: fake.queries[0].query_id } });
    expect(clickhouseAdapter.errorCode(error)).toBe('timeout');
    expect(clickhouseAdapter.isInputError(error)).toBe(false);
  });

  it("stops on the caller's signal", async () => {
    const fake = new FakeClient(hanging);
    const client = await connected(fake);
    const controller = new AbortController();
    const running = client.runQuery('SELECT sleep(3)', { maxRows: 1, timeoutMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const error = await running.catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(fake.commands).toHaveLength(1);
    await expect(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 1_000, signal: controller.signal })).rejects.toMatchObject({ reason: 'aborted' });
  });

  it("reports the server's TIMEOUT_EXCEEDED as a timeout", async () => {
    const client = await connected(new FakeClient(() => chError('159', 'TIMEOUT_EXCEEDED', 'Timeout exceeded: elapsed 1.0 seconds')));
    const error = await client.runQuery('SELECT sleep(3)', { maxRows: 1, timeoutMs: 1_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(clickhouseAdapter.isInputError(error)).toBe(false);
  });

  it('surfaces an error sent after the HTTP 200 as an engine error, redacted', async () => {
    const fake = new FakeClient(() =>
      body(
        (async function* () {
          yield line(['x']);
          throw chError('60', 'UNKNOWN_TABLE', `Unknown table expression identifier 'nope' ${PASSWORD}`);
        })(),
      ),
    );
    const client = await connected(fake);
    const error = await client.runQuery('SELECT * FROM nope', RUN).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/^Query execution failed: .*Unknown table/);
    expect((error as Error).message).not.toContain(PASSWORD);
    expect((error as Error).cause).toBeInstanceOf(ClickHouseError);
    expect(clickhouseAdapter.errorCode(error)).toBe('code 60');
    // What query history records for it: the client's own code.
    expect(client.errorCode(error)).toBe('code 60');
    expect(clickhouseAdapter.isInputError(error)).toBe(true);
  });

  describe('the byte budget (maxBytes)', () => {
    /** A body of `count` chunks at most, each pulled only as the reader takes it; `pulled` says how many were. */
    function endless(chunk: (i: number) => string, count = 100_000) {
      const source = { pulled: 0, result: undefined as ClickHouseResultSetLike | undefined };
      const reply = () => {
        source.result = body(
          (function* () {
            for (; source.pulled < count; source.pulled++) yield chunk(source.pulled);
          })(),
        );
        vi.spyOn(source.result, 'close');
        return source.result;
      };
      return { source, reply };
    }

    it('drops a body past the budget that never ends a line: closes it, aborts the request, kills the query', async () => {
      const { source, reply } = endless((i) => (i === 0 ? '["' : 'x'.repeat(100)));
      const fake = new FakeClient(reply);
      const client = await connected(fake);
      const error = await client.runQuery("SELECT repeat('x', 100000000) FROM generate_series(1, 100)", { ...RUN, maxBytes: 1_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect((error as Error).message).toBe('The result is too large to read (over 1000 bytes). Narrow the query: select fewer columns or rows, or aggregate.');
      expect(source.pulled).toBeLessThan(20);
      expect(source.result!.close).toHaveBeenCalledTimes(1);
      expect(fake.queries[0].abort_signal?.aborted).toBe(true);
      expect(fake.commands).toEqual([expect.objectContaining({ query: 'KILL QUERY WHERE query_id = {id:String} ASYNC', query_params: { id: fake.queries[0].query_id } })]);
    });

    it('stops reading many small rows once they pass the budget', async () => {
      const { source, reply } = endless((i) => (i === 0 ? line(['s']) : i === 1 ? line(['String']) : line(['y'.repeat(40)])), 10_000);
      const fake = new FakeClient(reply);
      const client = await connected(fake);
      const error = await client.runQuery('SELECT s FROM t', { maxRows: 100_000, timeoutMs: 10_000, maxBytes: 1_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect(source.pulled).toBeLessThan(100);
      expect(fake.queries[0].abort_signal?.aborted).toBe(true);
      expect(fake.commands).toHaveLength(1);
      expect(clickhouseAdapter.errorCode(error)).toBe('result-too-large');
      expect(client.errorCode(error)).toBe('result-too-large');
      expect(clickhouseAdapter.isInputError(error)).toBe(true);
    });

    it('returns a result under the budget unchanged, and sends the budget as max_result_bytes', async () => {
      const fake = new FakeClient(() => rs(['n', 's'], ['UInt64', 'String'], [['1', 'a'], ['2', 'b']]));
      const client = await connected(fake);
      const plain = await client.runQuery('SELECT n, s FROM t', RUN);
      const budgeted = await client.runQuery('SELECT n, s FROM t', { ...RUN, maxBytes: 1_000 });
      expect(budgeted).toEqual({ ...plain, usage: { ...plain.usage, durationMs: budgeted.usage.durationMs } });
      expect(budgeted.rows).toEqual([{ n: 1, s: 'a' }, { n: 2, s: 'b' }]);
      expect(fake.queries.map((q) => q.clickhouse_settings?.max_result_bytes)).toEqual(['16777216', '1000']);
      expect(fake.commands).toEqual([]);
    });

    it('refuses an invalid budget before anything reaches the server', async () => {
      const fake = new FakeClient();
      const client = await connected(fake);
      await expect(client.runQuery('SELECT 1', { ...RUN, maxBytes: 0 })).rejects.toThrow('Invalid maxBytes: 0');
      expect(fake.queries).toHaveLength(0);
    });

    it('still holds under a readonly=1 profile, which takes no max_result_bytes', async () => {
      const { source, reply } = endless((i) => (i === 0 ? '["' : 'x'.repeat(100)));
      const fake = new FakeClient((args) => {
        if (args.query.includes("getSetting('readonly')")) return probeAnswer('1');
        if (args.clickhouse_settings) return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
        return reply();
      });
      const client = await connected(fake);
      const error = await client.runQuery('SELECT s FROM t', { ...RUN, maxBytes: 1_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect(fake.queries.at(-1)?.clickhouse_settings).toBeUndefined();
      expect(source.pulled).toBeLessThan(20);
    });
  });

  it('runs concurrent calls as independent requests', async () => {
    const fake = new FakeClient(
      (args) =>
        new Promise((resolve) => {
          const n = Number(/SELECT (\d+)/.exec(args.query)![1]);
          setTimeout(() => resolve(rs(['n'], ['UInt64'], [[String(n)]])), 50 - n * 10);
        }),
    );
    const client = await connected(fake);
    const results = await Promise.all([1, 2, 3, 4].map((n) => client.runQuery(`SELECT ${n} AS n`, RUN)));
    expect(results.map((r) => r.rows[0].n)).toEqual([1, 2, 3, 4]);
    expect(new Set(fake.queries.map((q) => q.query_id)).size).toBe(4);
  });

  it('closes the client', async () => {
    const fake = new FakeClient();
    const client = await connected(fake);
    await client.close();
    expect(fake.closed).toBe(true);
  });
});

describe('result types', () => {
  it('splits type names at top-level commas', () => {
    expect(parseTypeName("DateTime64(3, 'Asia/Tokyo')")).toEqual({ name: 'DateTime64', args: ['3', "'Asia/Tokyo'"] });
    expect(parseTypeName('Map(String, Array(Tuple(a UInt64, b String)))')).toEqual({ name: 'Map', args: ['String', 'Array(Tuple(a UInt64, b String))'] });
    expect(parseTypeName("Enum8('a,b' = 1, 'c' = 2)").args).toEqual(["'a,b' = 1", "'c' = 2"]);
    expect(parseTypeName('UInt64')).toEqual({ name: 'UInt64', args: [] });
  });

  it.each([
    ['UInt64 max (quoted)', 'UInt64', '18446744073709551615', '18446744073709551615'],
    ['a small UInt64', 'UInt64', '42', 42],
    ['Int64 min', 'Int64', '-9223372036854775808', '-9223372036854775808'],
    ['Int256', 'Int256', '-57896044618658097711785492504343953926634992332820282019728792003956564819968', '-57896044618658097711785492504343953926634992332820282019728792003956564819968'],
    ['a small Int128', 'Int128', '3', 3],
    ['Decimal(38, 10) beyond a double', 'Decimal(38, 10)', '1234567890123456789.0123456789', '1234567890123456789.0123456789'],
    ['an exact Decimal', 'Decimal(12, 2)', '1.5', 1.5],
    ['Decimal64', 'Decimal64(3)', '-0.125', -0.125],
    ['UInt32 (never quoted)', 'UInt32', 4294967295, 4294967295],
    ['Float64 nan (null on the wire)', 'Float64', null, null],
    ['Float64 inf as text', 'Float64', 'inf', null],
    ['Float32', 'Float32', 1.25, 1.25],
    ['Bool', 'Bool', true, true],
    ['UUID', 'UUID', '61f0c404-5cb3-11e7-907b-a6006ad3dba0', '61f0c404-5cb3-11e7-907b-a6006ad3dba0'],
    ['Date', 'Date', '2026-01-01', '2026-01-01'],
    ['Date32', 'Date32', '1900-01-01', '1900-01-01'],
    ["DateTime64(3, 'UTC')", "DateTime64(3, 'UTC')", '2026-01-01 00:01:00.000', '2026-01-01T00:01:00.000Z'],
    ["DateTime('Etc/UTC')", "DateTime('Etc/UTC')", '2026-01-01 00:01:00', '2026-01-01T00:01:00Z'],
    ["DateTime64(6, 'Asia/Tokyo')", "DateTime64(6, 'Asia/Tokyo')", '2026-01-01 00:01:00.123456', '2025-12-31T15:01:00.123456Z'],
    ['New York in summer', "DateTime('America/New_York')", '2026-07-01 12:00:00', '2026-07-01T16:00:00Z'],
    ['New York in winter', "DateTime('America/New_York')", '2026-01-01 12:00:00', '2026-01-01T17:00:00Z'],
    ['DateTime without a zone (wall time)', 'DateTime', '2026-01-01 00:00:00', '2026-01-01T00:00:00'],
    ['DateTime in an unknown zone (wall time)', "DateTime('Mars/Base')", '2026-01-01 00:00:00', '2026-01-01T00:00:00'],
    ['DateTime already ISO', "DateTime('UTC')", '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
    ['Array(UInt64)', 'Array(UInt64)', ['18446744073709551615', '1'], ['18446744073709551615', 1]],
    ['Array(Nullable(Int64))', 'Array(Nullable(Int64))', [null, '-1'], [null, -1]],
    ["Map(String, Decimal(38, 10))", 'Map(String, Decimal(38, 10))', { k: '0.1000000001', big: '99999999999999999999.5' }, { k: 0.1000000001, big: '99999999999999999999.5' }],
    ['Map(String, UInt64)', 'Map(String, UInt64)', { a: '18446744073709551615' }, { a: '18446744073709551615' }],
    ['Nullable(Decimal(18, 3)) null', 'Nullable(Decimal(18, 3))', null, null],
    ['Nullable(Decimal(38, 3))', 'Nullable(Decimal(38, 3))', '12345678901234567890.123', '12345678901234567890.123'],
    ['LowCardinality(Nullable(String))', 'LowCardinality(Nullable(String))', 'x', 'x'],
    ['an unnamed Tuple', 'Tuple(UInt64, String)', ['18446744073709551615', 'a'], ['18446744073709551615', 'a']],
    ['a named Tuple (an object)', 'Tuple(a UInt64, b DateTime(\'UTC\'))', { a: '5', b: '2026-01-01 00:00:00' }, { a: 5, b: '2026-01-01T00:00:00Z' }],
    ['SimpleAggregateFunction', 'SimpleAggregateFunction(sum, UInt64)', '18446744073709551615', '18446744073709551615'],
    ['JSON', 'JSON', { a: { b: 1 } }, { a: { b: 1 } }],
  ])('%s', (_, type, value, expected) => {
    expect(clickHouseValueToJson(value, type)).toEqual(expected);
  });

  it('keeps the wall time in the hour a DST change repeats, reading it the earlier way', () => {
    // 01:30 happens twice in New York on 2026-11-01: 05:30Z (EDT) first.
    expect(clickHouseDateTimeToJson('2026-11-01 01:30:00', 'America/New_York')).toBe('2026-11-01T05:30:00Z');
  });

  it('turns a whole row into JSON that survives stringify', async () => {
    const fake = new FakeClient(() =>
      rs(
        ['u', 'd', 't', 'nt', 'm', 'arr', 'f', 'n'],
        ['UInt64', 'Decimal(38, 10)', "DateTime64(3, 'UTC')", 'Tuple(a UInt64, b String)', 'Map(String, Decimal(18, 3))', 'Array(Int64)', 'Float64', 'Nullable(Int128)'],
        [['18446744073709551615', '1.5', '2026-01-01 00:01:00.000', { a: '5', b: 'x' }, { k: '2' }, ['1'], null, null]],
      ),
    );
    const client = await connected(fake);
    const { rows } = await client.runQuery('SELECT 1', RUN);
    expect(JSON.parse(JSON.stringify(rows))).toEqual([
      { u: '18446744073709551615', d: 1.5, t: '2026-01-01T00:01:00.000Z', nt: { a: 5, b: 'x' }, m: { k: 2 }, arr: [1], f: null, n: null },
    ]);
  });
});

describe('errors', () => {
  it.each([
    ['62', 'SYNTAX_ERROR', true],
    ['60', 'UNKNOWN_TABLE', true],
    ['81', 'UNKNOWN_DATABASE', true],
    ['47', 'UNKNOWN_IDENTIFIER', true],
    ['46', 'UNKNOWN_FUNCTION', true],
    ['36', 'BAD_ARGUMENTS', true],
    ['42', 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH', true],
    ['43', 'ILLEGAL_TYPE_OF_ARGUMENT', true],
    ['352', 'AMBIGUOUS_COLUMN_NAME', true],
    ['53', 'TYPE_MISMATCH', true],
    ['386', 'NO_COMMON_TYPE', true],
    ['497', 'ACCESS_DENIED', true],
    ['164', 'READONLY', true],
    ['158', 'TOO_MANY_ROWS', true],
    ['307', 'TOO_MANY_BYTES', true],
    ['396', 'TOO_MANY_ROWS_OR_BYTES', true],
    ['215', 'NOT_AN_AGGREGATE', true],
    ['184', 'ILLEGAL_AGGREGATION', true],
    ['159', 'TIMEOUT_EXCEEDED', false],
    ['516', 'AUTHENTICATION_FAILED', false],
    ['194', 'REQUIRED_PASSWORD', false],
    ['195', 'IP_ADDRESS_NOT_ALLOWED', false],
    ['209', 'SOCKET_TIMEOUT', false],
    ['210', 'NETWORK_ERROR', false],
    ['241', 'MEMORY_LIMIT_EXCEEDED', false],
    ['452', 'SETTING_CONSTRAINT_VIOLATION', false],
  ])('code %s %s → input error %s', (code, type, input) => {
    const error = chError(code, type);
    expect(clickHouseErrorCode(error)).toBe(`code ${code}`);
    expect(isClickHouseInputError(error)).toBe(input);
    expect(isClickHouseInputError(new Error('wrapped', { cause: error }))).toBe(input);
  });

  it('classifies network failures and unknowns', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8123'), { code: 'ECONNREFUSED' });
    expect(clickHouseErrorCode(refused)).toBe('code ECONNREFUSED');
    expect(isClickHouseInputError(refused)).toBe(false);
    expect(clickHouseErrorCode(new Error('?'))).toBe('no code');
  });

  it('wraps a network failure in plain words', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const client = await connected(new FakeClient(() => refused));
    const error = (await client.runQuery('SELECT 1', RUN).catch((e: Error) => e)) as Error;
    expect(error.message).toBe('Query failed: the server refused the connection');
    expect(isClickHouseInputError(error)).toBe(false);
  });

  it.each([
    [chError('516', 'AUTHENTICATION_FAILED'), /Authentication failed for user "qn_reader"/],
    [chError('195', 'IP_ADDRESS_NOT_ALLOWED'), /may not sign in from this server's IP address/],
    [Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), /refused the connection.*8443/],
    [Object.assign(new Error('x'), { code: 'ENOTFOUND' }), /Couldn't resolve host "abc.eu-west-1.aws.clickhouse.cloud"/],
    [Object.assign(new Error('x'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }), /tls.caRef/],
    [Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), /isn't for "abc.eu-west-1.aws.clickhouse.cloud"/],
    [new Error('The user aborted a request.'), /No answer from abc.eu-west-1.aws.clickhouse.cloud:8443 within 10s/],
    [new Error(`weird ${PASSWORD}`), /^Could not sign in: weird \[redacted\]$/],
  ])('describes sign-in failure %#', (error, expected) => {
    expect(describeClickHouseConnectError(error, settings(), 10_000, [PASSWORD])).toMatch(expected);
  });
});

describe('SETTINGS and FORMAT clauses', () => {
  it.each([
    ['SELECT 1 SETTINGS max_threads = 1', 'SETTINGS'],
    ['SELECT 1 FORMAT JSON', 'FORMAT'],
    ['select 1 format Null;', 'FORMAT'],
    ['SELECT 1 FORMAT CSV SETTINGS a = 1', 'FORMAT'],
    ['SELECT format, settings FROM t', null],
    ["SELECT format('{}', x) FROM t", null],
    ['SELECT * FROM (SELECT 1 SETTINGS a = 1)', null],
    ['SELECT t.format FROM t', null],
    ['SELECT x AS format', null],
  ])('%s → %s', (sql, expected) => {
    expect(topLevelClause(sql)).toBe(expected);
  });
});

describe('introspection', () => {
  const tables = () => rs(
    ['database', 'name', 'engine', 'total_rows', 'comment'],
    ['String', 'String', 'String', 'Nullable(UInt64)', 'String'],
    [
      ['marts', 'dim_customers', 'MergeTree', '1000', 'Customers dimension'],
      ['marts', 'fct_orders', 'ReplacingMergeTree', '18446744073709551615', 'Orders fact table'],
      ['marts', 'mv_daily', 'MaterializedView', null, ''],
      ['marts', 'regions', 'Dictionary', '3', ''],
      ['marts', 'v_orders', 'View', null, 'Orders per customer'],
    ],
  );

  it('lists tables inside the configured databases, with kinds, estimates and comments', async () => {
    const fake = new FakeClient(tables);
    const client = await connected(fake);
    const listed = await client.listTables();
    expect(fake.queries[0].query_params).toEqual({ dbs: ['analytics', 'marts'] });
    expect(fake.queries[0].clickhouse_settings).toMatchObject({ readonly: '1', max_execution_time: 30 });
    expect(listed).toEqual([
      { schema: 'marts', name: 'dim_customers', kind: 'TABLE', rowEstimate: 1000, description: 'Customers dimension' },
      { schema: 'marts', name: 'fct_orders', kind: 'TABLE', rowEstimate: 18446744073709552000, description: 'Orders fact table' },
      { schema: 'marts', name: 'mv_daily', kind: 'MATERIALIZED_VIEW', rowEstimate: null, description: null },
      { schema: 'marts', name: 'regions', kind: 'OTHER', rowEstimate: 3, description: null },
      { schema: 'marts', name: 'v_orders', kind: 'VIEW', rowEstimate: null, description: 'Orders per customer' },
    ]);
    expect((await client.listTables({ pattern: '%per customer%' })).map((t) => t.name)).toEqual(['v_orders']);
    await client.listTables({ schemas: ['marts', 'secret_db'] });
    expect(fake.queries.at(-1)?.query_params).toEqual({ dbs: ['marts'] });
  });

  it('lists nothing, without a query, outside the scope', async () => {
    const fake = new FakeClient(tables);
    const client = await connected(fake);
    expect(await client.listTables({ schemas: ['secret_db'] })).toEqual([]);
    expect(fake.queries).toHaveLength(0);
  });

  it("lists every database the user was granted, configured or not, with its table count, but the server's own", async () => {
    const fake = new FakeClient((args) =>
      args.query.includes('system.databases')
        ? rs(['name'], ['String'], [['analytics'], ['marts'], ['raw']])
        : rs(['database', 'table_count'], ['String', 'UInt64'], [['marts', '5'], ['raw', '12']]),
    );
    const client = await connected(fake);
    expect(await client.listSchemas()).toEqual({ schemas: [
      { name: 'analytics', tableCount: 0 },
      { name: 'marts', tableCount: 5 },
      { name: 'raw', tableCount: 12 },
    ], complete: true });
    const databases = fake.queries.find((q) => q.query.includes('system.databases'))!;
    expect(databases.query).toContain("NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')");
    // Not limited to the configured databases; read-only, as every catalog read.
    for (const q of fake.queries) {
      expect(q.query_params ?? {}).toEqual({});
      expect(q.clickhouse_settings).toMatchObject({ readonly: '1', max_execution_time: 30 });
    }
  });

  it("stops listSchemas on the caller's signal and kills its queries", async () => {
    const fake = new FakeClient(hanging);
    const client = await connected(fake);
    const controller = new AbortController();
    const running = client.listSchemas({ timeoutMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    expect(await running.catch((e: unknown) => e)).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(fake.queries.every((q) => q.abort_signal?.aborted)).toBe(true);
  });

  it('describes a table: columns, nullability, defaults, comments', async () => {
    const fake = new FakeClient((args) =>
      args.query.includes('system.columns')
        ? rs(
            ['name', 'type', 'default_kind', 'default_expression', 'comment'],
            ['String', 'String', 'String', 'String', 'String'],
            [
              ['order_id', 'UInt64', '', '', 'Primary key'],
              ['email', 'Nullable(String)', '', '', ''],
              ['created', "DateTime('UTC')", 'DEFAULT', 'now()', ''],
              ['country', 'LowCardinality(Nullable(String))', '', '', ''],
              ['plan', 'LowCardinality(String)', '', '', ''],
            ],
          )
        : rs(['engine', 'comment'], ['String', 'String'], [['View', 'Orders view']]),
    );
    const client = await connected(fake);
    const described = await client.describeTable({ schema: 'marts', name: "o'rders" });
    expect(fake.queries.map((q) => q.query_params)).toEqual([
      { db: 'marts', tbl: "o'rders" },
      { db: 'marts', tbl: "o'rders" },
    ]);
    expect(fake.queries.some((q) => q.query.includes("o'rders"))).toBe(false);
    expect(described).toEqual({
      table: { schema: 'marts', name: "o'rders" },
      kind: 'VIEW',
      description: 'Orders view',
      columns: [
        { name: 'order_id', type: 'UInt64', nullable: false, defaultValue: null, comment: 'Primary key' },
        { name: 'email', type: 'Nullable(String)', nullable: true, defaultValue: null, comment: null },
        { name: 'created', type: "DateTime('UTC')", nullable: false, defaultValue: 'now()', comment: null },
        { name: 'country', type: 'LowCardinality(Nullable(String))', nullable: true, defaultValue: null, comment: null },
        { name: 'plan', type: 'LowCardinality(String)', nullable: false, defaultValue: null, comment: null },
      ],
    });
  });

  it('says not found outside the scope, and for tables the user cannot see', async () => {
    const fake = new FakeClient(() => rs(['name'], ['String']));
    const client = await connected(fake);
    await expect(client.describeTable({ schema: 'secret_db', name: 'hidden' })).rejects.toThrow('Table secret_db.hidden not found (or not visible to this user)');
    // Our words naming only what it was given: the agent tool passes it on as it is.
    await expect(client.describeTable({ schema: 'secret_db', name: 'hidden' })).rejects.toBeInstanceOf(ObjectNameError);
    expect(fake.queries).toHaveLength(0);
    await expect(client.describeTable({ schema: 'marts', name: 'nope' })).rejects.toThrow('not found');
    await expect(client.describeTable({ schema: 'marts', name: 'nope' })).rejects.toBeInstanceOf(ObjectNameError);
  });

  it("stops listTables on the caller's signal and kills the query", async () => {
    const fake = new FakeClient(hanging);
    const client = await connected(fake);
    const controller = new AbortController();
    const running = client.listTables({}, { timeoutMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const error = await running.catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(fake.queries[0].abort_signal?.aborted).toBe(true);
    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]).toMatchObject({ query: 'KILL QUERY WHERE query_id = {id:String} ASYNC', query_params: { id: fake.queries[0].query_id } });
  });

  it("describeTable takes the caller's time limit in place of the 30s one", async () => {
    const fake = new FakeClient(hanging);
    const client = await connected(fake, {}, { timeoutGraceMs: 10 });
    vi.useFakeTimers();
    const described = track(client.describeTable({ schema: 'marts', name: 'orders' }, { timeoutMs: 50 }));
    // Past the read of the profile's MAX for max_execution_time (none here).
    await vi.advanceTimersByTimeAsync(0);
    // Its two lookups run in parallel, each under the caller's limit (max_execution_time 1s) plus the grace period.
    expect(fake.queries.map((q) => q.clickhouse_settings?.max_execution_time)).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(59);
    expect(fake.queries.map((q) => q.abort_signal?.aborted)).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await described.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 50ms' });
    expect(fake.queries.map((q) => q.abort_signal?.aborted)).toEqual([true, true]);
    expect(fake.commands).toHaveLength(2);
    for (const command of fake.commands) expect(command).toMatchObject({ query: 'KILL QUERY WHERE query_id = {id:String} ASYNC' });
    expect(fake.commands.map((c) => c.query_params?.id)).toEqual(fake.queries.map((q) => q.query_id));
  });
});

describe('test()', () => {
  interface Server {
    grants?: string[] | Error;
    /** SHOW GRANTS FINAL: the user's and its roles' grants merged; by default the same as `grants`. */
    finalGrants?: string[] | Error;
    readonlyProfile?: '0' | '1' | '2';
    /** The profile's overflow modes that aren't 'throw', as getSetting reads them. */
    overflow?: Record<string, string>;
    /** The answer to every request that carries settings (a readonly profile answers 164 first). */
    settingsError?: Error;
    databases?: string[];
    session?: Error;
    ping?: PingResult;
  }

  function server({ grants = ['GRANT SELECT ON analytics.* TO qn_reader', 'GRANT SELECT ON marts.* TO qn_reader'], finalGrants, readonlyProfile = '0', overflow = {}, settingsError, databases = ['analytics', 'marts'], session, ping }: Server = {}) {
    const lines = (g: string[] | Error) => (g instanceof Error ? g : rs(['GRANTS'], ['String'], g.map((line) => [line])));
    const fake = new FakeClient((args) => {
      if (args.clickhouse_settings && readonlyProfile !== '0') return chError('164', 'READONLY', "Cannot modify 'readonly' setting in readonly mode");
      if (args.clickhouse_settings && settingsError) return settingsError;
      const q = args.query;
      if (q.includes('version()')) return session ?? rs(['version', 'user', 'db', 'time_zone'], ['String', 'String', 'String', 'String'], [['26.11.1.2890', 'qn_reader', 'analytics', 'UTC']]);
      if (q.includes("getSetting('readonly')")) return probeAnswer(readonlyProfile, { ...ALL_THROW, ...overflow });
      if (q.includes('system.databases')) return rs(['name'], ['String'], databases.map((d) => [d]));
      if (q === 'SHOW GRANTS') return lines(grants);
      if (q === 'SHOW GRANTS FINAL') return lines(finalGrants ?? grants);
      return rs(['1'], ['UInt8'], [[1]]);
    });
    if (ping) fake.pingResult = ping;
    fake.readonlyProfile = readonlyProfile === '1';
    return fake;
  }

  const statuses = (result: { checks: { id: string; status: string }[] }) => Object.fromEntries(result.checks.map((c) => [c.id, c.status]));

  it('passes for a SELECT-only user, and closes the client', async () => {
    const fake = server();
    const result = await adapterWith(fake).test(settings(), SECRETS);
    expect(statuses(result)).toEqual({ secret: 'pass', connect: 'pass', query: 'pass', databases: 'pass', readOnly: 'pass' });
    expect(result.ok).toBe(true);
    expect(result.checks.find((c) => c.id === 'query')?.message).toContain('ClickHouse 26.11.1.2890, time zone UTC');
    expect(fake.pings[0]).toMatchObject({ select: false });
    // The sign-in query goes plain; the probe carries readonly=1 and the caps.
    expect(fake.queries[0].clickhouse_settings).toBeUndefined();
    expect(fake.queries[1]).toMatchObject({ query: 'SELECT 1', clickhouse_settings: { readonly: '1' } });
    expect(fake.closed).toBe(true);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it("passes under a profile whose max_execution_time MAX is below the test's limit, sending that MAX", async () => {
    const fake = server();
    fake.executionTime = { value: '5', max: '10' };
    const result = await adapterWith(fake).test(settings(), SECRETS);
    expect(statuses(result)).toEqual({ secret: 'pass', connect: 'pass', query: 'pass', databases: 'pass', readOnly: 'pass' });
    expect(fake.queries[1]).toMatchObject({ query: 'SELECT 1', clickhouse_settings: { readonly: '1', max_execution_time: 10 } });
  });

  it('passes under a profile that holds max_execution_time with CONST, sending none', async () => {
    const fake = server();
    fake.executionTime = { value: '60', max: null, readonly: '1' };
    const result = await adapterWith(fake).test(settings(), SECRETS);
    expect(statuses(result)).toEqual({ secret: 'pass', connect: 'pass', query: 'pass', databases: 'pass', readOnly: 'pass' });
    expect(fake.queries[1]).toMatchObject({ query: 'SELECT 1', clickhouse_settings: { readonly: '1' } });
    expect(fake.queries[1].clickhouse_settings).not.toHaveProperty('max_execution_time');
  });

  it("passes under a profile whose max_execution_time MIN is above the test's limit, sending that MIN", async () => {
    const fake = server();
    fake.executionTime = { value: '120', min: '120', max: '300' };
    const result = await adapterWith(fake).test(settings(), SECRETS);
    expect(statuses(result)).toEqual({ secret: 'pass', connect: 'pass', query: 'pass', databases: 'pass', readOnly: 'pass' });
    expect(fake.queries[1]).toMatchObject({ query: 'SELECT 1', clickhouse_settings: { readonly: '1', max_execution_time: 120 } });
  });

  describe("notes which queries the max_execution_time the server applies stops early, naming each path's own limit", () => {
    const OLD_SERVER = 'Servers without MODIFY SETTING: a bare SETTINGS clause replaces the whole list, so repeat every setting the profile has.';
    /** The paths whose own limit is above s, by that limit. */
    const cut = (s: number) =>
      ([
        [300, 'agent runs, certification runs, evals, dashboard refreshes, scheduled queries'],
        [110, 'chart, table and paper re-runs, CSV downloads, workflow apps'],
        [60, 'catalog lookups'],
      ] as const)
        .filter(([limit]) => s < limit)
        .map(([limit, paths]) => `${paths} (${limit}s)`)
        .join('; ');
    const note = {
      const: (s: number) =>
        `The settings profile fixes max_execution_time at ${s}s with CONST, below query.new's own time limits, so these queries are stopped at ${s}s: ${cut(s)}. To give them their full time, replace the CONST with the setup guide's MAX of 300: ALTER SETTINGS PROFILE <profile> MODIFY SETTING max_execution_time = 60 MIN 1 MAX 300 WRITABLE; ${OLD_SERVER}`,
      readonly: (s: number) =>
        `The settings profile's own max_execution_time is ${s}s, and query.new sends no settings under a readonly=1 profile, so these queries are stopped at ${s}s: ${cut(s)}. To give them their full time, raise the profile's value to 300 (WRITABLE lifts a CONST, should the profile have one: readonly=1 hides it): ALTER SETTINGS PROFILE <profile> MODIFY SETTING max_execution_time = 300 MIN 1 MAX 300 WRITABLE; ${OLD_SERVER}`,
      changeableInReadonly: (s: number) =>
        `The settings profile's own max_execution_time is ${s}s, and query.new sends no settings under a readonly=1 profile, so these queries are stopped at ${s}s: ${cut(s)}. To give them their full time, raise the profile's value to 300 and its MAX with it, keeping CHANGEABLE_IN_READONLY: ALTER SETTINGS PROFILE <profile> MODIFY SETTING max_execution_time = 300 MIN 1 MAX 300 CHANGEABLE_IN_READONLY; ${OLD_SERVER}`,
      max: (s: number) =>
        `The settings profile's MAX for max_execution_time is ${s}s, below query.new's own time limits, so query.new stops these queries at ${s}s: ${cut(s)}. To give them their full time, raise the MAX to 300 (the setup guide's): ALTER SETTINGS PROFILE <profile> MODIFY SETTING max_execution_time = 60 MIN 1 MAX 300; ${OLD_SERVER}`,
    };

    it.each<[string, boolean, FakeClient['executionTime'], string | null]>([
      // CONST: query.new sends none, so the fixed value applies.
      ['a CONST of 60', false, { value: '60', max: null, readonly: '1' }, note.const(60)],
      ['a CONST of 300', false, { value: '300', max: null, readonly: '1' }, null],
      // readonly=1: query.new sends none, so the profile's value applies; system.settings shows it as CONST with no MIN or MAX, hiding the guide's constraint.
      ['readonly=1, value 60 under the guide constraint', true, { value: '60', min: '1', max: '300' }, note.readonly(60)],
      ['readonly=1, value 300', true, { value: '300', min: '1', max: '300' }, null],
      ['readonly=1, value 0 (no limit)', true, { value: '0', min: '1', max: '300' }, null],
      // readonly=1 + CHANGEABLE_IN_READONLY: the real MIN and MAX show, but query.new still sends none, so the value applies, not the MAX.
      ['CHANGEABLE_IN_READONLY, value 60 under a MAX of 300', true, { value: '60', min: '1', max: '300', changeableInReadonly: true }, note.changeableInReadonly(60)],
      ['CHANGEABLE_IN_READONLY, value 60 under a MIN only', true, { value: '60', min: '1', max: null, changeableInReadonly: true }, note.changeableInReadonly(60)],
      ['CHANGEABLE_IN_READONLY, value 30 under a MAX of 60', true, { value: '30', min: '1', max: '60', changeableInReadonly: true }, note.changeableInReadonly(30)],
      ['CHANGEABLE_IN_READONLY, value 300 under a MAX of 300', true, { value: '300', min: '1', max: '300', changeableInReadonly: true }, null],
      ['CHANGEABLE_IN_READONLY, value 0 (no limit)', true, { value: '0', min: '1', max: '300', changeableInReadonly: true }, null],
      // Otherwise query.new sends its own limit, at most the MAX: the MAX applies, whatever the value.
      ['a MAX of 60', false, { value: '60', max: '60' }, note.max(60)],
      ['a MAX of 200', false, { value: '60', max: '200' }, note.max(200)],
      ['a MAX of 300', false, { value: '60', max: '300' }, null],
      ['no MAX', false, { value: '60', max: null }, null],
    ])('%s', async (_, readonlyProfile, executionTime, expected) => {
      const fake = server({ readonlyProfile: readonlyProfile ? '1' : '0' });
      fake.executionTime = executionTime;
      const readOnly = (await adapterWith(fake).test(settings(), SECRETS)).checks.find((c) => c.id === 'readOnly')!;
      expect(readOnly.status).toBe('pass');
      expect((readOnly.notes ?? []).filter((n) => n.includes('max_execution_time'))).toEqual(expected ? [expected] : []);
      if (readonlyProfile) {
        expect(readOnly.notes?.[0]).toMatch(/readonly=1.*overflow modes/);
        // query.new sent no settings after the 164.
        expect(fake.queries.at(-1)?.clickhouse_settings).toBeUndefined();
      }
    });
  });

  it('passes with a note when the profile is already readonly=1', async () => {
    const result = await adapterWith(server({ readonlyProfile: '1' })).test(settings(), SECRETS);
    expect(result.ok).toBe(true);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('pass');
    expect(readOnly.message).toBe('qn_reader has only read privileges, and its settings profile is readonly=1 (see the notes).');
    expect(readOnly.notes?.join(' ')).toMatch(/readonly=1.*overflow modes, which are all 'throw'.*lose precision.*Read caps/);
  });

  it("fails a readonly=1 profile with an overflow mode other than 'throw', with the fix", async () => {
    const result = await adapterWith(server({ readonlyProfile: '1', overflow: { read_overflow_mode: 'throw', result_overflow_mode: 'break' } })).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(result.ok).toBe(false);
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toMatch(/result_overflow_mode = 'break'.*partial result/);
    expect(readOnly.fix).toContain('ALTER SETTINGS PROFILE <profile> MODIFY SETTING readonly = 0;');
    expect(readOnly.fix).toContain("ALTER SETTINGS PROFILE <profile> MODIFY SETTING result_overflow_mode = 'throw';");
  });

  it("fails a profile whose constraint holds an overflow mode at 'break', with the fix", async () => {
    const result = await adapterWith(
      server({ settingsError: chError('452', 'SETTING_CONSTRAINT_VIOLATION', 'Code: 452. DB::Exception: Setting group_by_overflow_mode should not be changed. (SETTING_CONSTRAINT_VIOLATION)') }),
    ).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toMatch(/constraint.*group_by_overflow_mode.*'throw'.*partial result/);
    expect(readOnly.fix).toContain("ALTER SETTINGS PROFILE <profile> MODIFY SETTING group_by_overflow_mode = 'throw';");
    expect(statuses(result).databases).toBe('unknown');
  });

  it('says which ClickHouse version it needs when the server lacks a setting it sends', async () => {
    const result = await adapterWith(
      server({ settingsError: chError('115', 'UNKNOWN_SETTING', "Code: 115. DB::Exception: Unknown setting 'timeout_overflow_mode_leaf'. (UNKNOWN_SETTING)") }),
    ).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toMatch(/ClickHouse 26\.11\.1\.2890 doesn't know.*23\.11 or later/);
  });

  it('never suggests a bare ALTER SETTINGS PROFILE ... SETTINGS, which replaces every setting of the profile', async () => {
    const results = await Promise.all([
      adapterWith(server({ readonlyProfile: '1' })).test(settings({ maxBytesToRead: 1e9 }), SECRETS),
      adapterWith(server({ settingsError: chError('452', 'SETTING_CONSTRAINT_VIOLATION', "Setting max_execution_time shouldn't be greater than 60") })).test(settings(), SECRETS),
    ]);
    for (const result of results) {
      const fix = result.checks.find((c) => c.id === 'readOnly')?.fix ?? '';
      expect(fix).toMatch(/ALTER SETTINGS PROFILE <profile> MODIFY SETTING /);
      expect(fix).not.toMatch(/PROFILE <profile> SETTINGS/);
    }
  });

  it('fails a readonly=2 profile with a fix', async () => {
    const result = await adapterWith(server({ readonlyProfile: '2' })).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toMatch(/readonly=2/);
    expect(readOnly.fix).toMatch(/readonly = 0/);
    expect(result.checks.find((c) => c.id === 'databases')?.status).toBe('unknown');
  });

  it('fails a user with more than SELECT, with the REVOKEs', async () => {
    const result = await adapterWith(
      server({
        grants: [
          'GRANT SELECT(a, b), INSERT, ALTER UPDATE ON marts.fct_orders TO qn_reader',
          'GRANT SOURCES ON *.* TO qn_reader',
          'GRANT SHOW TABLES, SELECT ON analytics.* TO qn_reader',
        ],
      }),
    ).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(result.ok).toBe(false);
    expect(readOnly.message).toContain('INSERT, ALTER UPDATE ON marts.fct_orders; SOURCES ON *.*');
    expect(readOnly.fix).toContain('REVOKE INSERT, ALTER UPDATE ON marts.fct_orders FROM qn_reader;');
    expect(readOnly.fix).toContain('REVOKE SOURCES ON *.* FROM qn_reader;');
    expect(readOnly.fix).not.toContain('analytics');
  });

  it("is unknown when SHOW GRANTS is refused, and notes roles it can't judge", async () => {
    const refused = await adapterWith(server({ grants: chError('497', 'ACCESS_DENIED') })).test(settings(), SECRETS);
    expect(statuses(refused).readOnly).toBe('unknown');
    expect(refused.ok).toBe(true);
    const roles = await adapterWith(server({ grants: ['GRANT SELECT ON marts.* TO qn_reader', 'GRANT analyst TO qn_reader'] })).test(settings(), SECRETS);
    expect(roles.checks.find((c) => c.id === 'readOnly')?.notes?.join(' ')).toContain('role analyst');
  });

  it('fails a write grant on a quoted name with a space, instead of reading it as a role', async () => {
    const result = await adapterWith(server({ grants: ['GRANT SELECT ON analytics.* TO qn_reader', 'GRANT INSERT ON `my db`.* TO qn_reader'] })).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toContain('INSERT ON `my db`.*');
    expect(readOnly.fix).toContain('REVOKE INSERT ON `my db`.* FROM qn_reader;');
  });

  it("reads its roles' privileges with SHOW GRANTS FINAL, and says to revoke the role for those", async () => {
    const fake = server({
      grants: ['GRANT SELECT ON marts.* TO qn_reader', 'GRANT INSERT ON analytics.* TO qn_reader', 'GRANT analyst TO qn_reader'],
      finalGrants: ['GRANT SELECT, ALTER DELETE ON marts.* TO qn_reader', 'GRANT INSERT ON analytics.* TO qn_reader'],
    });
    const result = await adapterWith(fake).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toBe(
      'qn_reader has more than read access: INSERT ON analytics.*; ALTER DELETE ON marts.* (through a granted role). Use a user with only SELECT on the chosen databases.',
    );
    expect(readOnly.fix?.split('\n').slice(0, 2)).toEqual([
      'REVOKE INSERT ON analytics.* FROM qn_reader;',
      '-- Through a granted role (analyst): revoke the role that grants it, REVOKE <role> FROM qn_reader; (an admin sees each role\'s privileges with SHOW GRANTS FOR <role>).',
    ]);
    expect(readOnly.fix).not.toContain('REVOKE ALTER DELETE');
    expect(fake.queries.some((q) => q.query === 'SHOW GRANTS FINAL' && q.clickhouse_settings?.readonly === '1')).toBe(true);

    // A role that only reads passes, saying its grants were included.
    const reader = await adapterWith(server({ grants: ['GRANT SELECT ON marts.* TO qn_reader', 'GRANT analyst TO qn_reader'], finalGrants: ['GRANT SELECT ON marts.* TO qn_reader', 'GRANT SELECT ON analytics.* TO qn_reader'] })).test(settings(), SECRETS);
    expect(reader.checks.find((c) => c.id === 'readOnly')).toMatchObject({ status: 'pass', notes: ["Includes the privileges of qn_reader's role analyst (SHOW GRANTS FINAL)."] });
  });

  it("is unknown, not pass, when it can't read its roles' privileges", async () => {
    const result = await adapterWith(
      server({ grants: ['GRANT SELECT ON marts.* TO qn_reader', 'GRANT analyst TO qn_reader'], finalGrants: chError('62', 'SYNTAX_ERROR', 'Syntax error: failed at position 13 (FINAL)') }),
    ).test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('unknown');
    expect(readOnly.notes?.join(' ')).toMatch(/role analyst, whose privileges couldn't be read \(SHOW GRANTS FINAL: /);
  });

  it('fails a readonly=1 profile when read caps are configured, since they would be dropped', async () => {
    const result = await adapterWith(server({ readonlyProfile: '1' })).test(settings({ maxBytesToRead: 1e9 }), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toMatch(/maxBytesToRead can't be applied/);
    expect(readOnly.fix).toMatch(/readonly = 0/);
  });

  it('fails a missing database with the GRANT', async () => {
    const result = await adapterWith(server({ databases: ['marts'] })).test(settings(), SECRETS);
    const databases = result.checks.find((c) => c.id === 'databases')!;
    expect(databases.status).toBe('fail');
    expect(databases.fix).toBe('GRANT SELECT ON analytics.* TO qn_reader;');
  });

  it('fails the sign-in in plain words', async () => {
    const auth = await adapterWith(server({ session: chError('516', 'AUTHENTICATION_FAILED', `password ${PASSWORD} wrong`) })).test(settings(), SECRETS);
    expect(statuses(auth)).toMatchObject({ connect: 'fail', query: 'unknown' });
    expect(auth.checks[1].message).toMatch(/Authentication failed/);
    const down = await adapterWith(server({ ping: { success: false, error: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) } })).test(settings(), SECRETS);
    expect(down.checks[1].message).toMatch(/refused the connection/);
    for (const r of [auth, down]) expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('fails the query step for other errors after signing in', async () => {
    const result = await adapterWith(server({ session: chError('241', 'MEMORY_LIMIT_EXCEEDED') })).test(settings(), SECRETS);
    expect(statuses(result)).toMatchObject({ connect: 'pass', query: 'fail' });
  });

  it('needs the secrets', async () => {
    const noPassword = await adapterWith(server()).test(settings(), {});
    expect(statuses(noPassword).secret).toBe('fail');
    const noCa = await adapterWith(server()).test(settings({ tls: { caRef: 'secret:CH_CA' } }), SECRETS);
    expect(noCa.checks[0].message).toContain('secret:CH_CA');
  });

  it('stops at its deadline', async () => {
    const fake = new FakeClient(hanging);
    const result = await adapterWith(fake).test(settings(), SECRETS, { timeoutMs: 50 });
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.status === 'fail')?.message).toMatch(/Timed out|No answer/);
    expect(fake.closed).toBe(true);
  });
});

describe('setupGuide', () => {
  it('creates a profile with MIN and MAX, and a SELECT-only user per database', () => {
    const guide = clickhouseAdapter.setupGuide(settings({ databases: ['analytics', 'web-events'] }));
    expect(guide).toContain('max_execution_time = 60 MIN 1 MAX 300,');
    expect(guide).toContain("result_overflow_mode = 'throw' CONST;");
    expect(guide).toContain("CREATE USER qn_reader IDENTIFIED BY '...' SETTINGS PROFILE 'qn_profile';");
    expect(guide).toContain('GRANT SELECT ON analytics.* TO qn_reader;');
    expect(guide).toContain('GRANT SELECT ON `web-events`.* TO qn_reader;');
    expect(guide).toMatch(/MIN 1/);
    expect(guide).toMatch(/readonly = 1/);
    expect(clickhouseAdapter.setupGuide({})).toContain('GRANT SELECT ON <database>.* TO qn_reader;');
    expect(guide).toContain('max_bytes_to_read = 100000000000 MIN 1 MAX 100000000000,');
    expect(guide).toMatch(/its own time limit with each query: at most 300 seconds, and never more than the profile's `MAX` for `max_execution_time`/);
    // The guide's default of 60 is below what query.new sends, so only the MAX can be the customer's cap.
    expect(guide).toMatch(/That `MAX` is how you cap how long query\.new's queries run.*The default \(60 above\) is no cap/);
  });

  it("raises the profile's max_bytes_to_read MAX to a configured maxBytesToRead, which is sent with every query", () => {
    const guide = clickhouseAdapter.setupGuide(settings({ maxBytesToRead: 500_000_000_000 }));
    expect(guide).toContain('max_bytes_to_read = 100000000000 MIN 1 MAX 500000000000,');
  });

  it('reads grants', () => {
    expect(excessGrants(['GRANT SELECT ON marts.* TO r', 'GRANT SHOW TABLES, SELECT(a, b), dictGet ON x.* TO r'])).toEqual({ problems: [], revokes: [], roles: [] });
    expect(excessGrants(['GRANT SELECT ON marts.* TO r WITH GRANT OPTION']).problems).toEqual(['WITH GRANT OPTION on marts.*']);
    expect(excessGrants(['GRANT ALL ON *.* TO r']).revokes).toEqual(['REVOKE ALL ON *.* FROM r;']);
    // Quoted names with spaces, or the keywords ON and TO, stay names.
    expect(excessGrants(['GRANT ALTER UPDATE ON `my db`.`to on` TO `qn reader`'])).toEqual({
      problems: ['ALTER UPDATE ON `my db`.`to on`'],
      revokes: ['REVOKE ALTER UPDATE ON `my db`.`to on` FROM `qn reader`;'],
      roles: [],
    });
    expect(excessGrants(['GRANT `an analyst`, loader TO qn_reader WITH ADMIN OPTION'])).toEqual({ problems: [], revokes: [], roles: ['`an analyst`, loader'] });
  });
});
