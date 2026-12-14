import { describe, expect, it, vi } from 'vitest';
import { TENANT_HOST_POLICY } from '@/lib/net/host-policy';
import { outboundHostIssues, secretUrlHostIssues } from './outbound-hosts';
import { OrgYamlSchema } from './schema';

// exampleDb's secret holds a Postgres URL, exampleApi's an http(s) one.
vi.mock('#org-pack/connector-config', () => import('./__fixtures__/example-pack-config'));

const DEPLOYMENT = { allowPrivate: true };
const secrets = (value: string) => async (): Promise<string | null> => value;

describe('secretUrlHostIssues', () => {
  it("refuses a tenant's private database host, and lets the deployment org use it", async () => {
    const settings = { enabled: true, connectionStringRef: 'secret:CUR' };
    expect(await secretUrlHostIssues('exampleDb', settings, TENANT_HOST_POLICY, secrets('postgres://ro@10.0.0.5/cur'))).toEqual([
      { path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR: "10\.0\.0\.5" is a private network address/) },
    ]);
    expect(await secretUrlHostIssues('exampleDb', settings, DEPLOYMENT, secrets('postgres://ro@10.0.0.5/cur'))).toEqual([]);
  });

  it('refuses a connection string that names no host: pg would fall back to the deployment database', async () => {
    const issues = await secretUrlHostIssues('exampleDb', { enabled: true, connectionStringRef: 'secret:CUR' }, DEPLOYMENT, secrets('postgres://ro:pw@/cur'));
    expect(issues).toEqual([{ path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR names no host, so pg would connect to the deployment's own database/) }]);
  });

  it('refuses a connection string that names no user or database, for every org: pg would fill them from the server', async () => {
    const settings = { enabled: true, connectionStringRef: 'secret:CUR' };
    for (const policy of [TENANT_HOST_POLICY, DEPLOYMENT]) {
      expect(await secretUrlHostIssues('exampleDb', settings, policy, secrets('postgres://cur.acme.com'))).toEqual([
        { path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR names no user or database, so pg would fill them from query\.new's own server/) },
      ]);
      expect(await secretUrlHostIssues('exampleDb', settings, policy, secrets('postgres://ro:pw@cur.acme.com'))).toEqual([
        { path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR names no database, so pg would fill it/) },
      ]);
    }
  });

  it('refuses an ssl string pg would throw on while starting TLS, for every org', async () => {
    const settings = { enabled: true, connectionStringRef: 'secret:CUR' };
    for (const policy of [TENANT_HOST_POLICY, DEPLOYMENT]) {
      expect(await secretUrlHostIssues('exampleDb', settings, policy, secrets('postgres://ro@cur.acme.com/cur?ssl=require'))).toEqual([
        { path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR sets ssl="require", which pg can't use \(it would throw while starting TLS\)/) },
      ]);
    }
  });

  it('checks the host pg dials: the last of repeated host parameters, or ?host= with no URL host', async () => {
    const settings = { enabled: true, connectionStringRef: 'secret:CUR' };
    expect(await secretUrlHostIssues('exampleDb', settings, DEPLOYMENT, secrets('postgres://ro@cur.acme.com/cur?host=cur.acme.com&host=169.254.169.254'))).toEqual([
      { path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR: "169\.254\.169\.254" is a loopback, link-local, cloud metadata/) },
    ]);
    expect(await secretUrlHostIssues('exampleDb', settings, TENANT_HOST_POLICY, secrets('postgres://ro@/cur?host=cur.acme.com'))).toEqual([]);
  });

  it('refuses a nested connectionString on save, for every org: pg would parse it again over the checked host', async () => {
    const settings = { enabled: true, connectionStringRef: 'secret:CUR' };
    const url = 'postgres://ro@cur.acme.com/cur?connectionString=postgres%3A%2F%2Fro%4010.0.0.5%2Fcur';
    for (const policy of [TENANT_HOST_POLICY, DEPLOYMENT]) {
      expect(await secretUrlHostIssues('exampleDb', settings, policy, secrets(url))).toEqual([
        { path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR sets connectionString, which query\.new doesn't pass to pg/) },
      ]);
    }
  });

  it("refuses a tenant's TLS file parameters on save, as the connector does when it connects, and leaves them to the deployment org", async () => {
    const settings = { enabled: true, connectionStringRef: 'secret:CUR' };
    const url = 'postgres://ro@cur.acme.com/cur?sslmode=verify-full&sslrootcert=&sslrootcert=/ca.pem';
    expect(await secretUrlHostIssues('exampleDb', settings, TENANT_HOST_POLICY, secrets(url))).toEqual([
      { path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR sets sslrootcert, which pg reads as a file on query\.new's server/) },
    ]);
    expect(await secretUrlHostIssues('exampleDb', settings, DEPLOYMENT, secrets(url))).toEqual([]);
  });

  it("checks an http(s) URL by name too, and leaves public hosts and other integrations alone", async () => {
    const api = { enabled: true, urlRef: 'secret:API', keyRef: 'secret:K' };
    expect(await secretUrlHostIssues('exampleApi', api, TENANT_HOST_POLICY, secrets('https://api.internal'))).toMatchObject([{ path: 'urlRef' }]);
    expect(await secretUrlHostIssues('exampleApi', api, TENANT_HOST_POLICY, secrets('https://api.example.com'))).toEqual([]);
    expect(await secretUrlHostIssues('linear', { apiKeyRef: 'secret:L' }, TENANT_HOST_POLICY, secrets('http://localhost'))).toEqual([]);
  });

  it('skips a secret that is not set yet: the connector checks it when used', async () => {
    expect(await secretUrlHostIssues('exampleDb', { enabled: true, connectionStringRef: 'secret:CUR' }, TENANT_HOST_POLICY, async () => null)).toEqual([]);
  });
});

describe('outboundHostIssues: MCP servers', () => {
  it("refuses each MCP server URL the org's policy refuses, by its path", () => {
    const org = OrgYamlSchema.parse({
      integrations: { mcp: { servers: [{ name: 'Public', url: 'https://mcp.acme.com/mcp' }, { name: 'Internal', url: 'https://10.0.0.7/mcp', enabled: false }] } },
    });
    expect(outboundHostIssues(org, TENANT_HOST_POLICY)).toEqual([
      { file: 'org.yaml', path: 'integrations.mcp.servers[1].url', message: expect.stringMatching(/private network address/) },
    ]);
    expect(outboundHostIssues(org, DEPLOYMENT)).toEqual([]);
  });
});
