import { ClickHouseLogLevel, createClient } from '@clickhouse/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { SqlRefusedError } from '../read-only';
import type { WarehouseClient } from '../types';
import {
  ClickHouseProfileError,
  ClickHouseSession,
  createClickHouseAdapter,
  ClickHouseSettingsSchema,
  defaultClickHouseClientFactory,
  QueryTimeoutError,
  type ClickHouseSettings,
} from './clickhouse';

// The default server is local: loopback, which the host policy refuses.
const clickhouseAdapter = createClickHouseAdapter({ hostGuard: ANY_HOST });

/**
 * The adapter against a real ClickHouse server, e.g. the single binary:
 *   ./clickhouse server --config-file=./config.xml   (HTTP on 127.0.0.1:18123)
 * with database marts holding fct_orders (100,000 rows) and a reader granted
 * SELECT on marts.*. Runs only with CLICKHOUSE_TESTS=1. CLICKHOUSE_URL
 * (default http://127.0.0.1:18123), CLICKHOUSE_USER / CLICKHOUSE_PASSWORD for
 * the reader. With CLICKHOUSE_ADMIN_PASSWORD (user CLICKHOUSE_ADMIN_USER,
 * default admin) it also creates the setup guide's profile and users, and
 * drops them afterwards.
 */

const URL_ = process.env.CLICKHOUSE_URL ?? 'http://127.0.0.1:18123';
const READER = process.env.CLICKHOUSE_USER ?? 'qn_reader';
const READER_PASSWORD = process.env.CLICKHOUSE_PASSWORD ?? '';
const ADMIN = process.env.CLICKHOUSE_ADMIN_USER ?? 'admin';
const ADMIN_PASSWORD = process.env.CLICKHOUSE_ADMIN_PASSWORD;
const RUN = { maxRows: 100, timeoutMs: 20_000 };
const TAG = `qn_t_${Math.random().toString(36).slice(2, 8)}`;
const GUIDE_PASSWORD = `pw-${TAG}-never-shown`;

function settings(username: string, overrides: Record<string, unknown> = {}): ClickHouseSettings {
  return ClickHouseSettingsSchema.parse({
    url: URL_,
    databases: ['marts'],
    username,
    auth: { mode: 'password', secretRef: 'secret:CLICKHOUSE_PASSWORD' },
    ...overrides,
  });
}

describe.runIf(process.env.CLICKHOUSE_TESTS === '1')('ClickHouse adapter against a server', () => {
  describe('as the configured reader', () => {
    let client: WarehouseClient;
    beforeAll(async () => {
      client = await clickhouseAdapter.connect(settings(READER), { password: READER_PASSWORD });
    });
    afterAll(async () => {
      await client?.close();
    });

    it('caps rows exactly and reports truncation and usage', async () => {
      const result = await client.runQuery('SELECT order_id, amount, ordered_at, order_date, tags, meta FROM marts.fct_orders ORDER BY order_id', { maxRows: 5, timeoutMs: 20_000 });
      expect(result.rows).toHaveLength(5);
      expect(result.truncated).toBe(true);
      expect(result.rows[0]).toMatchObject({ order_id: 1, ordered_at: '2026-01-01T00:00:00.000Z', order_date: '2026-01-01', tags: ['t0'], meta: { k: '0' } });
      expect(result.usage.rowsRead).toBeGreaterThan(0);
      const exact = await client.runQuery('SELECT number FROM numbers(5)', { maxRows: 5, timeoutMs: 20_000 });
      expect(exact.truncated).toBe(false);
      const by = await client.runQuery('SELECT customer_id, order_id FROM marts.fct_orders ORDER BY order_id LIMIT 1 BY customer_id', { maxRows: 7, timeoutMs: 20_000 });
      expect(by.rows).toHaveLength(7);
      expect(by.truncated).toBe(true);
      // ClickHouse binds a trailing LIMIT to the last branch only (this returns 301 rows unwrapped).
      const union = await client.runQuery('SELECT number FROM numbers(200) UNION ALL SELECT number FROM numbers(200) LIMIT 101', { maxRows: 100, timeoutMs: 20_000 });
      expect(union.rows).toHaveLength(100);
      expect(union.truncated).toBe(true);
    });

    it('refuses what it cannot cap, before the server sees it', async () => {
      for (const sql of ['SHOW TABLES FROM marts', 'DESCRIBE TABLE marts.fct_orders', 'EXPLAIN SELECT 1', 'EXISTS TABLE marts.fct_orders']) {
        await expect(client.runQuery(sql, RUN)).rejects.toBeInstanceOf(SqlRefusedError);
      }
    });

    it('binds named params, inert', async () => {
      const result = await client.runQuery('SELECT count() AS n FROM marts.dim_customers WHERE name = {nm:String}', { ...RUN, params: { nm: "x' OR '1'='1" } });
      expect(result.rows).toEqual([{ n: 0 }]);
    });

    it('refuses writes, table functions and settings', async () => {
      for (const sql of ["INSERT INTO marts.dim_customers (customer_id, name) VALUES (1, 'a')", "SELECT * FROM url('http://127.0.0.1:18123/?query=SELECT+1', CSV)", 'SELECT 1 SETTINGS readonly = 0']) {
        await expect(client.runQuery(sql, RUN)).rejects.toBeInstanceOf(SqlRefusedError);
      }
    });

    it('classifies SQL mistakes', async () => {
      const error = await client.runQuery('SELECT * FROM marts.nope', RUN).catch((e: unknown) => e);
      expect(clickhouseAdapter.errorCode(error)).toBe('code 60');
      expect(clickhouseAdapter.isInputError(error)).toBe(true);
      const hidden = await client.runQuery('SELECT * FROM secret_db.hidden', RUN).catch((e: unknown) => e);
      expect(clickhouseAdapter.isInputError(hidden)).toBe(true);
    });

    it('surfaces an error raised late in the result', async () => {
      const error = await client.runQuery('SELECT number, throwIf(number = 99999, \'late\') AS x FROM numbers(100000) WHERE number % 1000 = 999', { maxRows: 500, timeoutMs: 20_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(clickhouseAdapter.errorCode(error)).toBe('code 395');
    });

    it('lists and describes only granted objects', async () => {
      const tables = await client.listTables();
      expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(['dim_customers', 'fct_orders', 'v_orders_by_customer']));
      expect(tables.find((t) => t.name === 'fct_orders')).toMatchObject({ kind: 'TABLE', rowEstimate: 100000, description: 'Orders fact table' });
      expect(tables.find((t) => t.name === 'v_orders_by_customer')).toMatchObject({ kind: 'VIEW', description: 'Orders per customer' });
      expect(await client.listTables({ schemas: ['secret_db'] })).toEqual([]);
      const described = await client.describeTable({ schema: 'marts', name: 'dim_customers' });
      expect(described.columns).toEqual([
        { name: 'customer_id', type: 'UInt32', nullable: false, defaultValue: null, comment: 'PK' },
        { name: 'name', type: 'String', nullable: false, defaultValue: null, comment: 'Display name' },
        { name: 'email', type: 'Nullable(String)', nullable: true, defaultValue: null, comment: 'May be null' },
      ]);
      await expect(client.describeTable({ schema: 'secret_db', name: 'hidden' })).rejects.toThrow('not found');
    });

    it('keeps both values of same-named columns (SELECT a.id, b.id), whatever names the server gives them', async () => {
      const result = await client.runQuery(
        'SELECT o.customer_id, c.customer_id, o.order_id FROM marts.fct_orders AS o JOIN marts.dim_customers AS c ON c.customer_id = o.customer_id ORDER BY o.order_id',
        { maxRows: 1, timeoutMs: 20_000 },
      );
      expect(new Set(result.columns).size).toBe(3);
      expect(Object.keys(result.rows[0])).toEqual(result.columns);
      const [a, b] = result.columns.map((name) => result.rows[0][name]);
      expect(a).toBe(b);
    });

    it('runs calls in parallel', async () => {
      const results = await Promise.all([1, 2, 3, 4, 5].map((n) => client.runQuery(`SELECT ${n} AS n, count() AS c FROM marts.fct_orders`, RUN)));
      expect(results.map((r) => r.rows[0])).toEqual([1, 2, 3, 4, 5].map((n) => ({ n, c: 100000 })));
    });

    it('passes test()', async () => {
      const result = await clickhouseAdapter.test(settings(READER), { password: READER_PASSWORD });
      expect(result.checks.map((c) => [c.id, c.status])).toEqual([
        ['secret', 'pass'],
        ['connect', 'pass'],
        ['query', 'pass'],
        ['databases', 'pass'],
        ['readOnly', 'pass'],
      ]);
    });

    it('fails test() with a wrong password, in plain words', async () => {
      const result = await clickhouseAdapter.test(settings(READER), { password: 'wrong-password-123' });
      expect(result.checks[1]).toMatchObject({ status: 'fail' });
      expect(result.checks[1].message).toMatch(/Authentication failed|password/);
      expect(JSON.stringify(result)).not.toContain('wrong-password-123');
    });
  });

  describe.runIf(ADMIN_PASSWORD !== undefined)("the setup guide's user, created by an admin", () => {
    const admin = createClient({ url: URL_, username: ADMIN, password: ADMIN_PASSWORD, log: { level: ClickHouseLogLevel.OFF } });
    const reader = `${TAG}_reader`;
    const writer = `${TAG}_writer`;
    const ro2 = `${TAG}_ro2`;
    const profile = `${TAG}_profile`;
    const ro2Profile = `${TAG}_ro2_profile`;
    // Overflow modes other than 'throw': as a plain default, held by a constraint, and under readonly=1.
    const loose = `${TAG}_loose`;
    const held = `${TAG}_held`;
    const ro1Loose = `${TAG}_ro1_loose`;
    const looseProfile = `${TAG}_loose_profile`;
    const heldProfile = `${TAG}_held_profile`;
    const ro1LooseProfile = `${TAG}_ro1_loose_profile`;
    // readonly=1 profiles whose output settings serialize the probe's map as an array (of {keys, values}, of [key, value]).
    const ro1Tuples = `${TAG}_ro1_tuples`;
    const ro1Pairs = `${TAG}_ro1_pairs`;
    const ro1TuplesThrow = `${TAG}_ro1_tuples_throw`;
    const ro1TuplesProfile = `${TAG}_ro1_tuples_profile`;
    const ro1PairsProfile = `${TAG}_ro1_pairs_profile`;
    const ro1TuplesThrowProfile = `${TAG}_ro1_tuples_throw_profile`;
    // A customer's cap on query.new's time limit: a MAX below what calls ask for.
    const capped = `${TAG}_capped`;
    const cappedProfile = `${TAG}_capped_profile`;
    let client: WarehouseClient;

    beforeAll(async () => {
      for (const query of [
        `CREATE SETTINGS PROFILE ${profile} SETTINGS max_execution_time = 60 MIN 1 MAX 300, max_result_rows = 100001 MIN 1 MAX 100001, max_bytes_to_read = 100000000000 MIN 1 MAX 100000000000, result_overflow_mode = 'throw' CONST`,
        `CREATE USER ${reader} IDENTIFIED BY '${GUIDE_PASSWORD}' SETTINGS PROFILE '${profile}'`,
        `GRANT SELECT ON marts.* TO ${reader}`,
        `CREATE USER ${writer} IDENTIFIED BY '${GUIDE_PASSWORD}' SETTINGS PROFILE '${profile}'`,
        `GRANT SELECT, INSERT ON marts.* TO ${writer}`,
        `CREATE SETTINGS PROFILE ${ro2Profile} SETTINGS readonly = 2`,
        `CREATE USER ${ro2} IDENTIFIED BY '${GUIDE_PASSWORD}' SETTINGS PROFILE '${ro2Profile}'`,
        `GRANT SELECT ON marts.* TO ${ro2}`,
        `CREATE SETTINGS PROFILE ${looseProfile} SETTINGS max_result_rows = 1000, result_overflow_mode = 'break'`,
        `CREATE SETTINGS PROFILE ${heldProfile} SETTINGS max_rows_in_distinct = 10, distinct_overflow_mode = 'break' CONST`,
        `CREATE SETTINGS PROFILE ${ro1LooseProfile} SETTINGS readonly = 1, max_result_rows = 1000, result_overflow_mode = 'break'`,
        `CREATE SETTINGS PROFILE ${ro1TuplesProfile} SETTINGS readonly = 1, output_format_json_map_as_array_of_tuples = 1, max_result_rows = 1000, result_overflow_mode = 'break'`,
        `CREATE SETTINGS PROFILE ${ro1PairsProfile} SETTINGS readonly = 1, output_format_json_map_as_array_of_tuples = 1, output_format_json_named_tuples_as_objects = 0, max_result_rows = 1000, result_overflow_mode = 'break'`,
        `CREATE SETTINGS PROFILE ${ro1TuplesThrowProfile} SETTINGS readonly = 1, output_format_json_map_as_array_of_tuples = 1`,
        `CREATE SETTINGS PROFILE ${cappedProfile} SETTINGS max_execution_time = 1 MIN 1 MAX 2`,
        ...[
          [loose, looseProfile],
          [held, heldProfile],
          [ro1Loose, ro1LooseProfile],
          [ro1Tuples, ro1TuplesProfile],
          [ro1Pairs, ro1PairsProfile],
          [ro1TuplesThrow, ro1TuplesThrowProfile],
          [capped, cappedProfile],
        ].flatMap(([user, p]) => [`CREATE USER ${user} IDENTIFIED BY '${GUIDE_PASSWORD}' SETTINGS PROFILE '${p}'`, `GRANT SELECT ON marts.* TO ${user}`]),
      ]) {
        await admin.command({ query });
      }
      client = await clickhouseAdapter.connect(settings(reader, { maxRowsToRead: 50_000_000 }), { password: GUIDE_PASSWORD });
    });

    afterAll(async () => {
      await client?.close();
      for (const query of [
        `DROP USER IF EXISTS ${reader}, ${writer}, ${ro2}, ${loose}, ${held}, ${ro1Loose}, ${ro1Tuples}, ${ro1Pairs}, ${ro1TuplesThrow}, ${capped}`,
        `DROP SETTINGS PROFILE IF EXISTS ${profile}, ${ro2Profile}, ${looseProfile}, ${heldProfile}, ${ro1LooseProfile}, ${ro1TuplesProfile}, ${ro1PairsProfile}, ${ro1TuplesThrowProfile}, ${cappedProfile}`,
      ]) {
        await admin.command({ query }).catch(() => {});
      }
      await admin.close();
    });

    it('returns 64-bit integers, decimals and zoned times exactly', async () => {
      const { rows } = await client.runQuery(
        "SELECT toUInt64('18446744073709551615') AS u, toInt128('-170141183460469231731687303715884105728') AS i, toDecimal128('1234567890123456789.0123456789', 10) AS d, toDateTime64('2026-01-01 00:01:00', 3, 'Asia/Tokyo') AS t, [toUInt64('18446744073709551615')] AS a, map('k', toDecimal128('99999999999999999999.5', 1)) AS m, nan AS f, CAST(NULL, 'Nullable(Decimal(38, 3))') AS n",
        RUN,
      );
      expect(rows).toEqual([
        {
          u: '18446744073709551615',
          i: '-170141183460469231731687303715884105728',
          d: '1234567890123456789.0123456789',
          t: '2025-12-31T15:01:00.000Z',
          a: ['18446744073709551615'],
          m: { k: '99999999999999999999.5' },
          f: null,
          n: null,
        },
      ]);
    });

    it('stops at the time limit', async () => {
      const error = await client.runQuery('SELECT sleep(3)', { maxRows: 1, timeoutMs: 1_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(QueryTimeoutError);
      expect(clickhouseAdapter.isInputError(error)).toBe(false);
    });

    it("runs under a profile's lower MAX for max_execution_time, never sending more, and reports it as the limit", async () => {
      const cappedClient = await clickhouseAdapter.connect(settings(capped), { password: GUIDE_PASSWORD });
      try {
        // A 20s call: sending 20 would break the MAX on every query (SETTING_CONSTRAINT_VIOLATION).
        expect((await cappedClient.runQuery('SELECT 1 AS n', RUN)).rows).toEqual([{ n: 1 }]);
        // The profile's default (1) isn't the limit: the MAX (2) is.
        const { rows } = await cappedClient.runQuery("SELECT getSetting('max_execution_time') AS sent, sleep(1.5) AS slept", RUN);
        expect(Number(rows[0].sent)).toBe(2);
        const error = await cappedClient.runQuery('SELECT sleep(3)', RUN).catch((e: unknown) => e);
        expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 2s' });
      } finally {
        await cappedClient.close();
      }
      expect((await clickhouseAdapter.test(settings(capped), { password: GUIDE_PASSWORD })).ok).toBe(true);
    });

    it('enforces the read caps', async () => {
      const capped = await clickhouseAdapter.connect(settings(reader, { maxRowsToRead: 1_000 }), { password: GUIDE_PASSWORD });
      try {
        const error = await capped.runQuery('SELECT count() FROM marts.fct_orders WHERE amount > 0', RUN).catch((e: unknown) => e);
        expect(clickhouseAdapter.errorCode(error)).toBe('code 158');
        expect(clickhouseAdapter.isInputError(error)).toBe(true);
        // SETTINGS in a subquery pass the guard and the server, but change nothing: the cap still holds.
        const nested = await capped.runQuery('SELECT * FROM (SELECT count() FROM marts.fct_orders WHERE amount > 0 SETTINGS max_rows_to_read = 0, readonly = 0)', RUN).catch((e: unknown) => e);
        expect(clickhouseAdapter.errorCode(nested)).toBe('code 158');
      } finally {
        await capped.close();
      }
    });

    it('refuses table functions and writes on the server too (past the guard)', async () => {
      const session = new ClickHouseSession(defaultClickHouseClientFactory({ url: URL_, username: reader, password: GUIDE_PASSWORD, log: { level: ClickHouseLogLevel.OFF } }));
      try {
        for (const sql of ["SELECT * FROM url('http://127.0.0.1:18123/?query=SELECT+1', CSV)", 'CREATE TEMPORARY TABLE t (a UInt8) ENGINE = Memory']) {
          const error = await session.fetch(sql, 10_000).catch((e: unknown) => e);
          expect(['code 164', 'code 497']).toContain(clickhouseAdapter.errorCode(error));
        }
        expect(session.profileReadOnly).toBe(false);
      } finally {
        await session.close();
      }
    });

    it('passes test() for the guide user, and fails a user that can write', async () => {
      const ok = await clickhouseAdapter.test(settings(reader), { password: GUIDE_PASSWORD });
      expect(ok.ok).toBe(true);
      expect(ok.checks.find((c) => c.id === 'readOnly')?.notes).toBeUndefined();
      const wide = await clickhouseAdapter.test(settings(writer), { password: GUIDE_PASSWORD });
      const readOnly = wide.checks.find((c) => c.id === 'readOnly')!;
      expect(readOnly.status).toBe('fail');
      expect(readOnly.fix).toContain(`REVOKE INSERT ON marts.* FROM ${writer};`);
      expect(JSON.stringify([ok, wide])).not.toContain(GUIDE_PASSWORD);
    });

    it("pins the overflow modes to 'throw': a profile's 'break' can't cut a result silently", async () => {
      const looseClient = await clickhouseAdapter.connect(settings(loose), { password: GUIDE_PASSWORD });
      try {
        // Under the profile's 'break' this returns the first block (65,409 rows) as the complete result.
        const error = await looseClient.runQuery('SELECT number FROM numbers(100000)', { maxRows: 100_000, timeoutMs: 20_000 }).catch((e: unknown) => e);
        expect(clickhouseAdapter.errorCode(error)).toBe('code 396');
      } finally {
        await looseClient.close();
      }
      const result = await clickhouseAdapter.test(settings(loose), { password: GUIDE_PASSWORD });
      expect(result.ok).toBe(true);
    });

    it("fails a profile whose constraint holds an overflow mode at 'break', and its fix works", async () => {
      const heldClient = await clickhouseAdapter.connect(settings(held), { password: GUIDE_PASSWORD });
      try {
        const error = await heldClient.runQuery('SELECT DISTINCT number % 5000 AS n FROM numbers(100000)', { maxRows: 10_000, timeoutMs: 20_000 }).catch((e: unknown) => e);
        expect(clickhouseAdapter.errorCode(error)).toBe('code 452');
        expect((error as Error).message).toMatch(/distinct_overflow_mode/);
      } finally {
        await heldClient.close();
      }
      const result = await clickhouseAdapter.test(settings(held), { password: GUIDE_PASSWORD });
      const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
      expect(readOnly.status).toBe('fail');
      expect(readOnly.message).toMatch(/distinct_overflow_mode/);
      for (const statement of readOnly.fix!.split('\n').filter((line) => line.startsWith('ALTER'))) {
        await admin.command({ query: statement.replace('<profile>', heldProfile).replace(/;$/, '') });
      }
      // MODIFY SETTING kept the profile's other settings.
      const shown = await (await admin.query({ query: `SHOW CREATE SETTINGS PROFILE ${heldProfile}`, format: 'TabSeparatedRaw' })).text();
      expect(shown).toMatch(/max_rows_in_distinct = 10/);
      expect((await clickhouseAdapter.test(settings(held), { password: GUIDE_PASSWORD })).ok).toBe(true);
    });

    it("refuses to run under a readonly=1 profile with an overflow mode other than 'throw'", async () => {
      const roClient = await clickhouseAdapter.connect(settings(ro1Loose), { password: GUIDE_PASSWORD });
      try {
        const error = await roClient.runQuery('SELECT number FROM numbers(100000)', { maxRows: 100_000, timeoutMs: 20_000 }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ClickHouseProfileError);
        expect((error as Error).message).toMatch(/result_overflow_mode = 'break'/);
      } finally {
        await roClient.close();
      }
      const result = await clickhouseAdapter.test(settings(ro1Loose), { password: GUIDE_PASSWORD });
      const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
      expect(readOnly.status).toBe('fail');
      expect(readOnly.fix).toContain("MODIFY SETTING result_overflow_mode = 'throw';");
    });

    it("refuses a readonly=1 profile's 'break' when its output settings serialize the probe's map as an array", async () => {
      for (const user of [ro1Tuples, ro1Pairs]) {
        const roClient = await clickhouseAdapter.connect(settings(user), { password: GUIDE_PASSWORD });
        try {
          // Under the profile's 'break' this returns 65,409 rows as the complete result.
          const error = await roClient.runQuery('SELECT number FROM numbers(100000)', { maxRows: 100_000, timeoutMs: 20_000 }).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(ClickHouseProfileError);
          expect((error as Error).message).toMatch(/\(result_overflow_mode = 'break'\)/);
        } finally {
          await roClient.close();
        }
      }
      // The same array shape with every mode 'throw' still runs.
      const throwClient = await clickhouseAdapter.connect(settings(ro1TuplesThrow), { password: GUIDE_PASSWORD });
      try {
        expect((await throwClient.runQuery('SELECT 1 AS n', RUN)).rows).toEqual([{ n: 1 }]);
      } finally {
        await throwClient.close();
      }
    });

    it('refuses to run under readonly=2', async () => {
      const ro2Client = await clickhouseAdapter.connect(settings(ro2), { password: GUIDE_PASSWORD });
      try {
        await expect(ro2Client.runQuery('SELECT 1', RUN)).rejects.toThrow(/readonly=2/);
      } finally {
        await ro2Client.close();
      }
      const result = await clickhouseAdapter.test(settings(ro2), { password: GUIDE_PASSWORD });
      expect(result.checks.find((c) => c.id === 'readOnly')?.status).toBe('fail');
    });
  });
});
