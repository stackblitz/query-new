import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** POST /api/tokens and DELETE /api/tokens/[id]: what reaches the audit log (the id and name, never the token). */

const USER = { id: 'u-1', email: 'ann@acme.com' };

vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => USER) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-a') }));
vi.mock('@/lib/mcp-server/access', () => ({ canManageTokens: vi.fn(async () => true) }));
vi.mock('@/lib/mcp-server/tokens', () => ({
  createToken: vi.fn(async () => ({ id: 'tok-1', name: 'laptop', prefix: 'qn_abcd', createdAt: new Date(), token: 'qn_abcd_SECRET' })),
  listTokens: vi.fn(async () => []),
  revokeToken: vi.fn(async () => true),
  TokenLimitError: class extends Error {},
}));
const recordUserAuditEvent = vi.hoisted(() => vi.fn(async (_user: unknown, _event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent }));

const { POST } = await import('./route');
const { DELETE } = await import('./[id]/route');
const { createToken, revokeToken } = await import('@/lib/mcp-server/tokens');
const { getAuthenticatedUser } = await import('@/lib/db/helpers');

beforeEach(() => {
  recordUserAuditEvent.mockClear();
});

describe('token audit events', () => {
  it('records a created token by id and name, never the token itself', async () => {
    const res = await POST(new NextRequest('http://localhost/api/tokens', { method: 'POST', body: JSON.stringify({ name: 'laptop' }) }));
    expect(res.status).toBe(201);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(USER, { orgId: 'org-a', action: 'api_token.create', target: 'tok-1', metadata: { name: 'laptop' } });
    expect(JSON.stringify(recordUserAuditEvent.mock.calls)).not.toContain('SECRET');
  });

  it('records a revocation, and nothing for an unknown token', async () => {
    const params = { params: Promise.resolve({ id: 'tok-1' }) };
    expect((await DELETE(new Request('http://localhost/api/tokens/tok-1', { method: 'DELETE' }), params)).status).toBe(200);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(USER, { orgId: 'org-a', action: 'api_token.revoke', target: 'tok-1' });

    recordUserAuditEvent.mockClear();
    vi.mocked(revokeToken).mockResolvedValueOnce(false);
    expect((await DELETE(new Request('http://localhost/api/tokens/tok-2', { method: 'DELETE' }), params)).status).toBe(404);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });
});

describe('while acting as another user', () => {
  const IMPERSONATED = { ...USER, isImpersonating: true, realEmail: 'admin@acme.com', realUserId: 'admin-9' };
  const SUPPORT = { ...IMPERSONATED, realEmail: 'ops@example.com', supportSessionId: 'ss-1' };

  it.each([
    ['an org admin impersonating the user', IMPERSONATED],
    ['a platform support session', SUPPORT],
  ])('creates no token for %s: it would outlive the impersonation', async (_who, acting) => {
    vi.mocked(createToken).mockClear();
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce(acting as never);
    const res = await POST(new NextRequest('http://localhost/api/tokens', { method: 'POST', body: JSON.stringify({ name: 'laptop' }) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MCP tokens cannot be created while acting as another user' });
    expect(createToken).not.toHaveBeenCalled();
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it("still revokes the user's token: revoking ends access rather than extending it", async () => {
    vi.mocked(revokeToken).mockClear();
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce(IMPERSONATED as never);
    const res = await DELETE(new Request('http://localhost/api/tokens/tok-1', { method: 'DELETE' }), { params: Promise.resolve({ id: 'tok-1' }) });
    expect(res.status).toBe(200);
    expect(revokeToken).toHaveBeenCalledWith(USER.id, 'org-a', 'tok-1');
  });
});
