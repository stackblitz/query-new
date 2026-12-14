import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * A signed-in account in no org reads a paper as a signed-out
 * visitor does: resolveOrgId and loadPaperAccess run for real
 * against a migrated Postgres, multi-tenant, so the account's resolveOrgId
 * throws NoOrgError. Only the sign-in itself is mocked. The unit suite has no
 * database, so this runs only with PAPER_DB_TESTS=1 and a database configured.
 */

const h = vi.hoisted(() => ({ user: null as { id: string; email: string } | null }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => h.user }));
// The deployment's sign-in policy admits nobody, so the account can't fall back to the deployment's org.
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: [], allowedEmails: [] }) }));

describe.runIf(process.env.PAPER_DB_TESTS === '1')('a paper read by an account in no org, against Postgres', async () => {
  const { eq } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { organizations, orgMemberships, paperAssets, papers, profiles, sessions } = await import('@/lib/db/schema');
  const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');
  const { createPaper } = await import('@/lib/paper/service');
  const paperRoute = await import('./route');
  const commentsRoute = await import('./comments/route');
  const exportRoute = await import('./export/route');
  const assetRoute = await import('./assets/[assetId]/route');

  const run = crypto.randomUUID().slice(0, 8);
  let orgId = '';
  let ownerId = '';
  let noOrg = { id: '', email: `no-org-${run}@gmail.com` };
  let publicId = '';
  let privateId = '';
  let assetId = '';

  beforeAll(async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const [org] = await db.insert(organizations).values({ slug: `no-org-paper-${run}`, name: 'No-org paper reader' }).returning({ id: organizations.id });
    orgId = org.id;
    const [owner] = await db.insert(profiles).values({ email: `owner-${run}@acme.com` }).returning({ id: profiles.id });
    ownerId = owner.id;
    await db.insert(orgMemberships).values({ orgId, profileId: ownerId, role: 'owner' });
    const [reader] = await db.insert(profiles).values({ email: noOrg.email }).returning({ id: profiles.id });
    noOrg = { ...noOrg, id: reader.id };
    publicId = (await createPaper({ userId: ownerId, orgId, title: 'Public margins', markdown: 'Margins rose', viewAccess: 'public' })).id;
    privateId = (await createPaper({ userId: ownerId, orgId, title: 'Private margins', markdown: 'Margins fell' })).id;
    const [asset] = await db
      .insert(paperAssets)
      .values({ paperId: publicId, orgId, content: Buffer.from([1, 2, 3]), contentType: 'image/png', sha256: `sha-${run}`, bytes: 3, createdBy: ownerId })
      .returning({ id: paperAssets.id });
    assetId = asset.id;
  });

  beforeEach(() => {
    h.user = noOrg;
  });

  afterAll(async () => {
    if (orgId) {
      await db.delete(papers).where(eq(papers.orgId, orgId));
      await db.delete(sessions).where(eq(sessions.orgId, orgId));
      await db.delete(orgMemberships).where(eq(orgMemberships.orgId, orgId));
      await db.delete(organizations).where(eq(organizations.id, orgId));
    }
    for (const id of [ownerId, noOrg.id]) if (id) await db.delete(profiles).where(eq(profiles.id, id));
    vi.unstubAllEnvs();
  });

  const req = (path: string) => new NextRequest(`https://q.example/api/papers/${path}`);
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  it('is an account in no org', async () => {
    await expect(resolveOrgId(noOrg)).rejects.toBeInstanceOf(NoOrgError);
  });

  it("opens a public paper's public view, as signed out", async () => {
    const res = await paperRoute.GET(req(publicId), params(publicId));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: publicId, title: 'Public margins', can_edit: false, can_comment: false, can_run: false, session_id: '', owner: { id: '', email: null } });

    const comments = await commentsRoute.GET(req(`${publicId}/comments`), params(publicId));
    expect(comments.status).toBe(200);
    expect(await comments.json()).toEqual({ comments: [] });

    const md = await exportRoute.GET(req(`${publicId}/export?format=md`), params(publicId));
    expect(md.status).toBe(200);
    expect(await md.text()).toContain('Margins rose');

    const image = await assetRoute.GET(req(`${publicId}/assets/${assetId}`), { params: Promise.resolve({ id: publicId, assetId }) });
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
  });

  it('gets a 404 for a private paper, as signed out', async () => {
    expect((await paperRoute.GET(req(privateId), params(privateId))).status).toBe(404);
    expect((await commentsRoute.GET(req(`${privateId}/comments`), params(privateId))).status).toBe(404);
    expect((await exportRoute.GET(req(`${privateId}/export?format=md`), params(privateId))).status).toBe(404);
  });

  it('matches what a signed-out visitor gets', async () => {
    h.user = null;
    expect((await paperRoute.GET(req(publicId), params(publicId))).status).toBe(200);
    expect((await paperRoute.GET(req(privateId), params(privateId))).status).toBe(404);
  });
});
