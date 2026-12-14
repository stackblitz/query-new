import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * A conversation stream opened under a platform support session
 * stops once one of the org's owners ends that session. Uses the
 * real resolveOrgId and supportSessionLive, so the stream's access re-check
 * reads the session's status as production does; only the status query, the
 * membership check and the DB rows are mocked.
 */

const rows = new Map<string, () => unknown>();
function chain(key: string): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          try {
            resolve(rows.get(key)?.() ?? []);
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
const supportSessionStatus = vi.fn();
vi.mock('@/lib/platform/support', () => ({ supportSessionStatus }));
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: async () => true, isDeploymentMemberEmail: async () => false }));
// The platform admin's own account, which the stream rechecks (streamAccessHolds): active.
// The target's, which a support session's recheck reads: set per test.
const targetDisabled = vi.hoisted(() => ({ value: false }));
vi.mock('@/lib/admin', () => ({
  getAccount: async () => ({ role: 'member', disabled: false, profileId: 'p-ops' }),
  isAdmin: async () => false,
  isDisabled: async (email: string) => email === 'member@acme.com' && targetDisabled.value,
}));
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess: async () => ({ canView: true, role: 'owner' }) }));
const notify = vi.hoisted(() => ({
  callback: null as null | ((runId: string, seq: number) => Promise<void>),
  unsubscribed: 0,
}));
vi.mock('@/lib/db/pg-notify', () => ({
  subscribeToSessionEvents: (_sessionId: string, cb: (runId: string, seq: number) => Promise<void>) => {
    notify.callback = cb;
    return () => void notify.unsubscribed++;
  },
}));
vi.mock('@/lib/sessions/presence', () => ({ onPresenceChange: () => () => {} }));

const ORG_ID = 'org-acme';
const token = { sessionId: 's-1', target: 'member@acme.com', actor: 'ops@example.com', orgId: ORG_ID, exp: 4_000_000_000 };
const supportUser = { id: 'p-member', email: 'member@acme.com', actingOrgId: ORG_ID, supportSessionId: 's-1', supportToken: token, realEmail: 'ops@example.com', realUserId: 'p-ops', authSessionId: 'sid-ops' };
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => supportUser }));

const { GET } = await import('./route');

const RECHECK_MS = 30_000;

async function open() {
  const res = await GET(new NextRequest('http://localhost/api/sessions/c1/stream'), { params: Promise.resolve({ id: 'c1' }) });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(0);
  vi.stubEnv('MULTI_TENANT', 'true');
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@example.com');
  rows.clear();
  rows.set('seq,type,data', () => [{ seq: 1, type: 'text', data: { type: 'text', text: 'secret result' } }]);
  rows.set('messageId,userId', () => [{ messageId: 'm1', userId: 'p-member' }]);
  rows.set('content', () => [{ content: 'prompt' }]);
  rows.set('email', () => [{ email: 'member@acme.com' }]);
  notify.callback = null;
  notify.unsubscribed = 0;
  targetDisabled.value = false;
  supportSessionStatus.mockReset().mockResolvedValue({ active: true, stopped: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('GET /api/sessions/[id]/stream under a support session an owner ends', () => {
  it('relays runs while the session is live, then closes within the recheck interval once an owner ends it', async () => {
    const s = await open();
    expect((await s.read(2)).events.map((e) => e.type)).toEqual(['connected', 'queue_updated']);

    vi.setSystemTime(RECHECK_MS);
    await notify.callback!('run-1', 1);
    expect((await s.read(2)).events.map((e) => e.type)).toEqual(['run_started', 'run_event']);

    // An owner ends it; the member keeps chatting.
    supportSessionStatus.mockResolvedValue({ active: false, stopped: { why: 'ended-by-org', by: 'owner@acme.com', reason: 'not expected' } });
    vi.setSystemTime(2 * RECHECK_MS);
    await notify.callback!('run-2', 1);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  it('closes within the recheck interval once its target is disabled', async () => {
    const s = await open();
    expect((await s.read(2)).events.map((e) => e.type)).toEqual(['connected', 'queue_updated']);

    targetDisabled.value = true;
    vi.setSystemTime(RECHECK_MS);
    await notify.callback!('run-1', 1);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });
});
