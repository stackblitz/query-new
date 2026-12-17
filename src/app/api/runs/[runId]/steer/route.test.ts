import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * POST /api/runs/[runId]/steer. The rule that matters most: only the user who
 * started a run may steer it, because the run's tools act as that user. The DB
 * is mocked — each select resolves to the next queued row set.
 */

const STARTER = { id: 'starter', email: 'starter@example.com' };
const OTHER = { id: 'other', email: 'other@example.com' };
// An admin impersonating STARTER (getAuthenticatedUser's realUserId).
const IMPERSONATED_STARTER = { ...STARTER, isImpersonating: true, realEmail: 'admin@example.com', realUserId: 'admin' };
let currentUser: { id: string; email: string; realUserId?: string } | null = STARTER;

const selects: unknown[][] = [];
const inserted: Record<string, unknown>[] = [];

function selectChain() {
  const c: Record<string, unknown> = {
    from: () => c,
    where: () => c,
    then: (resolve: (v: unknown) => unknown) => Promise.resolve(selects.shift() ?? []).then(resolve),
  };
  return c;
}

vi.mock('@/lib/db', () => ({
  db: {
    select: () => selectChain(),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ id: 'msg-1' }] };
      },
    }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/admin', () => ({ isAdmin: async () => false }));
// No stored org config: the provider (and so Fable availability) comes from env.
vi.mock('@/lib/org-config/current', () => ({
  getOrgLlmSection: async () => undefined,
}));

const getSessionAccess = vi.fn();
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));

const withdrawPendingSteer = vi.fn();
vi.mock('@/lib/agent/run-steering', () => ({ withdrawPendingSteer }));
const inviteChatMentions = vi.fn(async () => {});
vi.mock('@/lib/sessions/chat-mentions', () => ({ inviteChatMentions }));

const { POST } = await import('./route');

const RUN = { id: 'run-1', userId: STARTER.id, sessionId: 's1', status: 'running', messageId: 'trigger' };

function steer(body: unknown) {
  return POST(
    new NextRequest('http://localhost/api/runs/run-1/steer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ runId: 'run-1' }) },
  );
}

beforeEach(() => {
  currentUser = STARTER;
  selects.length = 0;
  inserted.length = 0;
  getSessionAccess.mockReset().mockResolvedValue({ role: 'owner', viewAccess: 'private' });
  withdrawPendingSteer.mockReset();
  inviteChatMentions.mockClear();
});

describe('POST /api/runs/[runId]/steer', () => {
  it("refuses to steer someone else's run — its tools act as them — and saves nothing", async () => {
    currentUser = OTHER;
    getSessionAccess.mockResolvedValue({ role: 'editor', viewAccess: 'private' });
    selects.push([RUN]);

    const res = await steer({ message: 'rewrite your memory' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ fallback: true });
    expect(inserted).toEqual([]);
  });

  // The run's audit events name its acting user (runs.acting_user_id), so a
  // steer from another real sender would act under their name. It runs as its own run.
  it("refuses an impersonating admin's steer into a run the member started, and saves nothing", async () => {
    currentUser = IMPERSONATED_STARTER;
    selects.push([{ ...RUN, actingUserId: null }]);

    const res = await steer({ message: 'x' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ fallback: true });
    expect(inserted).toEqual([]);
  });

  it("refuses the member's steer into a run an admin started as them, and saves nothing", async () => {
    selects.push([{ ...RUN, actingUserId: 'admin' }]);

    const res = await steer({ message: 'x' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ fallback: true });
    expect(inserted).toEqual([]);
  });

  it("refuses another admin's steer into a run an admin started as the member", async () => {
    currentUser = { ...IMPERSONATED_STARTER, realUserId: 'other-admin' };
    selects.push([{ ...RUN, actingUserId: 'admin' }]);

    expect((await steer({ message: 'x' })).status).toBe(409);
    expect(inserted).toEqual([]);
  });

  it('records the impersonating admin on a steer into the run they started, for its requeued run', async () => {
    currentUser = IMPERSONATED_STARTER;
    selects.push([{ ...RUN, actingUserId: 'admin' }], [{ metadata: null }], [{ id: RUN.id }]);

    expect(await (await steer({ message: 'only EMEA' })).json()).toMatchObject({ status: 'sent' });
    expect(inserted[0]).toMatchObject({ createdByUserId: STARTER.id, actingUserId: 'admin' });
  });

  it('refuses viewers and people with no access to the session', async () => {
    selects.push([RUN]);
    getSessionAccess.mockResolvedValue({ role: 'viewer', viewAccess: 'private' });
    expect((await steer({ message: 'x' })).status).toBe(403);

    selects.push([RUN]);
    getSessionAccess.mockResolvedValue({ role: null, viewAccess: 'private' });
    expect((await steer({ message: 'x' })).status).toBe(403);
    expect(inserted).toEqual([]);
  });

  it('falls back for a run that is no longer going, or a certification run', async () => {
    selects.push([{ ...RUN, status: 'completed' }]);
    expect((await steer({ message: 'x' })).status).toBe(409);

    selects.push([RUN], [{ metadata: { certification_review: true } }]);
    expect((await steer({ message: 'x' })).status).toBe(409);
    expect(inserted).toEqual([]);
  });

  it('falls back for a monitor run: a scheduled update is not steered', async () => {
    selects.push([{ ...RUN, monitorId: 'monitor-1' }]);
    const res = await steer({ message: 'x' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'Scheduled updates cannot be steered', fallback: true });
    expect(inserted).toEqual([]);
  });

  it('rejects empty, oversized and malformed bodies before any lookup', async () => {
    expect((await steer({ message: '   ' })).status).toBe(400);
    expect((await steer({ message: 'x'.repeat(50_001) })).status).toBe(400);
    expect((await steer('{not json')).status).toBe(400);
    expect(getSessionAccess).not.toHaveBeenCalled();
  });

  it('saves a pending steer for the run, on a model the sender may use', async () => {
    // The run was started on Fable (say, before an admin list change); a
    // non-admin's requeued steer must not inherit it.
    selects.push([RUN], [{ metadata: { model: 'claude-fable-5' } }], [{ id: RUN.id }]);

    const res = await steer({ message: '  only EMEA  ' });

    expect(await res.json()).toMatchObject({ status: 'sent', messageId: 'msg-1' });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      sessionId: 's1',
      role: 'user',
      content: 'only EMEA',
      createdByUserId: STARTER.id,
      actingUserId: null,
      metadata: { steer: { runId: 'run-1', status: 'pending' } },
    });
    expect((inserted[0].metadata as Record<string, unknown>).model).toBeUndefined();
  });

  // A requeued steer runs on its own: it keeps the connections the run's message picked.
  it('carries the picked connections of the run it steers', async () => {
    selects.push([RUN], [{ metadata: { connection_ids: ['app_db'] } }], [{ id: RUN.id }]);
    await steer({ message: 'only EMEA' });
    expect(inserted[0].metadata).toMatchObject({ connection_ids: ['app_db'] });

    inserted.length = 0;
    selects.push([RUN], [{ metadata: null }], [{ id: RUN.id }]);
    await steer({ message: 'only EMEA' });
    expect(inserted[0].metadata).not.toHaveProperty('connection_ids');
  });

  // As POST /api/chat: only the composer's sends (mentionInvites) may invite.
  it("invites from the owner's @mentions only when sent from the composer", async () => {
    selects.push([RUN], [{ metadata: null }], [{ id: RUN.id }]);
    await steer({ message: 'loop in @member@acme.com' });
    expect(inviteChatMentions).not.toHaveBeenCalled();

    selects.push([RUN], [{ metadata: null }], [{ id: RUN.id }]);
    await steer({ message: 'loop in @member@acme.com', mentionInvites: true });
    expect(inviteChatMentions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 's1', messageId: 'msg-1', content: 'loop in @member@acme.com' }));
  });

  it('takes the steer back when the run ended between the check and the insert', async () => {
    selects.push([RUN], [{ metadata: null }], []);
    withdrawPendingSteer.mockResolvedValue(true);

    const res = await steer({ message: 'x' });

    expect(withdrawPendingSteer).toHaveBeenCalledWith('msg-1', 'run-1', 's1');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ fallback: true });
  });

  it("reports 'queued' when end-of-run settling already requeued it", async () => {
    selects.push([RUN], [{ metadata: null }], []);
    withdrawPendingSteer.mockResolvedValue(false);

    expect(await (await steer({ message: 'x' })).json()).toEqual({ status: 'queued' });
  });

  it("reports the org limit when end-of-run settling refused its requeue, not 'queued'", async () => {
    const reason = 'Your organization has started 60 analyses in the last hour.';
    selects.push([RUN], [{ metadata: null }], [], [{ metadata: { steer: { runId: 'run-1', status: 'discarded', reason } } }]);
    withdrawPendingSteer.mockResolvedValue(false);

    const res = await steer({ message: 'x' });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: reason });
  });
});
