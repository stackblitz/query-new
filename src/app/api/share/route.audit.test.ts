import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** POST and DELETE /api/share (a session's public link) over a mocked DB: the audit events they record. */

const USER = { id: 'u-1', email: 'ann@acme.com' };
const db = vi.hoisted(() => ({ selectRows: [] as unknown[], linkRows: [] as unknown[], updateRows: [] as unknown[], updates: 0, inserts: 0, linkWhere: null as unknown }));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => db.selectRows,
        // DELETE's lookup of the link joined to its session.
        innerJoin: () => ({ where: async (cond: unknown) => ((db.linkWhere = cond), db.linkRows) }),
      }),
    }),
    insert: () => ({ values: () => ({ returning: async () => (db.inserts++, [{ id: 'link-1', sessionId: 's-1', createdBy: USER.id, expiresAt: null, isActive: true, createdAt: new Date() }]) }) }),
    update: () => ({ set: () => ({ where: () => ({ returning: async () => (db.updates++, db.updateRows) }) }) }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => USER) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-a') }));
const recordUserAuditEvent = vi.hoisted(() => vi.fn(async (_user: unknown, _event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent }));

const { POST, DELETE } = await import('./route');
const { getAuthenticatedUser } = await import('@/lib/db/helpers');
const { resolveOrgId } = await import('@/lib/orgs/context');

beforeEach(() => {
  recordUserAuditEvent.mockClear();
  vi.mocked(resolveOrgId).mockResolvedValue('org-a');
  db.selectRows = [{ id: 's-1' }];
  db.linkRows = [];
  db.updateRows = [];
  db.updates = 0;
  db.inserts = 0;
});

describe('share link audit events', () => {
  it('records turning a public link on', async () => {
    const res = await POST(new NextRequest('http://localhost/api/share', { method: 'POST', body: JSON.stringify({ sessionId: 's-1' }) }));
    expect(res.status).toBe(201);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(USER, {
      orgId: 'org-a',
      action: 'share_link.create',
      target: 's-1',
      // A digest, never the link id: the id is the credential for /share/<id>.
      metadata: { linkDigest: createHash('sha256').update('link-1').digest('hex').slice(0, 12), expiresAt: null },
    });
  });

  it("records nothing for someone else's session", async () => {
    db.selectRows = [];
    expect((await POST(new NextRequest('http://localhost/api/share', { method: 'POST', body: JSON.stringify({ sessionId: 's-1' }) }))).status).toBe(404);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  const revoke = (id: string) => DELETE(new NextRequest(`http://localhost/api/share?id=${id}`, { method: 'DELETE' }));
  const digest = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 12);

  it("revokes nothing of another user's, answers 404, and gates only on the creator", async () => {
    const res = await revoke('link-9');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Share link not found' });
    expect(db.updates).toBe(0);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const query = new PgDialect().sqlToQuery(db.linkWhere as never);
    expect(query.sql).toBe('("app"."share_links"."id" = $1 and "app"."share_links"."created_by" = $2)');
    expect(query.params).toEqual(['link-9', USER.id]);
  });

  it("revokes the user's link after they switched org, recording it in the shared session's org", async () => {
    vi.mocked(resolveOrgId).mockResolvedValue('org-b');
    db.linkRows = [{ sessionId: 's-1', orgId: 'org-a' }];
    db.updateRows = [{ sessionId: 's-1' }];
    const res = await revoke('link-1');
    expect(await res.json()).toEqual({ success: true });
    expect(db.updates).toBe(1);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(USER, { orgId: 'org-a', action: 'share_link.revoke', target: 's-1', metadata: { linkDigest: digest('link-1') } });
  });

  it("revokes the impersonated user's link from the admin's acting org", async () => {
    const impersonated = { ...USER, realUserId: 'admin-9', realEmail: 'admin@acme.com', isImpersonating: true };
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce(impersonated as never);
    vi.mocked(resolveOrgId).mockResolvedValue('org-of-admin');
    db.linkRows = [{ sessionId: 's-1', orgId: 'org-a' }];
    db.updateRows = [{ sessionId: 's-1' }];
    const res = await revoke('link-1');
    expect(await res.json()).toEqual({ success: true });
    expect(db.updates).toBe(1);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(impersonated, expect.objectContaining({ orgId: 'org-a', action: 'share_link.revoke' }));
  });

  it("still revokes the member's link under a platform support session", async () => {
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({ ...USER, isImpersonating: true, realEmail: 'ops@example.com', supportSessionId: 'ss-1' } as never);
    db.linkRows = [{ sessionId: 's-1', orgId: 'org-a' }];
    db.updateRows = [{ sessionId: 's-1' }];
    expect(await (await revoke('link-1')).json()).toEqual({ success: true });
    expect(db.updates).toBe(1);
  });

  it.each([
    ['an org admin impersonating the user', { realEmail: 'admin@acme.com', isImpersonating: true }],
    ['a platform support session', { realEmail: 'ops@example.com', isImpersonating: true, supportSessionId: 'ss-1' }],
  ])('creates no link for %s: it would outlive the impersonation', async (_who, acting) => {
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({ ...USER, realUserId: 'admin-9', ...acting } as never);
    const res = await POST(new NextRequest('http://localhost/api/share', { method: 'POST', body: JSON.stringify({ sessionId: 's-1' }) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Share links cannot be created while acting as another user' });
    expect(db.inserts).toBe(0);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it('never claims success when the update revoked nothing', async () => {
    db.linkRows = [{ sessionId: 's-1', orgId: 'org-a' }];
    expect((await revoke('link-1')).status).toBe(404);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });
});
