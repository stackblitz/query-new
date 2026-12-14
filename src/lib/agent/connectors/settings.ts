import { createHash } from 'node:crypto';
import { guardedFetch, type FetchLike } from '@/lib/net/guarded-fetch';
import { TENANT_HOST_POLICY } from '@/lib/net/host-policy';
import { getDeclaredPackConfig } from '@/lib/org-config/pack';
import type { SecretRef } from '@/lib/org-config/schema';
import { noteSecretRead } from './secret-redaction';
import type { ConnectorSettings, ConnectorSetup, IntegrationKey, IntegrationsSection } from './types';

// How a connector's tools read their settings and build their clients. Pure
// (no DB): the run resolves the settings (setup.ts) and passes them in.

/**
 * The `key` integration's settings for a tool call. Throws when a stored config
 * has the integration absent or off: executeTool never runs such a connector's
 * tools, and the env must not stand in for a config that turned it off.
 */
export function connectorSettings<K extends IntegrationKey>(setup: ConnectorSetup, key: K): ConnectorSettings<K> {
  // The env is the deployment org's (src/lib/orgs/platform.ts); loadConnectorSetup never leaves another org's config unset.
  if (!setup.config && setup.deploymentEnv) return { source: 'env' };
  const config = setup.config?.integrations[key];
  if (!config?.enabled) throw new Error(`The ${key} integration is not enabled in the org config`);
  return { source: 'org-config', config: config as NonNullable<IntegrationsSection[K]>, secrets: setup.secrets, hostPolicy: setup.hostPolicy };
}

/**
 * fetch for a URL the integration's settings name: with a stored config, the
 * host must pass the org's host policy before every request and redirects are
 * refused. The vendor's own hosts skip the address check (no admin
 * picks what they resolve to), never the redirect refusal. Plain fetch with no
 * stored config: the deployment's env names the URL.
 */
export function connectorFetch<K extends IntegrationKey>(settings: ConnectorSettings<K>, isVendorHost: (host: string) => boolean = () => false): FetchLike {
  // Late-bound, so a test's stubbed global fetch applies.
  const plain: FetchLike = (input, init) => fetch(input, init);
  if (settings.source !== 'org-config') return plain;
  return guardedFetch(settings.hostPolicy ?? TENANT_HOST_POLICY, { exempt: isVendorHost });
}

/**
 * A credential: the section's secret reference (`ref` picks it) when a config
 * is stored, else the env var the tool has always read. Errors name the
 * variable, never a value. Noted for withoutReadSecrets, from either source.
 */
export async function connectorSecret<K extends IntegrationKey>(
  settings: ConnectorSettings<K>,
  ref: (config: NonNullable<IntegrationsSection[K]>) => SecretRef | undefined,
  envName: string,
): Promise<string> {
  if (settings.source === 'env') {
    const value = process.env[envName];
    if (!value) throw new Error(`${envName} environment variable is not set`);
    noteSecretRead(value);
    return value;
  }
  const secretRef = ref(settings.config);
  // The schema requires it on an enabled integration; this is the type's view.
  if (!secretRef) throw new Error('The integration has no secret reference in the org config');
  const value = await settings.secrets(secretRef);
  noteSecretRead(value);
  return value;
}

/**
 * With no stored config, the `key` section of the pack the deployment declares
 * (ORG_CONFIG_PACK): the config the prompt text renders from in that window
 * (getPromptConfig). Supplies the settings that never had an env var (Front's
 * inboxes, Linear's request label), so the tools and the prompt agree.
 */
export function declaredPackSettings<K extends IntegrationKey>(key: K): IntegrationsSection[K] | undefined {
  return getDeclaredPackConfig()?.org.integrations[key];
}

/**
 * The key a client built from these settings is cached under: a SHA-256
 * digest, so the key holds no secret, while a change to the settings or a
 * rotated secret value gets a new client.
 */
export function clientKey(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** A connector's cached client and the key it was built under. */
export interface ClientSlot<T> {
  slot?: { key: string; client: T };
}

/**
 * The client `holder` caches under `key`, or a new one from `create` that
 * replaces it. One client per connector: the config only ever has one set of
 * settings for it.
 */
export function cachedClient<T>(holder: ClientSlot<T>, key: string, create: () => T): T {
  if (holder.slot?.key === key) return holder.slot.client;
  const client = create();
  holder.slot = { key, client };
  return client;
}
