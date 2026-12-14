import { hostNameRefusal, type HostPolicy } from '@/lib/net/host-policy';
import { pgHostToCheck } from '@/lib/net/pg-connection-host';
import { connectionHost } from '@/lib/warehouse/settings';
import { orgConnections } from './connections';
import type { OrgConfigIssue } from './loader';
import { PACK_INTEGRATIONS, type OrgConfig } from './schema';

/**
 * The hosts in org.yaml that query.new sends requests to and an admin picks,
 * each refused by `policy` (hostPolicyForOrg(orgId)) by its name
 * alone, so the admin hears it on save. The requests check the resolved
 * addresses as well. Every connection's host is checked, disabled ones too:
 * enabling one later is a save without a host change. The URLs held in
 * secrets (a pack integration's secretUrl) aren't in org.yaml:
 * secretUrlHostIssues.
 */
export function outboundHostIssues(org: OrgConfig['org'], policy: HostPolicy): OrgConfigIssue[] {
  const targets: [path: string, url: string | undefined][] = [
    ['llm.baseUrl', org.llm?.baseUrl],
    ...(org.llm?.providers ?? []).map((p, i): [string, string | undefined] => [`llm.providers[${i}].baseUrl`, p.baseUrl]),
    ...org.auth.providers.map((p, i): [string, string | undefined] => [`auth.providers[${i}].issuer`, p.type === 'oidc' ? p.issuer : undefined]),
    ['integrations.sentry.apiUrl', org.integrations.sentry?.enabled ? org.integrations.sentry.apiUrl : undefined],
    ['integrations.incidentIo.apiUrl', org.integrations.incidentIo?.enabled ? org.integrations.incidentIo.apiUrl : undefined],
    ...(org.integrations.mcp?.servers ?? []).map((s, i): [string, string | undefined] => [`integrations.mcp.servers[${i}].url`, s.url]),
  ];
  const issues: OrgConfigIssue[] = [];
  for (const [path, url] of targets) {
    if (!url || !URL.canParse(url)) continue;
    const refusal = hostNameRefusal(new URL(url).hostname, policy);
    if (refusal) issues.push({ file: 'org.yaml', path, message: refusal.message });
  }
  for (const connection of org.connections ? orgConnections(org) : []) {
    const { host, key } = connectionHost(connection.type, connection.settings);
    const refusal = host && hostNameRefusal(host, policy);
    if (refusal) issues.push({ file: 'org.yaml', path: `connections.${connection.id}.${key}`, message: refusal.message });
  }
  const smtpHost = org.email?.provider === 'smtp' ? org.email.smtp?.host : undefined;
  const smtpRefusal = smtpHost && hostNameRefusal(smtpHost, policy);
  if (smtpRefusal) issues.push({ file: 'org.yaml', path: 'email.smtp.host', message: smtpRefusal.message });
  return issues;
}

/** The host a secret-held URL connects to, by its kind (PackIntegration.secretUrl), throwing what `policy` refuses besides the host. */
const SECRET_URL_HOSTS: Record<'url' | 'postgres', (value: string, policy: HostPolicy) => string | null> = {
  url: (url) => (URL.canParse(url) ? new URL(url).hostname : null),
  postgres: pgHostToCheck,
};

/** The integrations whose outbound URL is held in a secret: the field naming it, and the host its value connects to. */
function secretUrlTarget(name: string): { field: string; host: (value: string, policy: HostPolicy) => string | null } | undefined {
  const secretUrl = Object.hasOwn(PACK_INTEGRATIONS, name) ? PACK_INTEGRATIONS[name].secretUrl : undefined;
  return secretUrl && { field: secretUrl.field, host: SECRET_URL_HOSTS[secretUrl.host] };
}

/**
 * For integration `name`'s settings as Settings → Connectors saves them: the
 * secret-held URL's host, refused by `policy` by name alone. A
 * secret that isn't set yet (`resolve` gives null) is skipped, and the value
 * can be rotated later without a config save, so the connector checks the
 * resolved addresses again whenever it connects. Paths are the settings' own field names.
 */
export async function secretUrlHostIssues(
  name: string,
  settings: Record<string, unknown>,
  policy: HostPolicy,
  resolve: (ref: string) => Promise<string | null>,
): Promise<{ path: string; message: string }[]> {
  const target = secretUrlTarget(name);
  const ref = target && settings.enabled !== false ? settings[target.field] : undefined;
  if (!target || typeof ref !== 'string') return [];
  const value = await resolve(ref);
  if (value === null) return [];
  let host: string | null;
  try {
    host = target.host(value, policy);
  } catch (error) {
    return [{ path: target.field, message: `The value of ${ref} ${(error as Error).message}` }];
  }
  if (host === null) return [{ path: target.field, message: `The value of ${ref} names no host.` }];
  const refusal = hostNameRefusal(host, policy);
  return refusal ? [{ path: target.field, message: `The value of ${ref}: ${refusal.message}` }] : [];
}
