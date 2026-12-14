import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import { readOrgConfigPack, resolvePackLocation } from '@/lib/org-config/pack';
import type { EmailSection } from '@/lib/org-config/schema';

const ORG = 'org-a';

/**
 * Who sends email: the org config's email section over the deployment's env,
 * never a mix; nothing configured = no sender. The stored section is mocked.
 */

let section: EmailSection | undefined;
let sectionError: Error | null = null;
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (_orgId: string, name: string) => {
    expect(name).toBe('email');
    if (sectionError) throw sectionError;
    return section;
  },
}));
const resolveSecretRef = vi.fn(async (ref: string) => `value-of-${ref}`);
vi.mock('@/lib/org-config/secrets', () => ({ resolveSecretRef: (ref: string) => resolveSecretRef(ref) }));

const { EmailConfigError, EmailNotConfiguredError, emailEnvFor, emailSender, getEmailSettings, getEmailStatus, resolveEmailSettings } = await import('./settings');
const { SINGLE_ORG_ID } = await import('@/lib/db/schema');

const emailYaml = (yaml: string) => parseOrgConfigFiles({ orgYaml: `email:\n${yaml}` }).org.email!;
const noSecrets = async (): Promise<string> => {
  throw new Error('no secret expected');
};

const ORG_SMTP = `
  provider: smtp
  from: mail@acme.com
  replyTo: help@acme.com
  smtp:
    host: smtp.acme.com
    port: 465
    secure: true
    username: mailer
    passwordRef: secret:SMTP_PW
`;
const ORG_RESEND = `
  provider: resend
  from: mail@acme.com
  resend:
    apiKeyRef: secret:RESEND
`;
const ENV_RESEND = { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'noreply@example.com', AUTH_RESEND_KEY: 're_env' };

beforeEach(() => {
  section = undefined;
  sectionError = null;
  resolveSecretRef.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('email section schema', () => {
  const issues = (yaml: string) => {
    try {
      emailYaml(yaml);
      return [];
    } catch (err) {
      return (err as OrgConfigError).issues.map((i) => `${i.path}: ${i.message}`);
    }
  };

  it('accepts a resend or smtp sender, with smtp defaults', () => {
    expect(emailYaml(ORG_RESEND).resend).toEqual({ apiKeyRef: 'secret:RESEND' });
    const smtp = emailYaml('  provider: smtp\n  from: a@acme.com\n  smtp:\n    host: relay.internal\n').smtp;
    expect(smtp).toEqual({ host: 'relay.internal', port: 587, secure: false });
  });

  it('requires the block of the chosen provider', () => {
    expect(issues('  provider: smtp\n  from: a@acme.com\n  resend:\n    apiKeyRef: secret:K\n').join()).toMatch(/smtp.*Required when provider is smtp/);
    expect(issues('  provider: resend\n  from: a@acme.com\n').join()).toMatch(/resend.*Required when provider is resend/);
  });

  it('takes credentials only as secret: refs, since the config picks the server they go to', () => {
    expect(issues('  provider: resend\n  from: a@acme.com\n  resend:\n    apiKeyRef: env:MY_KEY\n').join()).toMatch(/secret:NAME/);
    expect(issues(ORG_SMTP.replace('secret:SMTP_PW', 'env:SMTP_PW')).join()).toMatch(/secret:NAME/);
    expect(issues(ORG_SMTP.replace('secret:SMTP_PW', 'hunter2')).join()).toMatch(/never an inline secret/);
  });

  it('wants username and password together', () => {
    expect(issues(ORG_SMTP.replace('    passwordRef: secret:SMTP_PW\n', '')).join()).toMatch(/together/);
  });

  it('rejects a from that is not a bare address', () => {
    expect(issues(ORG_RESEND.replace('mail@acme.com', 'Acme <mail@acme.com>')).length).toBeGreaterThan(0);
  });

  it('keeps the deployment SMTP credentials out of env: refs elsewhere in the config', () => {
    for (const name of ['SMTP_PASSWORD', 'SMTP_URL']) {
      expect(() =>
        parseOrgConfigFiles({ orgYaml: `integrations:\n  linear:\n    apiKeyRef: env:${name}\n` }),
      ).toThrow(/deploy-level secret/);
    }
  });
});

describe('emailSender', () => {
  it('is null when neither the org config nor env configures a sender', () => {
    expect(emailSender(undefined, {})).toBeNull();
    // A key alone (AUTH_RESEND_KEY predates this) doesn't turn email on.
    expect(emailSender(undefined, { AUTH_RESEND_KEY: 're_x', EMAIL_FROM: 'a@b.com' })).toBeNull();
  });

  it('reads the deployment sender from env', () => {
    expect(emailSender(undefined, ENV_RESEND)).toEqual({ source: 'env', provider: 'resend', from: 'noreply@example.com' });
  });

  it('prefers the org config section over env', () => {
    expect(emailSender(emailYaml(ORG_SMTP), ENV_RESEND)).toEqual({
      source: 'org-config',
      provider: 'smtp',
      from: 'mail@acme.com',
      replyTo: 'help@acme.com',
    });
  });

  it('refuses an unknown provider or a missing or malformed EMAIL_FROM', () => {
    expect(() => emailSender(undefined, { EMAIL_PROVIDER: 'sendgrid', EMAIL_FROM: 'a@b.com' })).toThrow(EmailConfigError);
    expect(() => emailSender(undefined, { EMAIL_PROVIDER: 'smtp' })).toThrow(/EMAIL_FROM/);
    expect(() => emailSender(undefined, { EMAIL_PROVIDER: 'smtp', EMAIL_FROM: 'Acme <a@b.com>' })).toThrow(/EMAIL_FROM/);
  });

  it('leaves a pack that declares no email section (Acme) on the deployment sender', () => {
    const pack = parseOrgConfigFiles(readOrgConfigPack(resolvePackLocation('acme').dir));
    expect(pack.org.email).toBeUndefined();
    expect(emailSender(pack.org.email, {})).toBeNull();
    expect(emailSender(pack.org.email, ENV_RESEND)?.source).toBe('env');
  });
});

describe('resolveEmailSettings', () => {
  it('resolves org secrets for the org sender and ignores env credentials', async () => {
    expect(await resolveEmailSettings(emailYaml(ORG_SMTP), { ...ENV_RESEND, SMTP_PASSWORD: 'env-pw' }, resolveSecretRef)).toMatchObject({
      source: 'org-config',
      provider: 'smtp',
      smtp: { host: 'smtp.acme.com', port: 465, secure: true, auth: { user: 'mailer', pass: 'value-of-secret:SMTP_PW' } },
    });
    expect(await resolveEmailSettings(emailYaml(ORG_RESEND), ENV_RESEND, resolveSecretRef)).toMatchObject({
      provider: 'resend',
      apiKey: 'value-of-secret:RESEND',
    });
  });

  it('sends no credentials to an unauthenticated SMTP relay', async () => {
    const relay = emailYaml('  provider: smtp\n  from: a@acme.com\n  smtp:\n    host: relay.internal\n');
    expect(await resolveEmailSettings(relay, {}, noSecrets)).toMatchObject({ smtp: { host: 'relay.internal', auth: undefined } });
  });

  it('reads Resend from AUTH_RESEND_KEY', async () => {
    expect(await resolveEmailSettings(undefined, ENV_RESEND, noSecrets)).toMatchObject({ source: 'env', apiKey: 're_env' });
    const { AUTH_RESEND_KEY: _, ...noKey } = ENV_RESEND;
    await expect(resolveEmailSettings(undefined, noKey, noSecrets)).rejects.toThrow(/AUTH_RESEND_KEY is not set/);
  });

  it('reads SMTP from SMTP_URL, else SMTP_HOST and friends', async () => {
    const base = { EMAIL_PROVIDER: 'smtp', EMAIL_FROM: 'a@b.com' };
    expect(await resolveEmailSettings(undefined, { ...base, SMTP_URL: 'smtps://u:p@mail.b.com', SMTP_HOST: 'ignored' }, noSecrets)).toMatchObject({
      smtp: { url: 'smtps://u:p@mail.b.com' },
    });
    expect(
      await resolveEmailSettings(undefined, { ...base, SMTP_HOST: 'mail.b.com', SMTP_PORT: '465', SMTP_SECURE: 'true', SMTP_USER: 'u', SMTP_PASSWORD: 'p' }, noSecrets),
    ).toMatchObject({ smtp: { host: 'mail.b.com', port: 465, secure: true, auth: { user: 'u', pass: 'p' } } });
    expect(await resolveEmailSettings(undefined, { ...base, SMTP_HOST: 'mail.b.com' }, noSecrets)).toMatchObject({
      smtp: { port: 587, secure: false, auth: undefined },
    });
    await expect(resolveEmailSettings(undefined, base, noSecrets)).rejects.toThrow(/SMTP_HOST is not set/);
    await expect(resolveEmailSettings(undefined, { ...base, SMTP_HOST: 'h', SMTP_PORT: 'x' }, noSecrets)).rejects.toThrow(/SMTP_PORT/);
    await expect(resolveEmailSettings(undefined, { ...base, SMTP_HOST: 'h', SMTP_USER: 'u' }, noSecrets)).rejects.toThrow(/together/);
  });

  it('never puts a credential in its errors', async () => {
    const err = await resolveEmailSettings(undefined, { EMAIL_PROVIDER: 'smtp', EMAIL_FROM: 'a@b.com', SMTP_HOST: 'h', SMTP_PASSWORD: 'pw-value-123' }, noSecrets).catch((e) => e);
    expect(String(err.message)).not.toContain('pw-value-123');
  });
});

// The deployment's sender is its own org's alone.
describe("the deployment's sender, by org", () => {
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
  const deploymentResend = () => {
    for (const [k, v] of Object.entries(ENV_RESEND)) vi.stubEnv(k, v);
  };

  it("serves the deployment's own org with nothing saved, as before", async () => {
    deploymentResend();
    expect(await getEmailSettings(SINGLE_ORG_ID)).toMatchObject({ source: 'env', provider: 'resend', apiKey: 're_env' });
    expect(await getEmailStatus(SINGLE_ORG_ID)).toEqual({ configured: true, sender: { source: 'env', provider: 'resend', from: 'noreply@example.com' } });
  });

  it('gives any other org with nothing saved no sender, pointing at Settings → Admin → Email', async () => {
    deploymentResend();
    const err = await getEmailSettings(OTHER_ORG).catch((e) => e);
    expect(err).toBeInstanceOf(EmailNotConfiguredError);
    expect(err.message).toBe('Email is not set up for this organization: an admin can set it up in Settings → Admin → Email');
    expect(err.message).not.toContain('re_env');
    expect(await getEmailStatus(OTHER_ORG)).toEqual({ configured: false, error: null });
    expect(emailEnvFor(OTHER_ORG)).toEqual({});
    expect(emailEnvFor(SINGLE_ORG_ID)).toBe(process.env);
  });

  it("uses another org's own section", async () => {
    deploymentResend();
    section = emailYaml(ORG_RESEND);
    expect(await getEmailSettings(OTHER_ORG)).toMatchObject({ source: 'org-config', apiKey: 'value-of-secret:RESEND' });
  });

  it('names the Settings page, and the env for the deployment org, when nothing is configured', () => {
    expect(new EmailNotConfiguredError(true).message).toMatch(/Settings → Admin → Email, or set EMAIL_PROVIDER and EMAIL_FROM/);
    expect(new EmailNotConfiguredError().message).not.toMatch(/EMAIL_PROVIDER/);
  });
});

describe('getEmailSettings / getEmailStatus', () => {
  it('throws EmailNotConfiguredError and reports unconfigured with nothing set', async () => {
    vi.stubEnv('EMAIL_PROVIDER', '');
    await expect(getEmailSettings(ORG)).rejects.toBeInstanceOf(EmailNotConfiguredError);
    expect(await getEmailStatus(ORG)).toEqual({ configured: false, error: null });
  });

  it('uses the stored section over env', async () => {
    vi.stubEnv('EMAIL_PROVIDER', 'resend');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
    vi.stubEnv('AUTH_RESEND_KEY', 're_env');
    section = emailYaml(ORG_RESEND);
    expect(await getEmailSettings(ORG)).toMatchObject({ source: 'org-config', apiKey: 'value-of-secret:RESEND' });
    expect(await getEmailStatus(ORG)).toEqual({ configured: true, sender: { source: 'org-config', provider: 'resend', from: 'mail@acme.com' } });
  });

  it('fails on an invalid stored section rather than falling back to the deployment sender', async () => {
    vi.stubEnv('EMAIL_PROVIDER', 'resend');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
    vi.stubEnv('AUTH_RESEND_KEY', 're_env');
    sectionError = new OrgConfigError([{ file: 'org.yaml', path: 'email.from', message: 'Invalid email address' }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(getEmailSettings(ORG)).rejects.toBe(sectionError);
    const status = await getEmailStatus(ORG);
    expect(status.configured).toBe(false);
    expect(!status.configured && status.error).toMatch(/Invalid email address/);
    expect(warn).toHaveBeenCalled();
  });
});
