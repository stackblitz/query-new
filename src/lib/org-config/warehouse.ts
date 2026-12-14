import { orgConnections, type OrgConnection } from './connections';
import type { OrgConfig } from './schema';

// The warehouse connection's non-secret settings, from one source: the live
// connection (src/lib/warehouse/adapters/snowflake/resolve.ts) and the defaults bare table names
// resolve against (catalog.ts) both read this, so they can't disagree about
// which database and schema the connection is in.
//
// Pure (no DB, no side effects) so catalog.ts stays import-pure for its unit tests.
// The env variant carries SNOWFLAKE_TOKEN / SNOWFLAKE_PASSWORD so the whole env
// fallback is read here; server-only, never return these settings to a client.

export type WarehouseSection = NonNullable<OrgConfig['org']['warehouse']>;

export type WarehouseSettings =
  | { source: 'org-config'; connection: WarehouseSection }
  | {
      /** Nothing stored (no warehouse, no connections): the SNOWFLAKE_* env, for the migration window. */
      source: 'env';
      account?: string;
      username?: string;
      warehouse?: string;
      database?: string;
      schema?: string;
      token?: string;
      password?: string;
    };

/** The part of a config the warehouse settings read: a whole OrgConfig, or the stored sections alone. */
export type WarehouseConfig = { org: Pick<OrgConfig['org'], 'warehouse'> & Partial<Pick<OrgConfig['org'], 'connections'>> };

/**
 * A Snowflake connection's settings as the `warehouse` section they read as
 * (`type` first, as WarehouseSectionSchema orders it, so warehouseConnectionId
 * digests the same keys); undefined for another engine.
 */
export function snowflakeSection(connection: OrgConnection): WarehouseSection | undefined {
  return connection.type === 'snowflake' ? { type: connection.type, ...connection.settings } : undefined;
}

/**
 * The Snowflake section the SQL path connects with: `warehouse`, or
 * the default of `connections` when that holds them. Undefined with neither, or
 * when the default is another engine: the SQL tools run on Snowflake only.
 */
export function defaultWarehouseSection(org: WarehouseConfig['org']): WarehouseSection | undefined {
  if (!org.connections) return org.warehouse;
  const connection = orgConnections(org).find((c) => c.default);
  return connection && snowflakeSection(connection);
}

/**
 * Whether `settings` name a warehouse to connect to: a warehouse section, or
 * enough SNOWFLAKE_* env to log in. A configuration check, not a login: the
 * secret isn't resolved. Agrees with resolveWarehouseCredentials returning
 * credentials (src/lib/warehouse/adapters/snowflake/resolve.test.ts pins that).
 */
export function hasWarehouseConnection(settings: WarehouseSettings): boolean {
  if (settings.source === 'org-config') return true;
  return Boolean(settings.account && settings.username && (settings.token || settings.password));
}

/**
 * The default warehouse section of `cfg` (defaultWarehouseSection) when it has
 * one, otherwise the SNOWFLAKE_* env (raw, as the connection has always read
 * it). Pass the config only when it is a saved version; the empty config never
 * has a warehouse section anyway. `deploymentEnv` false (an org other than the
 * deployment's, see src/lib/orgs/platform.ts), or a stored `connections`
 * section whose default isn't Snowflake: no env, so the env variant is empty.
 */
export function resolveWarehouseSettings(cfg: WarehouseConfig | undefined, deploymentEnv: boolean): WarehouseSettings {
  const connection = cfg && defaultWarehouseSection(cfg.org);
  if (connection) return { source: 'org-config', connection };
  if (!deploymentEnv || cfg?.org.connections) return { source: 'env' };
  return {
    source: 'env',
    account: process.env.SNOWFLAKE_ACCOUNT,
    username: process.env.SNOWFLAKE_USERNAME,
    warehouse: process.env.SNOWFLAKE_WAREHOUSE,
    database: process.env.SNOWFLAKE_DATABASE,
    schema: process.env.SNOWFLAKE_SCHEMA,
    token: process.env.SNOWFLAKE_TOKEN,
    password: process.env.SNOWFLAKE_PASSWORD,
  };
}
