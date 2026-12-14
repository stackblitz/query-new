import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Exit whose every stop write fails, against a real, migrated
 * Postgres: nothing records the stop, so another replica still honours a copy
 * of the cookie until the token expires, and DELETE says so for the admin to
 * be warned. Runs only with IMPERSONATION_STOP_DB_TESTS=1 and DATABASE_URL.
 */

const mocks = vi.hoisted(() => ({
  admin: null as null | { email: string; orgId: string },
  cookies: new Map<string, string>(),
  failStopRows: false,
  failFallback: false,
}));
vi.mock('@/lib/auth/require-admin', () => ({ requireAdmin: async () => mocks.admin }));
// next-auth can't load outside Next (its 'next/server' import); nothing here signs in through it.
vi.mock('@/auth', () => ({ auth: async () => null }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mocks.cookies.has(name) ? { name, value: mocks.cookies.get(name) } : undefined),
    set: (name: string, value: string) => void mocks.cookies.set(name, value),
  }),
}));
// The stop row writes (both tries) and the revoked_tokens fallback fail as with the DB down for them.
vi.mock('@/lib/audit', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/audit')>();
  return {
    ...real,
    recordAuditEvent: async (event: Parameters<typeof real.recordAuditEvent>[0]) => {
      if (mocks.failStopRows && event.action === 'impersonation.stop') throw new Error('connection reset');
      return real.recordAuditEvent(event);
    },
  };
});
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/revoked-tokens')>();
  return {
    ...real,
    recordImpersonationStop: async (startId: string, exp: number) => {
      if (mocks.failFallback) throw new Error('connection reset');
      return real.recordImpersonationStop(startId, exp);
    },
  };
});

describe.runIf(process.env.IMPERSONATION_STOP_DB_TESTS === '1')('an Exit whose stop writes all fail, against Postgres', async () => {
  const { and, eq, inArray, sql } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { auditEvents, organizations, revokedTokens } = await import('@/lib/db/schema');
  const { impersonationStopRecorded } = await import('@/lib/auth/revoked-tokens');
  const { impersonationStopped } = await import('./impersonation-stop');
  const { signImpersonationToken, verifyImpersonationToken } = await import('./impersonation-token');
  const route = await import('@/app/api/admin/impersonate/route');

  const ADMIN = 'admin@acme.com';
  const TARGET = 'member@acme.com';
  const run = crypto.randomUUID().slice(0, 8);
  const startIds: string[] = [];
  let org = '';
  const secret = process.env.AUTH_SECRET;

  const stopRows = (id: string) =>
    db.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.action, 'impersonation.stop'), sql`${auditEvents.metadata}->>'startId' = ${id}`));
  // Another replica: none of this one's local stop marks (db/helpers.ts).
  const onAnotherReplica = () => globalThis._impersonationStopChecks?.clear();

  /** Starts an impersonation, then exits it with the given writes failing. */
  async function exitWith(fail: { stopRows: boolean; fallback: boolean }) {
    const startId = crypto.randomUUID();
    startIds.push(startId);
    await db.insert(auditEvents).values({ orgId: org, actorEmail: ADMIN, action: 'impersonation.start', target: TARGET, metadata: { startId } });
    const cookie = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: org, startId, sid: 'sid-1' });
    const token = verifyImpersonationToken(cookie, ADMIN)!;
    mocks.admin = { email: ADMIN, orgId: org };
    mocks.cookies.set('admin-impersonate', cookie);
    mocks.failStopRows = fail.stopRows;
    mocks.failFallback = fail.fallback;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await route.DELETE();
      return { startId, token, status: res.status, body: await res.json(), cookieLeft: mocks.cookies.get('admin-impersonate') };
    } finally {
      mocks.failStopRows = false;
      mocks.failFallback = false;
      mocks.admin = null;
      mocks.cookies.clear();
      errors.mockRestore();
    }
  }

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= 'dat-1876-test-secret';
    const [o] = await db.insert(organizations).values({ slug: `impersonation-exit-${run}`, name: 'Impersonation exit' }).returning({ id: organizations.id });
    org = o.id;
  });

  afterAll(async () => {
    if (secret === undefined) delete process.env.AUTH_SECRET;
    if (startIds.length > 0) await db.delete(revokedTokens).where(inArray(revokedTokens.tokenId, startIds));
    if (!org) return;
    await db.delete(auditEvents).where(eq(auditEvents.orgId, org));
    await db.delete(organizations).where(eq(organizations.id, org));
  });

  it('tells the admin the stop went unrecorded, and until when another replica honours the token', async () => {
    const exit = await exitWith({ stopRows: true, fallback: true });
    expect(exit.status).toBe(200);
    expect(exit.cookieLeft).toBe('');
    expect(exit.body).toEqual({ success: true, stopUnrecordedUntil: new Date(exit.token.exp * 1000).toISOString() });
    // Why the warning: no row, no record, so another replica still takes a copied cookie.
    expect(await stopRows(exit.startId)).toEqual([]);
    expect(await impersonationStopRecorded(exit.startId)).toBe(false);
    onAnotherReplica();
    expect(await impersonationStopped(exit.token)).toBe(false);
  });

  it('warns of nothing when the fallback records the stop, which another replica then refuses', async () => {
    const exit = await exitWith({ stopRows: true, fallback: false });
    expect(exit.body).toEqual({ success: true });
    onAnotherReplica();
    expect(await impersonationStopped(exit.token)).toBe(true);
  });

  it('warns of nothing when the stop row is written', async () => {
    const exit = await exitWith({ stopRows: false, fallback: false });
    expect(exit.body).toEqual({ success: true });
    expect(await stopRows(exit.startId)).toHaveLength(1);
    onAnotherReplica();
    expect(await impersonationStopped(exit.token)).toBe(true);
  });
});
