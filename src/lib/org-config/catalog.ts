import { orgConnections, type OrgConnection } from './connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from './connections-schema';
import type { OrgConfig } from './schema';
import type { SqlDialect } from '@/lib/warehouse/types';
import { defaultWarehouseSection, resolveWarehouseSettings } from './warehouse';

// The answer surface: which warehouse objects count as published, reporting-
// grade data. check_data_availability (src/lib/agent/tools/scoping.ts) and
// dashboard certification (src/lib/dashboards/certification-audit.ts) both read
// this one object, so the two can't disagree about where the marts are.
//
// Pure (type-only and pure imports) so both consumers stay import-pure for
// their unit tests; getCatalogScope() is the server-side entry point that loads the
// current org config.
//
// Per connection: the default connection's scope is the top-level
// `catalog`, with the ANSWER_SURFACE_* / built-in fallback in the deployment's own
// org; any other connection's is its own connections.<id>.answerCatalog, and without
// one nothing on it is on the surface.

export interface CatalogScope {
  /** Where database/schemas came from. 'default' = nothing configured them:
   * database is '', so certification finds no mart and scoping fails closed. */
  source: 'org-config' | 'env' | 'default';
  database: string;
  /**
   * Schemas scope checks enumerate (one SHOW per schema). May be empty only when
   * source !== 'org-config'. With listedSchemasOnly, certification accepts only
   * these schemas. Without it, certification does not read this: it accepts any
   * non-excluded schema in `database` (METRICS, LIFECYCLE, ... are reporting
   * marts but not in ANSWER_SURFACE_SCHEMAS), a difference that predates this module
   * and is kept in both modes.
   */
  schemas: string[];
  /**
   * Certification accepts only the schemas in `schemas`: set for engines whose names have no level above
   * the schema (Postgres, Redshift, MySQL, ClickHouse) or attach only one database (MotherDuck), where every two-part
   * name resolves to `database`, so a raw schema would otherwise pass unless excluded. Unset on Snowflake, BigQuery and
   * Databricks. Matched as the engine resolves names (isAnswerSurfaceTable), not case-insensitively.
   */
  listedSchemasOnly?: true;
  /** Database a bare or two-part table name resolves to: the connection's, where it runs. */
  defaultDatabase: string;
  /** Schema a bare table name resolves to: the connection's, where it runs. '' when it isn't known: a bare name is then on no surface. */
  defaultSchema: string;
  excludeSchemas: string[];
  excludeSchemaPrefixes: string[];
  /** Table-name prefixes of dbt models that are never marts (e.g. int_, stg_). */
  dbtOnlyLayers: string[];
}

/** The part of a config the scope reads: a whole OrgConfig, or the stored sections alone. */
export type CatalogConfig = { org: Pick<OrgConfig['org'], 'catalog' | 'warehouse'> & Partial<Pick<OrgConfig['org'], 'connections'>> };

// Fallback values: the behaviour from before org config, until an org config sets
// catalog.answerSurface; the default connection's only. Database and schemas
// come from the ANSWER_SURFACE_* env (the deployment's env), with no built-in
// database: unset, nothing is on the surface. The rest were
// certification-audit.ts constants.
const FALLBACK_DEFAULT_SCHEMA = 'MARTS';
// Ad hoc sandboxes, dbt snapshots/seeds and reverse-ETL exports to other tools.
const FALLBACK_EXCLUDE_SCHEMAS = ['INFORMATION_SCHEMA', 'SANDBOX', 'SNAPSHOTS', 'SEEDS', 'REVERSE_ETL'];
// Personal dbt dev schemas (DBT_<user>).
const FALLBACK_EXCLUDE_SCHEMA_PREFIXES = ['DBT_'];
// No mart is named int_/stg_: the author meant the intermediate/staging layer.
const FALLBACK_DBT_ONLY_LAYERS = ['int_', 'stg_'];

// Snowflake's system schema is never reporting data, whatever the config lists.
export const SYSTEM_SCHEMAS = ['INFORMATION_SCHEMA'];

/**
 * The catalog scope of connection `connectionId` in `cfg`; unset or null, the
 * default connection's. The default's: from catalog.answerSurface when an org
 * config sets it, otherwise the ANSWER_SURFACE_* env + built-in values. The empty config (no
 * saved version) never has answerSurface, so it always takes the fallback.
 * Another connection's: from its own catalog (otherConnectionScope).
 *
 * `deploymentEnv` false (an org other than the deployment's, see
 * src/lib/orgs/platform.ts): neither the env nor the built-in values, which
 * are the deployment's; without an answer surface nothing is on it.
 */
export function resolveCatalogScope(cfg: CatalogConfig | undefined, deploymentEnv: boolean, connectionId?: string | null): CatalogScope {
  const other = connectionId ? otherConnection(cfg, connectionId) : undefined;
  if (other !== undefined) return otherConnectionScope(other);
  const catalog = cfg?.org.catalog;
  const surface = catalog?.answerSurface;
  if (catalog && surface) {
    return configuredScope(catalog, surface, connectionDefaults(cfg, surface, deploymentEnv));
  }

  if (!deploymentEnv) {
    const connection = cfg && defaultWarehouseSection(cfg.org);
    return emptyScope({ defaultDatabase: connection?.database ?? '', defaultSchema: connection?.schema ?? '' });
  }

  const envDatabase = process.env.ANSWER_SURFACE_DATABASE?.trim() ?? '';
  const schemas = (process.env.ANSWER_SURFACE_SCHEMAS?.trim() ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    source: envDatabase ? 'env' : 'default',
    // '' when unset: matches no table (see emptyScope).
    database: envDatabase,
    schemas,
    // Deliberately the earlier behaviour (ANSWER_SURFACE_* + MARTS, not the
    // SNOWFLAKE_* connection); catalog.test.ts pins it against legacyClassify.
    defaultDatabase: envDatabase,
    defaultSchema: FALLBACK_DEFAULT_SCHEMA,
    excludeSchemas: [...FALLBACK_EXCLUDE_SCHEMAS],
    excludeSchemaPrefixes: [...FALLBACK_EXCLUDE_SCHEMA_PREFIXES],
    dbtOnlyLayers: [...FALLBACK_DBT_ONLY_LAYERS],
  };
}

type AnswerSurface = Pick<NonNullable<OrgConfig['org']['catalog']['answerSurface']>, 'database' | 'schemas'>;
type ScopeCatalog = Pick<OrgConfig['org']['catalog'], 'excludeSchemas' | 'excludeSchemaPrefixes' | 'dbtOnlyLayers'>;
type Defaults = { defaultDatabase: string; defaultSchema: string; listedSchemasOnly?: true };

function configuredScope(catalog: ScopeCatalog, surface: AnswerSurface, { defaultDatabase, defaultSchema, listedSchemasOnly }: Defaults): CatalogScope {
  const excludeSchemas = [...catalog.excludeSchemas];
  for (const s of SYSTEM_SCHEMAS) {
    if (!excludeSchemas.some((e) => e.toUpperCase() === s)) excludeSchemas.push(s);
  }
  return {
    source: 'org-config',
    database: surface.database,
    schemas: [...surface.schemas],
    defaultDatabase,
    defaultSchema,
    excludeSchemas,
    excludeSchemaPrefixes: [...catalog.excludeSchemaPrefixes],
    dbtOnlyLayers: [...catalog.dbtOnlyLayers],
    ...(listedSchemasOnly && { listedSchemasOnly }),
  };
}

// database '' matches no table: certification finds nothing on the surface, scoping fails closed.
function emptyScope({ defaultDatabase, defaultSchema }: Defaults): CatalogScope {
  return { source: 'default', database: '', schemas: [], defaultDatabase, defaultSchema, excludeSchemas: [...SYSTEM_SCHEMAS], excludeSchemaPrefixes: [], dbtOnlyLayers: [] };
}

/**
 * Connection `id` of `cfg` when it isn't the default; undefined for the default, null for none `cfg` has. With
 * nothing stored, the SNOWFLAKE_* env connection is the default, and saved SQL names it "warehouse" (W.8).
 */
function otherConnection(cfg: CatalogConfig | undefined, id: string): OrgConnection | null | undefined {
  const connections = cfg ? orgConnections(cfg.org) : [];
  if (connections.length === 0) return id === LEGACY_WAREHOUSE_CONNECTION_ID ? undefined : null;
  const connection = connections.find((c) => c.id === id);
  return connection ? (connection.default ? undefined : connection) : null;
}

/**
 * A connection other than the default: its own catalog, in any org, as neither the ANSWER_SURFACE_* env nor the
 * built-in values describe it. Without an answer surface (or for a connection that isn't there), nothing is on it.
 */
function otherConnectionScope(connection: OrgConnection | null): CatalogScope {
  const catalog = connection?.catalog;
  if (!connection || !catalog?.answerSurface) return emptyScope({ defaultDatabase: '', defaultSchema: '' });
  const surface = catalog.answerSurface;
  // A Snowflake connection's session starts in its configured database and schema.
  const defaults = connection.type === 'snowflake' ? { defaultDatabase: connection.settings.database, defaultSchema: connection.settings.schema } : engineDefaults(connection, surface);
  return configuredScope(catalog, surface, defaults);
}

/** Where another engine than Snowflake resolves bare and two-part names, against the answer surface `surface`. */
function engineDefaults(connection: Exclude<OrgConnection, { type: 'snowflake' }>, surface: AnswerSurface): Defaults {
  if (connection.type === 'spreadsheet') return { defaultDatabase: surface.database, defaultSchema: 'main', listedSchemasOnly: true };
  // MySQL and ClickHouse sessions start in the connection's first database, which the answer surface lists as a schema.
  if (connection.type === 'mysql' || connection.type === 'clickhouse') {
    return { defaultDatabase: surface.database, defaultSchema: connection.settings.databases[0], listedSchemasOnly: true };
  }
  // Databricks statements run in the catalog and first schema (adapters/databricks.ts target()).
  if (connection.type === 'databricks') {
    return { defaultDatabase: connection.settings.catalog, defaultSchema: connection.settings.schemas[0] };
  }
  // A BigQuery job resolves dataset.table in its billing project, which needn't be the surface's (prompts/connections.ts).
  if (connection.type === 'bigquery') return { defaultDatabase: connection.settings.projectId, defaultSchema: '' };
  // Any other engine's session schema isn't set by its adapter (Postgres and Redshift take the role's search_path,
  // BigQuery has no default dataset): '' is unknown, so a bare name is on no surface and the prompts qualify every name.
  // The surface's first schema is not it: a bare name there can read public.orders, not marts.orders.
  // Postgres and Redshift name nothing above their database's schemas, as MySQL and ClickHouse name nothing above their
  // databases; MotherDuck attaches only the connection's database (attach_mode=single), so it reaches nothing above either.
  const listedSchemasOnly = connection.type === 'postgres' || connection.type === 'redshift' || connection.type === 'motherduck';
  return { defaultDatabase: surface.database, defaultSchema: '', ...(listedSchemasOnly && { listedSchemasOnly: true as const }) };
}

/**
 * Bare and two-part names resolve against the connection's defaults, which can
 * differ from the answer-surface database. The pair always comes from one
 * source so a database is never combined with another source's schema.
 */
function connectionDefaults(cfg: CatalogConfig, surface: NonNullable<OrgConfig['org']['catalog']['answerSurface']>, deploymentEnv: boolean): Defaults {
  // The same settings src/lib/warehouse/adapters/snowflake/resolve.ts builds the live connection from.
  const settings = resolveWarehouseSettings(cfg, deploymentEnv);
  if (settings.source === 'org-config') {
    return { defaultDatabase: settings.connection.database, defaultSchema: settings.connection.schema };
  }
  const envDatabase = settings.database?.trim();
  if (envDatabase) {
    // PUBLIC is Snowflake's session default when a database is set without a schema.
    return { defaultDatabase: envDatabase, defaultSchema: settings.schema?.trim() || 'PUBLIC' };
  }
  const connection = cfg.org.connections ? orgConnections(cfg.org).find((c) => c.default) : undefined;
  if (connection && connection.type !== 'snowflake') return engineDefaults(connection, surface);
  // SNOWFLAKE_SCHEMA alone is ignored: the connection has no current database.
  return { defaultDatabase: surface.database, defaultSchema: surface.defaultSchema ?? surface.schemas[0] };
}

/** Server-only: the scope of connection `connectionId` (unset or null: the default) in the org's current config (cached, NOTIFY-invalidated). */
export async function getCatalogScope(orgId: string, connectionId?: string | null): Promise<CatalogScope> {
  // Imported lazily so this module doesn't pull in the DB/LISTEN client.
  const { getOrgSection } = await import('./current');
  // Only the sections it reads, so another section that doesn't validate can't stop scope checks.
  const [catalog, warehouse, connections] = await Promise.all([
    getOrgSection(orgId, 'catalog'),
    getOrgSection(orgId, 'warehouse'),
    getOrgSection(orgId, 'connections'),
  ]);
  const { usesDeploymentSettings } = await import('@/lib/orgs/platform');
  return resolveCatalogScope(catalog && { org: { catalog, warehouse, connections } }, usesDeploymentSettings(orgId), connectionId);
}

/**
 * Whether a fully resolved DATABASE.SCHEMA.TABLE, read as `dialect` SQL, is on the answer surface.
 * Case-insensitive, except the listedSchemasOnly allow-list: identifiers arrive folded as their engine folds them,
 * config may be in either case.
 */
export function isAnswerSurfaceTable(scope: CatalogScope, db: string, schema: string, table: string, dialect: SqlDialect = 'snowflake'): boolean {
  const u = (s: string) => s.toUpperCase();
  // On an allow-list a looser match accepts more, so a schema matches as the engine resolves it. Postgres, Redshift,
  // MySQL and ClickHouse arrive with unquoted names folded and quoted ones as written, and the engine tells "MARTS"
  // (quoted on Postgres, or unquoted on MySQL/ClickHouse) from marts: exact (Redshift folds a quoted name too unless
  // enable_case_sensitive_identifier is on, so there exact can only reject more). Snowflake's arrive upper-cased, and
  // DuckDB resolves every name case-insensitively, quoted or not: either case. Excludes only reject, so stay loose.
  const listed = dialect === 'snowflake' || dialect === 'duckdb' ? u : (s: string) => s;
  // No surface (emptyScope): a two-part name resolved against an unknown ('') default database would match it.
  if (!schema || !scope.database) return false;
  if (u(db) !== u(scope.database)) return false;
  if (scope.listedSchemasOnly && !scope.schemas.some((s) => listed(s) === listed(schema))) return false;
  if (scope.excludeSchemas.some((s) => u(s) === u(schema))) return false;
  if (scope.excludeSchemaPrefixes.some((p) => u(schema).startsWith(u(p)))) return false;
  if (scope.dbtOnlyLayers.some((p) => u(table).startsWith(u(p)))) return false;
  return true;
}
