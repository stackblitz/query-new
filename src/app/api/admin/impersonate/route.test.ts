import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * /api/admin/impersonate: admin-only, every start/stop is audited, and the
 * impersonation cookies expire on their own. The httpOnly cookie carries a
 * signed token. auth, the admin list, the audit writer and the cookie store
 * are mocked.
 */

const ADMIN = 'admin@example.com';
const TARGET = 'someone@example.com';
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
// The admin's sign-in, which a started impersonation is bound to.
const SID = 'sid-1';

let sessionEmail: string | null = ADMIN;
let sessionSid: string | undefined = SID;
const jar = new Map<string, string>();
const setCalls: { name: string; value: string; options: Record<string, unknown> }[] = [];
const recordAuditEvent = vi.fn(async (_event: unknown) => {});
const recordAuditEvents = vi.fn(async (_events: unknown[]) => {});
// Disabled accounts, by normalised email (single-tenant removal disables them).
const disabled = new Set<string>();
// Emails with no profile (never signed in, or deleted); every other one has one.
const noAccount = new Set<string>();
// Roles in the admin's org, by normalised email; anyone else is a member.
const roles = new Map<string, string>();
const access = (email: string) =>
  noAccount.has(email.toLowerCase())
    ? null
    : { role: roles.get(email.toLowerCase()) ?? 'member', disabled: disabled.has(email.toLowerCase()), profileId: `p:${email.toLowerCase()}` };
const getAccount = vi.fn(async (email: string, _opts?: { fresh?: boolean }) => access(email));
const getOrgAccess = vi.fn(async (email: string, _orgId: string, _opts?: { fresh?: boolean }) => access(email));
const ensureProfile = vi.fn(async ({ email }: { email: string }) => ({ id: 'p-admin', email }));
const markImpersonationStopped = vi.fn((_startId: string, _exp?: number) => {});
// Exit's fallback when the stop row can't be written.
const recordImpersonationStop = vi.fn(async (_startId: string, _exp: number) => {});
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  // The session's sign-out is the DB's; these sessions have a sid, so it is asked.
  sessionSignedOut: async (_sid: string) => false,
  recordImpersonationStop: (startId: string, exp: number) => recordImpersonationStop(startId, exp),
}));

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => (sessionEmail ? { user: { email: sessionEmail }, ...(sessionSid && { authSessionId: sessionSid }) } : null)),
}));

vi.mock('@/lib/admin', () => ({
  IMPERSONATION_MAX_AGE_SECONDS: 3600,
  isAdmin: async (email: string) => email === ADMIN,
  isDisabled: async (email: string) => disabled.has(email.toLowerCase()),
  getAccount: (email: string, opts?: { fresh?: boolean }) => getAccount(email, opts),
  getOrgAccess: (email: string, orgId: string, opts?: { fresh?: boolean }) => getOrgAccess(email, orgId, opts),
  isAdminRole: (role: string) => role === 'owner' || role === 'admin',
}));

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: (user: { email: string }) => ensureProfile(user),
}));

// This replica's stop cache (getAuthenticatedUser's).
vi.mock('@/lib/db/helpers', () => ({
  markImpersonationStopped: (startId: string, exp?: number) => markImpersonationStopped(startId, exp),
}));

// The admin acts in the deployment's org; multi-tenant that would otherwise be read from the DB.
vi.mock('@/lib/orgs/context', async () => ({ resolveOrgId: async () => (await import('@/lib/db/schema')).SINGLE_ORG_ID }));

// The deployment's sign-in policy (single-tenant: what the target must still pass).
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: ['example.com'], allowedEmails: [] }),
}));

vi.mock('@/lib/audit', () => ({
  recordAuditEvent: (event: unknown) => recordAuditEvent(event),
  recordAuditEventsInTheirOrgs: (events: unknown[]) => recordAuditEvents(events),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      setCalls.push({ name, value, options });
      jar.set(name, value);
    },
  }),
}));

const { POST, DELETE } = await import('./route');
const { signImpersonationToken, verifyImpersonationToken } = await import('@/lib/impersonation-token');
const { SINGLE_ORG_ID } = await import('@/lib/db/schema');

function post(body: unknown) {
  return new Request('http://localhost/api/admin/impersonate', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  sessionEmail = ADMIN;
  sessionSid = SID;
  jar.clear();
  disabled.clear();
  noAccount.clear();
  roles.clear();
  roles.set(ADMIN, 'admin');
  getAccount.mockClear();
  getOrgAccess.mockClear();
  ensureProfile.mockClear();
  markImpersonationStopped.mockClear();
  recordImpersonationStop.mockReset();
  recordImpersonationStop.mockResolvedValue(undefined);
  setCalls.length = 0;
  recordAuditEvent.mockReset();
  recordAuditEvent.mockResolvedValue(undefined);
  recordAuditEvents.mockReset();
  recordAuditEvents.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('POST /api/admin/impersonate', () => {
  it.each([
    ['development', 'https://q.example', undefined, {}, true],
    ['production', 'http://localhost', undefined, {}, false],
    ['test', 'http://pod.internal', 'https://q.example', {}, true],
    ['test', 'http://pod.internal', undefined, { 'x-forwarded-proto': 'https' }, true],
  ] as const)('uses the public scheme for Secure, not NODE_ENV=%s', async (mode, url, authUrl, headers, secure) => {
    vi.stubEnv('NODE_ENV', mode);
    vi.stubEnv('AUTH_URL', authUrl);
    vi.stubEnv('NEXTAUTH_URL', undefined);
    const req = new Request(url, { method: 'POST', headers, body: JSON.stringify({ email: TARGET }) });
    expect((await POST(req)).status).toBe(200);
    expect(setCalls[0].options.secure).toBe(secure);
  });

  it('rejects anonymous requests without auditing or setting cookies', async () => {
    sessionEmail = null;
    const res = await POST(post({ email: TARGET }));
    expect(res.status).toBe(401);
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
  });

  it('rejects non-admins without auditing or setting cookies', async () => {
    sessionEmail = 'user@example.com';
    const res = await POST(post({ email: TARGET }));
    expect(res.status).toBe(403);
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
  });

  it('audits the start and sets only the signed httpOnly cookie with a 1h maxAge', async () => {
    const res = await POST(post({ email: `  ${TARGET} ` }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, impersonating: TARGET });
    expect(recordAuditEvents).toHaveBeenCalledWith([
      expect.objectContaining({ actorEmail: ADMIN, action: 'impersonation.start', target: TARGET }),
    ]);
    expect(setCalls.map((c) => [c.name, c.options.maxAge])).toEqual([['admin-impersonate', 3600]]);
    expect(setCalls[0].options.httpOnly).toBe(true);
    expect(setCalls[0].value).not.toBe(TARGET);
    expect(verifyImpersonationToken(setCalls[0].value, ADMIN)).toMatchObject({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID });
  });

  it("binds the token to the admin's sign-in, so no later one resumes it", async () => {
    sessionSid = 'sid-started-here';
    expect((await POST(post({ email: TARGET }))).status).toBe(200);
    expect(verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)?.sid).toBe('sid-started-here');
  });

  it('refuses to start without a sign-in id, auditing and setting nothing', async () => {
    sessionSid = undefined;
    expect((await POST(post({ email: TARGET }))).status).toBe(401);
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
  });

  it('keeps the email as stored, without lowercasing it', async () => {
    // The token and the audit row keep it as typed; getAccount and
    // getAuthenticatedUser normalise it for the lookup.
    const res = await POST(post({ email: ' Jane.Doe@example.com ' }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, impersonating: 'Jane.Doe@example.com' });
    expect(verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)?.target).toBe('Jane.Doe@example.com');
  });

  it('closes the previous session in the same write when switching targets', async () => {
    const previousCookie = signImpersonationToken({ target: 'previous@example.com', actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-prev', sid: SID });
    jar.set('admin-impersonate', previousCookie);
    const res = await POST(post({ email: TARGET }));

    expect(res.status).toBe(200);
    expect(recordAuditEvents).toHaveBeenCalledTimes(1);
    expect(recordAuditEvents).toHaveBeenCalledWith([
      expect.objectContaining({
        actorEmail: ADMIN,
        action: 'impersonation.stop',
        target: 'previous@example.com',
        metadata: { switchedTo: TARGET, verified: true, startId: 'start-prev' },
      }),
      expect.objectContaining({ actorEmail: ADMIN, action: 'impersonation.start', target: TARGET }),
    ]);
    // Written: this replica refuses a copy of the previous cookie at once, until it expires.
    expect(markImpersonationStopped).toHaveBeenCalledWith('start-prev', verifyImpersonationToken(previousCookie, ADMIN)!.exp);
  });

  it("names each start's id in its start row and its token, a new one per start", async () => {
    const startIds: string[] = [];
    for (const email of [TARGET, 'other@example.com']) {
      recordAuditEvents.mockClear();
      expect((await POST(post({ email }))).status).toBe(200);
      const token = verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)!;
      const rows = recordAuditEvents.mock.calls[0][0] as { action: string; metadata: Record<string, unknown> }[];
      const start = rows.find((row) => row.action === 'impersonation.start')!;
      expect(start.metadata).toEqual({ maxAgeSeconds: 3600, startId: token.startId });
      startIds.push(token.startId);
    }
    expect(startIds[0]).not.toBe(startIds[1]);
    // The switch's stop row names the first start, so its streams elsewhere end.
    const stop = (recordAuditEvents.mock.calls[0][0] as { action: string; metadata: Record<string, unknown> }[])[0];
    expect(stop).toMatchObject({ action: 'impersonation.stop', target: TARGET, metadata: { startId: startIds[0] } });
  });

  it("closes the previous session as verified when it was started in an earlier sign-in", async () => {
    // A leftover cookie never takes effect, but the switch still has to close its start.
    sessionSid = 'sid-2';
    jar.set('admin-impersonate', signImpersonationToken({ target: 'previous@example.com', actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-prev', sid: SID }));
    expect((await POST(post({ email: TARGET }))).status).toBe(200);

    expect(recordAuditEvents).toHaveBeenCalledWith([
      expect.objectContaining({
        action: 'impersonation.stop',
        target: 'previous@example.com',
        metadata: { switchedTo: TARGET, verified: true, startId: 'start-prev' },
      }),
      expect.objectContaining({ action: 'impersonation.start', target: TARGET }),
    ]);
    expect(markImpersonationStopped).toHaveBeenCalledWith('start-prev', expect.any(Number));
    // The new token is bound to this sign-in, not the old one's.
    expect(verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)?.sid).toBe('sid-2');
  });

  it("closes a previous session in the org it was started in, and starts the new one in the admin's", async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: 'previous@example.com', actor: ADMIN, orgId: OTHER_ORG, sid: SID }));
    await POST(post({ email: TARGET }));
    expect(recordAuditEvents).toHaveBeenCalledWith([
      expect.objectContaining({ orgId: OTHER_ORG, action: 'impersonation.stop', target: 'previous@example.com' }),
      expect.objectContaining({ orgId: SINGLE_ORG_ID, action: 'impersonation.start', target: TARGET }),
    ]);
  });

  it("keeps the new target's email out of a cross-org stop row, but not out of the start", async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: 'previous@example.com', actor: ADMIN, orgId: OTHER_ORG, sid: SID }));
    await POST(post({ email: TARGET }));
    const [stop, start] = recordAuditEvents.mock.calls[0][0] as { metadata: Record<string, unknown> }[];
    expect(stop).toMatchObject({ orgId: OTHER_ORG, target: 'previous@example.com', metadata: { verified: true } });
    expect(stop.metadata).not.toHaveProperty('switchedTo');
    expect(JSON.stringify(stop)).not.toContain(TARGET);
    expect(start).toMatchObject({ orgId: SINGLE_ORG_ID, action: 'impersonation.start', target: TARGET });
  });

  it('never audits an unverified previous cookie as a target when switching', async () => {
    jar.set('admin-impersonate', 'previous@example.com');
    const res = await POST(post({ email: TARGET }));

    expect(res.status).toBe(200);
    expect(recordAuditEvents).toHaveBeenCalledWith([
      expect.objectContaining({ action: 'impersonation.stop', target: null, metadata: { verified: false } }),
      expect.objectContaining({ action: 'impersonation.start', target: TARGET }),
    ]);
    expect(markImpersonationStopped).not.toHaveBeenCalled();
  });

  it('omits switchedTo when the previous cookie is a token that does not verify (origin org unknown)', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: 'previous@example.com', actor: 'other@example.com', orgId: OTHER_ORG, sid: SID }));
    await POST(post({ email: TARGET }));
    const [stop] = recordAuditEvents.mock.calls[0][0] as { metadata: unknown }[];
    expect(stop).toMatchObject({ orgId: SINGLE_ORG_ID, target: null });
    expect(stop.metadata).toEqual({ verified: false });
  });

  it('neither audits nor sets a cookie when the token cannot be signed', async () => {
    vi.stubEnv('AUTH_SECRET', '');
    await expect(POST(post({ email: TARGET }))).rejects.toThrow();
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
  });

  it('keeps the previous session when the switch cannot be audited', async () => {
    const previousToken = signImpersonationToken({ target: 'previous@example.com', actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID });
    jar.set('admin-impersonate', previousToken);
    recordAuditEvents.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(post({ email: TARGET }));

    expect(res.status).toBe(500);
    expect(setCalls).toHaveLength(0);
    expect(jar.get('admin-impersonate')).toBe(previousToken);
    expect(markImpersonationStopped).not.toHaveBeenCalled();
  });

  it('does not impersonate when the audit write fails', async () => {
    recordAuditEvents.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(post({ email: TARGET }));
    expect(res.status).toBe(500);
    expect(setCalls).toHaveLength(0);
  });

  it("refuses a removed (disabled) member as it refuses a non-member, single-tenant where everyone is a member", async () => {
    // Membership is the real check: single-tenant (MULTI_TENANT unset), every email is in the org.
    disabled.add('removed@example.com');
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    const res = await POST(post({ email: 'Removed@Example.com' }));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found' });
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
    // The current impersonation is left as it was.
    expect(verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)?.target).toBe(TARGET);
  });

  it('refuses an email with no account as it refuses a non-member, single-tenant, creating no profile', async () => {
    noAccount.add('nobody@example.com');
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    const res = await POST(post({ email: 'Nobody@Example.com' }));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found' });
    // Read fresh: a cached miss can predate the account's first sign-in.
    expect(getAccount).toHaveBeenCalledWith('Nobody@Example.com', { fresh: true });
    expect(ensureProfile).not.toHaveBeenCalledWith({ email: expect.stringMatching(/nobody/i) });
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
    expect(verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)?.target).toBe(TARGET);
  });

  it("refuses an account the single-tenant sign-in policy no longer admits", async () => {
    // Has a profile (e.g. from before the domain was dropped), but couldn't sign in.
    const res = await POST(post({ email: 'old@gmail.com' }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found' });
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
  });

  it("refuses an email with no account multi-tenant too, though the deployment's policy admits it", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    noAccount.add('nobody@example.com');
    const res = await POST(post({ email: 'nobody@example.com' }));
    expect(res.status).toBe(404);
    expect(ensureProfile).not.toHaveBeenCalledWith({ email: expect.stringMatching(/nobody/i) });
    expect(setCalls).toHaveLength(0);
  });

  describe("never a role above the admin's own", () => {
    it('refuses an admin impersonating an owner, auditing nothing and keeping the current impersonation', async () => {
      roles.set('boss@example.com', 'owner');
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
      const res = await POST(post({ email: 'Boss@Example.com' }));

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Only an owner can impersonate an owner' });
      expect(recordAuditEvents).not.toHaveBeenCalled();
      expect(setCalls).toHaveLength(0);
      expect(markImpersonationStopped).not.toHaveBeenCalled();
      expect(verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)?.target).toBe(TARGET);
    });

    it("reads both roles in the admin's org, fresh, so a promotion that just happened counts", async () => {
      roles.set('boss@example.com', 'owner');
      expect((await POST(post({ email: 'boss@example.com' }))).status).toBe(403);
      expect(getOrgAccess).toHaveBeenCalledWith(ADMIN, SINGLE_ORG_ID, { fresh: true });
      expect(getOrgAccess).toHaveBeenCalledWith('boss@example.com', SINGLE_ORG_ID, { fresh: true });
    });

    it("refuses an admin demoted or disabled since requireAdmin's cached check", async () => {
      roles.set(ADMIN, 'member');
      expect((await POST(post({ email: TARGET }))).status).toBe(403);
      roles.set(ADMIN, 'admin');
      disabled.add(ADMIN);
      expect((await POST(post({ email: TARGET }))).status).toBe(403);
      expect(recordAuditEvents).not.toHaveBeenCalled();
      expect(setCalls).toHaveLength(0);
    });

    it('lets an admin impersonate a member or another admin', async () => {
      roles.set('peer@example.com', 'admin');
      for (const email of [TARGET, 'peer@example.com']) {
        const res = await POST(post({ email }));
        expect(res.status).toBe(200);
        expect(verifyImpersonationToken(jar.get('admin-impersonate')!, ADMIN)?.target).toBe(email);
      }
    });

    it('lets an owner impersonate an admin, a member or another owner', async () => {
      roles.set(ADMIN, 'owner');
      roles.set('peer@example.com', 'admin');
      roles.set('boss@example.com', 'owner');
      for (const email of ['peer@example.com', TARGET, 'boss@example.com']) {
        recordAuditEvents.mockClear();
        expect((await POST(post({ email }))).status).toBe(200);
        expect(recordAuditEvents.mock.calls[0][0]).toContainEqual(expect.objectContaining({ action: 'impersonation.start', target: email }));
      }
    });
  });

  it('rejects malformed emails', async () => {
    for (const email of ['', 'not-an-email', 'a b@c.com', 42]) {
      const res = await POST(post({ email }));
      expect(res.status).toBe(400);
    }
    expect(recordAuditEvents).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/admin/impersonate', () => {
  it('rejects anonymous requests', async () => {
    sessionEmail = null;
    const res = await DELETE();
    expect(res.status).toBe(401);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  it('rejects non-admins', async () => {
    sessionEmail = 'user@example.com';
    const res = await DELETE();
    expect(res.status).toBe(403);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  it('audits the stop with the verified target and its start id, and clears both cookies (display for old clients)', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-1', sid: SID }));
    const res = await DELETE();

    expect(res.status).toBe(200);
    // startId: what an open stream in another tab finds to end itself.
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        actorEmail: ADMIN,
        action: 'impersonation.stop',
        target: TARGET,
        metadata: { verified: true, startId: 'start-1' },
      }),
    );
    expect(setCalls.map((c) => [c.name, c.value, c.options.maxAge])).toEqual([
      ['admin-impersonate', '', 0],
      ['admin-impersonate-display', '', 0],
    ]);
    // Written: this replica refuses a copy of the cookie at once.
    expect(markImpersonationStopped).toHaveBeenCalledWith('start-1', expect.any(Number));
    // Recorded: nothing to warn the admin of.
    expect(await res.json()).toEqual({ success: true });
  });

  it('audits a verified stop with its start id for a cookie left over from an earlier sign-in', async () => {
    // Exit verifies without the sid: a leftover cookie is never honoured, but its start still needs a stop row.
    sessionSid = 'sid-2';
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-old', sid: SID }));
    const res = await DELETE();

    expect(res.status).toBe(200);
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'impersonation.stop', target: TARGET, metadata: { verified: true, startId: 'start-old' } }),
    );
    expect(markImpersonationStopped).toHaveBeenCalledWith('start-old', expect.any(Number));
  });

  it('audits the stop in the org the impersonation started in, not the one the admin acts in now', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: OTHER_ORG, startId: 'start-b', sid: SID }));
    await DELETE();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: OTHER_ORG, target: TARGET, metadata: { verified: true, startId: 'start-b' } }),
    );
  });

  it("audits an unverifiable cookie in the admin's org", async () => {
    jar.set('admin-impersonate', TARGET);
    await DELETE();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: SINGLE_ORG_ID, target: null, metadata: { verified: false } }),
    );
  });

  it('audits a null target when the cookie is not a valid token', async () => {
    jar.set('admin-impersonate', TARGET);
    await DELETE();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ target: null, metadata: { verified: false } }),
    );
  });

  it('does not audit the token of another admin', async () => {
    const token = signImpersonationToken({ target: TARGET, actor: 'other@example.com', orgId: SINGLE_ORG_ID, sid: SID });
    jar.set('admin-impersonate', token);
    await DELETE();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ target: null, metadata: { verified: false } }),
    );
    expect(JSON.stringify(recordAuditEvent.mock.calls)).not.toContain(token);
    expect(markImpersonationStopped).not.toHaveBeenCalled();
  });

  it('audits a null target when AUTH_SECRET is missing', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    vi.stubEnv('AUTH_SECRET', '');
    const res = await DELETE();
    expect(res.status).toBe(200);
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ target: null, metadata: { verified: false } }),
    );
  });

  it('marks a stop without a cookie as verified with no target', async () => {
    await DELETE();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ target: null, metadata: { verified: true } }),
    );
  });

  it('still clears cookies when the stop cannot be recorded at all, and says until when it stays honoured elsewhere', async () => {
    const cookie = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-1', sid: SID });
    const { exp } = verifyImpersonationToken(cookie, ADMIN)!;
    jar.set('admin-impersonate', cookie);
    recordAuditEvent.mockRejectedValue(new Error('db down'));
    recordImpersonationStop.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await DELETE();
    expect(res.status).toBe(200);
    expect(setCalls.map((c) => c.name)).toEqual(['admin-impersonate', 'admin-impersonate-display']);
    // Nothing recorded, so other replicas won't see a stop, but this one refuses copies.
    expect(markImpersonationStopped).toHaveBeenCalledWith('start-1', expect.any(Number));
    // The client warns the admin of that.
    expect(await res.json()).toEqual({ success: true, stopUnrecordedUntil: new Date(exp * 1000).toISOString() });
  });

  it('warns of nothing unrecorded for a cookie that does not verify, nor for no cookie', async () => {
    recordAuditEvent.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await (await DELETE()).json()).toEqual({ success: true });
    jar.set('admin-impersonate', TARGET);
    expect(await (await DELETE()).json()).toEqual({ success: true });
  });

  it('marks the stop on this replica before any write, so a hung write cannot skip it', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-1', sid: SID }));
    let markedBeforeWrite = false;
    recordAuditEvent.mockImplementation(async () => {
      markedBeforeWrite = markImpersonationStopped.mock.calls.length > 0;
    });
    await DELETE();
    expect(markedBeforeWrite).toBe(true);
  });

  describe('a database that hangs', () => {
    const settled = (promise: Promise<unknown>) => {
      const state = { done: false };
      void promise.finally(() => (state.done = true));
      return state;
    };

    it('clears the cookies once 3 s pass, starting no further try', async () => {
      vi.useFakeTimers();
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-1', sid: SID }));
      recordAuditEvent.mockImplementation(() => new Promise(() => {}));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const pending = DELETE();
      const state = settled(pending);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(state.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;
      expect(res.status).toBe(200);
      // Out of budget before any write landed: unrecorded, as far as Exit knows.
      expect(await res.json()).toMatchObject({ stopUnrecordedUntil: expect.any(String) });
      expect(setCalls.map((c) => c.name)).toEqual(['admin-impersonate', 'admin-impersonate-display']);
      expect(markImpersonationStopped).toHaveBeenCalledWith('start-1', expect.any(Number));
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
      expect(recordImpersonationStop).not.toHaveBeenCalled();
    });

    it('bounds all the tries together, not each one', async () => {
      vi.useFakeTimers();
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-1', sid: SID }));
      // The first try times out at 2 s; the retry hangs.
      recordAuditEvent
        .mockImplementationOnce(() => new Promise((_, reject) => setTimeout(() => reject(new Error('connection timeout')), 2_000)))
        .mockImplementation(() => new Promise(() => {}));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const pending = DELETE();
      const state = settled(pending);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(state.done).toBe(true);
      expect((await pending).status).toBe(200);
      expect(recordAuditEvent).toHaveBeenCalledTimes(2);
      expect(recordImpersonationStop).not.toHaveBeenCalled();
    });
  });

  describe('a stop row that fails to write', () => {
    it('retries it once, recording nothing else when the retry lands', async () => {
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-1', sid: SID }));
      recordAuditEvent.mockRejectedValueOnce(new Error('connection reset'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await DELETE();
      expect(res.status).toBe(200);
      expect(recordAuditEvent).toHaveBeenCalledTimes(2);
      expect(recordAuditEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'impersonation.stop', metadata: { verified: true, startId: 'start-1' } }),
      );
      expect(recordImpersonationStop).not.toHaveBeenCalled();
      expect(markImpersonationStopped).toHaveBeenCalledWith('start-1', expect.any(Number));
    });

    it("records the stop where impersonationStopped also looks, until the token's expiry, when both tries fail", async () => {
      const cookie = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-1', sid: SID });
      const { exp } = verifyImpersonationToken(cookie, ADMIN)!;
      jar.set('admin-impersonate', cookie);
      recordAuditEvent.mockRejectedValue(new Error('db down'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await DELETE();
      expect(res.status).toBe(200);
      expect(recordAuditEvent).toHaveBeenCalledTimes(2);
      // Other tabs' streams and a copied cookie ask impersonationStopped, which reads it.
      expect(recordImpersonationStop).toHaveBeenCalledWith('start-1', exp);
      // Kept on this replica until the same expiry, the 30 s re-read notwithstanding.
      expect(markImpersonationStopped).toHaveBeenCalledWith('start-1', exp);
      // Recorded by the fallback: no warning.
      expect(await res.json()).toEqual({ success: true });
      expect(setCalls.map((c) => c.name)).toEqual(['admin-impersonate', 'admin-impersonate-display']);
    });

    it('records no fallback for a cookie that does not verify: it names no start', async () => {
      jar.set('admin-impersonate', TARGET);
      recordAuditEvent.mockRejectedValue(new Error('db down'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect((await DELETE()).status).toBe(200);
      expect(recordImpersonationStop).not.toHaveBeenCalled();
      expect(markImpersonationStopped).not.toHaveBeenCalled();
    });
  });
});
