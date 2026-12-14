import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SessionAccess } from '@/lib/sessions/access';

/**
 * GET /api/download/query: the connections the session's SQL editor offers,
 * for whoever may download on the session. Session access and the
 * org's connections are mocked.
 */

let currentUser: { id: string; email: string } | null = { id: 'u', email: 'u@example.com' };
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
const getSessionAccess = vi.hoisted(() => vi.fn<(sessionId: string, userId: string, orgId: string) => Promise<SessionAccess | null>>());
vi.mock('@/lib/sessions/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessions/access')>()),
  getSessionAccess,
}));
const listPortableConnections = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connections')>()),
  listPortableConnections,
}));

const { GET } = await import('./route');

const access = (over: Partial<SessionAccess> = {}): SessionAccess => ({
  ownerId: 'owner',
  viewAccess: 'private',
  editAccess: 'private',
  title: 'T',
  role: 'owner',
  canView: true,
  ...over,
});

const list = (query = '?sessionId=s1') => GET(new NextRequest(`http://localhost/api/download/query${query}`));

beforeEach(() => {
  currentUser = { id: 'u', email: 'u@example.com' };
  getSessionAccess.mockReset().mockResolvedValue(access());
  listPortableConnections.mockReset().mockResolvedValue([
    { id: 'sales', type: 'postgres', label: 'Sales', enabled: true },
    { id: 'old', type: 'mysql', label: 'Old', enabled: false },
    { id: 'finance', type: 'snowflake', label: 'Finance', default: true, enabled: true },
  ]);
});

describe('GET /api/download/query', () => {
  it("lists the org's enabled connections, the default first", async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      connections: [
        { id: 'finance', label: 'Finance', type: 'snowflake', default: true },
        { id: 'sales', label: 'Sales', type: 'postgres', default: false },
      ],
    });
    expect(getSessionAccess).toHaveBeenCalledWith('s1', 'u', 'org-1');
    expect(listPortableConnections).toHaveBeenCalledWith('org-1');
  });

  it('401s without a user', async () => {
    currentUser = null;
    expect((await list()).status).toBe(401);
    expect(listPortableConnections).not.toHaveBeenCalled();
  });

  it('400s without a session', async () => {
    expect((await list('')).status).toBe(400);
  });

  it('404s a session that does not exist', async () => {
    getSessionAccess.mockResolvedValue(null);
    expect((await list()).status).toBe(404);
    expect(listPortableConnections).not.toHaveBeenCalled();
  });

  it('403s a non-member who may only view the session (sessionsDefaultVisibility org), as POST does', async () => {
    getSessionAccess.mockResolvedValue(access({ role: null, canView: true }));
    expect((await list()).status).toBe(403);
    expect(listPortableConnections).not.toHaveBeenCalled();
  });

  it("503s when the org's connections can't be read", async () => {
    listPortableConnections.mockRejectedValue(new Error('connections.finance: Required'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await list();
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('Required');
    warn.mockRestore();
  });
});
