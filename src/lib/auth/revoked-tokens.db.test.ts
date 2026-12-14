import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Sign-out revocation against a real, migrated Postgres: a sign-out
 * recorded on one replica is seen by another (its own cache empty), and an
 * expired row is swept by the next write, and a sign-out whose first write
 * fails is retried. Runs only with
 * REVOKED_TOKENS_DB_TESTS=1 and DATABASE_URL.
 */

describe.runIf(process.env.REVOKED_TOKENS_DB_TESTS === '1')('revoked tokens against Postgres', async () => {
  const { and, eq, inArray } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { revokedTokens } = await import('@/lib/db/schema');
  const { recordSignOut, sessionSignedOut } = await import('./revoked-tokens');

  const signedOut = crypto.randomUUID();
  const stale = crypto.randomUUID();
  const sweeper = crypto.randomUUID();
  const retried = crypto.randomUUID();

  afterAll(async () => {
    await db.delete(revokedTokens).where(inArray(revokedTokens.tokenId, [signedOut, stale, sweeper, retried]));
  });

  it("a sign-out on one replica ends the session's streams on another, not other sessions'", async () => {
    await recordSignOut({ sid: signedOut });
    globalThis._signOutChecks?.clear(); // another replica: nothing marked or cached
    expect(await sessionSignedOut(signedOut)).toBe(true);
    expect(await sessionSignedOut(crypto.randomUUID())).toBe(false);
    // Signing out twice (two tabs) is not an error.
    await expect(recordSignOut({ sid: signedOut })).resolves.toBeUndefined();
  });

  it("a sign-out whose first write fails still ends a copied cookie on another replica", async () => {
    const insert = vi.spyOn(db, 'insert').mockImplementationOnce(() => {
      throw new Error('Connection terminated unexpectedly');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(recordSignOut({ sid: retried })).resolves.toBeUndefined();
      expect(insert).toHaveBeenCalledTimes(2);
    } finally {
      insert.mockRestore();
      error.mockRestore();
    }
    globalThis._signOutChecks?.clear(); // another replica: nothing marked or cached
    expect(await sessionSignedOut(retried)).toBe(true);
  });

  it('sweeps an expired revocation on the next write', async () => {
    await db.insert(revokedTokens).values({ kind: 'sign_out', tokenId: stale, expiresAt: new Date(Date.now() - 1000) });
    await recordSignOut({ sid: sweeper });
    const rows = await db
      .select()
      .from(revokedTokens)
      .where(and(eq(revokedTokens.kind, 'sign_out'), eq(revokedTokens.tokenId, stale)));
    expect(rows).toEqual([]);
  });
});
