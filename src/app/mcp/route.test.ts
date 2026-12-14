import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * /mcp's branding: the 401 challenge, sent before any org is known,
 * names the product generically; once the token resolves, the server and its
 * results carry the token's org's branding, never the deployment org's. The
 * token store, branding and the MCP server are stubbed; the auth check is real.
 */

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

const resolveToken = vi.hoisted(() => vi.fn());
vi.mock('@/lib/mcp-server/tokens', () => ({ resolveToken, looksLikeApiToken: () => false, hashToken: () => 'h', identifyTokenForAudit: () => null }));
vi.mock('@/lib/mcp-server/auth-failure-throttle', () => ({ shouldRecordAuthFailure: () => false }));
vi.mock('@/lib/db', () => ({ db: {} }));
const getBranding = vi.hoisted(() =>
  vi.fn(async (orgId: string) => ({ productName: orgId === SINGLE_ORG_ID ? 'Example Insights' : 'Acme Analytics' })),
);
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding }));
const orgsRun = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/db/org-context', () => ({
  runWithOrg: (orgId: string, fn: () => unknown) => {
    orgsRun.push(orgId);
    return fn();
  },
}));
const built = vi.hoisted(() => [] as { orgId: string; serverName: string }[]);
vi.mock('@/lib/mcp-server/server', () => ({
  buildMcpServer: (auth: { orgId: string }, _url: string, _client: unknown, serverName: string) => {
    built.push({ orgId: auth.orgId, serverName });
    return { connect: async () => {}, close: async () => {} };
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js', () => ({
  WebStandardStreamableHTTPServerTransport: class {
    handleRequest = async () => new Response('{}', { status: 200 });
    close = async () => {};
  },
}));

const { POST } = await import('./route');

const request = (headers: Record<string, string> = {}) =>
  new Request('https://insights.acme.com/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

beforeEach(() => {
  resolveToken.mockReset();
  getBranding.mockClear();
  orgsRun.length = 0;
  built.length = 0;
});

describe('/mcp branding', () => {
  it("challenges an unauthenticated call with the generic product name, reading no org's branding", async () => {
    const res = await POST(request());
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="query.new", error="invalid_token", resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');
    expect(getBranding).not.toHaveBeenCalled();

    resolveToken.mockResolvedValue(null);
    const bad = await POST(request({ authorization: 'Bearer qn_unknown' }));
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).not.toContain('Example Insights');
    expect(getBranding).not.toHaveBeenCalled();
  });

  it("names the server after the token's org, inside that org", async () => {
    resolveToken.mockResolvedValue({ orgId: OTHER_ORG, userId: 'u-1', email: 'a@acme.com' });
    expect((await POST(request({ authorization: 'Bearer qn_acme' }))).status).toBe(200);
    expect(getBranding).toHaveBeenCalledWith(OTHER_ORG);
    expect(getBranding).not.toHaveBeenCalledWith(SINGLE_ORG_ID);
    expect(built).toEqual([{ orgId: OTHER_ORG, serverName: 'Acme Analytics' }]);
    expect(orgsRun).toEqual([OTHER_ORG]);
  });

  it("keeps the deployment org's own branding for its tokens", async () => {
    resolveToken.mockResolvedValue({ orgId: SINGLE_ORG_ID, userId: 'u-1', email: 'a@example.com' });
    await POST(request({ authorization: 'Bearer qn_sb' }));
    expect(built).toEqual([{ orgId: SINGLE_ORG_ID, serverName: 'Example Insights' }]);
  });
});
