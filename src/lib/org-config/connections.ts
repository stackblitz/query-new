import type { ConnectionSettings, ConnectionType } from '../warehouse/settings';
import type { ControlPlane } from '../warehouse/settings/control-plane';
import { CONNECTION_COMMON_KEYS, LEGACY_WAREHOUSE_CONNECTION_ID, type ConnectionCatalog } from './connections-schema';
import type { OrgYaml } from './schema';

// An org's connections as one list, whichever section holds them
// (W.6): `connections`, or the legacy `warehouse` section read as the one
// connection "warehouse". Pure (no DB, no env), so it can be tested on
// parsed configs; src/lib/warehouse/connections.ts resolves them for an org.

/** Display name of the connection the legacy `warehouse` section reads as. */
export const LEGACY_WAREHOUSE_CONNECTION_LABEL = 'Warehouse';

interface ConnectionFields {
  /** The `connections` key: fixed once saved. */
  id: string;
  label: string;
  description?: string;
  default: boolean;
  enabled: boolean;
  /** false: /api/health skips this connection without connecting. Unset is true. */
  healthCheck?: boolean;
  /** Where /api/health reads the compute's state instead of connecting. Holds a secret reference, never a value. */
  controlPlane?: ControlPlane;
  /** Its own catalog, `answerCatalog`; read only when it isn't the default, whose catalog is the top-level one. */
  catalog?: ConnectionCatalog;
}

/** A connection with its engine settings, which hold secret references, never values. */
export type OrgConnection = { [T in ConnectionType]: ConnectionFields & { type: T; settings: ConnectionSettings<T> } }[ConnectionType];

const COMMON = new Set<string>(CONNECTION_COMMON_KEYS);

/**
 * The connections `org` configures, in file order. Saving refuses `connections`
 * and `warehouse` together (OrgYamlSchema); a stored version with both reads
 * `connections`. With neither, none: the SNOWFLAKE_* env fallback stays with
 * src/lib/warehouse/adapters/snowflake/resolve.ts.
 */
export function orgConnections(org: Partial<Pick<OrgYaml, 'connections' | 'warehouse'>>): OrgConnection[] {
  if (org.connections) {
    return Object.entries(org.connections).map(([id, entry]) => {
      const settings = Object.fromEntries(Object.entries(entry).filter(([key]) => !COMMON.has(key)));
      return {
        id,
        type: entry.type,
        label: entry.label,
        ...(entry.description !== undefined && { description: entry.description }),
        default: entry.default,
        enabled: entry.enabled,
        ...(entry.healthCheck !== undefined && { healthCheck: entry.healthCheck }),
        ...(entry.controlPlane !== undefined && { controlPlane: entry.controlPlane }),
        ...(entry.answerCatalog !== undefined && { catalog: entry.answerCatalog }),
        settings,
      } as OrgConnection;
    });
  }
  if (org.warehouse) {
    const { type, ...settings } = org.warehouse;
    return [{ id: LEGACY_WAREHOUSE_CONNECTION_ID, type, label: LEGACY_WAREHOUSE_CONNECTION_LABEL, default: true, enabled: true, settings }];
  }
  return [];
}
