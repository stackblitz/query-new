import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** GET /api/papers/[id]: what a public link's reader outside the org is told about the paper. DELETE: what goes first. */

const PAPER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({ user: null as { id: string } | null, foreign: true, calls: [] as string[] }));
vi.mock('@/lib/db', () => ({
  db: {
    delete: () => ({
      where: async () => {
        h.calls.push('delete session');
      },
    }),
  },
}));
vi.mock('@/lib/agent/run-cancel', () => ({
  cancelSessionRuns: vi.fn(async (sessionId: string, orgId: string) => {
    h.calls.push(`cancel ${sessionId} ${orgId}`);
    return [];
  }),
}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent: vi.fn() }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => h.user) }));
vi.mock('@/lib/orgs/context', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/orgs/context')>()), resolveOrgId: vi.fn(async () => 'org') }));
vi.mock('@/lib/paper/sharing', () => ({ updatePaperMeta: vi.fn() }));
vi.mock('@/lib/paper/sync', () => ({ notifyPaper: vi.fn() }));
const LABEL = { id: 'l1', name: 'Board', owner: { id: 'owner-1', email: 'owner@acme.com' } };
const getPaperLabels = vi.hoisted(() => vi.fn());
vi.mock('@/lib/labels/queries', () => ({ getPaperLabels }));
vi.mock('@/lib/paper/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/paper/service')>()),
  ownerOf: vi.fn(async (id: string) => ({ id, email: 'owner@acme.com' })),
}));
vi.mock('@/lib/paper/access', () => ({
  loadPaperAccess: vi.fn(async () => ({
    paper: {
      id: PAPER_ID,
      orgId: 'org',
      userId: 'owner-1',
      sessionId: SESSION_ID,
      title: 'Q3 margins',
      icon: null,
      viewAccess: 'public',
      editAccess: 'private',
      contentText: 'Margins rose',
      updatedAt: new Date(0),
      createdAt: new Date(0),
    },
    access: { role: h.foreign ? 'viewer' : 'editor', canEdit: !h.foreign, canComment: !h.foreign, canManage: !h.foreign },
    foreign: h.foreign,
  })),
}));

const { GET, DELETE } = await import('./route');
const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');
const { loadPaperAccess } = await import('@/lib/paper/access');

async function detail() {
  const res = await GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}`), { params: Promise.resolve({ id: PAPER_ID }) });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

beforeEach(() => {
  h.user = null;
  h.foreign = true;
  h.calls.length = 0;
  getPaperLabels.mockReset().mockResolvedValue([LABEL]);
});

describe('GET /api/papers/[id]', () => {
  it.each([
    ['signed out', null],
    ['signed in to another org', { id: 'u2' }],
  ])("tells a public link's reader %s neither the session, the owner, the excerpt nor the labels", async (_who, user) => {
    h.user = user;
    const body = await detail();
    expect(JSON.stringify(body)).not.toContain(SESSION_ID);
    expect(body).toMatchObject({ session_id: '', owner: { id: '', email: null }, excerpt: '', labels: [] });
    expect(getPaperLabels).not.toHaveBeenCalled();
  });

  it("keeps them for the paper's org", async () => {
    h.user = { id: 'u1' };
    h.foreign = false;
    expect(await detail()).toMatchObject({ session_id: SESSION_ID, owner: { id: 'owner-1', email: 'owner@acme.com' }, labels: [LABEL] });
  });

  // An account in no org was answered 403 (NoOrgError) here, so it
  // couldn't open a public paper a signed-out visitor can.
  describe('for an account in no org', () => {
    it("reads a public paper's public view, as signed out", async () => {
      h.user = { id: 'u3' };
      vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
      const body = await detail();
      expect(loadPaperAccess).toHaveBeenLastCalledWith(PAPER_ID, h.user, null);
      expect(body).toMatchObject({ title: 'Q3 margins', can_edit: false, can_comment: false, can_run: false, session_id: '', owner: { id: '', email: null } });
    });

    it('404s a paper that is not public', async () => {
      h.user = { id: 'u3' };
      vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
      vi.mocked(loadPaperAccess).mockResolvedValueOnce(null);
      const res = await GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}`), { params: Promise.resolve({ id: PAPER_ID }) });
      expect(res.status).toBe(404);
      expect(loadPaperAccess).toHaveBeenLastCalledWith(PAPER_ID, h.user, null);
    });

    it('still throws on any other error resolving the org', async () => {
      h.user = { id: 'u3' };
      vi.mocked(resolveOrgId).mockRejectedValueOnce(new Error('pool timeout'));
      await expect(GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}`), { params: Promise.resolve({ id: PAPER_ID }) })).rejects.toThrow('pool timeout');
    });
  });
});

describe('DELETE /api/papers/[id]', () => {
  it("stops the paper's runs before its session is deleted, as DELETE /api/sessions does", async () => {
    h.user = { id: 'owner-1' };
    h.foreign = false;
    const res = await DELETE(new NextRequest(`https://q.example/api/papers/${PAPER_ID}`, { method: 'DELETE' }), { params: Promise.resolve({ id: PAPER_ID }) });
    expect(res.status).toBe(200);
    expect(h.calls).toEqual([`cancel ${SESSION_ID} org`, 'delete session']);
  });
});
