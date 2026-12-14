import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/notifications/stream after a pg_notify outage: the
 * unread count is re-read and re-sent, since notifications NOTIFYed meanwhile
 * were lost. Notifications landing during the initial read, and failed reads.
 * The DB is mocked: every select resolves to `unread`'s count.
 * So are resolveOrgId, the access cache, org membership and the sign-in
 * settings, through which the access re-check sees access end.
 * Single-tenant unless a case says otherwise.
 */

const unread = vi.hoisted(() => ({ read: (): number | Promise<number> => 0 }));
function chain(): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          try {
            Promise.resolve(unread.read()).then((value) => resolve([{ value }]), reject);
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
vi.mock('@/lib/db', () => ({ db: { select: () => chain() } }));
const MEMBER = { id: 'u', email: 'u@example.com', authSessionId: 'sid-1' };
let currentUser: Record<string, unknown> = MEMBER;
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => currentUser }));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
const access = vi.hoisted(() => ({
  getAccount: vi.fn(async (_email: string): Promise<{ role: string; disabled: boolean; profileId: string } | null> => null),
  // Roles in the org, which an impersonation's target must not outrank.
  getOrgAccess: vi.fn(async (email: string, _orgId: string, _opts?: unknown) => ({ role: 'member', disabled: false, profileId: email })),
  isAdmin: vi.fn(async (_email: string, _orgId: string) => true),
  isOrgMemberEmail: vi.fn(async (_email: string, _orgId: string) => true),
}));
vi.mock('@/lib/admin', () => ({ getAccount: access.getAccount, getOrgAccess: access.getOrgAccess, isAdmin: access.isAdmin }));
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: access.isOrgMemberEmail }));
// Impersonation starts whose stop row exists: Exit or a switch in another tab.
const stoppedStarts = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/impersonation-stop', () => ({ impersonationStopped: async (token: { startId: string }) => stoppedStarts.has(token.startId) }));
// Each email's profile id is its local part.
const activeAccount = async (email: string) => ({ role: 'member', disabled: false, profileId: email.split('@')[0] });
// The deployment's sign-in policy, which single-tenant streams recheck.
const signIn = vi.hoisted(() => ({ allowedEmailDomains: ['example.com'] }));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: signIn.allowedEmailDomains, allowedEmails: [] }),
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
const notify = vi.hoisted(() => ({
  cb: null as null | ((notifId: string) => Promise<void>),
  resync: null as null | (() => void),
  ready: Promise.resolve(),
  unsubscribed: 0,
}));
vi.mock('@/lib/db/pg-notify', () => ({
  subscribeToUserNotifications: (_userId: string, cb: (notifId: string) => Promise<void>, onResync: () => void) => {
    notify.cb = cb;
    notify.resync = onResync;
    return Object.assign(() => void notify.unsubscribed++, { ready: notify.ready });
  },
}));

const { GET } = await import('./route');
const { resolveOrgId } = await import('@/lib/orgs/context');
const { statementDeadline } = await import('@/lib/db/statement-deadline');

async function open(signal?: AbortSignal) {
  const res = await GET(new NextRequest('http://localhost/api/notifications/stream', { signal }));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  // The next message, or null once the stream has ended.
  const next = async () => {
    const { done, value } = await reader.read();
    return done ? null : JSON.parse(decoder.decode(value).replace(/^data: /, ''));
  };
  return { reader, next };
}

beforeEach(() => {
  unread.read = () => 0;
  notify.cb = null;
  notify.resync = null;
  notify.ready = Promise.resolve();
  notify.unsubscribed = 0;
  vi.mocked(resolveOrgId).mockReset().mockResolvedValue('org-1');
  currentUser = MEMBER;
  access.getAccount.mockReset().mockImplementation(activeAccount);
  access.isAdmin.mockReset().mockResolvedValue(true);
  access.isOrgMemberEmail.mockReset().mockResolvedValue(true);
  signIn.allowedEmailDomains = ['example.com'];
  stoppedStarts.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('GET /api/notifications/stream after a pg_notify outage', () => {
  it('re-sends the unread count', async () => {
    unread.read = () => 2;
    const s = await open();
    expect(await s.next()).toEqual({ type: 'unread_count', count: 2 });

    // Two notifications whose NOTIFYs were lost.
    unread.read = () => 4;
    notify.resync!();

    expect(await s.next()).toEqual({ type: 'unread_count', count: 4 });
    await s.reader.cancel();
    expect(notify.unsubscribed).toBe(1);
  });

  it('ends the stream, once unsubscribed, when the count read throws, so EventSource reconnects', async () => {
    const s = await open();
    await s.next();

    unread.read = () => {
      throw new Error('db down');
    };
    notify.resync!();

    expect(await s.next()).toBeNull();
    expect(notify.unsubscribed).toBe(1);
  });
});

describe('GET /api/notifications/stream: ordering and failed reads', () => {
  it('sends the lower count when another client archives a notification', async () => {
    unread.read = () => 2;
    const s = await open();
    expect(await s.next()).toEqual({ type: 'unread_count', count: 2 });
    unread.read = () => 0;
    await notify.cb!('archived-id');
    expect(await s.next()).toEqual({ type: 'unread_count', count: 0, latestId: 'archived-id' });
    await s.reader.cancel();
  });

  it('delivers a notification created between subscribing and the initial read', async () => {
    let subscribedBeforeRead = false;
    unread.read = () => {
      subscribedBeforeRead = notify.cb !== null;
      // The notification lands after the initial read's snapshot; its NOTIFY
      // reaches the subscription that is already open.
      unread.read = () => 1;
      void notify.cb?.('n1');
      return 0;
    };
    const s = await open();
    expect(subscribedBeforeRead).toBe(true);

    const seen = [await s.next(), await s.next()];
    expect(seen).toContainEqual({ type: 'unread_count', count: 1, latestId: 'n1' });
    expect(seen.at(-1)).toEqual({ type: 'unread_count', count: 1, latestId: 'n1' });
    await s.reader.cancel();
  });

  it('reads the initial count only once the subscription is LISTENing', async () => {
    let listening!: () => void;
    notify.ready = new Promise((r) => (listening = r));
    let reads = 0;
    unread.read = () => ++reads;
    const s = await open();
    await new Promise((r) => setTimeout(r, 0));
    expect(reads).toBe(0);

    listening();
    expect(await s.next()).toEqual({ type: 'unread_count', count: 1 });
    await s.reader.cancel();
  });

  it('skips the initial read when the client left while waiting for LISTEN', async () => {
    let listening!: () => void;
    notify.ready = new Promise((r) => (listening = r));
    let reads = 0;
    unread.read = () => ++reads;
    const leave = new AbortController();
    const s = await open(leave.signal);
    leave.abort();
    listening();
    expect(await s.next()).toBeNull();
    expect(reads).toBe(0);
    expect(notify.unsubscribed).toBe(1);
  });

  it('drops an initial read that finishes after a newer one', async () => {
    let finishInitial!: (n: number) => void;
    unread.read = () => new Promise<number>((r) => (finishInitial = r));
    const s = await open();

    unread.read = () => 3;
    await notify.cb!('n1');
    expect(await s.next()).toEqual({ type: 'unread_count', count: 3, latestId: 'n1' });

    // The stale initial count (taken before n1) arrives last and is not sent.
    finishInitial(2);
    await new Promise((r) => setTimeout(r, 0));
    notify.resync!();
    expect(await s.next()).toEqual({ type: 'unread_count', count: 3 });
    await s.reader.cancel();
  });

  it('ends the stream, once unsubscribed, when the notify callback\'s read throws, without an unhandled rejection', async () => {
    const s = await open();
    await s.next();

    unread.read = () => {
      throw new Error('db down');
    };
    await expect(notify.cb!('n1')).resolves.toBeUndefined();

    expect(await s.next()).toBeNull();
    expect(notify.unsubscribed).toBe(1);
  });

  it('ends the stream cleanly, once unsubscribed, when the initial read throws', async () => {
    unread.read = () => {
      throw new Error('db down');
    };
    const s = await open();

    expect(await s.next()).toBeNull();
    expect(notify.unsubscribed).toBe(1);
  });

  it('ends the stream, once unsubscribed, for a request already aborted', async () => {
    const s = await open(AbortSignal.abort());
    expect(await s.next()).toBeNull();
    expect(notify.unsubscribed).toBe(1);
  });

  it('ends the stream, once unsubscribed, when the client leaves', async () => {
    const leave = new AbortController();
    const s = await open(leave.signal);
    await s.next();
    leave.abort();
    expect(await s.next()).toBeNull();
    await s.reader.cancel();
    expect(notify.unsubscribed).toBe(1);
  });
});

describe('GET /api/notifications/stream access re-check', () => {
  const PING_MS = 30_000;

  it('keeps pinging while the user still acts in the org it connected in', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = await open();
    await s.next();

    await vi.advanceTimersByTimeAsync(PING_MS);
    const { done, value } = await s.reader.read();
    expect(done).toBe(false);
    expect(new TextDecoder().decode(value)).toBe(': ping\n\n');
    expect(resolveOrgId).toHaveBeenCalledTimes(2);
    await s.reader.cancel();
  });

  it.each([
    ['the user no longer acts in that org (left, suspended, switched)', () => vi.mocked(resolveOrgId).mockResolvedValue('org-2')],
    // resolveOrgId re-verifies a support session and throws once it ended or expired.
    ['the support session ended, or the check fails', () => vi.mocked(resolveOrgId).mockRejectedValue(new Error('no org'))],
  ])('ends the stream, unsubscribed, at the next ping once %s', async (_case, revoke) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = await open();
    await s.next();

    revoke();
    await vi.advanceTimersByTimeAsync(PING_MS);

    expect(await s.next()).toBeNull();
    expect(notify.unsubscribed).toBe(1);
  });

  it('re-checks while LISTEN is still coming up, and skips the initial read once access is gone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let listening!: () => void;
    notify.ready = new Promise((r) => (listening = r));
    let reads = 0;
    unread.read = () => ++reads;
    const s = await open();

    vi.mocked(resolveOrgId).mockResolvedValue('org-2');
    await vi.advanceTimersByTimeAsync(PING_MS);
    listening();

    expect(await s.next()).toBeNull();
    expect(reads).toBe(0);
    expect(notify.unsubscribed).toBe(1);
  });
});

describe('GET /api/notifications/stream: a recheck the database never answers', () => {
  const PING_MS = 30_000;
  const hang = () => vi.mocked(resolveOrgId).mockImplementation(() => new Promise(() => {}));

  it('runs one recheck at a time while the database stalls', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = await open();
    await s.next();
    const calls = vi.mocked(resolveOrgId).mock.calls.length;
    hang();
    await vi.advanceTimersByTimeAsync(5 * PING_MS);
    expect(vi.mocked(resolveOrgId).mock.calls.length - calls).toBe(1);
    await s.reader.cancel();
  });

  it('ends the stream, unsubscribed, 10 s into a recheck that hangs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const s = await open();
    await s.next();
    hang();
    await vi.advanceTimersByTimeAsync(PING_MS);
    expect(notify.unsubscribed).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notify.unsubscribed).toBe(1);
    expect(await s.next()).toBeNull();
  });

  it("has the server cancel the recheck's statements at its 10 s timeout, so a hung one gives its connection back", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = await open();
    await s.next();
    // The time the recheck's account read has left before the server cancels its statements.
    let left: number | undefined;
    access.getAccount.mockImplementation(async (email: string) => {
      const deadline = statementDeadline();
      left = deadline === undefined ? undefined : deadline - Date.now();
      return activeAccount(email);
    });
    await vi.advanceTimersByTimeAsync(PING_MS);
    expect(left).toBeGreaterThan(9_000);
    expect(left).toBeLessThanOrEqual(10_000);
    await s.reader.cancel();
  });
});

describe('GET /api/notifications/stream: access that ends without resolveOrgId noticing', () => {
  const PING_MS = 30_000;
  const impersonating = {
    id: 'target',
    email: 'target@example.com',
    isImpersonating: true,
    realEmail: 'admin@example.com',
    realUserId: 'admin',
    actingOrgId: 'org-1',
    impersonationToken: { sid: 'sid-1', target: 'target@example.com', actor: 'admin@example.com', orgId: 'org-1', startId: 'start-1', exp: 4_000_000_000 },
    authSessionId: 'sid-1',
  };

  it.each([
    ["the member's account is disabled", MEMBER, false, () => access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: 'u' })],
    ['the account is deleted', MEMBER, false, () => access.getAccount.mockResolvedValue(null)],
    ["the sign-in policy no longer admits the member's email (its domain removed)", MEMBER, false, () => (signIn.allowedEmailDomains = ['acme.com'])],
    ["an impersonating admin is no longer an admin", impersonating, false, () => access.isAdmin.mockResolvedValue(false)],
    ['the admin exits the impersonation in another tab', impersonating, false, () => stoppedStarts.add('start-1')],
    // Multi-tenant only: single-tenant, the deployment's org holds every profile.
    ['the impersonated member left the org (multi-tenant)', impersonating, true, () => access.isOrgMemberEmail.mockResolvedValue(false)],
  ])('ends the stream, unsubscribed, at the next ping once %s', async (_case, user, multiTenant, revoke) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    if (multiTenant) vi.stubEnv('MULTI_TENANT', 'true');
    currentUser = user;
    const s = await open();
    await s.next();

    revoke();
    await vi.advanceTimersByTimeAsync(PING_MS);

    expect(await s.next()).toBeNull();
    expect(notify.unsubscribed).toBe(1);
  });

  it('keeps pinging an impersonation that still holds, an earlier one having been stopped', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    stoppedStarts.add('start-0');
    currentUser = impersonating;
    const s = await open();
    await s.next();

    await vi.advanceTimersByTimeAsync(PING_MS);
    const { done, value } = await s.reader.read();
    expect(done).toBe(false);
    expect(new TextDecoder().decode(value)).toBe(': ping\n\n');
    expect(access.isAdmin).toHaveBeenCalledWith('admin@example.com', 'org-1');
    await s.reader.cancel();
  });
});
