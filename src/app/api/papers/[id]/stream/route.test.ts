import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import * as Y from 'yjs';

/** GET /api/papers/[id]/stream: what each reader is sent, and how many may read. */

const PAPER_ID = '11111111-1111-4111-8111-111111111111';
const USER = { id: '33333333-3333-4333-8333-333333333333', email: 'editor@example.com', authSessionId: 'sid-1' };

const h = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  loaded: null as unknown,
  subscribers: new Set<(event: { paperId: string; kind: string; seq?: number }) => void>(),
  state: new Uint8Array() as Uint8Array,
  rows: [] as Array<{ seq: number; update: Uint8Array; clientId: string }>,
  readUpdatesSince: vi.fn(),
  reconnects: new Set<() => void>(),
  budget: null as unknown as import('@/lib/paper/stream-output').OutputBudget,
  NoOrgError: class NoOrgError extends Error {},
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => h.user) }));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/lib/orgs/context', () => ({
  resolveOrgId: vi.fn(async () => 'org'),
  NoOrgError: h.NoOrgError,
  // As the real one, against this mock's NoOrgError.
  noOrgAsNull: (err: unknown) => {
    if (err instanceof h.NoOrgError) return null;
    throw err;
  },
}));
// streamAccessHolds is real: through these, a disabled account, a removed
// sign-in domain or an impersonation that stops holding ends the stream.
// Single-tenant; each email's profile id is in h.profiles.
const access = vi.hoisted(() => ({
  profiles: new Map<string, string>(),
  getAccount: vi.fn(),
  // Roles in the org, which an impersonation's target must not outrank.
  getOrgAccess: vi.fn(async (email: string, _orgId: string, _opts?: unknown) => ({ role: 'member', disabled: false, profileId: email })),
  isAdmin: vi.fn(async (_email: string, _orgId: string) => true),
  isOrgMemberEmail: vi.fn(async (_email: string, _orgId: string) => true),
  allowedEmailDomains: ['example.com'],
  stopped: false,
}));
vi.mock('@/lib/admin', () => ({ getAccount: access.getAccount, getOrgAccess: access.getOrgAccess, isAdmin: access.isAdmin }));
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: access.isOrgMemberEmail }));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: access.allowedEmailDomains, allowedEmails: [] }),
}));
vi.mock('@/lib/impersonation-stop', () => ({ impersonationStopped: async () => access.stopped }));
vi.mock('@/lib/db/org-context', () => ({ runWithOrg: (_orgId: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/paper/access', () => ({ loadPaperAccess: vi.fn(async () => h.loaded) }));
vi.mock('@/lib/paper/sync', () => ({
  MAX_PAPER_BYTES: 25 * 1024 * 1024,
  readPaperState: vi.fn(async () => ({ update: h.state, seq: 0, stateSeq: 0 })),
  readUpdatesSince: h.readUpdatesSince,
}));
vi.mock('@/lib/db/pg-notify', () => ({
  subscribeToPaperEvents: (_id: string, cb: (event: { paperId: string; kind: string; seq?: number }) => void, onReconnect: () => void) => {
    h.subscribers.add(cb);
    h.reconnects.add(onReconnect);
    return Object.assign(
      () => {
        h.subscribers.delete(cb);
        h.reconnects.delete(onReconnect);
      },
      { ready: Promise.resolve() },
    );
  },
}));
// The process's output budget, swapped per test (the route makes one at load).
vi.mock('@/lib/paper/stream-output', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/paper/stream-output')>();
  return {
    ...actual,
    outputBudget: () => ({
      hold: (chunk: Uint8Array) => h.budget.hold(chunk),
      release: (chunk: Uint8Array) => h.budget.release(chunk),
      get bytes() {
        return h.budget.bytes;
      },
    }),
  };
});

const { GET } = await import('./route');
const { resolveOrgId } = await import('@/lib/orgs/context');
const { loadPaperAccess } = await import('@/lib/paper/access');
const { statementDeadline, StatementDeadlineError } = await import('@/lib/db/statement-deadline');
const sync = await import('@/lib/paper/sync');
const { outputBudget } = await vi.importActual<typeof import('@/lib/paper/stream-output')>('@/lib/paper/stream-output');
const { jsonToUpdate } = await vi.importActual<typeof import('@/lib/paper/ydoc')>('@/lib/paper/ydoc');

function loaded(foreign: boolean, canEdit = !foreign) {
  return { paper: { id: PAPER_ID, orgId: 'org' }, access: { canEdit, canComment: !foreign }, foreign };
}

const opened: AbortController[] = [];

async function open() {
  const abort = new AbortController();
  opened.push(abort);
  const res = await GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}/stream`, { signal: abort.signal }), { params: Promise.resolve({ id: PAPER_ID }) });
  return { res, abort };
}

/** The stream's events, one at a time, skipping pings. */
function events(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline !== -1) {
        const event = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        buffer = buffer.slice(newline + 1);
        if (event.type !== 'ping') return event;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

function notify(seq: number) {
  for (const cb of h.subscribers) cb({ paperId: PAPER_ID, kind: 'update', seq });
}

beforeEach(() => {
  // isMultiTenant() reads it: single-tenant here, whatever the environment says.
  vi.stubEnv('MULTI_TENANT', '');
  h.budget = outputBudget(1024 * 1024 * 1024);
  const doc = new Y.Doc();
  doc.getText('t').insert(0, 'public');
  h.state = Y.encodeStateAsUpdate(doc);
  const before = Y.encodeStateVector(doc);
  doc.getText('t').insert(6, ' text');
  h.rows = [{ seq: 1, update: Y.encodeStateAsUpdate(doc, before), clientId: 'agent:run-secret' }];
  h.readUpdatesSince.mockReset();
  vi.mocked(resolveOrgId).mockImplementation(async () => 'org');
  access.profiles = new Map([
    [USER.email, USER.id],
    ['admin@example.com', 'admin'],
    ['target@example.com', 'target'],
  ]);
  access.getAccount.mockReset();
  access.getAccount.mockImplementation(async (email: string) => ({ role: 'member', disabled: false, profileId: access.profiles.get(email) }));
  access.isAdmin.mockClear();
  access.allowedEmailDomains = ['example.com'];
  access.stopped = false;
  h.readUpdatesSince.mockImplementation(async (_p: string, _o: string, seq: number) => h.rows.filter((r) => r.seq > seq));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  opened.splice(0).forEach((abort) => abort.abort());
});

describe('GET /api/papers/[id]/stream', () => {
  it("sends a signed-out reader each update without the writer's clientId", async () => {
    h.user = null;
    h.loaded = loaded(true);
    const next = events((await open()).res);
    expect(await next()).toMatchObject({ type: 'state' });
    expect(await next()).toEqual({ type: 'connected', canEdit: false });
    notify(1);
    const update = await next();
    expect(update).toMatchObject({ type: 'update', seq: 1 });
    expect(update).not.toHaveProperty('clientId');
  });

  it("sends the paper's org the clientId, and reads once for all its streams", async () => {
    h.user = USER;
    h.loaded = loaded(false);
    const a = events((await open()).res);
    const b = events((await open()).res);
    for (const next of [a, b]) {
      await next();
      await next();
    }
    notify(1);
    for (const next of [a, b]) expect(await next()).toMatchObject({ type: 'update', seq: 1, clientId: 'agent:run-secret' });
    expect(h.readUpdatesSince).toHaveBeenCalledTimes(1);
  });

  it('429s a signed-out reader past 100 on one paper, and lets one in when another leaves', async () => {
    h.user = null;
    h.loaded = loaded(true);
    const readers = await Promise.all(Array.from({ length: 100 }, () => open()));
    expect(readers.every(({ res }) => res.status === 200)).toBe(true);
    const refused = await open();
    expect(refused.res.status).toBe(429);
    expect(refused.res.headers.get('Retry-After')).toBe('30');

    // The paper's own org isn't capped.
    h.user = USER;
    h.loaded = loaded(false);
    expect((await open()).res.status).toBe(200);

    h.user = null;
    h.loaded = loaded(true);
    readers[0].abort.abort();
    expect((await open()).res.status).toBe(200);
  });

  it('tells the tab when its edit right changes on a recheck', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.user = USER;
    h.loaded = loaded(false, true);
    const next = events((await open()).res);
    await next();
    expect(await next()).toEqual({ type: 'connected', canEdit: true });
    h.loaded = loaded(false, false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await next()).toEqual({ type: 'access', canEdit: false });
    // Rows as stored are for editors: it reconnects for the re-encoded ones.
    await expect(next()).rejects.toThrow('stream ended');
  });

  describe('a reader left in no org', () => {
    /** The paper as loadPaperAccess would answer: the org's view in its org, else the public view if public, else nothing. */
    function paperFor(isPublic: boolean) {
      vi.mocked(loadPaperAccess).mockImplementation(async (_id, _user, orgId) => (orgId === 'org' ? loaded(false, true) : isPublic ? loaded(true) : null) as never);
    }
    afterEach(() => {
      vi.mocked(loadPaperAccess).mockImplementation(async () => h.loaded as never);
    });

    it.each([
      ['a public paper', true],
      ['a private one', false],
    ])('revokes an editor left in no org on %s, whose page keeps the stale editable paper', async (_paper, isPublic) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      paperFor(isPublic);
      h.user = USER;
      const next = events((await open()).res);
      await next();
      expect(await next()).toEqual({ type: 'connected', canEdit: true });
      // Removed from the org, its org suspended, or a support session ended: the paper still loads for the org captured at open.
      // The account stays signed in with no org, so its page re-reads 403 and keep can_edit; a quiet close would leave it stuck editable on a read-only public reconnect.
      vi.mocked(resolveOrgId).mockRejectedValue(new h.NoOrgError());
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await next()).toEqual({ type: 'revoked' });
      await expect(next()).rejects.toThrow('stream ended');
      notify(1);
      expect(h.readUpdatesSince).not.toHaveBeenCalled();
    });

    it("reconnects to a public paper's public view, and keeps it through rechecks", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      paperFor(true);
      h.user = USER;
      vi.mocked(resolveOrgId).mockRejectedValue(new h.NoOrgError());
      const { res } = await open();
      expect(res.status).toBe(200);
      expect(loadPaperAccess).toHaveBeenLastCalledWith(PAPER_ID, USER, null);
      const next = events(res);
      expect(await next()).toMatchObject({ type: 'state', view: 'public' });
      expect(await next()).toEqual({ type: 'connected', canEdit: false });
      await vi.advanceTimersByTimeAsync(60_000);
      notify(1);
      const update = await next();
      expect(update).toMatchObject({ type: 'update', seq: 1 });
      expect(update).not.toHaveProperty('clientId');
    });

    it('404s the reconnect on a private paper, which the tab shows as revoked', async () => {
      paperFor(false);
      h.user = USER;
      vi.mocked(resolveOrgId).mockRejectedValue(new h.NoOrgError());
      expect((await open()).res.status).toBe(404);
    });
  });

  describe('a recheck the database never answers', () => {
    afterEach(() => {
      vi.mocked(loadPaperAccess).mockImplementation(async () => h.loaded as never);
    });

    it.each([
      ['the member check', () => vi.mocked(resolveOrgId).mockImplementation(() => new Promise(() => {}))],
      ['the paper check', () => vi.mocked(loadPaperAccess).mockImplementation(() => new Promise(() => {}))],
    ])('closes the stream within one interval when %s hangs', async (_check, hang) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      h.user = USER;
      h.loaded = loaded(false, true);
      const next = events((await open()).res);
      await next();
      await next();
      hang();
      await vi.advanceTimersByTimeAsync(30_000);
      // Short of the next tick: the stalled recheck alone ends it.
      await vi.advanceTimersByTimeAsync(29_000);
      await expect(next()).rejects.toThrow('stream ended');
      notify(1);
      expect(h.readUpdatesSince).not.toHaveBeenCalled();
    });

    it("closes a signed-in other-org reader's stream when its org check hangs", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      h.user = USER;
      h.loaded = loaded(true);
      vi.mocked(resolveOrgId).mockImplementation(async () => 'reader-org');
      const next = events((await open()).res);
      await next();
      await next();
      vi.mocked(resolveOrgId).mockImplementation(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(59_000);
      await expect(next()).rejects.toThrow('stream ended');
    });
  });

  it('closes without revoked when the reader switched org, so a fresh request picks the view', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.user = USER;
    h.loaded = loaded(false, true);
    const next = events((await open()).res);
    await next();
    await next();
    // An editor of a public paper's org moving to another org: the reconnect gets the public view.
    vi.mocked(resolveOrgId).mockImplementation(async () => 'other-org');
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(next()).rejects.toThrow('stream ended');
  });

  it("keeps a signed-in other-org reader's stream through a database error on a recheck", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.user = USER;
    h.loaded = loaded(true);
    vi.mocked(resolveOrgId).mockImplementation(async () => 'reader-org');
    const next = events((await open()).res);
    await next();
    await next();
    vi.mocked(resolveOrgId).mockRejectedValue(new Error('timeout exceeded when trying to connect'));
    await vi.advanceTimersByTimeAsync(30_000);
    notify(1);
    expect(await next()).toMatchObject({ type: 'update', seq: 1 });
  });

  it("keeps a granted edit right through a database error on a later recheck, rather than the one it opened with", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.user = USER;
    h.loaded = loaded(false, false);
    const next = events((await open()).res);
    await next();
    expect(await next()).toEqual({ type: 'connected', canEdit: false });
    h.loaded = loaded(false, true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await next()).toEqual({ type: 'access', canEdit: true });
    vi.mocked(loadPaperAccess).mockRejectedValueOnce(new Error('timeout exceeded when trying to connect'));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    // No flip to false and back: the next event is the update.
    notify(1);
    expect(await next()).toMatchObject({ type: 'update', seq: 1 });
  });

  describe('a recheck that keeps failing', () => {
    afterEach(() => {
      vi.mocked(loadPaperAccess).mockImplementation(async () => h.loaded as never);
    });
    const dbError = () => new Error('timeout exceeded when trying to connect');

    it("closes an editor's stream on the third paper check in a row that errors, so an unshare during an outage still lands", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      h.user = USER;
      h.loaded = loaded(false, true);
      const next = events((await open()).res);
      await next();
      await next();
      vi.mocked(loadPaperAccess).mockRejectedValue(dbError());
      await vi.advanceTimersByTimeAsync(60_000);
      // Two in a row are still tolerated.
      notify(1);
      expect(await next()).toMatchObject({ type: 'update', seq: 1 });
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(next()).rejects.toThrow('stream ended');
    });

    it("closes a signed-in other-org reader's stream when its org check keeps erroring", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      h.user = USER;
      h.loaded = loaded(true);
      vi.mocked(resolveOrgId).mockImplementation(async () => 'reader-org');
      const next = events((await open()).res);
      await next();
      await next();
      vi.mocked(resolveOrgId).mockRejectedValue(dbError());
      await vi.advanceTimersByTimeAsync(90_000);
      await expect(next()).rejects.toThrow('stream ended');
    });

    it('counts only errors in a row: a check that answers starts the count again', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      h.user = USER;
      h.loaded = loaded(false, true);
      const next = events((await open()).res);
      await next();
      await next();
      vi.mocked(loadPaperAccess).mockRejectedValueOnce(dbError()).mockRejectedValueOnce(dbError());
      await vi.advanceTimersByTimeAsync(90_000);
      vi.mocked(loadPaperAccess).mockRejectedValueOnce(dbError()).mockRejectedValueOnce(dbError());
      await vi.advanceTimersByTimeAsync(60_000);
      notify(1);
      expect(await next()).toMatchObject({ type: 'update', seq: 1 });
    });
  });

  describe("a recheck the server cancels at the recheck's deadline", () => {
    afterEach(() => {
      vi.mocked(loadPaperAccess).mockImplementation(async () => h.loaded as never);
    });
    const canceled = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    // A hang the server's cancel answers before withTimeout fires: a single error would be tolerated, so one answer closes it.
    const cases: [string, () => Error][] = [
      ['a StatementDeadlineError', () => new StatementDeadlineError()],
      ['a 57014', canceled],
      ['a 57014 under a wrapping error', () => new Error('Failed query', { cause: canceled() })],
    ];

    it.each(cases)('closes an editor\'s stream at once when the paper check ends in %s', async (_name, error) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      h.user = USER;
      h.loaded = loaded(false, true);
      const next = events((await open()).res);
      await next();
      await next();
      vi.mocked(loadPaperAccess).mockRejectedValue(error());
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(next()).rejects.toThrow('stream ended');
    });

    it.each(cases)("closes a signed-in other-org reader's stream at once when its org check ends in %s", async (_name, error) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      h.user = USER;
      h.loaded = loaded(true);
      vi.mocked(resolveOrgId).mockImplementation(async () => 'reader-org');
      const next = events((await open()).res);
      await next();
      await next();
      vi.mocked(resolveOrgId).mockRejectedValue(error());
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(next()).rejects.toThrow('stream ended');
    });
  });

  it('runs one recheck at a time while the database stalls', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.user = USER;
    h.loaded = loaded(false, true);
    const next = events((await open()).res);
    await next();
    await next();
    const calls = vi.mocked(resolveOrgId).mock.calls.length;
    vi.mocked(resolveOrgId).mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(150_000);
    expect(vi.mocked(resolveOrgId).mock.calls.length - calls).toBe(1);
  });

  it("has the server cancel a recheck's statements at its 10 s timeout, so a hung one gives its connection back", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.user = USER;
    h.loaded = loaded(false, true);
    const next = events((await open()).res);
    await next();
    await next();
    // The time each check of the recheck has left before the server cancels its statements.
    const left: Record<string, number | undefined> = {};
    const timeLeft = () => {
      const deadline = statementDeadline();
      return deadline === undefined ? undefined : deadline - Date.now();
    };
    access.getAccount.mockImplementation(async (email: string) => {
      left.account = timeLeft();
      return { role: 'member', disabled: false, profileId: access.profiles.get(email) };
    });
    vi.mocked(loadPaperAccess).mockImplementationOnce(async () => {
      left.paper = timeLeft();
      return h.loaded as Awaited<ReturnType<typeof loadPaperAccess>>;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(left.account).toBeGreaterThan(9_000);
    expect(left.account).toBeLessThanOrEqual(10_000);
    expect(left.paper).toBeGreaterThan(9_000);
    expect(left.paper).toBeLessThanOrEqual(10_000);
  });

  it("sends a read-only member of the paper's org a batch without the text it inserted and deleted", async () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, h.state);
    const parts: Uint8Array[] = [];
    const collect = (u: Uint8Array) => parts.push(u);
    doc.on('update', collect);
    doc.getText('t').insert(6, ' secret');
    doc.getText('t').delete(6, 7);
    doc.getText('t').insert(6, '!');
    doc.off('update', collect);
    h.rows = [{ seq: 1, update: Y.mergeUpdates(parts), clientId: 'tab-1' }];
    expect(Buffer.from(h.rows[0].update).includes('secret')).toBe(true);

    h.user = USER;
    h.loaded = loaded(false, false);
    const next = events((await open()).res);
    const state = await next();
    expect(await next()).toEqual({ type: 'connected', canEdit: false });
    notify(1);
    const update = await next();
    expect(update).toMatchObject({ type: 'update', seq: 1 });
    expect(update).not.toHaveProperty('clientId');
    const bytes = Buffer.from(update.update as string, 'base64');
    expect(bytes.includes('secret')).toBe(false);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Buffer.from(state.update as string, 'base64'));
    Y.applyUpdate(replica, bytes);
    expect(replica.getText('t').toString()).toBe('public!');
  });

  it.each([
    ['a signed-out reader', true],
    ['an editor', false],
  ])('frees what %s held when its first state read fails', async (_who, foreign) => {
    h.user = foreign ? null : USER;
    h.loaded = loaded(foreign);
    const failing = vi.mocked(sync.readPaperState).mockRejectedValue(new Error('database down'));
    try {
      const streams = await Promise.all(Array.from({ length: 100 }, () => open()));
      for (const { res } of streams) await expect(events(res)()).rejects.toThrow('stream ended');
      expect(h.subscribers.size).toBe(0);
    } finally {
      failing.mockReset();
      failing.mockImplementation(async () => ({ update: h.state, seq: 0, stateSeq: 0 }));
    }
    // Every slot came back.
    const next = events((await open()).res);
    expect(await next()).toMatchObject({ type: 'state' });
  });
  it('sends a signed-out reader the public view, without the blocks\' SQL and ids or who suggested what; the org keeps them', async () => {
    h.state = jsonToUpdate({
      type: 'doc',
      content: [
        {
          type: 'dataBlock',
          attrs: { id: 'b1', kind: 'table', title: 'Deals', payload: null, sql: 'select secret_margin from deals', connectionId: 'conn-finance', artifactId: 'art-1', sessionId: 'sess-1', suggestion: { id: 's1', kind: 'insert', author: 'mcp-caller@acme.com' } },
        },
        { type: 'paragraph', attrs: { id: 'p1' } },
      ],
    });
    const leaks = (event: Record<string, unknown>) => ['secret_margin', 'conn-finance', 'art-1', 'sess-1', 'mcp-caller@acme.com'].filter((s) => Buffer.from(event.update as string, 'base64').includes(s));

    h.user = null;
    h.loaded = loaded(true);
    const state = await events((await open()).res)();
    expect(leaks(state)).toEqual([]);
    // Named, so the tab never edits a document that holds it (provider.ts).
    expect(state.view).toBe('public');
    // Signed in to another org: the same.
    h.user = USER;
    h.loaded = loaded(true);
    expect(leaks(await events((await open()).res)())).toEqual([]);
    // The paper's org, editor or viewer, gets the document whole.
    h.loaded = loaded(false, true);
    expect(leaks(await events((await open()).res)())).toHaveLength(5);
    h.loaded = loaded(false, false);
    expect(leaks(await events((await open()).res)())).toHaveLength(5);
  });

  it.each([
    ['signed-out readers who joined between edits', true],
    ['editors', false],
  ])('drops a stream whose unread output would pass the process budget: %s', async (_who, foreign) => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'x'.repeat(4000));
    h.state = Y.encodeStateAsUpdate(doc);
    const before = Y.encodeStateVector(doc);
    doc.getText('t').insert(0, '!');
    h.rows = [{ seq: 1, update: Y.encodeStateAsUpdate(doc, before), clientId: 'tab-1' }];
    // Room for one unread state line, not two.
    h.budget = outputBudget(8000);
    h.user = foreign ? null : USER;
    h.loaded = loaded(foreign);
    const first = await open();
    await new Promise((r) => setTimeout(r, 10));
    // A signed-out reader after an edit gets a state line of its own, not the first one's.
    notify(1);
    await new Promise((r) => setTimeout(r, 10));
    const second = await open();
    await expect(events(second.res)()).rejects.toThrow('reader too slow');
    // The first, unread all along, still gets everything.
    const next = events(first.res);
    expect(await next()).toMatchObject({ type: 'state' });
    expect(await next()).toEqual({ type: 'connected', canEdit: !foreign });
    expect(await next()).toMatchObject({ type: 'update', seq: 1 });
  });

  it('429s past 250 streams of one paper, editors included', async () => {
    h.user = USER;
    h.loaded = loaded(false);
    const streams = await Promise.all(Array.from({ length: 250 }, () => open()));
    expect(streams.every(({ res }) => res.status === 200)).toBe(true);
    expect((await open()).res.status).toBe(429);
    streams[0].abort.abort();
    expect((await open()).res.status).toBe(200);
  });

  it("closes an editor's stream when the state read after a reconnect fails, so it reconnects", async () => {
    h.user = USER;
    h.loaded = loaded(false);
    const next = events((await open()).res);
    await next();
    await next();
    vi.mocked(sync.readPaperState).mockRejectedValueOnce(new Error('pool timeout'));
    for (const reconnect of h.reconnects) reconnect();
    expect(await next()).toEqual({ type: 'comments' });
    expect(await next()).toEqual({ type: 'meta' });
    await expect(next()).rejects.toThrow('stream ended');
  });
});

describe('GET /api/papers/[id]/stream: access that ends without resolveOrgId noticing', () => {
  const impersonating = (exp = Date.now() / 1000 + 3600) => ({
    id: 'target',
    email: 'target@example.com',
    realEmail: 'admin@example.com',
    realUserId: 'admin',
    actingOrgId: 'org',
    impersonationToken: { sid: 'sid-1', target: 'target@example.com', actor: 'admin@example.com', orgId: 'org', exp, startId: 's' },
    authSessionId: 'sid-1',
  });

  /** An editor's quiet stream, past its connect events. */
  async function openEditing(user: { id: string; email: string } = USER) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    h.user = user;
    h.loaded = loaded(false, true);
    const next = events((await open()).res);
    await next();
    expect(await next()).toEqual({ type: 'connected', canEdit: true });
    return next;
  }

  /** Ended with nothing more sent, not 'revoked': the reconnect decides (a public paper's public view, or a 404). */
  async function expectClosed(next: ReturnType<typeof events>) {
    await expect(next()).rejects.toThrow('stream ended');
    notify(1);
    expect(h.readUpdatesSince).not.toHaveBeenCalled();
  }

  it('keeps a quiet stream open while access holds, asking about the account each 30s', async () => {
    const next = await openEditing();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(access.getAccount).toHaveBeenCalledWith(USER.email);
    notify(1);
    expect(await next()).toMatchObject({ type: 'update', seq: 1 });
  });

  it("closes a quiet stream within 30s once the member's account is disabled (how single-tenant removes them)", async () => {
    const next = await openEditing();
    access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: USER.id });
    await vi.advanceTimersByTimeAsync(30_000);
    await expectClosed(next);
  });

  it("closes within 30s once the sign-in policy no longer admits the member's email", async () => {
    const next = await openEditing();
    access.allowedEmailDomains = ['acme.com'];
    await vi.advanceTimersByTimeAsync(30_000);
    await expectClosed(next);
  });

  it("closes a member's stream on a public paper without a final 'revoked': the reconnect may still get the public view", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    h.user = USER;
    h.loaded = { ...loaded(false, true), paper: { id: PAPER_ID, orgId: 'org', viewAccess: 'public' } };
    const reader = (await open()).res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const types = () =>
      text
        .split('\n')
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { type: string }).type)
        .filter((type) => type !== 'ping');
    while (types().length < 2) text += decoder.decode((await reader.read()).value, { stream: true });
    expect(types()).toEqual(['state', 'connected']);
    text = '';
    access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: USER.id });
    await vi.advanceTimersByTimeAsync(30_000);
    // Everything sent from the recheck to the end; a stream left open fails here rather than hanging.
    const drained = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return true;
        text += decoder.decode(value, { stream: true });
      }
    })();
    expect(await Promise.race([drained, new Promise<false>((r) => globalThis.setTimeout(() => r(false), 1000))]), 'stream still open').toBe(true);
    expect(types()).toEqual([]);
  });

  it('closes, failing closed, when the account check throws', async () => {
    const next = await openEditing();
    access.getAccount.mockRejectedValue(new Error('timeout exceeded when trying to connect'));
    await vi.advanceTimersByTimeAsync(30_000);
    await expectClosed(next);
  });

  it('closes within 30s once an impersonation is stopped in another tab', async () => {
    const next = await openEditing(impersonating());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(access.isAdmin).toHaveBeenCalledWith('admin@example.com', 'org');
    access.stopped = true;
    await vi.advanceTimersByTimeAsync(30_000);
    await expectClosed(next);
  });

  it('closes once an impersonation expires', async () => {
    // Expires 45s in: still on at the first recheck (30s), off at the next.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const next = await openEditing(impersonating(Date.now() / 1000 + 45));
    await vi.advanceTimersByTimeAsync(30_000);
    notify(1);
    expect(await next()).toMatchObject({ type: 'update', seq: 1 });
    h.readUpdatesSince.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(next()).rejects.toThrow('stream ended');
    notify(2);
    expect(h.readUpdatesSince).not.toHaveBeenCalled();
  });

  it("keeps a signed-in other-org reader's public view when their own account is disabled: signed out, they'd get the same", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.user = USER;
    h.loaded = loaded(true);
    vi.mocked(resolveOrgId).mockImplementation(async () => 'reader-org');
    const next = events((await open()).res);
    await next();
    await next();
    access.getAccount.mockResolvedValue({ role: 'member', disabled: true, profileId: USER.id });
    await vi.advanceTimersByTimeAsync(30_000);
    notify(1);
    expect(await next()).toMatchObject({ type: 'update', seq: 1 });
    expect(access.getAccount).not.toHaveBeenCalled();
  });
});
