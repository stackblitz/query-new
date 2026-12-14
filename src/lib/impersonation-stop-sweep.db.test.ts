import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The impersonation stop sweep against a real, migrated Postgres:
 * an Exit whose impersonation.stop row failed to write (recorded in
 * revoked_tokens only) gets that row from the next sweep, in the org it
 * started in, and the record is kept until then; records that keep failing
 * don't hold back newer ones. Runs only with
 * IMPERSONATION_STOP_DB_TESTS=1 and DATABASE_URL.
 */

const mocks = vi.hoisted(() => ({
  admin: null as null | { email: string; orgId: string },
  cookies: new Map<string, string>(),
  failStopWrites: false,
  failStopIds: new Set<string>(),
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
// Exit's stop row writes fail as with the DB down for them; the fallback record still lands.
vi.mock('@/lib/audit', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/audit')>();
  return {
    ...real,
    recordAuditEvent: async (event: Parameters<typeof real.recordAuditEvent>[0]) => {
      if (event.action === 'impersonation.stop' && (mocks.failStopWrites || mocks.failStopIds.has(String(event.metadata?.startId)))) throw new Error('connection reset');
      return real.recordAuditEvent(event);
    },
  };
});

describe.runIf(process.env.IMPERSONATION_STOP_DB_TESTS === '1')('impersonation stop sweep against Postgres', async () => {
  const { and, eq, inArray, sql } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { auditEvents, organizations, revokedTokens } = await import('@/lib/db/schema');
  const revoked = await import('@/lib/auth/revoked-tokens');
  const { impersonationStopRecorded, recordImpersonationStop, recordSignOut } = revoked;
  const { impersonationStopped } = await import('./impersonation-stop');
  const { signImpersonationToken } = await import('./impersonation-token');
  const { writeMissingImpersonationStops } = await import('./impersonation-stop-sweep');
  const route = await import('@/app/api/admin/impersonate/route');

  const ADMIN = 'admin@acme.com';
  const TARGET = 'member@acme.com';
  const run = crypto.randomUUID().slice(0, 8);
  const tokenIds: string[] = [];
  let org = '';
  const secret = process.env.AUTH_SECRET;

  const startId = () => {
    const id = crypto.randomUUID();
    tokenIds.push(id);
    return id;
  };
  const insertStart = (id: string) =>
    db.insert(auditEvents).values({ orgId: org, actorEmail: ADMIN, action: 'impersonation.start', target: TARGET, metadata: { startId: id } });
  const stopRows = (id: string) =>
    db
      .select({ orgId: auditEvents.orgId, actorEmail: auditEvents.actorEmail, target: auditEvents.target, metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, 'impersonation.stop'), sql`${auditEvents.metadata}->>'startId' = ${id}`));
  const sweep = (...ids: string[]) => writeMissingImpersonationStops(new Date(), ids);

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= 'dat-1856-test-secret';
    const [o] = await db.insert(organizations).values({ slug: `stop-sweep-${run}`, name: 'Stop sweep' }).returning({ id: organizations.id });
    org = o.id;
  });

  afterAll(async () => {
    if (secret === undefined) delete process.env.AUTH_SECRET;
    if (tokenIds.length > 0) await db.delete(revokedTokens).where(inArray(revokedTokens.tokenId, tokenIds));
    if (!org) return;
    await db.delete(auditEvents).where(eq(auditEvents.orgId, org));
    await db.delete(organizations).where(eq(organizations.id, org));
  });

  it('writes the stop row of an Exit that could only record its stop in revoked_tokens', async () => {
    const id = startId();
    await insertStart(id);
    mocks.admin = { email: ADMIN, orgId: org };
    mocks.cookies.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: org, startId: id, sid: 'sid-1' }));
    mocks.failStopWrites = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await route.DELETE()).status).toBe(200);
    } finally {
      mocks.failStopWrites = false;
      mocks.admin = null;
      mocks.cookies.clear();
      errors.mockRestore();
    }
    // The fallback: stopped, but no stop row.
    expect(await stopRows(id)).toEqual([]);
    expect(await impersonationStopRecorded(id)).toBe(true);

    expect(await sweep(id)).toEqual({ written: 1, failed: 0 });
    const rows = await stopRows(id);
    expect(rows).toEqual([
      { orgId: org, actorEmail: ADMIN, target: TARGET, metadata: { verified: true, startId: id, stoppedAt: expect.any(String) } },
    ]);
    // The record goes once the row stands, and the start stays stopped through the row.
    expect(await impersonationStopRecorded(id)).toBe(false);
    const token = { target: TARGET, actor: ADMIN, orgId: org, sid: 'sid-1', startId: id, exp: Math.floor(Date.now() / 1000) + 600 };
    expect(await impersonationStopped(token)).toBe(true);
    // A second sweep writes no second row.
    expect(await sweep(id)).toEqual({ written: 0, failed: 0 });
    expect(await stopRows(id)).toHaveLength(1);
  });

  it("keeps an expired record from the next revocation's expiry sweep, until its stop row is written", async () => {
    const id = startId();
    await insertStart(id);
    await db.insert(revokedTokens).values({ kind: 'impersonation_stop', tokenId: id, expiresAt: new Date(Date.now() - 1000) });
    const sid = startId();
    await recordSignOut({ sid }); // sweeps expired revocations
    expect(await impersonationStopRecorded(id)).toBe(true);

    expect(await sweep(id)).toEqual({ written: 1, failed: 0 });
    expect(await stopRows(id)).toHaveLength(1);
    expect(await impersonationStopRecorded(id)).toBe(false);
  });

  it('writes no second row when Exit\'s own stop row committed after all', async () => {
    const id = startId();
    await insertStart(id);
    await db.insert(auditEvents).values({ orgId: org, actorEmail: ADMIN, action: 'impersonation.stop', target: TARGET, metadata: { verified: true, startId: id } });
    await recordImpersonationStop(id, Math.floor(Date.now() / 1000) + 600);

    expect(await sweep(id)).toEqual({ written: 0, failed: 0 });
    expect(await stopRows(id)).toHaveLength(1);
    expect(await impersonationStopRecorded(id)).toBe(false);
  });

  it('drops a record whose start row is gone once its token has expired, and keeps a live one', async () => {
    const expired = startId();
    const live = startId();
    await db.insert(revokedTokens).values({ kind: 'impersonation_stop', tokenId: expired, expiresAt: new Date(Date.now() - 1000) });
    await recordImpersonationStop(live, Math.floor(Date.now() / 1000) + 600);

    expect(await sweep(expired, live)).toEqual({ written: 0, failed: 0 });
    expect(await impersonationStopRecorded(expired)).toBe(false);
    // Still what ends the live token's streams and copied cookies.
    expect(await impersonationStopRecorded(live)).toBe(true);
    expect(await stopRows(live)).toEqual([]);
  });

  it('writes a newer record\'s stop row on the next pass when a full batch of older records keeps failing', async () => {
    // 500 records older than the newer one, whose stop row writes always fail.
    const failing = Array.from({ length: 500 }, () => startId());
    const base = Date.now() - 10 * 60 * 1000;
    const expiresAt = new Date(Date.now() + 600 * 1000);
    await db.insert(auditEvents).values(failing.map((id) => ({ orgId: org, actorEmail: ADMIN, action: 'impersonation.start', target: TARGET, metadata: { startId: id } })));
    await db.insert(revokedTokens).values(failing.map((id, i) => ({ kind: 'impersonation_stop', tokenId: id, expiresAt, createdAt: new Date(base + i) })));
    const newer = startId();
    await insertStart(newer);
    await recordImpersonationStop(newer, Math.floor(expiresAt.getTime() / 1000));
    failing.forEach((id) => mocks.failStopIds.add(id));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // This pass reads the 500 oldest, all failing: the newer one waits, and the cap warning says so.
      expect(await sweep(...failing, newer)).toEqual({ written: 0, failed: 500 });
      expect(warn).toHaveBeenCalledWith('[impersonation] Stop sweep read its full 500-record limit; a backlog remains for the next pass');
      expect(await stopRows(newer)).toEqual([]);

      // The next reads it ahead of the records the last one left.
      expect(await sweep(...failing, newer)).toEqual({ written: 1, failed: 499 });
    } finally {
      mocks.failStopIds.clear();
      warn.mockRestore();
      errors.mockRestore();
      logs.mockRestore();
    }
    expect(await stopRows(newer)).toHaveLength(1);
    expect(await impersonationStopRecorded(newer)).toBe(false);
    // The failing records all stay, still stopping their impersonations.
    const kept = await db.select({ tokenId: revokedTokens.tokenId }).from(revokedTokens).where(and(eq(revokedTokens.kind, 'impersonation_stop'), inArray(revokedTokens.tokenId, failing)));
    expect(kept).toHaveLength(500);
  }, 60_000);

  it('keeps a copied cookie refused when the sweep races between impersonationStopped\'s two reads', async () => {
    const id = startId();
    await insertStart(id);
    // Exit's fallback: the stop is in revoked_tokens, no row yet.
    await recordImpersonationStop(id, Math.floor(Date.now() / 1000) + 600);
    const token = { target: TARGET, actor: ADMIN, orgId: org, sid: 'sid-1', startId: id, exp: Math.floor(Date.now() / 1000) + 600 };

    // Interleave the sweep into impersonationStopped's record read: by the time
    // it runs, the sweep has written the row and deleted the record. Reading the
    // record first (then the row) still finds the stop through the row; reading
    // the row first (no row yet) then the record (gone) would miss both.
    const realRecorded = revoked.impersonationStopRecorded;
    const spy = vi.spyOn(revoked, 'impersonationStopRecorded').mockImplementation(async (sid: string) => {
      await sweep(id); // writes the row, deletes the record
      return realRecorded(sid);
    });
    try {
      expect(await impersonationStopped(token)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    // The sweep ran once: the row stands and the record is cleared.
    expect(await stopRows(id)).toHaveLength(1);
    expect(await impersonationStopRecorded(id)).toBe(false);
  });
});
