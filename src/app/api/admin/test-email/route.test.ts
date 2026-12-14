import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/** The admin email check: admin-only, sends only to the admin asking, limited per admin, and surfaces failures. */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@acme.com' }));
const sendEmail = vi.fn();
vi.mock('@/lib/email/send', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/send')>()),
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}));
const getEmailStatus = vi.fn();
vi.mock('@/lib/email/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/settings')>()),
  getEmailStatus: () => getEmailStatus(),
}));

const { GET, POST } = await import('./route');
const { auth } = await import('@/auth');
const { EmailSendError } = await import('@/lib/email/send');
const { EmailNotConfiguredError } = await import('@/lib/email/settings');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

beforeEach(() => {
  // The per-minute limit reads the clock: pinned, so a run can't straddle a window.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-02T12:00:00Z') });
  globalThis._emailTestLimits = undefined;
  sendEmail.mockReset().mockResolvedValue({ id: 'r1' });
  getEmailStatus.mockReset().mockResolvedValue({ configured: true, sender: { source: 'env', provider: 'resend', from: 'noreply@acme.com' } });
  signIn('admin@acme.com');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([
  ['GET', () => GET()],
  ['POST', () => POST()],
])('%s /api/admin/test-email', (_method, call) => {
  it('is 401 signed out and 403 for a non-admin, and does nothing', async () => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('member@acme.com');
    expect((await call()).status).toBe(403);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(getEmailStatus).not.toHaveBeenCalled();
  });
});

describe('GET', () => {
  it('returns the sender status', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: true, sender: { source: 'env', provider: 'resend', from: 'noreply@acme.com' } });
  });
});

describe('POST', () => {
  it("sends the test email to the admin's own address", async () => {
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true, to: 'admin@acme.com' });
    expect(sendEmail).toHaveBeenCalledWith(SINGLE_ORG_ID, 'admin@acme.com', expect.any(Function));
    const content = sendEmail.mock.calls[0][2]({ productName: 'Acme', logoUrl: null });
    expect(content.subject).toBe('Acme test email');
  });

  it('surfaces a missing sender and a provider failure', async () => {
    sendEmail.mockRejectedValueOnce(new EmailNotConfiguredError());
    let res = await POST();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Email is not set up for this organization: an owner can set it up in Settings → Admin → Email/);

    sendEmail.mockRejectedValueOnce(new EmailSendError('Sending through resend failed: Resend returned 403'));
    res = await POST();
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('Sending through resend failed: Resend returned 403');
  });

  it('answers any other failure with a generic 500 and logs the detail', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const detail = 'Secret reference "secret:RESEND": no org secret named "RESEND"';
    sendEmail.mockRejectedValueOnce(new Error(detail));
    const res = await POST();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('The test email could not be sent. The server log has the details.');
    expect(error).toHaveBeenCalledWith('[email] test email failed:', detail);
  });

  it('sends one test email at a time per admin', async () => {
    let release!: () => void;
    sendEmail.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ id: 'r1' }); }));
    const first = POST();
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    expect((await POST()).status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    expect((await POST()).status).toBe(200);
  });

  it('allows six test emails a minute per admin, failures included', async () => {
    sendEmail.mockRejectedValueOnce(new EmailSendError('Sending through resend failed: Resend returned 500'));
    expect((await POST()).status).toBe(502);
    for (let i = 0; i < 5; i++) expect((await POST()).status).toBe(200);
    const limited = await POST();
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toContain('6 a minute');
    expect(sendEmail).toHaveBeenCalledTimes(6);
  });
});
