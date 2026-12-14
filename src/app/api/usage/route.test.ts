import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/usage exposes per-user emails and spend, so it is admin-only. The
 * check uses the real session email from auth(), never the impersonated user.
 */

let sessionEmail: string | null = null;

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({
  auth: vi.fn(async () => (sessionEmail ? { user: { email: sessionEmail }, authSessionId: 'sid-1' } : null)),
}));

vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email === 'admin@example.com',
}));

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));

vi.mock('@/lib/db/usage-queries', () => ({
  getUsageSummary: vi.fn(async () => []),
  getUserTrend: vi.fn(async () => []),
  getConversationTrend: vi.fn(async () => []),
  getTokenTrend: vi.fn(async () => []),
  getTokenSurfaceTrend: vi.fn(async () => []),
  getTopUsers: vi.fn(async () => []),
  getViewerSummary: vi.fn(async () => []),
  getViewerTrend: vi.fn(async () => []),
  getTimeSavedSummary: vi.fn(async () => []),
  getTimeSavedTrend: vi.fn(async () => []),
  getMcpUserTrend: vi.fn(async () => []),
  getMcpCallTrend: vi.fn(async () => []),
  getCsatSummary: vi.fn(async () => []),
  getSpendSummary: vi.fn(async () => []),
  getSpendTrend: vi.fn(async () => []),
  getUserSpend: vi.fn(async () => []),
  withUserSpend: vi.fn(() => []),
}));

const { GET } = await import('./route');

function get() {
  return new NextRequest('http://localhost/api/usage?period=day&range=30');
}

beforeEach(() => {
  sessionEmail = null;
});

describe('GET /api/usage', () => {
  it('returns 401 when unauthenticated', async () => {
    const res = await GET(get());
    expect(res.status).toBe(401);
  });

  it('returns 403 for a non-admin', async () => {
    sessionEmail = 'test@example.com';
    const res = await GET(get());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it.each([['999999', 365], ['Infinity', 30], ['NaN', 30], ['-1', 1], ['0', 1], ['2.9', 2], ['84', 84]])('bounds range=%s before querying', async (value, expected) => {
    sessionEmail = 'admin@example.com';
    const { getUserTrend, getTopUsers } = await import('@/lib/db/usage-queries');
    const res = await GET(new NextRequest(`http://localhost/api/usage?period=invalid&range=${value}`));
    expect(res.status).toBe(200);
    expect(getUserTrend).toHaveBeenLastCalledWith(expect.any(String), 'day', expected);
    expect(getTopUsers).toHaveBeenLastCalledWith(expect.any(String), expected);
  });

  it('returns 200 for an admin', async () => {
    sessionEmail = 'admin@example.com';
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('summary');
  });
});
