import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/runs/[runId]/events re-checks access while it streams, not only
 * when it connects: it lives up to maxDuration (15 min), and its events carry
 * the run's prompt and results. Uses the real resolveOrgId, so a support
 * session ending is seen through supportSessionLive, as in
 * production. The DB is mocked: each select resolves to the rows queued for
 * its selected columns; run events are handed out once each. So are the
 * access cache, org membership and the sign-in settings, which a disabled
 * account, an email the sign-in policy no longer admits, or an org admin's
 * impersonation that no longer holds is seen through.
 */

const rows = new Map<string, () => unknown>();
let pendingEvents: { seq: number; type: string; data: Record<string, unknown> }[] = [];
function chain(key: string): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          try {
            resolve(key === 'seq,type,data' ? pendingEvents.splice(0) : (rows.get(key)?.() ?? []));
          } catch (e) {
            reject(e);
          }
        };
      }
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({ db: { select: (fields: object) => chain(Object.keys(fields).join(',')) } }));
vi.mock('@/auth', () => ({ auth: vi.fn(async () => null) }));
const supportSessionLive = vi.fn(async (_token: unknown) => true);
vi.mock('@/lib/platform/support-session', () => ({ supportSessionLive }));
const notify = vi.hoisted(() => ({ callback: null as null | (() => void), unsubscribed: 0 }));
vi.mock('@/lib/db/pg-notify', () => ({
  subscribeToRunEvents: (_runId: string, cb: () => void) => {
    notify.callback = cb;
    return () => void notify.unsubscribed++;
  },
}));

const sessionAccess = vi.hoisted(() => vi.fn(async (): Promise<{ canView: boolean } | null> => ({ canView: true })));
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess: sessionAccess }));

const ORG_ID = 'org-acme';
const token = { sessionId: 's-1', target: 'member@acme.com', actor: 'ops@example.com', orgId: ORG_ID, exp: 4_000_000_000 };
// Under support, user.id is the target's profile (src/lib/db/helpers.ts).
const supportUser = { id: 'p-member', email: 'member@acme.com', actingOrgId: ORG_ID, supportSessionId: 's-1', supportToken: token, realEmail: 'ops@example.com', realUserId: 'p-ops', authSessionId: 'sid-ops' };
let currentUser: Record<string, unknown> = supportUser;
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => currentUser }));
// An active account whose profile id is p-<local part>.
const activeAccount = async (email: string) => ({ role: 'member', disabled: false, profileId: `p-${email.split('@')[0]}` });
const access = vi.hoisted(() => ({
  getAccount: vi.fn(async (_email: string): Promise<{ role: string; disabled: boolean; profileId: string } | null> => null),
  // Roles in the org, which an impersonation's target must not outrank.
  getOrgAccess: vi.fn(async (email: string, _orgId: string, _opts?: unknown) => ({ role: 'member', disabled: false, profileId: email })),
  isAdmin: vi.fn(async (_email: string, _orgId: string) => true),
  isOrgMemberEmail: vi.fn(async (_email: string, _orgId: string) => true),
}));
vi.mock('@/lib/admin', () => ({ getAccount: access.getAccount, getOrgAccess: access.getOrgAccess, isAdmin: access.isAdmin }));
// isDeploymentMemberEmail: what multi-tenant resolveOrgId falls back to for a user with no active org.
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: access.isOrgMemberEmail, isDeploymentMemberEmail: async () => false }));
// Impersonation starts whose stop row exists: Exit or a switch in another tab.
const stoppedStarts = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/impersonation-stop', () => ({ impersonationStopped: async (token: { startId: string }) => stoppedStarts.has(token.startId) }));
// The deployment's sign-in policy, which single-tenant streams recheck.
const signIn = vi.hoisted(() => ({ allowedEmailDomains: ['acme.com'] }));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: signIn.allowedEmailDomains, allowedEmails: [] }),
}));

const { GET } = await import('./route');
const { statementDeadline } = await import('@/lib/db/statement-deadline');

const RECHECK_MS = 30_000;
const POLL_MS = 3000;
const RECHECK_TIMEOUT_MS = 10_000;

async function open() {
  const res = await GET(new NextRequest('http://localhost/api/runs/r1/events'), { params: Promise.resolve({ runId: 'r1' }) });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // Reads until the stream ends, or until `count` events have arrived.
  const read = async (count = Infinity) => {
    const events: Record<string, unknown>[] = [];
    while (events.length < count) {
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      events.push(...lines.filter(Boolean).map((l) => JSON.parse(l)));
      if (events.length >= count) break;
      const { done, value } = await reader.read();
      if (done) return { events, done: true };
      buffer += decoder.decode(value, { stream: true });
    }
    return { events, done: false };
  };
  return { reader, read };
}

function event(seq: number, text: string) {
  return { seq, type: 'text', data: { type: 'text', text } };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(0);
  vi.stubEnv('MULTI_TENANT', 'true');
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@example.com');
  rows.clear();
  rows.set('id,userId,status,sessionId', () => [{ id: 'r1', userId: 'p-member', status: 'running', sessionId: 'session-1' }]);
  sessionAccess.mockReset().mockResolvedValue({ canView: true });
  rows.set('status', () => [{ status: 'running' }]);
  pendingEvents = [event(1, 'first result')];
  notify.callback = null;
  notify.unsubscribed = 0;
  supportSessionLive.mockReset().mockResolvedValue(true);
  currentUser = supportUser;
  access.getAccount.mockReset().mockImplementation(activeAccount);
  access.isAdmin.mockReset().mockResolvedValue(true);
  access.isOrgMemberEmail.mockReset().mockResolvedValue(true);
  signIn.allowedEmailDomains = ['acme.com'];
  stoppedStarts.clear();
  // Sign-out checks this process cached (src/lib/auth/revoked-tokens.ts): the clock restarts at 0 each case.
  globalThis._signOutChecks?.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('GET /api/runs/[runId]/events access re-check', () => {
  it.each([null, { canView: false }])('refuses a run whose session is inaccessible at open: %j', async (value) => {
    sessionAccess.mockResolvedValue(value);
    const res = await GET(new NextRequest('http://localhost/api/runs/r1/events'), { params: Promise.resolve({ runId: 'r1' }) });
    expect(res.status).toBe(404);
    expect(notify.callback).toBeNull();
  });

  it('refuses a run when its session access lookup fails at open', async () => {
    sessionAccess.mockRejectedValue(new Error('db down'));
    const res = await GET(new NextRequest('http://localhost/api/runs/r1/events'), { params: Promise.resolve({ runId: 'r1' }) });
    expect(res.status).toBe(404);
    expect(notify.callback).toBeNull();
  });

  it('bounds a hung session access lookup at open', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(0);
    sessionAccess.mockImplementation(() => new Promise(() => {}));
    const request = GET(new NextRequest('http://localhost/api/runs/r1/events'), { params: Promise.resolve({ runId: 'r1' }) });
    await vi.advanceTimersByTimeAsync(RECHECK_TIMEOUT_MS);
    const res = await request;
    expect(res.status).toBe(404);
    expect(notify.callback).toBeNull();
  });

  it.each(['revoked', 'deleted', 'error'])('closes before relaying after session access is %s', async (kind) => {
    const s = await open();
    await s.read(1);
    expect(sessionAccess).toHaveBeenCalledWith('session-1', 'p-member', ORG_ID);
    if (kind === 'error') sessionAccess.mockRejectedValue(new Error('db down'));
    else sessionAccess.mockResolvedValue(kind === 'deleted' ? null : { canView: false });
    vi.setSystemTime(RECHECK_MS);
    pendingEvents = [event(2, 'private session results')];
    notify.callback!();
    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });
  it('keeps relaying, re-checking at most every 30s, while the support session is live', async () => {
    const s = await open();
    expect((await s.read(1)).events).toEqual([{ type: 'text', text: 'first result' }]);
    expect(supportSessionLive).toHaveBeenCalledTimes(1);

    // Polls within the recheck interval reuse the connect-time answer.
    pendingEvents = [event(2, 'second result')];
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await s.read(1)).events).toEqual([{ type: 'text', text: 'second result' }]);
    expect(supportSessionLive).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(supportSessionLive).toHaveBeenCalledTimes(2);
    pendingEvents = [event(3, 'third result')];
    notify.callback!();
    expect((await s.read(1)).events).toEqual([{ type: 'text', text: 'third result' }]);
    await s.reader.cancel();
  });

  it('closes the stream, sending nothing more, within the recheck interval once the support session ends', async () => {
    const s = await open();
    await s.read(1);

    supportSessionLive.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    pendingEvents = [event(2, 'prompt and results after the end')];
    notify.callback!();
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  it('closes the stream when the access check throws, rather than relaying', async () => {
    const s = await open();
    await s.read(1);

    supportSessionLive.mockRejectedValue(new Error('db down'));
    vi.setSystemTime(Date.now() + RECHECK_MS);
    pendingEvents = [event(2, 'second result')];
    notify.callback!();

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  describe('a recheck the database never answers', () => {
    beforeEach(() => {
      // withTimeout's timer too; installed afresh, since useFakeTimers keeps the fakes already installed.
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(0);
    });

    it.each([
      ['the support session check', () => supportSessionLive.mockImplementation(() => new Promise(() => {}))],
      ['the account check', () => access.getAccount.mockImplementation(() => new Promise(() => {}))],
      ['the session check', () => sessionAccess.mockImplementation(() => new Promise(() => {}))],
    ])('closes the stream, sending nothing more, at the recheck timeout when %s hangs', async (_check, hang) => {
      const s = await open();
      await s.read(1);

      hang();
      // The poll at 30s starts the recheck; nothing is relayed while it waits.
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, 'results while the recheck hangs')];
      notify.callback!();
      await vi.advanceTimersByTimeAsync(RECHECK_TIMEOUT_MS - 1);
      expect(notify.unsubscribed).toBe(0);
      await vi.advanceTimersByTimeAsync(1);

      expect(notify.unsubscribed).toBe(1);
      expect(await s.read()).toEqual({ events: [], done: true });
    });

    it("has the server cancel the recheck's statements at its 10 s timeout, so a hung one gives its connection back", async () => {
      const s = await open();
      await s.read(1);

      // The time each check of the recheck has left before the server cancels its statements.
      const left: Record<string, number | undefined> = {};
      const timeLeft = () => {
        const deadline = statementDeadline();
        return deadline === undefined ? undefined : deadline - Date.now();
      };
      supportSessionLive.mockImplementation(async () => ((left.support = timeLeft()), true));
      access.getAccount.mockImplementation(async (email: string) => ((left.account = timeLeft()), activeAccount(email)));
      await vi.advanceTimersByTimeAsync(RECHECK_MS);

      expect(left.support).toBeGreaterThan(9_000);
      expect(left.support).toBeLessThanOrEqual(RECHECK_TIMEOUT_MS);
      expect(left.account).toBeGreaterThan(9_000);
      expect(left.account).toBeLessThanOrEqual(RECHECK_TIMEOUT_MS);
      await s.reader.cancel();
    });
  });
});

describe('GET /api/runs/[runId]/events: access that ends without resolveOrgId noticing', () => {
  const SINGLE_ORG_ID = '00000000-0000-0000-0000-000000000001';

  beforeEach(() => {
    // Single-tenant: resolveOrgId answers the deployment's org without a query.
    vi.stubEnv('MULTI_TENANT', '');
  });

  it("closes once the member's account is disabled (how single-tenant removes them)", async () => {
    currentUser = { id: 'p-member', email: 'member@acme.com', authSessionId: 'sid-1' };
    const s = await open();
    await s.read(1);

    access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: 'p-member' });
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    pendingEvents = [event(2, 'results after removal')];
    notify.callback!();
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  it("closes once the sign-in policy no longer admits the member's email (its domain removed)", async () => {
    currentUser = { id: 'p-member', email: 'member@acme.com', authSessionId: 'sid-1' };
    const s = await open();
    await s.read(1);

    signIn.allowedEmailDomains = ['example.com'];
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    pendingEvents = [event(2, 'results after the domain was removed')];
    notify.callback!();
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  describe("an org admin's impersonation", () => {
    function impersonating(expSeconds = 3600, orgId = SINGLE_ORG_ID, startId = 'start-1') {
      return {
        id: 'p-member',
        email: 'member@acme.com',
        isImpersonating: true,
        realEmail: 'admin@acme.com',
        realUserId: 'p-admin',
        actingOrgId: orgId,
        impersonationToken: { sid: 'sid-1', target: 'member@acme.com', actor: 'admin@acme.com', orgId, startId, exp: expSeconds },
        authSessionId: 'sid-1',
      };
    }

    it('keeps relaying while it still holds', async () => {
      currentUser = impersonating();
      const s = await open();
      await s.read(1);

      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, 'second result')];
      notify.callback!();
      expect((await s.read(1)).events).toEqual([{ type: 'text', text: 'second result' }]);
      expect(access.isAdmin).toHaveBeenCalledWith('admin@acme.com', SINGLE_ORG_ID);
      await s.reader.cancel();
    });

    it('closes the stream within the recheck interval once the admin is no longer an admin', async () => {
      currentUser = impersonating();
      const s = await open();
      await s.read(1);

      access.isAdmin.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, "the member's results")];
      notify.callback!();
      await vi.advanceTimersByTimeAsync(POLL_MS);

      expect(await s.read()).toEqual({ events: [], done: true });
      expect(notify.unsubscribed).toBe(1);
    });

    // Multi-tenant only: single-tenant, the deployment's org holds every
    // profile (isDeploymentMemberEmail), so its member can't leave it.
    it('closes the stream within the recheck interval once the impersonated member leaves the org (multi-tenant)', async () => {
      vi.stubEnv('MULTI_TENANT', 'true');
      // The admin's own org, which resolveOrgId reads for them.
      rows.set('email,activeOrgId', () => [{ email: 'admin@acme.com', activeOrgId: ORG_ID }]);
      currentUser = impersonating(3600, ORG_ID);
      const s = await open();
      await s.read(1);

      access.isOrgMemberEmail.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, "the member's results")];
      notify.callback!();
      await vi.advanceTimersByTimeAsync(POLL_MS);

      expect(await s.read()).toEqual({ events: [], done: true });
      expect(access.isOrgMemberEmail).toHaveBeenCalledWith('member@acme.com', ORG_ID);
      expect(notify.unsubscribed).toBe(1);
    });

    it('closes the stream within the recheck interval once the admin exits in another tab', async () => {
      currentUser = impersonating();
      const s = await open();
      await s.read(1);

      // Exit's stop row names this start; the cookie in this tab is untouched.
      stoppedStarts.add('start-1');
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, "the member's results after Exit")];
      notify.callback!();
      await vi.advanceTimersByTimeAsync(POLL_MS);

      expect(await s.read()).toEqual({ events: [], done: true });
      expect(notify.unsubscribed).toBe(1);
    });

    it("keeps a new impersonation's own stream open after an earlier one was stopped", async () => {
      stoppedStarts.add('start-1');
      currentUser = impersonating(3600, SINGLE_ORG_ID, 'start-2');
      const s = await open();
      await s.read(1);

      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, 'second result')];
      notify.callback!();
      expect((await s.read(1)).events).toEqual([{ type: 'text', text: 'second result' }]);
      await s.reader.cancel();
    });

    it('closes the stream once its token expires', async () => {
      // Expires 45s in: still on at the first recheck (30s), off at the next.
      currentUser = impersonating(45);
      const s = await open();
      await s.read(1);

      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, 'before expiry')];
      notify.callback!();
      expect((await s.read(1)).events).toEqual([{ type: 'text', text: 'before expiry' }]);

      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(3, 'after expiry')];
      notify.callback!();
      await vi.advanceTimersByTimeAsync(POLL_MS);

      expect(await s.read()).toEqual({ events: [], done: true });
      expect(notify.unsubscribed).toBe(1);
    });
  });

  // The real revoked-tokens module, over the mocked DB: a select of tokenId is its sign-out lookup.
  describe('signing out in another tab', () => {
    const signedIn = (sid: string) => ({ id: 'p-member', email: 'member@acme.com', authSessionId: sid });

    it('closes the stream within the recheck interval once its session signs out', async () => {
      currentUser = signedIn('sid-signed-out');
      const s = await open();
      await s.read(1);

      // Recorded by another replica's sign-out; this tab's cookie is untouched.
      rows.set('tokenId', () => [{ tokenId: 'sid-signed-out' }]);
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, 'results after sign-out')];
      notify.callback!();
      await vi.advanceTimersByTimeAsync(POLL_MS);

      expect(await s.read()).toEqual({ events: [], done: true });
      expect(notify.unsubscribed).toBe(1);
    });

    it("keeps relaying a session that hasn't signed out (the user's other device)", async () => {
      currentUser = signedIn('sid-other-device');
      const s = await open();
      await s.read(1);

      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      pendingEvents = [event(2, 'second result')];
      notify.callback!();
      expect((await s.read(1)).events).toEqual([{ type: 'text', text: 'second result' }]);
      await s.reader.cancel();
    });
  });
});
