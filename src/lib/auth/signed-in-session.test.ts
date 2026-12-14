import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.fn();
vi.mock('@/auth', () => ({ auth: () => auth() }));

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));

const { signedInSession, signedInSessionOrUnavailable } = await import('./signed-in-session');
const { sessionSignedOut } = await import('@/lib/auth/revoked-tokens');

const SESSION = { user: { email: 'admin@example.com' }, authSessionId: 'sid-1' };

beforeEach(() => {
  auth.mockReset().mockResolvedValue(SESSION);
  vi.mocked(sessionSignedOut).mockReset().mockResolvedValue(false);
});

describe.each([
  ['signedInSession', signedInSession],
  ['signedInSessionOrUnavailable', signedInSessionOrUnavailable],
] as const)('%s', (_name, check) => {
  it('returns a session that has not signed out', async () => {
    expect(await check()).toBe(SESSION);
    expect(sessionSignedOut).toHaveBeenCalledExactlyOnceWith('sid-1');
  });

  it("is null for a copy of a signed-out session's cookie", async () => {
    vi.mocked(sessionSignedOut).mockResolvedValueOnce(true);
    expect(await check()).toBeNull();
  });

  it.each([
    ['no session', null],
    ['no user', { authSessionId: 'sid-1' }],
    ['no email', { user: { email: null }, authSessionId: 'sid-1' }],
  ])('is null, without asking the DB, for %s', async (_why, session) => {
    auth.mockResolvedValueOnce(session);
    expect(await check()).toBeNull();
    expect(sessionSignedOut).not.toHaveBeenCalled();
  });

  // The jwt callback ends a token without one, so this is a session
  // built some other way, whose sign-out nothing would record.
  it.each([
    ['no sid', { user: { email: 'admin@example.com' } }],
    ['an empty sid', { user: { email: 'admin@example.com' }, authSessionId: '' }],
    ['a sid that is not a string', { user: { email: 'admin@example.com' }, authSessionId: 42 }],
  ])('is null, without asking the DB, for a session with %s', async (_why, session) => {
    auth.mockResolvedValueOnce(session);
    expect(await check()).toBeNull();
    expect(sessionSignedOut).not.toHaveBeenCalled();
  });
});

describe("when the sign-out can't be checked", () => {
  it.each([
    [new Error('connect ECONNREFUSED secret-host'), 'Error'],
    ['secret-host down', 'unknown'],
  ])('logs only the error class (%s)', async (thrown, logged) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(thrown);
    await signedInSession();
    expect(log).toHaveBeenCalledExactlyOnceWith('[auth] sign-out check failed, refusing the request:', logged);
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-host');
    log.mockRestore();
  });

  it('signedInSession refuses it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await signedInSession()).toBeNull();
    log.mockRestore();
  });

  it('signedInSessionOrUnavailable says so, rather than signed out', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await signedInSessionOrUnavailable()).toBe('unavailable');
    expect(log).toHaveBeenCalledExactlyOnceWith('[auth] sign-out check failed, answering unavailable:', 'Error');
    log.mockRestore();
  });
});
