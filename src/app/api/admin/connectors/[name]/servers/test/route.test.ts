import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/secrets', () => {
  class OrgSecretError extends Error {}
  return {
    OrgSecretError,
    resolveSecretRef: vi.fn(async (ref: string) => {
      if (ref === 'secret:DOCS') return 'docs-token-value';
      throw new OrgSecretError(`Secret reference "${ref}": no org secret named "${ref.slice(7)}"`);
    }),
  };
});
const listServerTools = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/tools/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/tools/mcp')>()),
  listServerTools,
}));

/**
 * POST /api/admin/connectors/mcp/servers/test: one server, as submitted, is
 * validated and asked for its tools; the answer names the tools a run would
 * get and never the credential.
 */

const { auth } = await import('@/auth');
const { POST } = await import('./route');

let adminCounter = 0;
function freshAdmin(): void {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue({ user: { email: `admin@acme${++adminCounter}.com` }, authSessionId: 'sid-1' });
}

function post(body: unknown, name = 'mcp'): [Request, { params: Promise<{ name: string }> }] {
  return [
    new Request(`http://localhost/api/admin/connectors/${name}/servers/test`, { method: 'POST', body: JSON.stringify(body) }),
    { params: Promise.resolve({ name }) },
  ];
}

const SERVER = { name: 'Acme Docs', url: 'https://docs.acme.com/mcp', tokenRef: 'secret:DOCS' };
const object = { type: 'object', properties: {} };

beforeEach(() => {
  freshAdmin();
  listServerTools.mockReset().mockImplementation(async (conn: { secrets: (ref: string) => Promise<string>; server: { tokenRef?: string } }) => {
    if (conn.server.tokenRef) await conn.secrets(conn.server.tokenRef);
    return [
      { name: 'search', inputSchema: object, annotations: { readOnlyHint: true } },
      { name: 'delete', inputSchema: object },
    ];
  });
});

describe('POST /api/admin/connectors/mcp/servers/test', () => {
  it("lists the server's tools as a run would name them, without the credential", async () => {
    const res = await POST(...post({ server: SERVER }));
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      issues: [],
      error: null,
      listed: 2,
      tools: [
        { name: 'mcp_acmedocs_delete', readOnly: false },
        { name: 'mcp_acmedocs_search', readOnly: true },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('docs-token-value');
  });

  it('answers with the issues of invalid settings, by field, without connecting', async () => {
    const body = await (await POST(...post({ server: { ...SERVER, url: 'http://docs.acme.com', tokenRef: 'env:ANTHROPIC_API_KEY' } }))).json();
    expect(body.ok).toBe(false);
    expect(body.issues.map((i: { path: string }) => i.path).sort()).toEqual(['tokenRef', 'url']);
    expect(listServerTools).not.toHaveBeenCalled();
  });

  it("says why a server couldn't be reached: a missing secret, or the server's error cut short", async () => {
    const missing = await (await POST(...post({ server: { ...SERVER, tokenRef: 'secret:GONE' } }))).json();
    expect(missing).toMatchObject({ ok: false, error: 'Secret reference "secret:GONE": no org secret named "GONE"' });

    listServerTools.mockRejectedValueOnce(new Error(`HTTP 401: ${'x'.repeat(1000)}`));
    const refused = await (await POST(...post({ server: SERVER }))).json();
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/^Could not list the server's tools: HTTP 401: x+$/);
    expect(refused.error.length).toBe(300);
  });

  it('404s for a connector without servers, and refuses non-admins', async () => {
    expect((await POST(...post({ server: SERVER }, 'linear'))).status).toBe(404);
    vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue({ user: { email: 'someone@acme.com' }, authSessionId: 'sid-1' });
    expect((await POST(...post({ server: SERVER }))).status).toBe(403);
  });
});
