import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import type { EmailSection } from '@/lib/org-config/schema';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';

// The deployment's own org: the only one the deployment's sender serves.
const ORG = SINGLE_ORG_ID;
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

/**
 * sendEmail end to end over stubbed transports: branded from getBranding(),
 * through the org sender over the deployment's, and every failure logged and
 * thrown with no credential in either.
 */

let section: EmailSection | undefined;
let sectionError: Error | null = null;
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async () => {
    if (sectionError) throw sectionError;
    return section;
  },
}));
const ORG_SECRETS: Record<string, string> = { 'secret:SMTP_PW': 'org-smtp-password', 'secret:RESEND': 're_org_key' };
vi.mock('@/lib/org-config/secrets', () => ({ resolveSecretRef: async (ref: string) => ORG_SECRETS[ref] }));
vi.mock('@/lib/org-config/get-branding', () => ({
  getBranding: async () => ({ productName: 'Acme Insights', logoUrl: 'https://cdn.acme.com/logo.png' }),
}));
const sendMail = vi.fn();
const createTransport = vi.fn((_options: unknown) => ({ sendMail, close: () => {} }));
vi.mock('nodemailer', () => ({ createTransport: (options: unknown) => createTransport(options) }));

const { EmailSendError, sendEmail } = await import('./send');
const { EmailNotConfiguredError } = await import('./settings');
const { testEmail } = await import('./templates');

const emailYaml = (yaml: string) => parseOrgConfigFiles({ orgYaml: `email:\n${yaml}` }).org.email!;
const ORG_SMTP = emailYaml(`
  provider: smtp
  from: mail@acme.com
  smtp:
    host: smtp.acme.com
    username: mailer
    passwordRef: secret:SMTP_PW
`);
const fetchMock = vi.fn();
const template = testEmail({ requestedBy: 'admin@acme.com' });
let errors: MockInstance<typeof console.error>;
const logged = () => JSON.stringify(errors.mock.calls.map((args) => args.map(String)));

function deploymentResend() {
  vi.stubEnv('EMAIL_PROVIDER', 'resend');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
  vi.stubEnv('AUTH_RESEND_KEY', 're_deploy_key');
}

beforeEach(() => {
  section = undefined;
  sectionError = null;
  vi.stubEnv('EMAIL_PROVIDER', '');
  fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ id: 'r1' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  sendMail.mockReset().mockResolvedValue({ messageId: '<m1>' });
  createTransport.mockClear();
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  answerDns({ 'smtp.acme.com': '203.0.113.25' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sendEmail', () => {
  it("never sends another org's email through the deployment's sender", async () => {
    deploymentResend();
    const err = await sendEmail(OTHER_ORG, 'user@acme.com', template).catch((e) => e);
    expect(err).toBeInstanceOf(EmailNotConfiguredError);
    expect(err.message).toContain('Settings → Admin → Email');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('throws EmailNotConfiguredError and sends nothing when no sender is configured', async () => {
    await expect(sendEmail(ORG, 'user@acme.com', template)).rejects.toBeInstanceOf(EmailNotConfiguredError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("sends through the deployment's Resend sender, branded", async () => {
    deploymentResend();
    expect(await sendEmail(ORG, 'user@acme.com', template)).toEqual({ id: 'r1' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.from).toBe('"Acme Insights" <noreply@example.com>');
    expect(body.subject).toBe('Acme Insights test email');
    expect(body.html).toContain('src="https://cdn.acme.com/logo.png"');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer re_deploy_key');
  });

  it("sends through the org config's sender instead of the deployment's", async () => {
    deploymentResend();
    section = ORG_SMTP;
    expect(await sendEmail(ORG, 'user@acme.com', template)).toEqual({ id: '<m1>' });
    expect(fetchMock).not.toHaveBeenCalled();
    // The address the host policy checked, with the name kept for TLS.
    expect(createTransport.mock.calls[0][0]).toMatchObject({ host: '203.0.113.25', servername: 'smtp.acme.com', auth: { user: 'mailer', pass: 'org-smtp-password' } });
    expect(sendMail.mock.calls[0][0]).toMatchObject({ from: { name: 'Acme Insights', address: 'mail@acme.com' }, to: 'user@acme.com' });
  });

  it('does not fall back to the deployment sender when the stored section is invalid, and logs why', async () => {
    deploymentResend();
    sectionError = new OrgConfigError([{ file: 'org.yaml', path: 'email.from', message: 'Invalid email address' }]);
    await expect(sendEmail(ORG, 'user@acme.com', template)).rejects.toBe(sectionError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged()).toContain('could not be loaded');
  });

  it('logs and throws a Resend failure without the API key', async () => {
    deploymentResend();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ message: 'API key re_deploy_key is invalid' }), { status: 401 }));
    const err = await sendEmail(ORG, 'user@acme.com', template).catch((e) => e);
    expect(err).toBeInstanceOf(EmailSendError);
    expect(err.message).toBe('Sending through resend failed: Resend returned 401: API key [redacted] is invalid');
    expect(logged()).toContain('resend (env) failed to send');
    expect(logged()).not.toContain('re_deploy_key');
  });

  it('logs and throws an SMTP failure without the password', async () => {
    section = ORG_SMTP;
    sendMail.mockRejectedValue(new Error('535 auth failed for mailer:org-smtp-password'));
    const err = await sendEmail(ORG, 'user@acme.com', template).catch((e) => e);
    expect(err).toBeInstanceOf(EmailSendError);
    expect(err.message).not.toContain('org-smtp-password');
    expect(logged()).toContain('smtp (org-config) failed to send');
    expect(logged()).not.toContain('org-smtp-password');
  });

  it('redacts an SMTP_URL and the password inside it, raw or decoded', async () => {
    vi.stubEnv('EMAIL_PROVIDER', 'smtp');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
    vi.stubEnv('SMTP_URL', 'smtps://u:p%40ss-word@mail.example.com');
    sendMail.mockRejectedValue(new Error('failed smtps://u:p%40ss-word@mail.example.com with p@ss-word'));
    const err = await sendEmail(ORG, 'user@acme.com', template).catch((e) => e);
    expect(err.message).toBe('Sending through smtp failed: failed [redacted] with [redacted]');
    expect(logged()).not.toContain('ss-word');
  });

  it('still logs and throws EmailSendError when the SMTP_URL password is not valid percent-encoding', async () => {
    vi.stubEnv('EMAIL_PROVIDER', 'smtp');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
    vi.stubEnv('SMTP_URL', 'smtps://u:p%ZZ-word@mail.example.com');
    sendMail.mockRejectedValue(new Error('failed smtps://u:p%ZZ-word@mail.example.com with p%ZZ-word'));
    const err = await sendEmail(ORG, 'user@acme.com', template).catch((e) => e);
    expect(err).toBeInstanceOf(EmailSendError);
    expect(err.message).toBe('Sending through smtp failed: failed [redacted] with [redacted]');
    expect(logged()).toContain('smtp (env) failed to send');
    expect(logged()).not.toContain('ZZ-word');
  });
});

describe('send failure logs', () => {
  it("logs an SMTP rejection's codes, not its message quoting the recipient", async () => {
    section = ORG_SMTP;
    sendMail.mockRejectedValue(Object.assign(new Error("Can't send mail - all recipients were rejected: 550 5.1.1 <user@acme.com>: no such user"), { code: 'EENVELOPE', responseCode: 550 }));
    const err = await sendEmail(ORG, 'user@acme.com', template).catch((e) => e);
    expect(err).toBeInstanceOf(EmailSendError);
    expect(errors).toHaveBeenCalledWith('[email] smtp (org-config) failed to send "Acme Insights test email": EENVELOPE 550');
    expect(logged()).not.toContain('user@acme.com');
  });

  it("logs a Resend failure's HTTP status, not its message", async () => {
    deploymentResend();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ message: 'Invalid `to` field: user@acme.com' }), { status: 422 }));
    await sendEmail(ORG, 'user@acme.com', template).catch(() => {});
    expect(errors).toHaveBeenCalledWith('[email] resend (env) failed to send "Acme Insights test email": HTTP 422');
    expect(logged()).not.toContain('user@acme.com');
  });

  it("logs a failed fetch by its cause's code", async () => {
    deploymentResend();
    fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }));
    await sendEmail(ORG, 'user@acme.com', template).catch(() => {});
    expect(logged()).toContain('failed to send \\"Acme Insights test email\\": ECONNREFUSED');
  });

  it('logs the name of anything without a code', async () => {
    const { sendErrorCode } = await import('./send');
    expect(sendErrorCode(new RangeError('jane@acme.com'))).toBe('RangeError');
    expect(sendErrorCode('jane@acme.com')).toBe('unknown error');
  });
});

describe('SMTP host policy', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
  });

  it("refuses a tenant's SMTP host that resolves to a private address, without disclosing why", async () => {
    answerDns({ 'smtp.acme.com': '10.0.0.5' });
    section = ORG_SMTP;
    const err = await sendEmail(OTHER_ORG, 'user@acme.com', template).catch((e) => e);
    expect(err).toBeInstanceOf(EmailSendError);
    expect(err.message).toMatch(/^Sending through smtp failed: "smtp\.acme\.com" could not be reached/);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("lets the deployment org's stored host be private, and leaves the env's SMTP_HOST unchecked", async () => {
    const asked = answerDns({ 'smtp.acme.com': '10.0.0.5' });
    section = ORG_SMTP;
    await sendEmail(ORG, 'user@acme.com', template);
    expect(createTransport.mock.calls[0][0]).toMatchObject({ host: '10.0.0.5', servername: 'smtp.acme.com' });

    section = undefined;
    vi.stubEnv('EMAIL_PROVIDER', 'smtp');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
    vi.stubEnv('SMTP_HOST', 'localhost');
    await sendEmail(ORG, 'user@acme.com', template);
    expect(createTransport.mock.calls[1][0]).toMatchObject({ host: 'localhost' });
    expect(asked).toEqual(['smtp.acme.com']);
  });
});

describe('emailLogoUrl', () => {
  it('keeps only an absolute https logo; an uploaded logo (app-relative) falls back to the product name', async () => {
    const { emailLogoUrl } = await import('./send');
    expect(emailLogoUrl('https://cdn.acme.com/logo.png')).toBe('https://cdn.acme.com/logo.png');
    expect(emailLogoUrl('/brand-icon?asset=logo')).toBeNull();
    expect(emailLogoUrl('http://cdn.acme.com/logo.png')).toBeNull();
    expect(emailLogoUrl(null)).toBeNull();
  });
});
