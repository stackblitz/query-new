// The catalog (org.yaml `catalog`) as the prompt sections use it: the
// answer-surface database and its schemas, the dbt-only layers, the
// non-reporting schemas. Sections render these only from the config and leave
// out what it doesn't set, as ./semantic.ts does for the semantic layer.

import { resolveCatalogScope, SYSTEM_SCHEMAS, type CatalogScope } from '@/lib/org-config/catalog';
import type { OrgConfig } from '@/lib/org-config/schema';
import { orgBeforePicks, pickedDefaultCatalog, pickedWithoutOrgDefault } from '@/lib/warehouse/run-connections';
import { preferredCube, qualifierOf } from './semantic';
import type { PromptConfig } from './types';
import { hasSnowflakeConnection, promptDialect } from './dialect';

const same = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/** `a`, `a and b`, `a, b and c` (`a, b, and c` with `oxford`). */
export function andList(items: string[], conjunction = 'and', oxford = false): string {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')}${oxford && items.length > 2 ? ',' : ''} ${conjunction} ${items.at(-1)}`;
}

/**
 * Whether the conversation `cfg` renders for sees the tables the config names without a connection: the catalog's
 * (its join examples say where they run, joinExamplesInView), and semantic.yaml's product, sibling and closed-book
 * tables. Until W.6 gives them one they are the org's default's, where the catalog's names resolve
 * (org-config/catalog.ts), so not in one limited to picks that leave the default out.
 */
export function orgDefaultInView(cfg: PromptConfig): boolean {
  return !pickedWithoutOrgDefault(cfg?.org);
}

/**
 * The catalog the prompts describe: the top-level one, the org's default's. Where orgDefaultInView is false, the
 * conversation's default's own (pickedDefaultCatalog), with the top-level keys that describe the whole
 * org (dataFlow, joinExamples, upstreamSources), as Make default leaves them; else none. Undefined without a config.
 */
export function promptCatalog(cfg: PromptConfig): OrgConfig['org']['catalog'] | undefined {
  if (!cfg) return undefined;
  if (orgDefaultInView(cfg)) return cfg.org.catalog;
  const own = pickedDefaultCatalog(cfg.org)?.catalog;
  if (!own) return undefined;
  const { dataFlow, joinExamples, upstreamSources } = cfg.org.catalog;
  return { ...own, ...(dataFlow !== undefined && { dataFlow }), joinExamples, upstreamSources };
}

/** The answer-surface database, as the prompts name it. */
export interface Marts {
  /** As configured, e.g. ANALYTICS. */
  database: string;
  /** Where the primary models live, e.g. MARTS. */
  defaultSchema: string;
  /** Where to start looking, e.g. analytics.marts.* (reporting.* where a table's name is database.table: MySQL, ClickHouse). */
  start: string;
  /** Every reporting schema, in the order the prompts list them. */
  schemas: string[];
}

// Engines whose tables are named database.table: the surface's schemas are their databases, with nothing above them.
const TWO_PART_DIALECTS: ReadonlySet<string> = new Set(['mysql', 'mariadb', 'clickhouse']);

/** Whether the default connection names its tables database.table (MySQL, MariaDB, ClickHouse): the answer surface's schemas are databases. */
export function namesDatabaseTable(cfg: PromptConfig): boolean {
  return TWO_PART_DIALECTS.has(promptDialect(cfg));
}

/** The answer surface, or `undefined` when catalog.answerSurface is unset. */
export function marts(cfg: PromptConfig): Marts | undefined {
  const catalog = promptCatalog(cfg);
  const surface = catalog?.answerSurface;
  if (!cfg || !surface) return undefined;
  const defaultSchema = surface.defaultSchema ?? surface.schemas[0];
  return {
    database: surface.database,
    defaultSchema,
    start: (namesDatabaseTable(cfg) ? `${defaultSchema}.*` : `${surface.database}.${defaultSchema}.*`).toLowerCase(),
    schemas: catalog.reportingSchemas ?? surface.schemas,
  };
}

/**
 * The scope check_data_availability and certification resolve names with:
 * getCatalogScope(orgId)'s, given `deploymentEnv` = usesDeploymentSettings(orgId).
 * Only the deployment's org takes its connection defaults from SNOWFLAKE_* env.
 * The conversation's default's own when promptCatalog is: getCatalogScope(orgId, id)'s.
 */
export function promptCatalogScope(cfg: PromptConfig, deploymentEnv: boolean): CatalogScope {
  const picked = cfg && pickedDefaultCatalog(cfg.org);
  if (picked) return resolveCatalogScope({ org: orgBeforePicks(cfg.org) }, deploymentEnv, picked.id);
  return resolveCatalogScope(cfg, deploymentEnv);
}

/** The schema a bare table name resolves to; unset when the connection's default database is another one, or its schema isn't known. */
export function bareNameSchema(m: Marts, scope: CatalogScope): string | undefined {
  return (same(scope.defaultDatabase, m.database) && scope.defaultSchema) || undefined;
}

/** The schemas the prompts annotate: the default one, and the one holding the company-metric cube. */
export type SchemaRole = 'default' | 'company-metrics';

/** `m.schemas` as code spans, each annotated schema followed by `(note(role))`. */
export function schemaItems(cfg: PromptConfig, m: Marts, note: (role: SchemaRole) => string): string[] {
  const preferred = preferredCube(cfg);
  const metricsSchema = preferred && qualifierOf(preferred.name);
  return m.schemas.map((schema) => {
    const role: SchemaRole | undefined = same(schema, m.defaultSchema)
      ? 'default'
      : metricsSchema && same(`${m.database}.${schema}`, metricsSchema)
        ? 'company-metrics'
        : undefined;
    return `\`${schema}\`${role ? ` (${note(role)})` : ''}`;
  });
}

/** Whether the semantic layer declares a cube in the default schema. */
export function cubesInDefaultSchema(cfg: PromptConfig, m: Marts): boolean {
  if (!hasSnowflakeConnection(cfg)) return false;
  return cfg?.semantic.cubes.some((c) => same(qualifierOf(c.name), `${m.database}.${m.defaultSchema}`)) ?? false;
}

// dbt's conventional prefixes for the layers below the marts, nearest first.
const DBT_LAYER_NAMES: [prefix: string, name: string][] = [
  ['int_', 'intermediate'],
  ['stg_', 'staging'],
];

export interface DbtLayer {
  prefix: string;
  /** The conventional layer name; unset for a prefix dbt has no convention for. */
  name?: string;
}

/** catalog.dbtOnlyLayers from the marts downward: conventional layers by depth, then the rest as configured. */
export function dbtOnlyLayers(cfg: PromptConfig): DbtLayer[] {
  const prefixes = promptCatalog(cfg)?.dbtOnlyLayers ?? [];
  const rank = (p: string) => DBT_LAYER_NAMES.findIndex(([q]) => same(q, p));
  return [
    ...prefixes
      .filter((p) => rank(p) >= 0)
      .sort((a, b) => rank(a) - rank(b))
      .map((prefix) => ({ prefix, name: DBT_LAYER_NAMES[rank(prefix)][1] })),
    ...prefixes.filter((p) => rank(p) < 0).map((prefix) => ({ prefix })),
  ];
}

/** `int_*` as a code span. */
export const layerRef = (layer: DbtLayer) => `\`${layer.prefix}*\``;

/** The intermediate layer and the schemas its models are visible in; `undefined` without one. */
export function intermediateLayer(cfg: PromptConfig): { layer: DbtLayer; schemas: string[] } | undefined {
  const layer = dbtOnlyLayers(cfg).find((l) => l.name === 'intermediate');
  return layer && { layer, schemas: promptCatalog(cfg)?.intermediateSchemas ?? [] };
}

/** The answer-surface database's non-reporting schemas, as certification describes them. */
export function excludedSchemaItems(cfg: PromptConfig): string[] {
  const catalog = cfg?.org.catalog;
  if (!catalog) return [];
  const noteOf = (schema: string) => catalog.excludeSchemaNotes.find((n) => same(n.schema, schema))?.note;
  const schemas = catalog.excludeSchemas.filter((s) => !SYSTEM_SCHEMAS.some((x) => same(x, s)));
  // Annotated schemas go last, so a note ends the list instead of splitting it.
  return [
    ...schemas.filter((s) => !noteOf(s)).map((s) => `\`${s}\``),
    ...catalog.excludeSchemaPrefixes.map((p) => `personal \`${p}*\` dev schemas`),
    ...schemas.filter((s) => noteOf(s)).map((s) => `\`${s}\` (${noteOf(s)})`),
  ];
}
