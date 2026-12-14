import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** GET an asset: never cacheable by a shared cache, so un-publishing a paper takes effect for its images too. */

const PAPER_ID = '11111111-1111-4111-8111-111111111111';
const ASSET_ID = '33333333-3333-4333-8333-333333333333';

vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => null) }));
vi.mock('@/lib/orgs/context', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/orgs/context')>()), resolveOrgId: vi.fn(async () => 'org1') }));
vi.mock('@/lib/db/org-context', () => ({ runWithOrg: (_org: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/paper/access', () => ({ loadPaperAccess: vi.fn(async () => ({ paper: { id: PAPER_ID, orgId: 'org1', viewAccess: 'public' }, access: {}, foreign: true })) }));
vi.mock('@/lib/paper/assets', () => ({ readPaperAsset: vi.fn(async () => ({ content: Buffer.from([1, 2, 3]), contentType: 'image/png', sha256: 'abc' })) }));

const { GET } = await import('./route');
const { getAuthenticatedUser } = await import('@/lib/db/helpers');
const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');
const { loadPaperAccess } = await import('@/lib/paper/access');

describe('GET /api/papers/[id]/assets/[assetId]', () => {
  it("is private on a public paper", async () => {
    const res = await GET(new NextRequest(`http://localhost/api/papers/${PAPER_ID}/assets/${ASSET_ID}`), { params: Promise.resolve({ id: PAPER_ID, assetId: ASSET_ID }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toMatch(/^private,/);
    expect(res.headers.get('etag')).toBe('"abc"');
  });

  it('serves an account in no org as signed out', async () => {
    const user = { id: 'u3', email: 'new@gmail.com' };
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce(user as never);
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    const res = await GET(new NextRequest(`http://localhost/api/papers/${PAPER_ID}/assets/${ASSET_ID}`), { params: Promise.resolve({ id: PAPER_ID, assetId: ASSET_ID }) });
    expect(res.status).toBe(200);
    expect(loadPaperAccess).toHaveBeenLastCalledWith(PAPER_ID, user, null);
  });
});
