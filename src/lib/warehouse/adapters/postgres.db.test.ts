import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { createPostgresAdapter, PostgresSettingsSchema, QueryTimeoutError, type PostgresSettings } from './postgres';

// The server is local: loopback, which the host policy refuses.
const postgresAdapter = createPostgresAdapter({ hostGuard: ANY_HOST });

/**
 * The Postgres adapter against a real server: what PGlite can't do (it has no
 * timers, one backend and no login roles). Runs only with
 * POSTGRES_ADAPTER_TESTS=1 and POSTGRES_ADAPTER_URL, a postgres:// URL for a
 * role that can create schemas and roles (a throwaway server: a CI service
 * container or `docker run postgres`). It creates its own schema and login
 * role and drops both. For the TLS test, also set POSTGRES_ADAPTER_CA_FILE to
 * the server certificate's CA (PEM); the URL's host must be on the certificate.
 *
 *   POSTGRES_ADAPTER_TESTS=1 POSTGRES_ADAPTER_URL=postgres://postgres:postgres@localhost:5432/postgres \
 *     npx vitest run src/lib/warehouse/adapters/postgres.db.test.ts
 */

describe.runIf(process.env.POSTGRES_ADAPTER_TESTS === '1')('Postgres adapter against a real server', () => {
  const url = new URL(process.env.POSTGRES_ADAPTER_URL ?? 'postgres://localhost/postgres');
  const run = randomBytes(4).toString('hex');
  const schema = `qn_adapter_${run}`;
  const reader = `qn_reader_${run}`;
  const readerPassword = randomBytes(18).toString('base64url');
  const database = decodeURIComponent(url.pathname.slice(1)) || 'postgres';
  let admin: pg.Client;

  const settings = (overrides: Record<string, unknown> = {}): PostgresSettings =>
    PostgresSettingsSchema.parse({
      host: url.hostname,
      port: Number(url.port || 5432),
      database,
      user: reader,
      schemas: [schema],
      ssl: { mode: 'disable' },
      auth: { mode: 'password', secretRef: 'secret:PG_PASSWORD' },
      ...overrides,
    });
  const secrets = { password: readerPassword };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.t AS SELECT g AS id FROM generate_series(1, 10) g`);
    await admin.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${readerPassword}'`);
    await admin.query(`GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(database)} TO ${reader}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${reader}`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${reader}`);
  });

  afterAll(async () => {
    if (!admin) return;
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.query(`DROP OWNED BY ${reader}`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => {});
    await admin.end();
  });

  it("reports the server's statement_timeout (57014) as a timeout and keeps the connection", async () => {
    const client = await postgresAdapter.connect(settings(), secrets);
    try {
      const started = Date.now();
      const error = await client.runQuery('SELECT pg_sleep(5)', { maxRows: 10, timeoutMs: 300 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(QueryTimeoutError);
      expect((error as QueryTimeoutError).reason).toBe('timeout');
      expect(((error as Error).cause as { code?: string }).code).toBe('57014');
      expect(postgresAdapter.errorCode(error)).toBe('timeout');
      expect(postgresAdapter.isInputError(error)).toBe(false);
      // The server's timer, not the client's guard (timeout + 2 s grace).
      expect(Date.now() - started).toBeLessThan(2000);
      // SET LOCAL ended with the transaction: the next query has its own limit, and the connection works.
      const after = await client.runQuery("SELECT current_setting('statement_timeout') AS t, count(*) AS n FROM " + `${schema}.t`, { maxRows: 10, timeoutMs: 10_000 });
      expect(after.rows).toEqual([{ t: '10s', n: 10 }]);
    } finally {
      await client.close();
    }
  });

  it('cancels the running query with pg_cancel_backend when the signal aborts', async () => {
    const client = await postgresAdapter.connect(settings(), secrets);
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const started = Date.now();
      const error = await client.runQuery('SELECT pg_sleep(30)', { maxRows: 10, timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
      expect(Date.now() - started).toBeLessThan(5000);
      // The backend stopped sleeping: cancelled, not just abandoned.
      let active = 1;
      for (let i = 0; i < 20 && active > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const { rows } = await admin.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1 AND state = 'active' AND query LIKE 'SELECT pg_sleep(30)%'",
          [reader],
        );
        active = rows[0].n;
      }
      expect(active).toBe(0);
      await expect(client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 1000 })).rejects.toThrow(/connection is closed/);
    } finally {
      await client.close();
    }
  });

  it('notes default_transaction_read_only until ALTER ROLE … SET turns it on', async () => {
    const before = await postgresAdapter.test(settings(), secrets, { timeoutMs: 20_000 });
    expect(before.checks.find((c) => c.id === 'readOnly')?.notes?.join(' ')).toMatch(/default_transaction_read_only = on/);

    await admin.query(`ALTER ROLE ${reader} SET default_transaction_read_only = on`);
    const after = await postgresAdapter.test(settings(), secrets, { timeoutMs: 20_000 });
    expect(after.checks.find((c) => c.id === 'readOnly')?.notes ?? []).not.toContainEqual(expect.stringMatching(/default_transaction_read_only/));
    expect(JSON.stringify(after)).not.toContain(readerPassword);

    // It applies to every client of the role, outside our transactions too.
    const raw = new pg.Client({ host: url.hostname, port: Number(url.port || 5432), database, user: reader, password: readerPassword });
    await raw.connect();
    try {
      await expect(raw.query('CREATE TEMP TABLE qn_probe AS SELECT 1')).rejects.toMatchObject({ code: '25006' });
    } finally {
      await raw.end();
    }
  });

  it('passes the read-only check while PUBLIC has TEMP, with a note, and the reader still cannot create a temp table', async () => {
    const { rows } = await admin.query("SELECT has_database_privilege($1, current_database(), 'TEMP') AS temp", [reader]);
    const result = await postgresAdapter.test(settings(), secrets, { timeoutMs: 20_000 });
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('pass');
    expect(readOnly.fix).toBeUndefined();
    if (rows[0].temp) expect(readOnly.notes?.join(' ')).toMatch(/can create temporary tables/);

    const client = await postgresAdapter.connect(settings(), secrets);
    try {
      for (const sql of ['CREATE TEMP TABLE qn_probe AS SELECT 1', 'SELECT 1 AS x INTO TEMP qn_probe']) {
        await expect(client.runQuery(sql, { maxRows: 1, timeoutMs: 5000 }), sql).rejects.toMatchObject({ name: 'SqlRefusedError' });
      }
    } finally {
      await client.close();
    }
    // Past the guard, the read-only transaction refuses it too (25006), TEMP or not.
    const raw = new pg.Client({ host: url.hostname, port: Number(url.port || 5432), database, user: reader, password: readerPassword });
    await raw.connect();
    try {
      await raw.query('BEGIN READ ONLY');
      await expect(raw.query('CREATE TEMP TABLE qn_probe (x int)')).rejects.toMatchObject({ code: '25006' });
      await raw.query('ROLLBACK');
    } finally {
      await raw.end();
    }
  });

  it('reads fixable SQL mistakes (21000, 0A000) as input errors, and keeps json numbers exact', async () => {
    const client = await postgresAdapter.connect(settings(), secrets);
    try {
      for (const [sql, code] of [
        ['SELECT (SELECT g FROM generate_series(1,2) g)', '21000'],
        ['SELECT CASE WHEN true THEN generate_series(1,2) END', '0A000'],
      ]) {
        const error = await client.runQuery(sql, { maxRows: 1, timeoutMs: 5000 }).catch((e: unknown) => e);
        expect(postgresAdapter.errorCode(error), sql).toBe(`SQLSTATE ${code}`);
        expect(postgresAdapter.isInputError(error), sql).toBe(true);
      }
      const { rows } = await client.runQuery(`SELECT '{"id": 12345678901234567891}'::json AS j, '{"id": 12345678901234567891}'::jsonb AS jb`, { maxRows: 1, timeoutMs: 5000 });
      expect(rows).toEqual([{ j: { id: '12345678901234567891' }, jb: { id: '12345678901234567891' } }]);
      const joined = await client.runQuery(`SELECT a.id, b.id FROM ${schema}.t a JOIN ${schema}.t b ON b.id = a.id + 1 ORDER BY a.id LIMIT 2`, { maxRows: 5, timeoutMs: 5000 });
      expect(joined).toMatchObject({ columns: ['id', 'id_2'], rows: [{ id: 1, id_2: 2 }, { id: 2, id_2: 3 }] });
    } finally {
      await client.close();
    }
  });

  it('returns ISO dates for a role whose DateStyle defaults to another style', async () => {
    await admin.query(`ALTER ROLE ${reader} SET DateStyle = 'SQL, DMY'`);
    const client = await postgresAdapter.connect(settings(), secrets);
    try {
      const { rows } = await client.runQuery("SELECT '2024-01-15'::date AS d, '2024-01-15 23:30:00+00'::timestamptz AS tstz", { maxRows: 1, timeoutMs: 5000 });
      expect(rows).toEqual([{ d: '2024-01-15', tstz: '2024-01-15T23:30:00Z' }]);
    } finally {
      await client.close();
      await admin.query(`ALTER ROLE ${reader} RESET DateStyle`);
    }
  });

  it("snapshots the configured schema for the drafter, without what the role can't read", async () => {
    await admin.query(`CREATE TABLE ${schema}.orders (id bigint NOT NULL, status text)`);
    await admin.query(`COMMENT ON TABLE ${schema}.orders IS 'One row per order'`);
    await admin.query(`COMMENT ON COLUMN ${schema}.orders.status IS 'open or closed'`);
    await admin.query(`CREATE VIEW ${schema}.v_open AS SELECT id FROM ${schema}.orders WHERE status = 'open'`);
    await admin.query(`CREATE TABLE ${schema}.hidden (token text)`);
    await admin.query(`GRANT SELECT ON ${schema}.orders, ${schema}.v_open TO ${reader}`);
    const client = await postgresAdapter.connect(settings(), secrets);
    try {
      const snapshot = await client.snapshot();
      expect(snapshot).toMatchObject({ database, defaultSchema: null, schemas: [{ name: schema, comment: null }], semanticViews: [], profiles: [], notes: [], queries: 4 });
      // t's estimate depends on whether autovacuum has analysed it yet; never-analysed orders has none.
      expect(snapshot.tables.map((t) => t.rowCount)).toEqual([null, expect.toSatisfy((n) => n === null || n === 10), null]);
      expect(snapshot.tables.map(({ rowCount: _rowCount, ...t }) => t)).toEqual([
        {
          schema,
          name: 'orders',
          type: 'BASE TABLE',
          comment: 'One row per order',
          columns: [
            { name: 'id', dataType: 'bigint', comment: null },
            { name: 'status', dataType: 'text', comment: 'open or closed' },
          ],
        },
        { schema, name: 't', type: 'BASE TABLE', comment: null, columns: [{ name: 'id', dataType: 'integer', comment: null }] },
        { schema, name: 'v_open', type: 'VIEW', comment: null, columns: [{ name: 'id', dataType: 'bigint', comment: null }] },
      ]);
    } finally {
      await client.close();
    }
  });

  it('rejects a wrong password in plain words', async () => {
    const result = await postgresAdapter.test(settings(), { password: 'not-the-password' }, { timeoutMs: 20_000 });
    expect(result.checks.find((c) => c.id === 'connect')).toMatchObject({
      status: 'fail',
      message: `Password authentication failed for user "${reader}".`,
    });
    expect(JSON.stringify(result)).not.toContain('not-the-password');
  });

  describe.runIf(Boolean(process.env.POSTGRES_ADAPTER_CA_FILE))('TLS', () => {
    it('signs in with verify-full against the given CA', async () => {
      const ca = readFileSync(process.env.POSTGRES_ADAPTER_CA_FILE!, 'utf8');
      const result = await postgresAdapter.test(settings({ ssl: { mode: 'verify-full', caRef: 'secret:PG_CA' } }), { ...secrets, ca }, { timeoutMs: 20_000 });
      expect(result.checks.find((c) => c.id === 'connect')?.status).toBe('pass');
      expect(JSON.stringify(result)).not.toContain(ca.trim().split('\n')[1]);
    });

    it("refuses a certificate the system CAs don't vouch for", async () => {
      const result = await postgresAdapter.test(settings({ ssl: { mode: 'verify-full' } }), secrets, { timeoutMs: 20_000 });
      expect(result.checks.find((c) => c.id === 'connect')).toMatchObject({ status: 'fail', message: expect.stringMatching(/couldn't be verified/) });
    });
  });
});
