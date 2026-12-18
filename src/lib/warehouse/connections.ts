import { LEGACY_WAREHOUSE_CONNECTION_LABEL, orgConnections, type OrgConnection } from '@/lib/org-config/connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import { connectionSecretRefs, type ConnectionSettings, type ConnectionType } from './settings';
import type { ControlPlane } from './settings/control-plane';
import type { WarehouseAdapter } from './types';

// Server-only: an org's connections (W.6) with their adapter and
// resolved secrets, for the callers that move onto connections (the agent
// tools in W.9, saved SQL in W.8, Settings → Databases in W.10). Today's SQL
// path doesn't call this: src/lib/warehouse/adapters/snowflake/resolve.ts connects to the default
// (or a named) Snowflake connection from the same orgConnections, keeping its
// pooled logins, error messages and the SNOWFLAKE_* env fallback.
//
// Every call is for one org: its stored config, and its own "secret:" store
// ("env:" refs only in the deployment's own org, as resolveSecretRef enforces).

/** A connection that can't be used: disabled, or a secret that doesn't resolve. Never carries a secret value. */
export class ConnectionUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConnectionUnavailableError';
  }
}

/** What a list shows: no settings or control plane, so no secret references either, and no catalog. */
export type ConnectionSummary = Omit<OrgConnection, 'settings' | 'controlPlane' | 'catalog'>;

export type ResolvedConnection = {
  [T in ConnectionType]: Extract<OrgConnection, { type: T }> & {
    adapter: WarehouseAdapter<ConnectionSettings<T>>;
    /** The values of the settings' secret references, keyed by role as adapter.connect takes them. */
    secrets: Record<string, string>;
  };
}[ConnectionType];

// Imported on use, so resolving a Snowflake connection doesn't load seven other drivers.
export const ADAPTERS: { [T in ConnectionType]: () => Promise<WarehouseAdapter<ConnectionSettings<T>>> } = {
  snowflake: async () => (await import('./adapters/snowflake')).snowflakeAdapter,
  postgres: async () => (await import('./adapters/postgres')).postgresAdapter,
  redshift: async () => (await import('./adapters/redshift')).redshiftAdapter,
  bigquery: async () => (await import('./adapters/bigquery')).bigqueryAdapter,
  databricks: async () => (await import('./adapters/databricks')).databricksAdapter,
  clickhouse: async () => (await import('./adapters/clickhouse')).clickhouseAdapter,
  motherduck: async () => (await import('./adapters/motherduck')).motherDuckAdapter,
  spreadsheet: async () => (await import('./adapters/spreadsheet')).spreadsheetAdapter,
  mysql: async () => (await import('./adapters/mysql')).mysqlAdapter,
};

/**
 * The org's stored connections, and whether a `connections` section holds them.
 * Throws OrgConfigError when the section holding them doesn't validate.
 */
async function storedConnections(orgId: string): Promise<{ connections: OrgConnection[]; fromConnectionsSection: boolean }> {
  // Imported lazily, as in snowflake/resolve.ts, so importing this module doesn't open the DB/LISTEN client.
  const { getOrgSection } = await import('@/lib/org-config/current');
  const [connections, warehouse] = await Promise.all([getOrgSection(orgId, 'connections'), getOrgSection(orgId, 'warehouse')]);
  return { connections: orgConnections({ connections, warehouse }), fromConnectionsSection: connections !== undefined };
}

/** The org's enabled connections, default first, without settings or secrets. */
export async function listConnections(orgId: string): Promise<ConnectionSummary[]> {
  return (await storedConnections(orgId)).connections
    .filter((c) => c.enabled)
    .sort((a, b) => Number(b.default) - Number(a.default))
    .map(({ settings: _settings, controlPlane: _controlPlane, catalog: _catalog, ...summary }) => summary);
}

/**
 * Every connection the org's SQL may name, disabled ones too, without settings
 * or secrets: what portable dashboards describe and match (W.8). With nothing
 * stored, the deployment's own org has the SNOWFLAKE_* env fallback, as
 * snowflake/resolve.ts's selectConnection reads it; another org has none.
 */
export async function listPortableConnections(orgId: string): Promise<ConnectionSummary[]> {
  // Imported lazily, as in storedConnections.
  const { getOrgSection } = await import('@/lib/org-config/current');
  const { usesDeploymentSettings } = await import('@/lib/orgs/platform');
  const [connections, warehouse] = await Promise.all([getOrgSection(orgId, 'connections'), getOrgSection(orgId, 'warehouse')]);
  if (!connections && !warehouse) {
    return usesDeploymentSettings(orgId)
      ? [{ id: LEGACY_WAREHOUSE_CONNECTION_ID, type: 'snowflake', label: LEGACY_WAREHOUSE_CONNECTION_LABEL, default: true, enabled: true }]
      : [];
  }
  return orgConnections({ connections, warehouse }).map(({ settings: _settings, controlPlane: _controlPlane, catalog: _catalog, ...summary }) => summary);
}

/**
 * The org's connection `id` with its adapter and resolved secrets; null when
 * the org has no such connection. Throws ConnectionUnavailableError, naming the
 * connection (and the reference, never its value), when it is disabled or a
 * secret doesn't resolve.
 */
export async function getConnection(orgId: string, id: string): Promise<ResolvedConnection | null> {
  const connection = (await storedConnections(orgId)).connections.find((c) => c.id === id);
  if (!connection) return null;
  if (!connection.enabled) throw new ConnectionUnavailableError(`Connection "${id}" is disabled`);
  return resolveConnection(orgId, connection);
}

/**
 * The org's default connection, resolved as getConnection does; null when it
 * configures none. Throws ConnectionUnavailableError when a `connections`
 * section has no default: saving requires one, so a read left it out (a type
 * this build doesn't know), and no other connection stands in for it.
 */
export async function getDefaultConnection(orgId: string): Promise<ResolvedConnection | null> {
  const { connections, fromConnectionsSection } = await storedConnections(orgId);
  const connection = connections.find((c) => c.default);
  if (connection) return resolveConnection(orgId, connection);
  if (fromConnectionsSection) {
    throw new ConnectionUnavailableError(
      'No default connection: the stored default is of a type this build does not know (a newer build saved it), so it is left out. Name a connection, or save a default this build knows.',
    );
  }
  return null;
}

/**
 * The default connection's control plane, with no secret resolved:
 * where /api/health reads its compute state instead of connecting. null when
 * the org has no default or the default sets none.
 */
export async function getDefaultControlPlane(orgId: string): Promise<{ id: string; controlPlane: ControlPlane } | null> {
  const connection = (await storedConnections(orgId)).connections.find((c) => c.default);
  return connection?.controlPlane ? { id: connection.id, controlPlane: connection.controlPlane } : null;
}

async function resolveConnection(orgId: string, connection: OrgConnection): Promise<ResolvedConnection> {
  const refs = connectionSecretRefs(connection.type, connection.settings);
  const [adapter, values] = await Promise.all([
    ADAPTERS[connection.type](),
    Promise.all(Object.values(refs).map((ref) => resolveConnectionSecret(orgId, connection.id, ref))),
  ]);
  const secrets = Object.fromEntries(Object.keys(refs).map((role, i) => [role, values[i]]));
  return { ...connection, adapter, secrets } as ResolvedConnection;
}

/** The value of `ref` in `orgId`'s store; ConnectionUnavailableError naming connection `id` and the reference, never a value. */
export async function resolveConnectionSecret(orgId: string, id: string, ref: string): Promise<string> {
  // Imported lazily so importers of this module don't pull in the DB client.
  const { OrgSecretError, resolveSecretRef } = await import('@/lib/org-config/secrets');
  try {
    return await resolveSecretRef(ref, orgId);
  } catch (error) {
    // As in snowflake/resolve.ts: OrgSecretError names the reference, never a value; anything else is summarised.
    const reason = error instanceof OrgSecretError ? error.message : `secret reference "${ref}" could not be resolved`;
    throw new ConnectionUnavailableError(`Connection "${id}": ${reason}`, { cause: error });
  }
}
