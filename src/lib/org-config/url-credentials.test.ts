import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';
import { OrgConfigError, parseOrgConfigFiles, readStoredOrgConfig, type OrgConfigIssue } from './loader';
import { ORG_CONFIG_SCHEMA_VERSION, OrgYamlSchema } from './schema';
import { redactUrlCredentials } from './redact-url-credentials';
import { hasUrlCredentials, URL_CREDENTIALS_MESSAGE, withoutStoredCredentials } from './url-credentials';

function issuesOf(orgYaml: string): OrgConfigIssue[] {
  try {
    parseOrgConfigFiles({ orgYaml });
  } catch (error) {
    if (error instanceof OrgConfigError) return error.issues;
    throw error;
  }
  return [];
}

const SMTP_RULE =
  'A host name or IP address only, without a scheme, user:password@, port or path: set port, and username with passwordRef (a "secret:NAME" ref) for the password';

/** Every URL field of org.yaml: its path, and a valid org.yaml with `url` in it. */
const URL_FIELDS: [path: string, orgYaml: (url: string) => string][] = [
  ['org.appUrl', (url) => `org:\n  appUrl: ${url}\n`],
  [
    'auth.providers[0].issuer',
    (url) => `org:\n  allowedEmailDomains: [acme.com]\nauth:\n  providers:\n    - { type: oidc, issuer: "${url}", clientId: c, clientSecretRef: secret:OIDC }\n`,
  ],
  ['branding.logoUrl', (url) => `branding:\n  logoUrl: ${url}\n`],
  ['branding.faviconUrl', (url) => `branding:\n  faviconUrl: ${url}\n`],
  ['branding.websiteUrl', (url) => `branding:\n  websiteUrl: ${url}\n`],
  ['llm.baseUrl', (url) => `llm:\n  defaultModel: m\n  apiKeyRef: secret:LLM_KEY\n  baseUrl: ${url}\n`],
  ['llm.providers[0].baseUrl', (url) => `llm:\n  defaultModel: m\n  providers:\n    - { id: gw, apiKeyRef: secret:GW_KEY, baseUrl: "${url}" }\n`],
  ['integrations.sentry.apiUrl', (url) => `integrations:\n  sentry: { tokenRef: secret:SENTRY, orgSlug: acme, apiUrl: "${url}" }\n`],
  ['integrations.incidentIo.apiUrl', (url) => `integrations:\n  incidentIo: { apiKeyRef: secret:INCIDENT, apiUrl: "${url}" }\n`],
  ['integrations.mcp.servers[0].url', (url) => `integrations:\n  mcp:\n    servers:\n      - { name: Docs, url: "${url}" }\n`],
];

const smtp = (host: string) => `email:\n  provider: smtp\n  from: data@acme.com\n  smtp:\n    host: ${JSON.stringify(host)}\n`;

/** The dotted paths of every field the JSON schema of `schema` marks as a URL. */
function uriFieldPaths(schema: z.ZodType): string[] {
  const paths = new Set<string>();
  const walk = (node: Record<string, unknown> | undefined, path: string) => {
    if (!node || typeof node !== 'object') return;
    if (node.format === 'uri') paths.add(path);
    for (const [key, child] of Object.entries((node.properties as Record<string, Record<string, unknown>>) ?? {})) walk(child, path ? `${path}.${key}` : key);
    for (const key of ['anyOf', 'oneOf', 'allOf'] as const) for (const option of (node[key] as Record<string, unknown>[]) ?? []) walk(option, path);
    if (node.items) walk(node.items as Record<string, unknown>, `${path}[0]`);
    if (node.additionalProperties && typeof node.additionalProperties === 'object') walk(node.additionalProperties as Record<string, unknown>, `${path}.<id>`);
  };
  walk(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>, '');
  return [...paths].sort();
}

describe('URL fields of org.yaml refuse credentials', () => {
  it('covers every URL field of the schema, so a new one is added here and to refuseUrlCredentials', () => {
    expect(uriFieldPaths(OrgYamlSchema)).toEqual(URL_FIELDS.map(([path]) => path).sort());
  });

  describe.each(URL_FIELDS)('%s', (path, orgYaml) => {
    it.each([
      ['user:password@', 'https://admin:hunter2@example.com/api'],
      ['user@', 'https://admin@example.com/api'],
      ['a password alone', 'https://:hunter2@example.com/api'],
    ])('refuses %s on save, saying to use a secret', (_, url) => {
      expect(issuesOf(orgYaml(url))).toEqual([expect.objectContaining({ file: 'org.yaml', path, message: URL_CREDENTIALS_MESSAGE })]);
    });

    it('accepts the URL without them', () => {
      expect(issuesOf(orgYaml('https://example.com/api'))).toEqual([]);
    });

    it('still loads a stored one, without the credentials, and says where', () => {
      const removed = vi.fn();
      const stored = readStoredOrgConfig(
        { orgYaml: orgYaml('https://admin:hunter2@example.com/api'), schemaVersion: ORG_CONFIG_SCHEMA_VERSION },
        { onCredentialsRemoved: removed },
      );
      expect(stored.config).not.toBeInstanceOf(OrgConfigError);
      expect(JSON.stringify(stored)).not.toContain('hunter2');
      expect(JSON.stringify(stored)).not.toContain('admin@');
      expect(JSON.stringify(stored)).toContain('https://example.com/api');
      expect(removed).toHaveBeenCalledWith('org.yaml', path);
    });
  });

  describe('email.smtp.host', () => {
    it.each([
      ['user:password@host', 'mailer:hunter2@smtp.example.com'],
      ['user@host', 'mailer@smtp.example.com'],
      ['an smtp:// URL with a password', 'smtp://mailer:hunter2@smtp.example.com:587'],
      ['an smtp:// URL', 'smtp://smtp.example.com'],
      ['host:port', 'smtp.example.com:587'],
    ])('refuses %s on save', (_, host) => {
      expect(issuesOf(smtp(host))).toEqual([{ file: 'org.yaml', path: 'email.smtp.host', line: 5, message: SMTP_RULE }]);
    });

    it.each(['smtp.example.com', 'mailhog', '10.0.0.25', '2001:db8::25'])('accepts %s', (host) => {
      expect(parseOrgConfigFiles({ orgYaml: smtp(host) }).org.email?.smtp?.host).toBe(host);
    });

    it.each([
      ['mailer:hunter2@smtp.example.com', 'smtp.example.com'],
      ['smtp://mailer:hunter2@smtp.example.com:587', 'smtp://smtp.example.com:587'],
    ])('still loads a stored %s, without the credentials', (host, read) => {
      const removed = vi.fn();
      const stored = readStoredOrgConfig({ orgYaml: smtp(host), schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, { onCredentialsRemoved: removed });
      expect(stored.config).not.toBeInstanceOf(OrgConfigError);
      expect(stored.sections.email).toMatchObject({ smtp: { host: read } });
      expect(removed).toHaveBeenCalledWith('org.yaml', 'email.smtp.host');
    });

    it('still loads a stored host:port, which saving now refuses', () => {
      const stored = readStoredOrgConfig({ orgYaml: smtp('smtp.example.com:587'), schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
      expect(stored.sections.email).toMatchObject({ smtp: { host: 'smtp.example.com:587' } });
    });
  });

  it('keeps a stored credential out of what a read reports about the entry (an oidc method left out)', () => {
    const turnedOff = vi.fn();
    const orgYaml = `org:\n  allowedEmailDomains: [acme.com]\nauth:\n  providers:\n    - { type: oidc, issuer: "https://admin:hunter2@idp.example.com", clientId: c, clientSecretRef: env:OTHER }\n`;
    readStoredOrgConfig({ orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, { onTurnedOff: turnedOff });
    expect(turnedOff).toHaveBeenCalledWith('org.yaml', 'auth.providers[0]', expect.stringContaining('issuer https://idp.example.com'));
    expect(JSON.stringify(turnedOff.mock.calls)).not.toContain('hunter2');
  });

  it('reads a stored version without credentials as it is, telling nobody', () => {
    const removed = vi.fn();
    const stored = readStoredOrgConfig({ orgYaml: 'org:\n  appUrl: https://q.acme.com\n', schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, { onCredentialsRemoved: removed });
    expect(stored.sections.org).toMatchObject({ appUrl: 'https://q.acme.com' });
    expect(removed).not.toHaveBeenCalled();
  });
});

describe('hasUrlCredentials', () => {
  it.each([
    ['https://u:p@h', true],
    ['https://u@h', true],
    ['https://:p@h', true],
    ['postgres://u:p@db/app', true],
    ['https://h/a@b', false],
    ['https://h', false],
    ['secret:NAME', false],
    ['u:p@h', false],
    ['not a url', false],
  ])('%s: %s', (value, expected) => {
    expect(hasUrlCredentials(value)).toBe(expected);
  });
});

describe('withoutStoredCredentials', () => {
  it('returns the value itself when there is nothing to remove', () => {
    const value = { org: { appUrl: 'https://a.example.com' }, list: ['https://b.example.com/x@y'], n: 1 };
    expect(withoutStoredCredentials(value, () => {})).toBe(value);
  });

  it('removes credentials from URLs anywhere and from hosts, keeping the rest of each value', () => {
    const removed: PropertyKey[][] = [];
    const value = {
      llm: { baseUrl: 'https://u:p@llm.example.com/v1', providers: [{ baseUrl: 'https://u@other.example.com' }] },
      connections: { db: { host: 'admin:pw@db.example.com' }, sf: { account: 'svc:pw@acme-xy12345' } },
      org: { appUrl: 'https://q.acme.com' },
    };
    expect(withoutStoredCredentials(value, (path) => removed.push(path))).toEqual({
      llm: { baseUrl: 'https://llm.example.com/v1', providers: [{ baseUrl: 'https://other.example.com' }] },
      connections: { db: { host: 'db.example.com' }, sf: { account: 'acme-xy12345' } },
      org: { appUrl: 'https://q.acme.com' },
    });
    expect(removed).toEqual([['llm', 'baseUrl'], ['llm', 'providers', 0, 'baseUrl'], ['connections', 'db', 'host'], ['connections', 'sf', 'account']]);
  });
});

describe('redactUrlCredentials', () => {
  it('removes the userinfo of every URL and host in the text, and nothing else', () => {
    const text = [
      'org:',
      '  appUrl: https://admin:hunter2@q.acme.com',
      '  displayName: Acme',
      'llm: { baseUrl: "https://key@llm.example.com/v1", defaultModel: m }',
      'email:',
      '  from: data@acme.com',
      '  smtp:',
      '    host: mailer:hunter2@smtp.example.com',
      '    other: { host: "u:p@smtp2.example.com" }',
      'connections:',
      '  db: { host: postgres://a:b@c@db.example.com:5432/app }',
      '  sf: { account: "svc:pw@acme-xy12345" }',
      'branding:',
      '  logoUrl: https://cdn.example.com/a@2x.png',
    ].join('\n');
    expect(redactUrlCredentials(text)).toBe(
      [
        'org:',
        '  appUrl: https://q.acme.com',
        '  displayName: Acme',
        'llm: { baseUrl: "https://llm.example.com/v1", defaultModel: m }',
        'email:',
        '  from: data@acme.com',
        '  smtp:',
        '    host: smtp.example.com',
        '    other: { host: "smtp2.example.com" }',
        'connections:',
        '  db: { host: postgres://db.example.com:5432/app }',
        '  sf: { account: "acme-xy12345" }',
        'branding:',
        '  logoUrl: https://cdn.example.com/a@2x.png',
      ].join('\n'),
    );
  });

  // Each one a read strips and the URL parser (z.url before credentials were refused) takes: the text must lose it too.
  it.each([
    ['a quote in the password', `org:\n  appUrl: "https://user:pa'ss@app.example.com"\n`, `org:\n  appUrl: "https://app.example.com"\n`],
    ['a double quote in the password', `org:\n  appUrl: 'https://user:pa"ss@app.example.com'\n`, `org:\n  appUrl: 'https://app.example.com'\n`],
    ['a space in the password', 'org:\n  appUrl: https://user:pa ss@app.example.com\n', 'org:\n  appUrl: https://app.example.com\n'],
    ['an escaped "@"', 'org:\n  appUrl: "https://user:pass\\x40app.example.com"\n', 'org:\n  appUrl: "https://app.example.com"\n'],
    ['one slash', 'org:\n  appUrl: https:/user:pw@app.example.com\n', 'org:\n  appUrl: https://app.example.com\n'],
    ['backslashes', 'org:\n  appUrl: https:\\\\user:pw@app.example.com\n', 'org:\n  appUrl: https://app.example.com\n'],
    ['a comma in a host', 'email:\n  smtp:\n    host: us,er:pw@smtp.example.com\n', 'email:\n  smtp:\n    host: smtp.example.com\n'],
    ['a folded host', 'email:\n  smtp:\n    host: >-\n      user:pw@smtp.example.com\n    port: 587\n', 'email:\n  smtp:\n    host: "smtp.example.com"\n    port: 587\n'],
    ['a flow-style host with a space', '{ email: { smtp: { host: "user:p w@smtp.example.com", port: 587 } } }\n', '{ email: { smtp: { host: "smtp.example.com", port: 587 } } }\n'],
  ])('removes them with %s', (_, text, redacted) => {
    expect(redactUrlCredentials(text)).toBe(redacted);
    expect(withoutStoredCredentials(parse(redacted), () => expect.unreachable())).toEqual(withoutStoredCredentials(parse(text), () => {}));
  });
});
