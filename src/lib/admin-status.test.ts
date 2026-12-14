import { describe, expect, it, vi } from 'vitest';
import { exitImpersonation, fetchImpersonation } from './admin-status';

function respond(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe('fetchImpersonation', () => {
  it('returns the verified target from /api/admin/status', async () => {
    const fetchImpl = respond({ isAdmin: true, impersonating: 'test@example.com' });
    expect(await fetchImpersonation(fetchImpl)).toEqual({ email: 'test@example.com', support: null });
    expect(fetchImpl).toHaveBeenCalledWith('/api/admin/status', { cache: 'no-store' });
  });

  it("returns a platform admin's support session with its target", async () => {
    const support = { orgId: 'org-1', orgName: 'Acme', expiresAt: '2026-11-17T13:00:00.000Z' };
    expect(await fetchImpersonation(respond({ isAdmin: false, impersonating: 'm@acme.com', support }))).toEqual({ email: 'm@acme.com', support });
    // A malformed support object is no support session; the target still shows.
    expect(await fetchImpersonation(respond({ impersonating: 'm@acme.com', support: { orgId: 1 } }))).toEqual({ email: 'm@acme.com', support: null });
  });

  it('returns why a support session stopped server-side, dropping a malformed one', async () => {
    const support = { orgId: 'org-1', orgName: 'Acme', expiresAt: '2026-11-17T13:00:00.000Z' };
    for (const stopped of [{ why: 'ended-by-org', by: 'owner@acme.com', reason: null }, { why: 'org-suspended' }, { why: 'org-deleted' }, { why: 'member-removed' }, { why: 'account-deleted' }, { why: 'account-disabled' }]) {
      expect(await fetchImpersonation(respond({ impersonating: 'm@acme.com', support: { ...support, stopped } }))).toEqual({
        email: 'm@acme.com',
        support: { ...support, stopped },
      });
    }
    for (const stopped of [{ why: 'ended-by-org', by: 1 }, { why: 'expired' }, 'org-suspended']) {
      expect(await fetchImpersonation(respond({ impersonating: 'm@acme.com', support: { ...support, stopped } }))).toEqual({ email: 'm@acme.com', support });
    }
  });

  it('returns null when the server is not impersonating', async () => {
    expect(await fetchImpersonation(respond({ isAdmin: true, impersonating: null }))).toBeNull();
    expect(await fetchImpersonation(respond({ isAdmin: false, impersonating: null }))).toBeNull();
  });

  it('returns null on a non-ok response', async () => {
    expect(await fetchImpersonation(respond({ error: 'Unauthorized' }, 401))).toBeNull();
    expect(await fetchImpersonation(respond({ impersonating: 'x@example.com' }, 403))).toBeNull();
  });

  it('returns undefined when the server could not tell', async () => {
    expect(await fetchImpersonation(respond({ error: 'Impersonation status unavailable' }, 503))).toBeUndefined();
    expect(await fetchImpersonation(respond({ impersonating: 'x@example.com' }, 500))).toBeUndefined();
  });

  it('returns null on malformed bodies', async () => {
    for (const body of [null, 'x', {}, { impersonating: 42 }, { impersonating: '' }]) {
      expect(await fetchImpersonation(respond(body))).toBeNull();
    }
    const notJson = vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    expect(await fetchImpersonation(notJson)).toBeNull();
  });

  it('returns undefined when the request fails', async () => {
    const failing = vi.fn(async () => {
      throw new TypeError('network');
    }) as unknown as typeof fetch;
    expect(await fetchImpersonation(failing)).toBeUndefined();
  });
});

describe('exitImpersonation', () => {
  it('returns when the server says the stop was not recorded', async () => {
    const until = '2026-11-30T13:00:00.000Z';
    const fetchImpl = respond({ success: true, stopUnrecordedUntil: until });
    expect(await exitImpersonation(fetchImpl)).toEqual({ ok: true, unrecordedUntil: new Date(until) });
    expect(fetchImpl).toHaveBeenCalledWith('/api/admin/impersonate', { method: 'DELETE' });
  });

  it('returns no unrecorded stop when the stop was recorded', async () => {
    expect(await exitImpersonation(respond({ success: true }))).toEqual({ ok: true, unrecordedUntil: null });
  });

  // Exit reloads either way: an answer it can't read must never be taken for a warning.
  it('returns no unrecorded stop on an invalid date string, a non-string value or a missing field', async () => {
    for (const body of [{ stopUnrecordedUntil: 'not a date' }, { stopUnrecordedUntil: '' }, { stopUnrecordedUntil: 1_700_000_000_000 }, { stopUnrecordedUntil: true }, { stopUnrecordedUntil: null }, { stopUnrecordedUntil: {} }, { success: true }, {}, null, 'x']) {
      expect(await exitImpersonation(respond(body))).toEqual({ ok: true, unrecordedUntil: null });
    }
  });

  it('returns no unrecorded stop on a 2xx body that is not JSON', async () => {
    const notJson = vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    expect(await exitImpersonation(notJson)).toEqual({ ok: true, unrecordedUntil: null });
    const empty = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    expect(await exitImpersonation(empty)).toEqual({ ok: true, unrecordedUntil: null });
  });

  // The route clears the cookie only once requireAdmin passes: any other answer may leave it set.
  it('fails on a 4xx or 5xx response, whatever its body says', async () => {
    for (const status of [401, 403, 500, 503]) {
      expect(await exitImpersonation(respond({ error: 'nope' }, status))).toEqual({ ok: false });
    }
    expect(await exitImpersonation(respond({ success: true, stopUnrecordedUntil: '2026-11-30T13:00:00.000Z' }, 500))).toEqual({ ok: false });
    const html = vi.fn(async () => new Response('<html>Bad Gateway</html>', { status: 502 })) as unknown as typeof fetch;
    expect(await exitImpersonation(html)).toEqual({ ok: false });
  });

  // src/proxy.ts redirects a request with no session to /login, and fetch follows it.
  it('fails when the request was redirected, even to a 2xx page', async () => {
    const redirected = vi.fn(async () => {
      const res = new Response('<html>Sign in</html>', { status: 200 });
      Object.defineProperty(res, 'redirected', { value: true });
      return res;
    }) as unknown as typeof fetch;
    expect(await exitImpersonation(redirected)).toEqual({ ok: false });
  });

  it('fails, without throwing, when the request fails', async () => {
    const failing = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(await exitImpersonation(failing)).toEqual({ ok: false });
  });
});
