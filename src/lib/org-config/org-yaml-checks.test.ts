import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { parseOrgConfigFiles } from './loader';
import { ORG_CONFIG_SCHEMA_VERSION } from './schema';
import type { OrgConfigVersionRow } from './store';

/** Who may change the sign-in settings: what counts as a change, and the owner check. */

const getOrgAccess = vi.hoisted(() => vi.fn(async (_email: string, _orgId: string) => ({ role: 'owner', disabled: false, profileId: 'p-1' })));
vi.mock('@/lib/admin', () => ({ getOrgAccess }));
vi.mock('@/lib/db', () => ({ db: {} }));

const { changesEmailSender, changesSignIn, EMAIL_SENDER_OWNER_ONLY, emailSecretOwnerRefusal, signInOwnerRefusal, SIGN_IN_OWNER_ONLY } = await import('./org-yaml-checks');

const ORG_YAML = 'org:\n  allowedEmailDomains: [acme.com, acme.io]\nauth:\n  providers:\n    - { type: google, clientId: g, clientSecretRef: "secret:GOOGLE" }\n';

function stored(orgYaml: string): OrgConfigVersionRow {
  return {
    id: 'id',
    version: 3,
    orgYaml,
    semanticYaml: '',
    knowledgeMd: '',
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'owner@acme.com',
    note: null,
  };
}

const config = (orgYaml: string) => parseOrgConfigFiles({ orgYaml });

const SMTP_YAML = 'email:\n  provider: smtp\n  from: mail@acme.com\n  smtp:\n    host: smtp.acme.com\n    username: mailer\n    passwordRef: secret:SMTP_PW\n';

beforeEach(() => {
  getOrgAccess.mockClear();
});

describe('changesSignIn', () => {
  it('ignores comments, layout, domain order and every other setting', () => {
    const same = '# Sign-in\norg:\n  displayName: Acme\n  allowedEmailDomains:\n    - acme.io\n    - acme.com\nauth:\n  providers:\n    - type: google\n      clientSecretRef: secret:GOOGLE\n      clientId: g\nbranding:\n  productName: Acme Q\n';
    expect(changesSignIn(stored(ORG_YAML), config(same))).toBe(false);
  });

  it.each([
    ['a domain added', ORG_YAML.replace('acme.io]', 'acme.io, other-tenant.com]')],
    ['a domain removed', ORG_YAML.replace(', acme.io]', ']')],
    ['a provider added', `${ORG_YAML}    - { type: oidc, issuer: "https://idp.attacker.example", clientId: c, clientSecretRef: "secret:IDP" }\n`],
    ['a provider changed', ORG_YAML.replace('clientId: g', 'clientId: other')],
    ['every provider removed', 'org:\n  allowedEmailDomains: [acme.com, acme.io]\n'],
  ])('sees %s', (_name, orgYaml) => {
    expect(changesSignIn(stored(ORG_YAML), config(orgYaml))).toBe(true);
  });

  it('counts any domain or provider in a first version, and a stored sign-in section that does not validate', () => {
    expect(changesSignIn(null, config('org:\n  allowedEmailDomains: [acme.com]\n'))).toBe(true);
    expect(changesSignIn(null, config('branding:\n  productName: Acme Q\n'))).toBe(false);
    expect(changesSignIn(stored('org:\n  allowedEmailDomains: ["@acme.com"]\n'), config(ORG_YAML))).toBe(true);
  });
});

describe('changesEmailSender', () => {
  it('ignores comments, layout, defaults spelled out and every other setting', () => {
    const same = `# Mail\nbranding:\n  productName: Acme Q\nemail:\n  from: mail@acme.com\n  provider: smtp\n  smtp: { host: smtp.acme.com, port: 587, secure: false, username: mailer, passwordRef: "secret:SMTP_PW" }\n`;
    expect(changesEmailSender(stored(`${ORG_YAML}${SMTP_YAML}`), config(`${ORG_YAML}${same}`))).toBe(false);
  });

  it.each([
    ['the SMTP host', SMTP_YAML.replace('smtp.acme.com', 'smtp.attacker.example')],
    ['the sender', SMTP_YAML.replace('from: mail@acme.com', 'from: mail@attacker.example')],
    ['the port', `${SMTP_YAML}    port: 2525\n`],
    ['the password secret', SMTP_YAML.replace('secret:SMTP_PW', 'secret:OTHER_PW')],
    ['the provider', 'email:\n  provider: resend\n  from: mail@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n'],
    ['the section removed', ''],
  ])('sees %s changed', (_name, emailYaml) => {
    expect(changesEmailSender(stored(`${ORG_YAML}${SMTP_YAML}`), config(`${ORG_YAML}${emailYaml}`))).toBe(true);
  });

  it('counts a section in a first version, and a stored section that does not validate', () => {
    expect(changesEmailSender(null, config(SMTP_YAML))).toBe(true);
    expect(changesEmailSender(null, config(ORG_YAML))).toBe(false);
    expect(changesEmailSender(stored('email:\n  provider: smtp\n  from: not-an-address\n'), config(SMTP_YAML))).toBe(true);
  });
});

describe('signInOwnerRefusal', () => {
  const changed = config(ORG_YAML.replace('acme.io]', 'acme.io, other-tenant.com]'));

  it('refuses a sign-in change by anyone but an owner of the org', async () => {
    for (const role of ['admin', 'member']) {
      getOrgAccess.mockResolvedValueOnce({ role, disabled: false, profileId: 'p-2' });
      expect(await signInOwnerRefusal('org-1', 'admin@acme.com', stored(ORG_YAML), changed)).toBe(SIGN_IN_OWNER_ONLY);
    }
    expect(getOrgAccess).toHaveBeenCalledWith('admin@acme.com', 'org-1');
  });

  it('refuses an email sender change by anyone but an owner, naming the sender', async () => {
    const before = stored(`${ORG_YAML}${SMTP_YAML}`);
    const moved = config(`${ORG_YAML}${SMTP_YAML.replace('smtp.acme.com', 'smtp.attacker.example')}`);
    getOrgAccess.mockResolvedValueOnce({ role: 'admin', disabled: false, profileId: 'p-2' });
    expect(await signInOwnerRefusal('org-1', 'admin@acme.com', before, moved)).toBe(EMAIL_SENDER_OWNER_ONLY);
    expect(await signInOwnerRefusal('org-1', 'owner@acme.com', before, moved)).toBeNull();
  });

  it("lets an owner change them, and anyone save what doesn't change them without a role lookup", async () => {
    expect(await signInOwnerRefusal('org-1', 'owner@acme.com', stored(ORG_YAML), changed)).toBeNull();
    getOrgAccess.mockClear();
    expect(await signInOwnerRefusal('org-1', 'admin@acme.com', stored(ORG_YAML), config(`${ORG_YAML}branding:\n  productName: Acme Q\n`))).toBeNull();
    expect(getOrgAccess).not.toHaveBeenCalled();
  });
});

describe('emailSecretOwnerRefusal', () => {
  const before = stored(`${ORG_YAML}${SMTP_YAML}`);

  it('refuses anyone but an owner a secret the stored email section names, even one that no longer validates', async () => {
    getOrgAccess.mockResolvedValueOnce({ role: 'admin', disabled: false, profileId: 'p-2' });
    expect(await emailSecretOwnerRefusal('org-1', 'admin@acme.com', before, 'SMTP_PW')).toBe(EMAIL_SENDER_OWNER_ONLY);
    getOrgAccess.mockResolvedValueOnce({ role: 'admin', disabled: false, profileId: 'p-2' });
    expect(await emailSecretOwnerRefusal('org-1', 'admin@acme.com', stored(`${SMTP_YAML}  bogus: 1\n`), 'SMTP_PW')).toBe(EMAIL_SENDER_OWNER_ONLY);
    expect(await emailSecretOwnerRefusal('org-1', 'owner@acme.com', before, 'SMTP_PW')).toBeNull();
  });

  it("leaves every other secret, and an org with nothing stored, to admins without a role lookup", async () => {
    // GOOGLE is a sign-in client secret: the issuer it goes to is the owner's choice already.
    expect(await emailSecretOwnerRefusal('org-1', 'admin@acme.com', before, 'GOOGLE')).toBeNull();
    expect(await emailSecretOwnerRefusal('org-1', 'admin@acme.com', null, 'SMTP_PW')).toBeNull();
    expect(getOrgAccess).not.toHaveBeenCalled();
  });
});
