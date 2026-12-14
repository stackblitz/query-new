import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * GET /api/sessions/[id]/stream re-checks view access before relaying a run,
 * not only when it connects: a stream lives up to maxDuration (15 min), and
 * someone removed from the session must stop getting its runs. The DB is
 * mocked: each select resolves to the rows queued for its selected columns
 * (so tests don't depend on the order the route queries in), or []. Each
 * select's WHERE clause is recorded under the same key. resolveOrgId, the
 * access cache, org membership and the sign-in settings are mocked too, and
 * streamAccessHolds is real: through them a disabled account, a removed
 * sign-in domain or an impersonation that stops holding ends the stream.
 * Single-tenant unless a case says otherwise.
 */

const rows = new Map<string, () => unknown>();
const wheres = new Map<string, SQL>();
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
      return (arg: unknown) => {
        if (prop === 'where') wheres.set(key, arg as SQL);
        return proxy;
      };
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({ db: { select: (fields: object) => chain(Object.keys(fields).join(',')) } }));
const MEMBER = { id: 'u', email: 'u@example.com', authSessionId: 'sid-1' };
let currentUser: Record<string, unknown> = MEMBER;
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => currentUser }));
const ORG_ID = 'org-1';
const access = vi.hoisted(() => ({
  getAccount: vi.fn(async (_email: string): Promise<{ role: string; disabled: boolean; profileId: string } | null> => null),
  // Roles in the org, which an impersonation's target must not outrank.
  getOrgAccess: vi.fn(async (email: string, _orgId: string, _opts?: unknown) => ({ role: 'member', disabled: false, profileId: email.split('@')[0] })),
  isAdmin: vi.fn(async (_email: string, _orgId: string) => true),
  isOrgMemberEmail: vi.fn(async (_email: string, _orgId: string) => true),
}));
vi.mock('@/lib/admin', () => ({ getAccount: access.getAccount, getOrgAccess: access.getOrgAccess, isAdmin: access.isAdmin }));
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: access.isOrgMemberEmail }));
// Each email's profile id is its local part.
const activeAccount = async (email: string) => ({ role: 'member', disabled: false, profileId: email.split('@')[0] });
// The deployment's sign-in policy, which single-tenant streams recheck.
const signIn = vi.hoisted(() => ({ allowedEmailDomains: ['example.com'] }));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: signIn.allowedEmailDomains, allowedEmails: [] }),
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG_ID) }));
const getSessionAccess = vi.fn();
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));
const notify = vi.hoisted(() => ({
  callback: null as null | ((runId: string, seq: number) => Promise<void>),
  resync: null as null | (() => void),
  ready: Promise.resolve(),
  unsubscribed: 0,
}));
vi.mock('@/lib/db/pg-notify', () => ({
  subscribeToSessionEvents: (_sessionId: string, cb: (runId: string, seq: number) => Promise<void>, onResync: () => void) => {
    notify.callback = cb;
    notify.resync = onResync;
    return Object.assign(() => void notify.unsubscribed++, { ready: notify.ready });
  },
}));

const presence = vi.hoisted(() => ({
  key: null as null | { orgId: string; sessionId: string },
  callback: null as null | (() => void),
  unsubscribed: 0,
}));
vi.mock('@/lib/sessions/presence', () => ({
  onPresenceChange: (key: { orgId: string; sessionId: string }, cb: () => void) => {
    presence.key = key;
    presence.callback = cb;
    return () => void presence.unsubscribed++;
  },
}));

const { GET } = await import('./route');
const { resolveOrgId } = await import('@/lib/orgs/context');
const { statementDeadline } = await import('@/lib/db/statement-deadline');

const params = { params: Promise.resolve({ id: 's1' }) };
const RECHECK_MS = 30_000;
const RECHECK_TIMEOUT_MS = 10_000;

async function open(signal?: AbortSignal) {
  const res = await GET(new NextRequest('http://localhost/api/sessions/s1/stream', { signal }), params);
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
  return { res, reader, read };
}

function runRows() {
  rows.set('seq,type,data', () => [{ seq: 1, type: 'text', data: { type: 'text', text: 'secret result' } }]);
  rows.set('messageId,userId', () => [{ messageId: 'm1', userId: 'p1' }]);
  rows.set('content', () => [{ content: 'prompt' }]);
  rows.set('email', () => [{ email: 'b@example.com' }]);
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Holds the active-run read open until the test resolves it. */
function holdActiveRunRead() {
  let resolve!: (rows: unknown) => void;
  const promise = new Promise<unknown>((r) => (resolve = r));
  rows.set('id,status', () => promise);
  return { promise, resolve };
}

beforeEach(() => {
  // The recheck timer fires only when a case advances it.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(0);
  rows.clear();
  wheres.clear();
  notify.callback = null;
  notify.resync = null;
  notify.ready = Promise.resolve();
  notify.unsubscribed = 0;
  presence.key = null;
  presence.callback = null;
  presence.unsubscribed = 0;
  getSessionAccess.mockReset();
  vi.mocked(resolveOrgId).mockReset().mockResolvedValue(ORG_ID);
  currentUser = MEMBER;
  access.getAccount.mockReset().mockImplementation(activeAccount);
  access.isAdmin.mockReset().mockResolvedValue(true);
  access.isOrgMemberEmail.mockReset().mockResolvedValue(true);
  signIn.allowedEmailDomains = ['example.com'];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('GET /api/sessions/[id]/stream access re-check', () => {
  it('relays a new run while the user may still view the session', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    expect((await s.read(2)).events.map((e) => e.type)).toEqual(['connected', 'queue_updated']);

    runRows();
    await notify.callback!('run-1', 1);

    expect((await s.read(2)).events).toEqual([
      expect.objectContaining({ type: 'run_started', runId: 'run-1', message: 'prompt', senderEmail: 'b@example.com' }),
      expect.objectContaining({ type: 'run_event', runId: 'run-1', seq: 1 }),
    ]);
    await s.reader.cancel();
  });

  it('reuses the connect-time answer for a run relayed right after connect', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    await s.read(2);

    runRows();
    await notify.callback!('run-1', 1);
    await s.read(2);

    expect(getSessionAccess).toHaveBeenCalledTimes(1);
    await s.reader.cancel();
  });

  it('closes the stream, relaying nothing, once the user may no longer view it', async () => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockResolvedValue({ canView: false, role: null });
    const s = await open();
    expect((await s.read(2)).events.map((e) => e.type)).toEqual(['connected', 'queue_updated']);

    advance(RECHECK_MS);
    runRows();
    await notify.callback!('run-1', 1);

    expect(await s.read()).toEqual({ events: [], done: true });
    // Re-checked in the org the stream connected in.
    expect(getSessionAccess).toHaveBeenLastCalledWith('s1', 'u', ORG_ID);
    expect(notify.unsubscribed).toBe(1);
  });

  it('closes the stream, relaying nothing, once the user no longer acts in the org it connected in', async () => {
    // An org-visible session: view is granted without a membership check, so
    // only the org re-resolving elsewhere (membership lost, org suspended or
    // switched) can end it.
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    expect((await s.read(2)).events.map((e) => e.type)).toEqual(['connected', 'queue_updated']);

    vi.mocked(resolveOrgId).mockResolvedValue('org-2');
    advance(RECHECK_MS);
    runRows();
    await notify.callback!('run-1', 1);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  it('ends the stream when relaying a run keeps failing', async () => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockRejectedValue(new Error('db down'));
    const s = await open();
    await s.read(2);

    advance(RECHECK_MS);
    runRows();
    await notify.callback!('run-1', 1);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  it('unsubscribes and ends the stream when the access check throws during catch-up', async () => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockRejectedValue(new Error('db down'));
    const activeRun = holdActiveRunRead();
    const s = await open();
    await s.read(2);

    // The connect-time answer expires, so catch-up asks again, and once more
    // on the relay's retry; both throw.
    advance(RECHECK_MS);
    activeRun.resolve([{ id: 'run-1', status: 'running' }]);

    expect((await s.read()).done).toBe(true);
    expect(getSessionAccess).toHaveBeenCalledTimes(3);
    expect(notify.unsubscribed).toBe(1);
  });

  it('unsubscribes and ends the stream when the active-run read throws', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    rows.set('id,status', () => {
      throw new Error('db down');
    });
    const s = await open();

    expect((await s.read()).done).toBe(true);
    expect(notify.unsubscribed).toBe(1);
  });

  it('unsubscribes when the client disconnects during catch-up', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const activeRun = holdActiveRunRead();
    const client = new AbortController();
    const s = await open(client.signal);
    await s.read(2);

    client.abort();
    activeRun.resolve([]);

    expect((await s.read()).done).toBe(true);
    expect(notify.unsubscribed).toBe(1);
  });

  it('unsubscribes when the client left during the connect-time access check', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });

    const s = await open(AbortSignal.abort());

    expect((await s.read()).done).toBe(true);
    expect(notify.unsubscribed).toBe(1);
  });

  it('sends the queue nudge and reads the active run only once the subscription is LISTENing', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    let listening!: () => void;
    notify.ready = new Promise((r) => (listening = r));
    let activeRunReads = 0;
    rows.set('id,status', () => (activeRunReads++, []));
    const s = await open();
    expect((await s.read(1)).events.map((e) => e.type)).toEqual(['connected']);
    await new Promise((r) => setTimeout(r, 0));
    expect(activeRunReads).toBe(0);

    listening();
    expect((await s.read(1)).events.map((e) => e.type)).toEqual(['queue_updated']);
    await new Promise((r) => setTimeout(r, 0));
    expect(activeRunReads).toBe(1);
    await s.reader.cancel();
  });

  it('skips the catch-up when the client left while waiting for LISTEN', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    let listening!: () => void;
    notify.ready = new Promise((r) => (listening = r));
    let activeRunReads = 0;
    rows.set('id,status', () => (activeRunReads++, []));
    const client = new AbortController();
    const s = await open(client.signal);
    client.abort();
    listening();

    expect((await s.read()).events.map((e) => e.type)).toEqual(['connected']);
    expect(activeRunReads).toBe(0);
    expect(notify.unsubscribed).toBe(1);
  });

  /** A run that started before the stream opened and ended (its `done` at seq 2) while LISTEN was pending. */
  function finishedRunRows() {
    runRows();
    rows.set('seq,type,data', () => [
      { seq: 1, type: 'text', data: { type: 'text', text: 'result' } },
      { seq: 2, type: 'done', data: { type: 'done' } },
    ]);
  }

  it('sends the done of a run that finished while LISTEN was pending', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    let listening!: () => void;
    notify.ready = new Promise((r) => (listening = r));
    const s = await open();
    await s.read(1);

    // Its notifies went to no LISTEN; the catch-up read is all that finds it.
    finishedRunRows();
    rows.set('id,status', () => [{ id: 'run-1', status: 'completed' }]);
    listening();

    expect((await s.read(4)).events).toEqual([
      { type: 'queue_updated' },
      expect.objectContaining({ type: 'run_started', runId: 'run-1' }),
      expect.objectContaining({ type: 'run_event', runId: 'run-1', seq: 1 }),
      expect.objectContaining({ type: 'run_event', runId: 'run-1', seq: 2, event: { type: 'done' } }),
    ]);
    // Running, started since the stream opened, or (once started) finished
    // since then; the fake clock stands at 0.
    const { sql, params } = new PgDialect().sqlToQuery(wheres.get('id,status')!);
    expect({ sql, params }).toEqual({
      sql: '("app"."runs"."session_id" = $1 and "app"."runs"."org_id" = $2 and ("app"."runs"."status" = $3 or "app"."runs"."started_at" >= $4 or ("app"."runs"."started_at" is not null and "app"."runs"."completed_at" >= $5)))',
      params: ['s1', ORG_ID, 'running', new Date(0).toISOString(), new Date(0).toISOString()],
    });
    await s.reader.cancel();
  });

  it('does not resend a run the catch-up replayed when its notify, held during the catch-up, is relayed', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const catchUpRead = holdActiveRunRead();
    const s = await open();
    await s.read(2);

    finishedRunRows();
    const notified = notify.callback!('run-1', 2);
    catchUpRead.resolve([{ id: 'run-1', status: 'completed' }]);
    expect((await s.read(3)).events.map((e) => [e.type, e.seq])).toEqual([
      ['run_started', undefined],
      ['run_event', 1],
      ['run_event', 2],
    ]);
    await notified;
    // A marker: anything the held notify sent would arrive ahead of it.
    await notify.callback!('__queue__', 0);
    expect((await s.read(1)).events).toEqual([{ type: 'queue_updated' }]);
    await s.reader.cancel();
  });

  it("replays a run that finished during the LISTEN wait before a newer run's notify that landed meanwhile", async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const catchUpRead = holdActiveRunRead();
    const s = await open();
    await s.read(2);

    // run-a ended while LISTEN was pending; run-b, queued behind it, started
    // and notified before the catch-up read returned.
    runRows();
    const events: Record<string, { seq: number; type: string; data: unknown }[]> = {
      'run-a': [
        { seq: 1, type: 'text', data: { type: 'text', text: 'a' } },
        { seq: 2, type: 'done', data: { type: 'done' } },
      ],
      'run-b': [{ seq: 1, type: 'text', data: { type: 'text', text: 'b' } }],
    };
    rows.set('seq,type,data', () => {
      const [runId, afterSeq] = new PgDialect().sqlToQuery(wheres.get('seq,type,data')!).params as [string, number];
      return events[runId].filter((e) => e.seq > afterSeq);
    });
    const notified = notify.callback!('run-b', 1);
    await new Promise((r) => setTimeout(r, 0));
    catchUpRead.resolve([
      { id: 'run-a', status: 'completed' },
      { id: 'run-b', status: 'running' },
    ]);
    await notified;
    await notify.callback!('__queue__', 0);

    expect((await s.read(6)).events.map((e) => [e.type, e.runId, e.seq])).toEqual([
      ['run_started', 'run-a', undefined],
      ['run_event', 'run-a', 1],
      ['run_event', 'run-a', 2],
      ['run_started', 'run-b', undefined],
      ['run_event', 'run-b', 1],
      ['queue_updated', undefined, undefined],
    ]);
    await s.reader.cancel();
  });

  it('drops a notify held during the catch-up once the stream has closed', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const catchUpRead = holdActiveRunRead();
    const client = new AbortController();
    const s = await open(client.signal);
    await s.read(2);

    // Expired, so a relay would ask getSessionAccess again.
    advance(RECHECK_MS);
    runRows();
    const notified = notify.callback!('run-1', 1);
    client.abort();
    await notified;
    catchUpRead.resolve([]);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(getSessionAccess).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes once when the client cancels and the request then aborts', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const client = new AbortController();
    const s = await open(client.signal);
    await s.read(2);

    await s.reader.cancel();
    client.abort();

    expect(notify.unsubscribed).toBe(1);
    expect(presence.unsubscribed).toBe(1);
  });
});

describe('GET /api/sessions/[id]/stream after a pg_notify outage', () => {
  it('re-sends the queue and plan nudges, then replays a run that moved meanwhile', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    await s.read(2);

    runRows();
    rows.set('id', () => [{ id: 'run-1' }]);
    notify.resync!();

    expect((await s.read(4)).events).toEqual([
      { type: 'queue_updated' },
      { type: 'plan_updated' },
      expect.objectContaining({ type: 'run_started', runId: 'run-1', message: 'prompt' }),
      expect.objectContaining({ type: 'run_event', runId: 'run-1', seq: 1 }),
    ]);
    // The session's runs in the stream's org that are running, or started
    // since the stream opened (the fake clock stands at 0).
    const { sql, params } = new PgDialect().sqlToQuery(wheres.get('id')!);
    expect({ sql, params }).toEqual({
      sql: '("app"."runs"."session_id" = $1 and "app"."runs"."org_id" = $2 and ("app"."runs"."status" = $3 or "app"."runs"."started_at" >= $4))',
      params: ['s1', ORG_ID, 'running', new Date(0).toISOString()],
    });
    await s.reader.cancel();
  });

  it('waits for the initial catch-up before resyncing', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const catchUpRead = holdActiveRunRead();
    const s = await open();
    await s.read(2);

    rows.set('id', () => []);
    notify.resync!();
    await new Promise((r) => setTimeout(r, 0));
    await notify.callback!('__plan__', 0);
    expect((await s.read(1)).events).toEqual([{ type: 'plan_updated' }]);

    catchUpRead.resolve([]);
    expect((await s.read(2)).events).toEqual([{ type: 'queue_updated' }, { type: 'plan_updated' }]);
    await s.reader.cancel();
  });

  it('closes the stream, sending nothing, once the user may no longer view it', async () => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockResolvedValue({ canView: false, role: null });
    const s = await open();
    await s.read(2);

    advance(RECHECK_MS);
    notify.resync!();

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
    expect(presence.unsubscribed).toBe(1);
  });

  it('ends the stream when the runs read throws, so the client reconnects and catches up', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    await s.read(2);

    rows.set('id', () => {
      throw new Error('db down');
    });
    notify.resync!();

    expect(await s.read()).toEqual({ events: [{ type: 'queue_updated' }, { type: 'plan_updated' }], done: true });
    expect(notify.unsubscribed).toBe(1);
  });
});

describe('GET /api/sessions/[id]/stream queue and plan nudges', () => {
  it.each(['__queue__', '__plan__'])('closes the stream instead of relaying %s once the user may no longer view it', async (runId) => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockResolvedValue({ canView: false, role: null });
    const s = await open();
    await s.read(2);

    advance(RECHECK_MS);
    await notify.callback!(runId, 0);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
    expect(presence.unsubscribed).toBe(1);
  });

  it('closes, failing closed, when the access check throws', async () => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockRejectedValue(new Error('db down'));
    const s = await open();
    await s.read(2);

    advance(RECHECK_MS);
    await notify.callback!('__queue__', 0);

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
  });

  it('reuses the cached answer, so a burst of nudges does not re-query', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    await s.read(2);

    await notify.callback!('__queue__', 0);
    await notify.callback!('__plan__', 0);
    expect((await s.read(2)).events).toEqual([{ type: 'queue_updated' }, { type: 'plan_updated' }]);
    expect(getSessionAccess).toHaveBeenCalledTimes(1);
    await s.reader.cancel();
  });
});

describe('GET /api/sessions/[id]/stream presence', () => {
  it("nudges the client when who is viewing the session changes, in the stream's org", async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    await s.read(2);

    expect(presence.key).toEqual({ orgId: ORG_ID, sessionId: 's1' });
    presence.callback!();
    expect((await s.read(1)).events).toEqual([{ type: 'presence_updated' }]);
    await s.reader.cancel();
    expect(presence.unsubscribed).toBe(1);
  });

  it('does not listen for someone who may not view the session', async () => {
    getSessionAccess.mockResolvedValue({ canView: false, role: null });
    const res = await GET(new NextRequest('http://localhost/api/sessions/s1/stream'), params);
    expect(res.status).toBe(404);
    expect(presence.callback).toBeNull();
  });

  it('closes the stream instead of nudging once the user may no longer view it', async () => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockResolvedValue({ canView: false, role: null });
    const s = await open();
    await s.read(2);

    advance(RECHECK_MS);
    presence.callback!();

    expect(await s.read()).toEqual({ events: [], done: true });
    expect(presence.unsubscribed).toBe(1);
  });

  it('stops listening when the stream closes on lost access', async () => {
    getSessionAccess.mockResolvedValueOnce({ canView: true, role: 'viewer' }).mockResolvedValue({ canView: false, role: null });
    const s = await open();
    await s.read(2);

    advance(RECHECK_MS);
    runRows();
    await notify.callback!('run-1', 1);

    expect((await s.read()).done).toBe(true);
    expect(presence.unsubscribed).toBe(1);
  });
});

describe('GET /api/sessions/[id]/stream: access that ends without resolveOrgId noticing', () => {
  function impersonating(expSeconds = 3600, orgId = ORG_ID) {
    return {
      id: 'target',
      email: 'target@example.com',
      isImpersonating: true,
      realEmail: 'admin@example.com',
      realUserId: 'admin',
      actingOrgId: orgId,
      impersonationToken: { sid: 'sid-1', target: 'target@example.com', actor: 'admin@example.com', orgId, exp: expSeconds },
      authSessionId: 'sid-1',
    };
  }

  /** Opens a stream on a session the user may view, past its connect events. */
  async function openViewing() {
    getSessionAccess.mockResolvedValue({ canView: true, role: 'viewer' });
    const s = await open();
    expect((await s.read(2)).events.map((e) => e.type)).toEqual(['connected', 'queue_updated']);
    return s;
  }

  /** The stream ended with nothing more sent, and stopped listening. */
  async function expectClosed(s: Awaited<ReturnType<typeof open>>) {
    expect(await s.read()).toEqual({ events: [], done: true });
    expect(notify.unsubscribed).toBe(1);
    expect(presence.unsubscribed).toBe(1);
  }

  it('keeps a quiet stream open, re-checking every 30s, while access holds', async () => {
    const s = await openViewing();
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(access.getAccount).toHaveBeenCalledWith('u@example.com');
    expect(getSessionAccess).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(getSessionAccess).toHaveBeenCalledTimes(3);

    await notify.callback!('__plan__', 0);
    expect((await s.read(1)).events).toEqual([{ type: 'plan_updated' }]);
    expect(notify.unsubscribed).toBe(0);
    await s.reader.cancel();
  });

  it("closes a quiet stream within 30s once the member's account is disabled (how single-tenant removes them)", async () => {
    const s = await openViewing();
    access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: 'u' });
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    await expectClosed(s);
  });

  it('relays no run once the account is disabled, even before the timer', async () => {
    const s = await openViewing();
    access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: 'u' });
    advance(RECHECK_MS);
    runRows();
    await notify.callback!('run-1', 1);
    await expectClosed(s);
  });

  it("closes within 30s once the sign-in policy no longer admits the member's email", async () => {
    const s = await openViewing();
    signIn.allowedEmailDomains = ['acme.com'];
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    await expectClosed(s);
  });

  it('closes a quiet stream within 30s once the user may no longer view the session', async () => {
    const s = await openViewing();
    getSessionAccess.mockResolvedValue({ canView: false, role: null });
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    await expectClosed(s);
  });

  it("doesn't start a timed re-check while the last one is still running", async () => {
    const s = await openViewing();
    let release!: (value: { canView: boolean; role: string }) => void;
    getSessionAccess.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(getSessionAccess).toHaveBeenCalledTimes(2);
    // The 60s tick finds the 30s check still waiting on the database.
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(getSessionAccess).toHaveBeenCalledTimes(2);
    release({ canView: true, role: 'viewer' });
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(getSessionAccess).toHaveBeenCalledTimes(3);
    expect(notify.unsubscribed).toBe(0);
    await s.reader.cancel();
  });

  describe('a timed re-check the database never answers', () => {
    beforeEach(() => {
      // withTimeout's timer too; installed afresh, since useFakeTimers keeps the fakes already installed.
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(0);
    });

    it.each([
      ['the account check', () => access.getAccount.mockImplementation(() => new Promise(() => {}))],
      ['the session check', () => getSessionAccess.mockImplementation(() => new Promise(() => {}))],
    ])('closes the stream at the recheck timeout when %s hangs', async (_check, hang) => {
      const s = await openViewing();
      hang();
      await vi.advanceTimersByTimeAsync(RECHECK_MS + RECHECK_TIMEOUT_MS - 1);
      expect(notify.unsubscribed).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(notify.unsubscribed).toBe(1);
      await expectClosed(s);
    });

    it("has the server cancel the re-check's statements at its 10 s timeout, so a hung one gives its connection back", async () => {
      const s = await openViewing();
      // The time each check of the re-check has left before the server cancels its statements.
      const left: Record<string, number | undefined> = {};
      const timeLeft = () => {
        const deadline = statementDeadline();
        return deadline === undefined ? undefined : deadline - Date.now();
      };
      access.getAccount.mockImplementation(async (email: string) => ((left.account = timeLeft()), activeAccount(email)));
      getSessionAccess.mockImplementation(async () => ((left.session = timeLeft()), { canView: true, role: 'viewer' }));
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      expect(left.account).toBeGreaterThan(9_000);
      expect(left.account).toBeLessThanOrEqual(RECHECK_TIMEOUT_MS);
      expect(left.session).toBeGreaterThan(9_000);
      expect(left.session).toBeLessThanOrEqual(RECHECK_TIMEOUT_MS);
      await s.reader.cancel();
    });

    it("closes instead of relaying a run whose access check hangs, rather than waiting out the database", async () => {
      const s = await openViewing();
      advance(RECHECK_MS);
      getSessionAccess.mockImplementation(() => new Promise(() => {}));
      runRows();
      const notified = notify.callback!('run-1', 1);
      // The relay asks once more after a failure, so two timeouts.
      await vi.advanceTimersByTimeAsync(2 * RECHECK_TIMEOUT_MS);
      expect(notify.unsubscribed).toBe(1);
      await notified;
      await expectClosed(s);
    });
  });

  it('closes, failing closed, when the timed re-check throws', async () => {
    const s = await openViewing();
    access.getAccount.mockRejectedValue(new Error('db down'));
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    await expectClosed(s);
  });

  it('re-checks uncached on the timer, so a relay just before it cannot stretch the window', async () => {
    const s = await openViewing();
    await vi.advanceTimersByTimeAsync(RECHECK_MS + 1000);
    // A relay at 31s refreshes the relay's cached answer...
    runRows();
    await notify.callback!('run-1', 1);
    await s.read(2);
    expect(getSessionAccess).toHaveBeenCalledTimes(3);
    // ...the account is disabled right after; the timer at 60s still asks afresh.
    access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: 'u' });
    await vi.advanceTimersByTimeAsync(RECHECK_MS - 1000);
    await expectClosed(s);
  });

  it('stops re-checking once the client leaves', async () => {
    const s = await openViewing();
    await s.reader.cancel();
    await vi.advanceTimersByTimeAsync(3 * RECHECK_MS);
    expect(getSessionAccess).toHaveBeenCalledTimes(1);
  });

  describe("an org admin's impersonation", () => {
    it('keeps the stream open while it still holds', async () => {
      currentUser = impersonating();
      const s = await openViewing();
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      expect(access.isAdmin).toHaveBeenCalledWith('admin@example.com', ORG_ID);
      expect(access.isOrgMemberEmail).toHaveBeenCalledWith('target@example.com', ORG_ID);
      // The target's session access, the admin's account.
      expect(getSessionAccess).toHaveBeenLastCalledWith('s1', 'target', ORG_ID);
      expect(access.getAccount).toHaveBeenCalledWith('admin@example.com');
      await notify.callback!('__queue__', 0);
      expect((await s.read(1)).events).toEqual([{ type: 'queue_updated' }]);
      await s.reader.cancel();
    });

    it('closes within 30s once the admin is no longer an admin', async () => {
      currentUser = impersonating();
      const s = await openViewing();
      access.isAdmin.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      await expectClosed(s);
    });

    it("closes within 30s once the admin's own account is disabled", async () => {
      currentUser = impersonating();
      const s = await openViewing();
      access.getAccount.mockImplementation(async (email: string) =>
        email === 'admin@example.com' ? { role: 'admin', disabled: true, profileId: 'admin' } : activeAccount(email),
      );
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      await expectClosed(s);
    });

    it('closes once its token expires', async () => {
      // Expires 45s in: still on at the first recheck (30s), off at the next.
      currentUser = impersonating(45);
      const s = await openViewing();
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      await notify.callback!('__plan__', 0);
      expect((await s.read(1)).events).toEqual([{ type: 'plan_updated' }]);
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      await expectClosed(s);
    });

    it('closes within 30s once the impersonated member leaves the org (multi-tenant)', async () => {
      vi.stubEnv('MULTI_TENANT', 'true');
      currentUser = impersonating();
      const s = await openViewing();
      access.isOrgMemberEmail.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      await expectClosed(s);
    });

    it('closes within 30s once the admin switches to another org', async () => {
      currentUser = impersonating();
      const s = await openViewing();
      vi.mocked(resolveOrgId).mockImplementation(async (u) => ((u as { id: string }).id === 'admin' ? 'org-2' : ORG_ID));
      await vi.advanceTimersByTimeAsync(RECHECK_MS);
      await expectClosed(s);
    });
  });
});
