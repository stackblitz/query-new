import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The OAuth grant lifecycle against a migrated Postgres: approval,
 * code exchange, the grant authenticating at /mcp through resolveToken,
 * refresh rotation, replay, expiry and revocation. The unit suite has no
 * database, so this runs only with OAUTH_DB_TESTS=1 and a database configured.
 */

describe.runIf(process.env.OAUTH_DB_TESTS === '1')('OAuth grants, against Postgres', async () => {
  const { and, eq } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { runWithOrg } = await import('@/lib/db/org-context');
  const { apiTokens, auditEvents, profiles, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { createToken, listTokens, MAX_TOKENS_PER_USER, resolveToken } = await import('../tokens');
  const { issueClientId } = await import('./clients');
  const { s256 } = await import('./pkce');
  const { createAuthorizationCode, exchangeAuthorizationCode, MAX_GRANTS_PER_USER, refreshGrant, revokeOAuthToken } = await import('./grants');

  const run = crypto.randomUUID().slice(0, 8);
  const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
  const VERIFIER = `verifier-${run}-${'x'.repeat(40)}`;
  let userId = '';
  let clientId = '';
  let otherClientId = '';

  beforeAll(async () => {
    vi.stubEnv('AUTH_SECRET', 'test-secret');
    clientId = issueClientId({ name: 'Claude', redirectUris: [CALLBACK] });
    otherClientId = issueClientId({ name: 'Other', redirectUris: [CALLBACK] });
    const [profile] = await db.insert(profiles).values({ email: `oauth-${run}@example.com` }).returning({ id: profiles.id });
    userId = profile.id;
  });
  beforeEach(async () => {
    await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
  });
  afterAll(async () => {
    await db.delete(profiles).where(eq(profiles.id, userId));
    vi.unstubAllEnvs();
  });

  const approve = () =>
    runWithOrg(SINGLE_ORG_ID, () =>
      createAuthorizationCode({ userId, orgId: SINGLE_ORG_ID, clientId, clientName: 'Claude', redirectUri: CALLBACK, codeChallenge: s256(VERIFIER) }),
    );
  const exchange = (code: string, overrides: Partial<{ clientId: string; redirectUri: string; codeVerifier: string }> = {}, now?: number) =>
    exchangeAuthorizationCode({ code, clientId, redirectUri: CALLBACK, codeVerifier: VERIFIER, ...overrides }, now);

  it('turns an approval into a grant that authenticates as the user, and rotates it on refresh', async () => {
    const first = await exchange(await approve());
    expect(first).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    expect(first.access_token).toMatch(/^query_/);
    expect(first.refresh_token).toMatch(/^query_rt_/);
    expect(await resolveToken(first.access_token)).toMatchObject({ userId, orgId: SINGLE_ORG_ID });
    // A refresh token is no bearer token.
    expect(await resolveToken(first.refresh_token)).toBeNull();

    const listed = await listTokens(userId, SINGLE_ORG_ID);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: 'Claude', oauthClientName: 'Claude' });

    const second = await refreshGrant({ refreshToken: first.refresh_token, clientId });
    expect(await resolveToken(second.access_token)).toMatchObject({ userId, tokenId: listed[0].id });
    expect(await resolveToken(first.access_token)).toBeNull();
    await expect(refreshGrant({ refreshToken: first.refresh_token, clientId })).rejects.toMatchObject({ error: 'invalid_grant' });
    await expect(refreshGrant({ refreshToken: second.refresh_token, clientId: otherClientId })).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('spends a code on any attempt, and revokes its grant when it is replayed', async () => {
    const code = await approve();
    const grant = await exchange(code);
    await expect(exchange(code)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await resolveToken(grant.access_token)).toBeNull();
    await expect(refreshGrant({ refreshToken: grant.refresh_token, clientId })).rejects.toMatchObject({ error: 'invalid_grant' });

    for (const overrides of [{ codeVerifier: `wrong-${'y'.repeat(43)}` }, { clientId: otherClientId }, { redirectUri: 'http://localhost/cb' }]) {
      const spent = await approve();
      await expect(exchange(spent, overrides)).rejects.toMatchObject({ error: 'invalid_grant' });
      await expect(exchange(spent)).rejects.toMatchObject({ error: 'invalid_grant' });
    }
  });

  it('refuses a code whose user was disabled after approving, even once re-enabled', async () => {
    const code = await approve();
    await db.update(profiles).set({ disabledAt: new Date() }).where(eq(profiles.id, userId));
    try {
      await expect(exchange(code)).rejects.toMatchObject({ error: 'invalid_grant' });
    } finally {
      await db.update(profiles).set({ disabledAt: null }).where(eq(profiles.id, userId));
    }
    await expect(exchange(code)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await listTokens(userId, SINGLE_ORG_ID)).toHaveLength(0);
  });

  it('expires access tokens and codes', async () => {
    // Issued two hours ago: the access token's hour is up, the code's ten minutes are not checked against it.
    const stale = await exchange(await approve(), {}, Date.now() - 2 * 60 * 60 * 1000);
    expect(await resolveToken(stale.access_token)).toBeNull();
    expect(await resolveToken((await refreshGrant({ refreshToken: stale.refresh_token, clientId })).access_token)).not.toBeNull();

    await expect(exchange(await approve(), {}, Date.now() + 11 * 60 * 1000)).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it("revokes a grant by either token, for its own client only, and never a personal token", async () => {
    const grant = await exchange(await approve());
    await revokeOAuthToken(grant.refresh_token, otherClientId);
    expect(await resolveToken(grant.access_token)).not.toBeNull();
    await revokeOAuthToken(grant.refresh_token, clientId);
    expect(await resolveToken(grant.access_token)).toBeNull();
    expect(await listTokens(userId, SINGLE_ORG_ID)).toHaveLength(0);

    const personal = await runWithOrg(SINGLE_ORG_ID, () => createToken(userId, SINGLE_ORG_ID, 'laptop'));
    await revokeOAuthToken(personal.token, clientId);
    expect(await resolveToken(personal.token)).not.toBeNull();
  });

  it('revokes a grant whose replaced refresh token comes back after the grace period, and not within it', async () => {
    const grant = await exchange(await approve());
    const t0 = Date.now();
    const rotated = await refreshGrant({ refreshToken: grant.refresh_token, clientId }, t0);

    // A second, parallel refresh with the same token: refused, grant kept.
    await expect(refreshGrant({ refreshToken: grant.refresh_token, clientId }, t0 + 5_000)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await resolveToken(rotated.access_token)).not.toBeNull();

    // The old token presented again later: someone else holds the grant.
    await expect(refreshGrant({ refreshToken: grant.refresh_token, clientId }, t0 + 120_000)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await resolveToken(rotated.access_token)).toBeNull();
    await expect(refreshGrant({ refreshToken: rotated.refresh_token, clientId })).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('still catches a stolen refresh token after the thief has refreshed twice', async () => {
    const stolen = await exchange(await approve());
    const t0 = Date.now();
    const once = await refreshGrant({ refreshToken: stolen.refresh_token, clientId }, t0);
    const twice = await refreshGrant({ refreshToken: once.refresh_token, clientId }, t0 + 1_000);
    // The client comes back with the token the thief took.
    await expect(refreshGrant({ refreshToken: stolen.refresh_token, clientId }, t0 + 300_000)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await resolveToken(twice.access_token)).toBeNull();
  });

  it('revokes the oldest grants past the per-user limit', async () => {
    const first = await exchange(await approve());
    for (let i = 0; i < MAX_GRANTS_PER_USER; i++) await exchange(await approve());
    expect(await resolveToken(first.access_token)).toBeNull();
    expect(await listTokens(userId, SINGLE_ORG_ID)).toHaveLength(MAX_GRANTS_PER_USER);
  });

  it('lets exactly one of two concurrent refreshes win', async () => {
    const grant = await exchange(await approve());
    const results = await Promise.allSettled([
      refreshGrant({ refreshToken: grant.refresh_token, clientId }),
      refreshGrant({ refreshToken: grant.refresh_token, clientId }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ access_token: string }>;
    expect(await resolveToken(winner.value.access_token)).not.toBeNull();
  });

  it('keeps refreshing and revoking after AUTH_SECRET rotates', async () => {
    const grant = await exchange(await approve());
    vi.stubEnv('AUTH_SECRET', 'rotated-secret');
    try {
      const rotated = await refreshGrant({ refreshToken: grant.refresh_token, clientId });
      expect(await resolveToken(rotated.access_token)).not.toBeNull();
      await revokeOAuthToken(rotated.access_token, clientId);
      expect(await resolveToken(rotated.access_token)).toBeNull();
    } finally {
      vi.stubEnv('AUTH_SECRET', 'test-secret');
    }
  });

  it('audits a grant created, and each way one is revoked, by its id', async () => {
    const events = async (tokenId: string) =>
      (await db.select({ action: auditEvents.action, actor: auditEvents.actorEmail, metadata: auditEvents.metadata }).from(auditEvents)
        .where(and(eq(auditEvents.target, tokenId), eq(auditEvents.orgId, SINGLE_ORG_ID)))).map((e) => [e.action, e.actor, (e.metadata as { reason?: string })?.reason ?? null]);

    const byApp = await exchange(await approve());
    const [appGrant] = await listTokens(userId, SINGLE_ORG_ID);
    await revokeOAuthToken(byApp.refresh_token, clientId);
    expect(await events(appGrant.id)).toEqual([
      ['api_token.create', `oauth-${run}@example.com`, null],
      ['api_token.revoke', `oauth-${run}@example.com`, 'revoked by the app'],
    ]);

    const code = await approve();
    await exchange(code);
    const [replayedGrant] = await listTokens(userId, SINGLE_ORG_ID);
    await expect(exchange(code)).rejects.toThrow();
    expect((await events(replayedGrant.id)).at(-1)).toEqual(['api_token.revoke', 'system:mcp-oauth', 'authorization code replayed']);
  });

  it("doesn't count grants against the personal token cap", async () => {
    await exchange(await approve());
    for (let i = 0; i < MAX_TOKENS_PER_USER; i++) {
      await runWithOrg(SINGLE_ORG_ID, () => createToken(userId, SINGLE_ORG_ID, `t${i}`));
    }
    await expect(runWithOrg(SINGLE_ORG_ID, () => createToken(userId, SINGLE_ORG_ID, 'one too many'))).rejects.toThrow(/active tokens/);
  });
});
