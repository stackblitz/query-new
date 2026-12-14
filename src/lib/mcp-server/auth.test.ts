import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The auth module reaches the database through resolveToken; stub it so these
// stay pure header-handling tests.
const resolveToken = vi.hoisted(() => vi.fn());
const identifyTokenForAudit = vi.hoisted(() => vi.fn());
const recordInvocation = vi.hoisted(() => vi.fn());
// The real predicate — the point of several tests below is which credentials
// pass it, so stubbing it would test nothing.
vi.mock('./tokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tokens')>();
  return { ...actual, resolveToken, identifyTokenForAudit };
});
vi.mock('./audit', () => ({ recordInvocation }));

import { authenticateMcpRequest } from './auth';

/** recordAuthFailure is fire-and-forget; let its promise chain settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// A credential shaped like ours: query_ plus 20+ base64url chars.
const WELL_FORMED = 'query_' + 'a'.repeat(43);

const AUTHED = { tokenId: 'tok-1', userId: 'user-1', email: 'a@example.com', orgId: 'org-1' };

function request(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { method: 'POST', headers });
}

describe('authenticateMcpRequest', () => {
  it('resolves a valid bearer token to the acting user', async () => {
    resolveToken.mockResolvedValue(AUTHED);

    const result = await authenticateMcpRequest(
      request('https://query.new/mcp', { authorization: 'Bearer query_abc' }),
    );

    expect(result).toEqual({ ok: true, auth: AUTHED });
  });

  it('accepts a lowercase scheme and trims surrounding whitespace', async () => {
    resolveToken.mockResolvedValue(AUTHED);

    await authenticateMcpRequest(
      request('https://query.new/mcp', { authorization: '  bearer   query_abc  ' }),
    );

    expect(resolveToken).toHaveBeenCalledWith('query_abc');
  });

  it.each(['token', 'access_token', 'api_key', 'apikey', 'auth', 'authorization'])(
    'rejects a credential passed as ?%s= without touching the database',
    async (param) => {
      resolveToken.mockClear();

      const result = await authenticateMcpRequest(
        request(`https://query.new/mcp?${param}=query_abc`, { authorization: 'Bearer query_abc' }),
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.response.status).toBe(400);
      await expect(result.response.json()).resolves.toMatchObject({
        error: { message: expect.stringContaining('must not be sent in the URL') },
      });
      expect(resolveToken).not.toHaveBeenCalled();
    },
  );

  it('401s with a WWW-Authenticate challenge when the header is missing', async () => {
    const result = await authenticateMcpRequest(request('https://query.new/mcp'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(401);
    expect(result.response.headers.get('WWW-Authenticate')).toContain('Bearer');
  });

  it("names the org's product as the challenge realm (query.new by default)", async () => {
    const challenge = async (realm?: string) => {
      const result = await authenticateMcpRequest(request('https://query.new/mcp'), realm);
      return result.ok ? null : result.response.headers.get('WWW-Authenticate');
    };
    expect(await challenge()).toBe('Bearer realm="query.new", error="invalid_token", resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');
    expect(await challenge('Acme "Insights"')).toBe('Bearer realm="Acme Insights", error="invalid_token", resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');
  });

  it.each([
    ['Acme’s Insights', 'Acmes Insights'],
    ['数据', 'mcp'],
    ['Données Acme', 'Donnes Acme'],
    ['Acme\r\nX-Injected: 1', 'AcmeX-Injected: 1'],
  ])('still 401s when the product name %j is no valid header value', async (realm, expected) => {
    const result = await authenticateMcpRequest(request('https://query.new/mcp'), realm);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(401);
    expect(result.response.headers.get('WWW-Authenticate')).toBe(`Bearer realm="${expected}", error="invalid_token", resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"`);
  });

  it('401s on a non-Bearer scheme', async () => {
    const result = await authenticateMcpRequest(
      request('https://query.new/mcp', { authorization: 'Basic dXNlcjpwYXNz' }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(401);
  });

  it('gives unknown and revoked tokens the same answer', async () => {
    resolveToken.mockResolvedValue(null);

    const result = await authenticateMcpRequest(
      request('https://query.new/mcp', { authorization: 'Bearer query_revoked' }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(401);
    const body = await result.response.json();
    expect(body.error.message).toBe(
      'Invalid, expired or revoked token. Sign in again, or generate a new one in Settings → Connect to query.new.',
    );
  });
});

describe('failed-auth auditing', () => {
  beforeEach(() => {
    recordInvocation.mockClear();
    identifyTokenForAudit.mockReset();
    resolveToken.mockResolvedValue(null);
    // As behind ingress-nginx, which overwrites X-Real-IP (client-info.ts).
    vi.stubEnv('TRUST_CLIENT_IP_HEADERS', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Without this row, a leaked or revoked token leaves no trace until it is
  // used successfully.
  it('records a rejected credential with the caller address', async () => {
    identifyTokenForAudit.mockResolvedValue(null);

    await authenticateMcpRequest(
      request('https://query.new/mcp', {
        authorization: `Bearer ${WELL_FORMED}`,
        'x-real-ip': '203.0.113.7',
        'user-agent': 'claude-code/2.1.241',
      }),
    );
    await flush();

    expect(recordInvocation).toHaveBeenCalledTimes(1);
    const entry = recordInvocation.mock.calls[0][0];
    expect(entry).toMatchObject({
      userId: null,
      tokenId: null,
      outcome: 'auth_failed',
      ip: '203.0.113.7',
      userAgent: 'claude-code/2.1.241',
    });
  });

  // /mcp bypasses any auth proxy and may lack an edge rate limit, so a row per
  // unauthenticated request would be an unauthenticated DB-write endpoint.
  it('ignores junk that never looked like one of our tokens', async () => {
    await authenticateMcpRequest(
      request('https://query.new/mcp', { authorization: 'Bearer not-our-format' }),
    );
    await flush();

    expect(recordInvocation).not.toHaveBeenCalled();
    expect(identifyTokenForAudit).not.toHaveBeenCalled();
  });

  // "The token I revoked on Tuesday is still being used, from this address."
  it('names the token when the credential matches a revoked row', async () => {
    identifyTokenForAudit.mockResolvedValue({ tokenId: 'tok-9', userId: 'user-9' });

    await authenticateMcpRequest(
      request('https://query.new/mcp', {
        authorization: `Bearer ${WELL_FORMED}`,
        'x-forwarded-for': '1.2.3.4, 203.0.113.9',
      }),
    );
    await flush();

    expect(recordInvocation.mock.calls[0][0]).toMatchObject({
      userId: 'user-9',
      tokenId: 'tok-9',
      outcome: 'auth_failed',
      // the entry nginx appended, not the one the caller prepended
      ip: '203.0.113.9',
    });
  });

  // An OAuth access token past its hour is refreshed on the 401: routine, not a failure.
  it("records nothing for a live OAuth grant's expired access token", async () => {
    identifyTokenForAudit.mockResolvedValue({ tokenId: 'tok-3', userId: 'user-3', orgId: 'org-1', expiredGrant: true });

    await authenticateMcpRequest(
      request('https://query.new/mcp', { authorization: `Bearer query_${'e'.repeat(43)}`, 'x-real-ip': '198.51.100.77' }),
    );
    await flush();

    expect(identifyTokenForAudit).toHaveBeenCalledTimes(1);
    expect(recordInvocation).not.toHaveBeenCalled();
  });

  it('never puts token material in the audit row', async () => {
    identifyTokenForAudit.mockResolvedValue(null);

    await authenticateMcpRequest(
      request('https://query.new/mcp', { authorization: `Bearer ${WELL_FORMED}` }),
    );
    await flush();

    expect(JSON.stringify(recordInvocation.mock.calls[0][0])).not.toContain(WELL_FORMED);
  });
});
