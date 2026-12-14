import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * GET /api/connections: the caller's org's enabled connections for the
 * connection badge, the SQL panels' formatting and the
 * composer's Sources picker: id, label, engine, default,
 * sql-formatter language and description only. The org's
 * connections are mocked.
 */

let currentUser: { id: string; email: string } | null = { id: 'u', email: 'u@example.com' };
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
const resolveOrgId = vi.hoisted(() => vi.fn(async () => 'org-1'));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId }));
const listPortableConnections = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connections')>()),
  listPortableConnections,
}));
const listRunConnections = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/run-connections', () => ({ listRunConnections }));

const { GET } = await import('./route');

beforeEach(() => {
  currentUser = { id: 'u', email: 'u@example.com' };
  resolveOrgId.mockClear();
  listPortableConnections.mockReset().mockResolvedValue([
    { id: 'finance', type: 'snowflake', label: 'Finance', default: true, enabled: true, description: 'Revenue and billing' },
    { id: 'old', type: 'mysql', label: 'Old', enabled: false },
    { id: 'app_db', type: 'postgres', label: 'App database', default: false, enabled: true },
  ]);
  // The enabled ones, with their dialect as their settings read it.
  listRunConnections.mockReset().mockResolvedValue([
    { id: 'finance', type: 'snowflake', label: 'Finance', dialect: 'snowflake', default: true, scope: [] },
    { id: 'app_db', type: 'postgres', label: 'App database', dialect: 'postgres', default: false, scope: [] },
  ]);
});

describe('GET /api/connections', () => {
  it("lists the caller's org's enabled connections: id, label, type, engine name, default, formatter language and description only", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      connections: [
        { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake', default: true, formatter: 'snowflake', description: 'Revenue and billing' },
        { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL', default: false, formatter: 'postgresql' },
      ],
    });
    expect(listPortableConnections).toHaveBeenCalledWith('org-1');
    expect(listRunConnections).toHaveBeenCalledWith('org-1');
  });

  it("gives a MySQL connection its settings' flavor's formatter (MariaDB)", async () => {
    listPortableConnections.mockResolvedValue([{ id: 'shop', type: 'mysql', label: 'Shop', default: true, enabled: true }]);
    listRunConnections.mockResolvedValue([{ id: 'shop', type: 'mysql', label: 'Shop', dialect: 'mariadb', default: true, scope: [] }]);
    expect((await (await GET()).json()).connections).toEqual([
      { id: 'shop', label: 'Shop', type: 'mysql', engine: 'MySQL / MariaDB', default: true, formatter: 'mariadb' },
    ]);
  });

  it("lists a connection of a type this build doesn't know without a formatter, rather than failing the list", async () => {
    listPortableConnections.mockResolvedValue([{ id: 'ora', type: 'oracle', label: 'Ora', default: true, enabled: true }]);
    listRunConnections.mockResolvedValue([{ id: 'ora', type: 'oracle', label: 'Ora', dialect: 'oracle', default: true, scope: [] }]);
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).connections).toEqual([{ id: 'ora', label: 'Ora', type: 'oracle', engine: 'oracle', default: true }]);
  });

  it("formats the deployment org's env fallback, which the run list doesn't have, as Snowflake", async () => {
    listPortableConnections.mockResolvedValue([{ id: 'warehouse', type: 'snowflake', label: 'Warehouse', default: true, enabled: true }]);
    listRunConnections.mockResolvedValue([]);
    expect((await (await GET()).json()).connections).toEqual([
      { id: 'warehouse', label: 'Warehouse', type: 'snowflake', engine: 'Snowflake', default: true, formatter: 'snowflake' },
    ]);
  });

  it('401s without a user, before reading any org', async () => {
    currentUser = null;
    expect((await GET()).status).toBe(401);
    expect(resolveOrgId).not.toHaveBeenCalled();
    expect(listPortableConnections).not.toHaveBeenCalled();
    expect(listRunConnections).not.toHaveBeenCalled();
  });

  it("503s when the org's connections can't be read, without the reason", async () => {
    listPortableConnections.mockRejectedValue(new Error('connections.finance.settings.host: Required'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await GET();
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('host');
    warn.mockRestore();
  });

  it("503s when the connections' dialects can't be read", async () => {
    listRunConnections.mockRejectedValue(new Error('connections.app_db.settings.flavor: Invalid'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await GET();
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('flavor');
    warn.mockRestore();
  });
});
