import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** GET /api/papers/[id]/export: what each reader's Markdown holds. */

const PAPER_ID = '11111111-1111-4111-8111-111111111111';

const h = vi.hoisted(() => ({ user: null as { id: string } | null, foreign: true }));
const { resetLimits } = vi.hoisted(() => ({ resetLimits: [] as Array<() => void> }));
vi.mock('@/lib/auth/rate-window', async (importOriginal) => {
  const { windowLimiter } = await importOriginal<typeof import('@/lib/auth/rate-window')>();
  return { windowLimiter: (...args: Parameters<typeof windowLimiter>) => {
    const limiter = windowLimiter(...args);
    resetLimits.push(() => limiter.reset());
    return limiter;
  } };
});
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => h.user) }));
vi.mock('@/lib/orgs/context', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/orgs/context')>()), resolveOrgId: vi.fn(async () => 'org') }));
vi.mock('@/lib/db/org-context', () => ({ runWithOrg: (_orgId: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/paper/access', () => ({
  // Postgres matches a uuid in any casing and returns it lowercased.
  loadPaperAccess: vi.fn(async (id: string) => ({ paper: { id: id.toLowerCase(), orgId: 'org', title: 'Q3 margins' }, access: { canEdit: !h.foreign }, foreign: h.foreign })),
}));
vi.mock('@/lib/paper/sync', () => ({
  readPaperJSON: vi.fn(async () => ({
    type: 'doc',
    content: [
      {
        type: 'dataBlock',
        attrs: { id: 'b1', kind: 'table', title: 'Deals', payload: { columns: ['n'], rows: [{ n: 1 }], rowCount: 1 }, sql: 'select secret_margin from deals', connectionId: 'conn-finance', artifactId: null, sessionId: null },
      },
    ],
  })),
}));

const { GET } = await import('./route');
const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');
const { loadPaperAccess } = await import('@/lib/paper/access');

async function exported() {
  const res = await GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}/export?format=md`), { params: Promise.resolve({ id: PAPER_ID }) });
  expect(res.status).toBe(200);
  return res.text();
}

beforeEach(() => {
  resetLimits.forEach((reset) => reset());
  h.user = null;
  h.foreign = true;
});

describe('GET /api/papers/[id]/export', () => {
  it('limits public exports before materialising the paper, with Retry-After', async () => {
    const { readPaperJSON } = await import('@/lib/paper/sync');
    vi.mocked(readPaperJSON).mockClear();
    for (let i = 0; i < 30; i++) await exported();
    vi.mocked(readPaperJSON).mockClear();
    const res = await GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}/export`), { params: Promise.resolve({ id: PAPER_ID }) });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(readPaperJSON).not.toHaveBeenCalled();
    h.foreign = false;
    h.user = { id: 'u1' };
    await exported();
  });

  it("doesn't spend the process budget on exports one paper's limit refuses", async () => {
    for (let i = 0; i < 330; i++) await GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}/export`), { params: Promise.resolve({ id: PAPER_ID }) });
    const res = await GET(new NextRequest('https://q.example/api/papers/other/export'), { params: Promise.resolve({ id: 'other' }) });
    expect(res.status).toBe(200);
  });

  it('counts and reads every casing of the id as the stored paper', async () => {
    const { readPaperJSON } = await import('@/lib/paper/sync');
    const upper = PAPER_ID.toUpperCase();
    for (let i = 0; i < 30; i++) {
      const res = await GET(new NextRequest(`https://q.example/api/papers/${upper}/export`), { params: Promise.resolve({ id: upper }) });
      expect(res.status).toBe(200);
    }
    expect(readPaperJSON).toHaveBeenLastCalledWith(PAPER_ID, 'org');
    const res = await GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}/export`), { params: Promise.resolve({ id: PAPER_ID }) });
    expect(res.status).toBe(429);
  });

  it('allows more than 30 exports across different papers before the process cap', async () => {
    for (let i = 0; i < 31; i++) {
      const id = `paper-${i}`;
      const res = await GET(new NextRequest(`https://q.example/api/papers/${id}/export`), { params: Promise.resolve({ id }) });
      expect(res.status).toBe(200);
    }
  });

  it('leaves the SQL out for a signed-out or other-org reader of a public paper', async () => {
    const md = await exported();
    expect(md).toContain('Deals');
    expect(md).not.toContain('secret_margin');
  });

  it('gives an account in no org the public view, as signed out', async () => {
    h.user = { id: 'u3' };
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    const md = await exported();
    expect(loadPaperAccess).toHaveBeenLastCalledWith(PAPER_ID, h.user, null);
    expect(md).toContain('Deals');
    expect(md).not.toContain('secret_margin');
  });

  it("keeps it for the paper's org", async () => {
    h.user = { id: 'u1' };
    h.foreign = false;
    expect(await exported()).toContain('select secret_margin from deals');
  });
});
