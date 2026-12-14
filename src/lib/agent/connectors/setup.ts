import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import { hostPolicyForOrg, usesDeploymentSettings } from '@/lib/orgs/platform';
import { CONNECTORS, connectorForTool } from './registry';
import type Anthropic from '@anthropic-ai/sdk';
import type { ConnectorSections, ConnectorSetup, ConnectorType, RuntimeToolsContext, SecretResolver } from './types';

// Server-only: which connectors a run gets and the settings their tools read,
// resolved once per run (and per dashboard widget refresh) from the org config.

/**
 * The connectors set up under `stored` (see Connector.health): with a stored
 * config, those its `integrations` enable; with none, those whose env vars are
 * set. Built-in connectors are always on. So are the SQL tools, until
 * warehouse setup (GA plan 3.3) hides them without a connection.
 * `deploymentEnv` false: only `stored` decides (see Connector.health).
 */
export async function enabledConnectors(stored: ConnectorSections | undefined, deploymentEnv: boolean): Promise<Set<ConnectorType>> {
  const health = await Promise.all(CONNECTORS.map(async (c) => [c.type, await c.health(stored, deploymentEnv)] as const));
  return new Set(health.filter(([type, h]) => type === 'snowflake' || h.status === 'ok').map(([type]) => type));
}

/** Whether `tool` belongs to a connector that is on under `setup`. */
export function isToolEnabled(setup: ConnectorSetup, tool: string): boolean {
  const connector = connectorForTool(tool);
  return connector !== undefined && setup.enabled.has(connector.type);
}

/**
 * The run-time tools (Connector.loadTools) of the connectors `setup` enables,
 * for a run of `orgId` on `run.surface` (each connector decides which
 * surfaces get which of its tools). Kept out of loadConnectorSetup, which dashboard
 * widget refreshes call too: only agent runs pay for the round trips.
 */
export async function loadRuntimeTools(setup: ConnectorSetup, orgId: string, run: RuntimeToolsContext): Promise<Anthropic.Tool[]> {
  const lists = await Promise.all(CONNECTORS.filter((c) => c.loadTools && setup.enabled.has(c.type)).map((c) => c.loadTools!(setup, orgId, run)));
  return lists.flat();
}

/**
 * The org's connector setup. Rejects when the stored integrations don't
 * validate. Only the deployment's own org follows the env with nothing stored
 * (src/lib/orgs/platform.ts); another org gets empty sections, so its tools
 * never read the deployment's env or pack.
 */
export async function loadConnectorSetup(
  // Required: a missing org must not fall back to the deployment's (whose env
  // it would read). The eval harness and pack eval cases pass SINGLE_ORG_ID.
  orgId: string,
): Promise<ConnectorSetup> {
  // First, so a call that lost its org throws before reading anything.
  const deploymentEnv = usesDeploymentSettings(orgId);
  // Imported lazily so importing this module doesn't open a pool.
  const { getOrgSection } = await import('@/lib/org-config/current');
  // Defaulted when a config is stored, so undefined means nothing is stored.
  const integrations = await getOrgSection(orgId, 'integrations');
  let config: ConnectorSections | undefined = integrations && {
    integrations,
    // Only read for whether they are set: an invalid one reads as unset, and
    // its own getters report it, rather than taking every connector off.
    warehouse: await unlessInvalid(getOrgSection(orgId, 'warehouse')),
    connections: await unlessInvalid(getOrgSection(orgId, 'connections')),
    catalog: await unlessInvalid(getOrgSection(orgId, 'catalog')),
  };
  if (!config && !deploymentEnv) config = { integrations: parseOrgConfigFiles({}).org.integrations };
  return { config, deploymentEnv, secrets: memoizedSecrets(orgId), hostPolicy: hostPolicyForOrg(orgId), enabled: await enabledConnectors(config, deploymentEnv) };
}

async function unlessInvalid<T>(section: Promise<T>): Promise<T | undefined> {
  try {
    return await section;
  } catch (err) {
    if (err instanceof OrgConfigError) return undefined;
    throw err;
  }
}

// Each secret is read once per setup, so a run doesn't hit the secrets store on
// every tool call, and a rotated secret applies from the next run.
function memoizedSecrets(orgId: string): SecretResolver {
  const values = new Map<string, Promise<string>>();
  return (ref) => {
    let value = values.get(ref);
    if (!value) {
      value = import('@/lib/org-config/secrets').then(({ resolveSecretRef }) => resolveSecretRef(ref, orgId));
      values.set(ref, value);
      // A failure (e.g. a secret not saved yet) is retried on the next call.
      value.catch(() => values.delete(ref));
    }
    return value;
  };
}
