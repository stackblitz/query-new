import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * A signed-in account in no org reads a dashboard as a signed-out
 * visitor does, and every dashboard as another org's: resolveOrgId
 * and the routes' queries run for real against a migrated Postgres,
 * multi-tenant, so the account's resolveOrgId throws NoOrgError. Only the
 * sign-in itself is mocked. The unit suite has no database, so this runs only
 * with DASHBOARD_DB_TESTS=1 and a database configured.
 */

const h = vi.hoisted(() => ({ user: null as { id: string; email: string } | null }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => h.user }));
// The deployment's sign-in policy admits nobody, so the account can't fall back to the deployment's org.
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: [], allowedEmails: [] }) }));

describe.runIf(process.env.DASHBOARD_DB_TESTS === '1')('a dashboard read by an account in no org, against Postgres', async () => {
  const { eq } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { dashboards, dashboardWidgets, organizations, orgMemberships, profiles, sessions } = await import('@/lib/db/schema');
  const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');
  const dashboardRoute = await import('./route');
  const widgetsRoute = await import('./widgets/route');

  const run = crypto.randomUUID().slice(0, 8);
  const SQL = `select secret_${run} from revenue`;
  let orgId = '';
  let ownerId = '';
  let noOrg = { id: '', email: `no-org-${run}@gmail.com` };
  let publicId = '';
  let privateId = '';
  // View and edit 'org': any member may open and edit it, so a user id alone must not.
  let orgWideId = '';

  beforeAll(async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const [org] = await db.insert(organizations).values({ slug: `no-org-dashboard-${run}`, name: 'No-org dashboard reader' }).returning({ id: organizations.id });
    orgId = org.id;
    const [owner] = await db.insert(profiles).values({ email: `owner-${run}@acme.com` }).returning({ id: profiles.id });
    ownerId = owner.id;
    await db.insert(orgMemberships).values({ orgId, profileId: ownerId, role: 'owner' });
    const [reader] = await db.insert(profiles).values({ email: noOrg.email }).returning({ id: profiles.id });
    noOrg = { ...noOrg, id: reader.id };
    type Row = typeof dashboards.$inferInsert;
    const dashboard = async (title: string, viewAccess: Row['viewAccess'], editAccess: Row['editAccess']) => {
      const [s] = await db.insert(sessions).values({ orgId, userId: ownerId }).returning({ id: sessions.id });
      const [d] = await db.insert(dashboards).values({ orgId, userId: ownerId, sessionId: s.id, title, viewAccess, editAccess }).returning({ id: dashboards.id });
      return d.id;
    };
    publicId = await dashboard('Public revenue', 'public', 'private');
    privateId = await dashboard('Private revenue', 'private', 'private');
    orgWideId = await dashboard('Org revenue', 'org', 'org');
    await db.insert(dashboardWidgets).values({
      dashboardId: publicId, type: 'kpi', title: 'Revenue', config: { label: 'Revenue', value: 1 }, position: { x: 0, y: 0, w: 3, h: 2 }, query: SQL, sortOrder: 0,
    });
  });

  beforeEach(() => {
    h.user = noOrg;
  });

  afterAll(async () => {
    if (orgId) {
      await db.delete(dashboards).where(eq(dashboards.orgId, orgId));
      await db.delete(sessions).where(eq(sessions.orgId, orgId));
      await db.delete(orgMemberships).where(eq(orgMemberships.orgId, orgId));
      await db.delete(organizations).where(eq(organizations.id, orgId));
    }
    for (const id of [ownerId, noOrg.id]) if (id) await db.delete(profiles).where(eq(profiles.id, id));
    vi.unstubAllEnvs();
  });

  const req = (path: string) => new NextRequest(`https://q.example/api/dashboards/${path}`);
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  it('is an account in no org', async () => {
    await expect(resolveOrgId(noOrg)).rejects.toBeInstanceOf(NoOrgError);
  });

  it("opens a public dashboard's public view, as signed out", async () => {
    const res = await dashboardRoute.GET(req(publicId), params(publicId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ id: publicId, title: 'Public revenue', is_owner: false, can_edit: false, can_refresh: false });
    expect(body).not.toHaveProperty('user_id');
    expect(body.widgets).toEqual([expect.objectContaining({ title: 'Revenue', has_query: true })]);
    expect(JSON.stringify(body)).not.toContain(`secret_${run}`);

    const widgets = await widgetsRoute.GET(req(`${publicId}/widgets`), params(publicId));
    expect(widgets.status).toBe(200);
    const list = await widgets.json();
    expect(list).toEqual([expect.objectContaining({ title: 'Revenue', has_query: true })]);
    expect(JSON.stringify(list)).not.toContain(`secret_${run}`);
  });

  it("gets a 404 for a private dashboard and for one its org may view and edit", async () => {
    for (const id of [privateId, orgWideId]) {
      expect((await dashboardRoute.GET(req(id), params(id))).status).toBe(404);
      expect((await widgetsRoute.GET(req(`${id}/widgets`), params(id))).status).toBe(404);
    }
  });

  it('opens what a signed-out visitor opens', async () => {
    h.user = null;
    expect((await dashboardRoute.GET(req(publicId), params(publicId))).status).toBe(200);
    expect((await widgetsRoute.GET(req(`${publicId}/widgets`), params(publicId))).status).toBe(200);
  });
});
