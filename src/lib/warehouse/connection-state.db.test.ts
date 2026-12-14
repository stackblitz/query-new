import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));

/**
 * The per-connection state table against a real, migrated
 * Postgres: the writers upsert their own columns of one row per org and
 * connection, redact the stored error, never throw, and the reader returns the
 * connections org.yaml configures, ignoring a removed connection's row. Runs
 * only with CONNECTION_STATE_DB_TESTS=1 and a database (DATABASE_URL or DATABASE_*).
 */
describe.runIf(process.env.CONNECTION_STATE_DB_TESTS === '1')('connection state against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, eq, inArray } = await import('drizzle-orm');
  const { auditEvents, connectionState, orgConfigVersions, orgSecrets, organizations } = await import('@/lib/db/schema');
  const { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { setOrgSecret } = await import('@/lib/org-config/secrets');
  const { storedConnections } = await import('@/app/api/admin/databases/shared');
  const { connectionFingerprint, defaultSchemaRefreshTarget, getConnectionStates, QUERY_FAILURES_UNTIL_FAILING, recordConnectionTest, recordQueryHealth, recordSchemaRefresh, UNREDACTED_ERROR } =
    await import('./connection-state');
  const { trackQueryHealth } = await import('./query-health');
  const { MAX_LOGGED_ERROR_CODE_LENGTH, storedErrorCode } = await import('./query-errors');

  const orgs: string[] = [];
  const ACTOR = 'connection-state-db-test@example.test';
  const none = async () => [];

  const finance = `  finance:
    type: snowflake
    label: Finance
    description: Marts.
    default: true
    account: acct-a
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: secret:SF }
`;
  const appDb = `  app_db:
    type: postgres
    label: Product database
    description: Live app tables.
    host: db.example.com
    database: app
    user: qn_reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:PG }
`;

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `cstate-${crypto.randomUUID()}`, name: 'Connection state test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }
  const row = async (orgId: string, connectionId: string) =>
    (await db.select().from(connectionState).where(and(eq(connectionState.orgId, orgId), eq(connectionState.connectionId, connectionId))))[0];
  /** `id`'s fingerprint as the test routes take it: from the latest saved version, before a test. */
  const current = async (orgId: string, id: string) => {
    const connection = storedConnections((await getLatestOrgConfigVersion(orgId))!).connections.find((c) => c.id === id)!;
    return (await connectionFingerprint(orgId, connection))!;
  };

  let a: string;
  let seeded: number;
  let fin: string;
  let app: string;

  beforeAll(async () => {
    a = await org();
    seeded = (await seedOrgConfigIfEmpty(a, { orgYaml: `connections:\n${finance}${appDb}`, actor: ACTOR }))!.version;
    [fin, app] = [await current(a, 'finance'), await current(a, 'app_db')];
  });

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(connectionState).where(inArray(connectionState.orgId, orgs));
      await db.delete(orgSecrets).where(inArray(orgSecrets.orgId, orgs));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    await getPool().end();
    await getLockPool().end();
  });

  it('keeps the last test and the last schema refresh side by side in one row', async () => {
    const t1 = new Date('2026-11-20T09:00:00Z');
    await recordConnectionTest(a, 'finance', fin, { ok: true, latencyMs: 812.4 }, none, t1);
    await recordSchemaRefresh(a, 'finance', fin, { ok: false, error: 'Timed out' }, none, new Date('2026-11-20T09:05:00Z'));
    expect(await row(a, 'finance')).toMatchObject({
      lastTestAt: t1,
      lastTestOk: true,
      lastTestLatencyMs: 812,
      lastTestError: null,
      lastTestFingerprint: fin,
      lastSchemaRefreshOk: false,
      lastSchemaRefreshFingerprint: fin,
      lastSchemaRefreshError: 'Timed out',
      consecutiveFailures: 0,
    });

    // A test started later replaces the test columns only; one started earlier, finishing late, is dropped.
    const t2 = new Date('2026-11-20T10:00:00Z');
    await recordConnectionTest(a, 'finance', fin, { ok: false, latencyMs: 30_000, error: 'Sign in: no answer' }, none, t2);
    await recordConnectionTest(a, 'finance', fin, { ok: true, latencyMs: 5 }, none, new Date('2026-11-20T09:30:00Z'));
    expect(await row(a, 'finance')).toMatchObject({ lastTestAt: t2, lastTestOk: false, lastTestLatencyMs: 30_000, lastTestError: 'Sign in: no answer', lastSchemaRefreshError: 'Timed out' });

    // Started in the same millisecond: the first recorded stays, for a test and a refresh alike.
    await recordConnectionTest(a, 'finance', fin, { ok: true, latencyMs: 7 }, none, new Date(t2));
    expect(await row(a, 'finance')).toMatchObject({ lastTestAt: t2, lastTestOk: false, lastTestLatencyMs: 30_000 });
    await recordSchemaRefresh(a, 'finance', fin, { ok: true }, none, new Date('2026-11-20T09:05:00Z'));
    expect(await row(a, 'finance')).toMatchObject({ lastSchemaRefreshOk: false, lastSchemaRefreshError: 'Timed out' });
  });

  it('stores the error with secrets and hosts redacted', async () => {
    const message = 'Could not sign in: password "hunter2-pg" rejected by db.example.com:5432 (db.example.com)';
    await recordConnectionTest(a, 'app_db', app, { ok: false, latencyMs: 40, error: message }, async () => ['hunter2-pg', 'db.example.com', undefined]);
    expect((await row(a, 'app_db')).lastTestError).toBe('Could not sign in: password "[redacted]" rejected by [redacted]:5432 ([redacted])');
  });

  it("records a schema refresh as the default connection's id and fingerprint", async () => {
    expect(await defaultSchemaRefreshTarget(a)).toEqual({ connectionId: 'finance', fingerprint: fin });

    // A default of another engine: the drafter snapshots it through its adapter, so its refresh is recorded too.
    const p = await org();
    await seedOrgConfigIfEmpty(p, { orgYaml: `connections:\n${appDb.replace('description: Live app tables.', 'description: Live app tables.\n    default: true')}`, actor: ACTOR });
    const target = await defaultSchemaRefreshTarget(p);
    expect(target).toEqual({ connectionId: 'app_db', fingerprint: expect.any(String) });
    const at = new Date('2026-11-25T12:00:00Z');
    await recordSchemaRefresh(p, target!.connectionId, target!.fingerprint, { ok: true }, none, at);
    expect((await getConnectionStates(p)).find((s) => s.connectionId === 'app_db')?.lastSchemaRefresh).toEqual({ at, ok: true, error: null, tableCount: null });

    // Settings → Databases' Refresh counts the tables; a later failed refresh doesn't keep the old count.
    const counted = new Date('2026-11-25T13:00:00Z');
    await recordSchemaRefresh(p, 'app_db', target!.fingerprint, { ok: true, tableCount: 38 }, none, counted);
    expect((await getConnectionStates(p)).find((s) => s.connectionId === 'app_db')?.lastSchemaRefresh).toEqual({ at: counted, ok: true, error: null, tableCount: 38 });
    const failed = new Date('2026-11-25T14:00:00Z');
    await recordSchemaRefresh(p, 'app_db', target!.fingerprint, { ok: false, error: 'Timed out', tableCount: 12 }, none, failed);
    expect((await getConnectionStates(p)).find((s) => s.connectionId === 'app_db')?.lastSchemaRefresh).toEqual({ at: failed, ok: false, error: 'Timed out', tableCount: null });
  });

  it('never throws: a failed write is logged and writes nothing; values to redact that cannot be read store a generic message', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // No such org: the foreign key refuses the row.
      const missing = crypto.randomUUID();
      await expect(recordConnectionTest(missing, 'finance', 'fp', { ok: true, latencyMs: 1 }, none)).resolves.toBeUndefined();
      await expect(recordSchemaRefresh(missing, 'finance', 'fp', { ok: true }, none)).resolves.toBeUndefined();
      const unreadable = async () => {
        throw new Error('secret store down');
      };
      await expect(recordConnectionTest(a, 'other', 'fp', { ok: false, latencyMs: 1, error: 'boom: token tok-raw' }, unreadable)).resolves.toBeUndefined();
      expect(await row(a, 'other')).toMatchObject({ lastTestOk: false, lastTestError: UNREDACTED_ERROR });
      await expect(recordSchemaRefresh(a, 'other', 'fp', { ok: false, error: 'boom: token tok-raw' }, unreadable)).resolves.toBeUndefined();
      expect(await row(a, 'other')).toMatchObject({ lastSchemaRefreshOk: false, lastSchemaRefreshError: UNREDACTED_ERROR });
      expect(logged).toHaveBeenCalledTimes(4);
      expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining('[connection-state] test of connection "finance" not saved'),
        expect.stringContaining('[connection-state] schema refresh of connection "finance" not saved'),
        '[connection-state] error of connection "other" stored without its details: secret store down',
        '[connection-state] error of connection "other" stored without its details: secret store down',
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it('reads the configured connections in org.yaml order, ignoring a removed connection\'s row', async () => {
    const before = await getConnectionStates(a);
    expect(before.map((s) => s.connectionId)).toEqual(['finance', 'app_db']);
    expect(before[0]).toMatchObject({
      lastTest: { ok: false, latencyMs: 30_000, error: 'Sign in: no answer' },
      lastSchemaRefresh: { ok: false, error: 'Timed out' },
      health: { consecutiveFailures: 0, failingSince: null, lastQueryError: null, failureNotifiedAt: null },
    });
    expect(before[1]).toMatchObject({ lastTest: { ok: false }, lastSchemaRefresh: null });

    // app_db removed from org.yaml: its row stays, unread.
    expect(await saveOrgConfigIfLatest(a, { orgYaml: `connections:\n${finance}`, actor: ACTOR }, seeded)).not.toBeNull();
    expect((await getConnectionStates(a)).map((s) => s.connectionId)).toEqual(['finance']);
    expect(await row(a, 'app_db')).toBeDefined();

    // A configured connection never tested or refreshed reads as nulls.
    const c = await org();
    await seedOrgConfigIfEmpty(c, { orgYaml: `connections:\n${finance}`, actor: ACTOR });
    expect(await getConnectionStates(c)).toEqual([
      {
        connectionId: 'finance',
        lastTest: null,
        lastSchemaRefresh: null,
        health: { consecutiveFailures: 0, failingSince: null, lastQueryOkAt: null, lastQueryErrorAt: null, lastQueryError: null, failureNotifiedAt: null },
      },
    ]);
  });

  it("reads nothing for an org that configures no connection, whatever rows it has", async () => {
    const d = await org();
    await recordConnectionTest(d, 'warehouse', 'fp', { ok: true, latencyMs: 1 }, none);
    expect(await row(d, 'warehouse')).toBeDefined();
    expect(await getConnectionStates(d)).toEqual([]);
  });

  describe('only for the settings it was recorded for', () => {
    beforeEach(() => vi.stubEnv('ENCRYPTION_SECRET', 'connection-state-db-test--------'));
    afterEach(() => vi.unstubAllEnvs());

    // Secret names are still unique across orgs: one of its own per test.
    const secretName = () => `CS_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const pg = (secret: string, host = 'db.example.com') =>
      appDb.replace('secret:PG', `secret:${secret}`).replace('db.example.com', host).replace('description: Live app tables.', 'description: Live app tables.\n    default: false');
    const save = async (orgId: string, yaml: string) => {
      const latest = await getLatestOrgConfigVersion(orgId);
      expect(await saveOrgConfigIfLatest(orgId, { orgYaml: `connections:\n${yaml}`, actor: ACTOR }, latest!.version)).not.toBeNull();
    };
    const stateOf = async (orgId: string, id: string) => (await getConnectionStates(orgId)).find((s) => s.connectionId === id)!;
    const testedOk = async (orgId: string, id: string, at = new Date()) => {
      const fingerprint = await current(orgId, id);
      await recordConnectionTest(orgId, id, fingerprint, { ok: true, latencyMs: 3 }, none, at);
      await recordSchemaRefresh(orgId, id, fingerprint, { ok: true }, none, at);
    };

    it('an edit of the host or the secret reference reads as not tested; a label edit, or editing back, does not', async () => {
      const o = await org();
      const [s1, s2] = [secretName(), secretName()];
      await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}${pg(s1)}`, actor: ACTOR });
      await testedOk(o, 'app_db');
      expect(await stateOf(o, 'app_db')).toMatchObject({ lastTest: { ok: true }, lastSchemaRefresh: { ok: true } });

      // "Save without a passing test" with a wrong host: the old "Connected" isn't this connection's.
      await save(o, `${finance}${pg(s1, 'typo.example.com')}`);
      expect(await stateOf(o, 'app_db')).toMatchObject({ lastTest: null, lastSchemaRefresh: null });
      // Another secret reference, likewise.
      await save(o, `${finance}${pg(s2)}`);
      expect((await stateOf(o, 'app_db')).lastTest).toBeNull();

      // Back to the tested settings: the result describes them again. A label or description isn't a setting.
      await save(o, `${finance}${pg(s1).replace('label: Product database', 'label: App DB').replace('Live app tables.', 'App tables.')}`);
      expect(await stateOf(o, 'app_db')).toMatchObject({ lastTest: { ok: true }, lastSchemaRefresh: { ok: true } });
      // The other connection's state is its own.
      expect((await stateOf(o, 'finance')).lastTest).toBeNull();
    });

    it('a new value stored behind the same secret reference reads as not tested', async () => {
      const o = await org();
      const name = secretName();
      await setOrgSecret(o, name, 'first-password', ACTOR);
      await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}${pg(name)}`, actor: ACTOR });
      await testedOk(o, 'app_db');
      expect((await stateOf(o, 'app_db')).lastTest).toMatchObject({ ok: true });

      await setOrgSecret(o, name, 'rotated-password', ACTOR);
      expect((await stateOf(o, 'app_db')).lastTest).toBeNull();
      // Tested again with the new value: shown.
      await testedOk(o, 'app_db');
      expect((await stateOf(o, 'app_db')).lastTest).toMatchObject({ ok: true });
      // The fingerprint names no secret value.
      const stored = await row(o, 'app_db');
      expect(JSON.stringify(stored)).not.toContain('rotated-password');
      expect(stored.lastTestFingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    it("delete, then add the same id: the new connection doesn't show the old one's test unless it is the same connection", async () => {
      const o = await org();
      const name = secretName();
      await setOrgSecret(o, name, 'pw', ACTOR);
      await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}${pg(name)}`, actor: ACTOR });
      await testedOk(o, 'app_db');

      await save(o, finance);
      expect(await row(o, 'app_db')).toBeDefined();
      // Re-added on another host: never tested.
      await save(o, `${finance}${pg(name, 'other.example.com')}`);
      expect((await stateOf(o, 'app_db')).lastTest).toBeNull();

      // Re-added as before, with its secret typed again (stored anew, as Settings → Databases does): never tested.
      await save(o, finance);
      await setOrgSecret(o, name, 'pw', ACTOR);
      await save(o, `${finance}${pg(name)}`);
      expect((await stateOf(o, 'app_db')).lastTest).toBeNull();

      // Re-added with the very settings and stored secret tested: the same connection, so its test stands.
      await testedOk(o, 'app_db');
      await save(o, finance);
      await save(o, `${finance}${pg(name)}`);
      expect((await stateOf(o, 'app_db')).lastTest).toMatchObject({ ok: true });
    });

    it('health reads only with its own matching fingerprint; a row from before fingerprints reads as never tested', async () => {
      const o = await org();
      await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}`, actor: ACTOR });
      const failingSince = new Date('2026-11-22T09:12:00Z');
      await db.insert(connectionState).values({
        orgId: o,
        connectionId: 'finance',
        lastTestAt: new Date('2026-11-22T08:00:00Z'),
        lastTestOk: true,
        consecutiveFailures: 3,
        failingSince,
        lastQueryError: 'Sign in: rejected',
      });
      expect(await stateOf(o, 'finance')).toMatchObject({ lastTest: null, health: { consecutiveFailures: 0, failingSince: null, lastQueryError: null } });

      await db.update(connectionState).set({ healthFingerprint: await current(o, 'finance') }).where(eq(connectionState.orgId, o));
      expect(await stateOf(o, 'finance')).toMatchObject({ lastTest: null, health: { consecutiveFailures: 3, failingSince, lastQueryError: 'Sign in: rejected' } });
      await save(o, finance.replace('account: acct-a', 'account: acct-b'));
      expect((await stateOf(o, 'finance')).health).toMatchObject({ consecutiveFailures: 0, failingSince: null });
    });

    describe('health from query outcomes (W.12)', () => {
      const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute));
      const fail = (orgId: string, fingerprint: string, minute: number, code = 'SQLSTATE 28P01') => recordQueryHealth(orgId, 'finance', fingerprint, { ok: false, code }, at(minute));
      const succeed = (orgId: string, fingerprint: string, minute: number) => recordQueryHealth(orgId, 'finance', fingerprint, { ok: true }, at(minute));
      const healthOf = async (orgId: string) => (await stateOf(orgId, 'finance')).health;

      it('fails after three auth or network errors in a row, and a success clears it', async () => {
        expect(QUERY_FAILURES_UNTIL_FAILING).toBe(3);
        const o = await org();
        await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}`, actor: ACTOR });
        const fp = await current(o, 'finance');

        expect(await fail(o, fp, 1)).toBe(true);
        expect(await fail(o, fp, 2, 'code ECONNREFUSED')).toBe(true);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 2, failingSince: null, lastQueryErrorAt: at(2), lastQueryError: 'code ECONNREFUSED' });
        await fail(o, fp, 3);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 3, failingSince: at(3), lastQueryError: 'SQLSTATE 28P01' });
        // Still failing: failingSince stays at when it started failing; admins notified (a later slice) stay notified.
        await db.update(connectionState).set({ failureNotifiedAt: at(3) }).where(eq(connectionState.orgId, o));
        await fail(o, fp, 4);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 4, failingSince: at(3), lastQueryErrorAt: at(4), failureNotifiedAt: at(3) });

        expect(await succeed(o, fp, 5)).toBe(true);
        expect(await healthOf(o)).toEqual({ consecutiveFailures: 0, failingSince: null, lastQueryOkAt: at(5), lastQueryErrorAt: at(4), lastQueryError: null, failureNotifiedAt: null });
        // The streak starts over after the success.
        await fail(o, fp, 6);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 1, failingSince: null, lastQueryOkAt: at(5) });
        // The test and refresh columns are untouched.
        expect(await row(o, 'finance')).toMatchObject({ lastTestAt: null, lastSchemaRefreshAt: null });
      });

      it('drops a failure started before the last success, and a success started before the last failure', async () => {
        const o = await org();
        await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}`, actor: ACTOR });
        const fp = await current(o, 'finance');
        await succeed(o, fp, 10);
        expect(await fail(o, fp, 9)).toBe(false);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 0, lastQueryErrorAt: null });

        await fail(o, fp, 11);
        await fail(o, fp, 13);
        // Failures count in whatever order they finish; the latest one's code is kept.
        await fail(o, fp, 12, 'code ETIMEDOUT');
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 3, failingSince: at(12), lastQueryErrorAt: at(13), lastQueryError: 'SQLSTATE 28P01' });
        expect(await succeed(o, fp, 12)).toBe(false);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 3, failingSince: at(12) });
      });

      it('health reads only with its own matching fingerprint, as the writer stores it; other settings start it over', async () => {
        const o = await org();
        await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}`, actor: ACTOR });
        const fp = await current(o, 'finance');
        for (const minute of [1, 2, 3]) await fail(o, fp, minute);
        expect(await row(o, 'finance')).toMatchObject({ healthFingerprint: fp });
        expect(await healthOf(o)).toMatchObject({ failingSince: at(3), lastQueryError: 'SQLSTATE 28P01' });

        // Edited settings: the failures were the old account's.
        await save(o, finance.replace('account: acct-a', 'account: acct-b'));
        const edited = await current(o, 'finance');
        expect(edited).not.toBe(fp);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 0, failingSince: null, lastQueryError: null });
        // A query of the new settings starts its own count; the old settings' late result is dropped.
        await fail(o, edited, 4);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 1, failingSince: null, lastQueryOkAt: null, lastQueryErrorAt: at(4) });
        expect(await succeed(o, fp, 2)).toBe(false);
        expect(await row(o, 'finance')).toMatchObject({ healthFingerprint: edited, consecutiveFailures: 1 });
        // Back to the old settings: the newer health is the edited settings', so the old one's doesn't come back.
        await save(o, finance);
        expect(await healthOf(o)).toMatchObject({ consecutiveFailures: 0, failingSince: null });
      });

      it("records a query's outcome from withQueryLog's tracker: auth errors count, the SQL's own don't", async () => {
        const o = await org();
        const name = secretName();
        await setOrgSecret(o, name, 'pw-1', ACTOR);
        await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}${pg(name)}`, actor: ACTOR });
        const auth = new Error('Query execution failed: password authentication failed for user "qn_reader"', { cause: { code: '28P01' } });
        const badSql = new Error('Query execution failed: relation "nope" does not exist', { cause: { code: '42P01' } });

        // Started a second apart: two in the same millisecond can't be ordered.
        const start = Date.now();
        const query = (i: number) => trackQueryHealth(o, 'app_db', { at: new Date(start + i * 1000) });
        for (const i of [0, 1, 2]) await query(i)({ ok: false, error: badSql });
        expect(await row(o, 'app_db')).toBeUndefined();
        for (const i of [3, 4, 5]) await query(i)({ ok: false, error: auth });
        const failing = (await stateOf(o, 'app_db')).health;
        expect(failing).toMatchObject({ consecutiveFailures: 3, failingSince: expect.any(Date), lastQueryError: 'SQLSTATE 28P01' });
        expect(JSON.stringify(await row(o, 'app_db'))).not.toContain('qn_reader');

        // A new value behind the secret: the failures were the old password's.
        await setOrgSecret(o, name, 'pw-2', ACTOR);
        expect((await stateOf(o, 'app_db')).health).toMatchObject({ consecutiveFailures: 0, failingSince: null });
        await query(6)({ ok: true });
        expect((await stateOf(o, 'app_db')).health).toMatchObject({ consecutiveFailures: 0, failingSince: null, lastQueryOkAt: new Date(start + 6000) });
        expect((await row(o, 'app_db')).healthFingerprint).toBe(await current(o, 'app_db'));
      });

      it("stores the failure's code as query history does: a code's characters only, capped", async () => {
        const o = await org();
        await seedOrgConfigIfEmpty(o, { orgYaml: `connections:\n${finance}`, actor: ACTOR });
        const fp = await current(o, 'finance');
        // A server's answer fills the code (BigQuery's auth error, Databricks' error_code): anything can come back.
        await fail(o, fp, 1, `auth <img src=x onerror=alert(1)>"; ${'X'.repeat(300)}`);
        expect((await healthOf(o)).lastQueryError).toBe(storedErrorCode(`auth <img src=x onerror=alert(1)>"; ${'X'.repeat(300)}`));
        expect((await healthOf(o)).lastQueryError).toMatch(/^auth img srcx onerroralert1 X+$/);
        expect((await healthOf(o)).lastQueryError).toHaveLength(MAX_LOGGED_ERROR_CODE_LENGTH);
      });

      it('never throws: a failed write is logged and resolves false', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          await expect(recordQueryHealth(crypto.randomUUID(), 'finance', 'fp', { ok: false, code: 'SQLSTATE 28P01' })).resolves.toBe(false);
          expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining('[connection-state] query health of connection "finance" not saved')]);
        } finally {
          logged.mockRestore();
        }
      });
    });

    it("fingerprints the SNOWFLAKE_* env fallback by its non-secret settings, not its token", async () => {
      vi.stubEnv('SNOWFLAKE_ACCOUNT', 'env-acct');
      vi.stubEnv('SNOWFLAKE_TOKEN', 'env-token-1');
      const env = { type: 'snowflake' as const, settings: null };
      const first = await connectionFingerprint(a, env);
      vi.stubEnv('SNOWFLAKE_TOKEN', 'env-token-2');
      expect(await connectionFingerprint(a, env)).toBe(first);
      vi.stubEnv('SNOWFLAKE_ACCOUNT', 'env-acct-2');
      expect(await connectionFingerprint(a, env)).not.toBe(first);
    });
  });
});
