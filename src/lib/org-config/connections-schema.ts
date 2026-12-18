import { z } from 'zod';
import { CONTROL_PLANE_ENGINES, ControlPlaneSchema, type ControlPlane } from '../warehouse/settings/control-plane.ts';
import { CONNECTION_SPECS, CONNECTION_TYPES, type ConnectionType } from '../warehouse/settings/index.ts';

// org.yaml `connections` (W.6): the org's databases, by a fixed id.
// Each entry is the common fields below plus its engine's settings, validated
// by that engine's schema (src/lib/warehouse/settings/). Same import rules as
// schema.ts, which imports this: zod and .ts siblings only.

/** A connection id: a lowercase slug. Saved SQL, tool calls and query history name it, so it never changes once saved. */
export const CONNECTION_ID_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

/** The id the legacy `warehouse` section reads as, and what saved SQL from before connections is backfilled with (W.8). */
export const LEGACY_WAREHOUSE_CONNECTION_ID = 'warehouse';

/**
 * The engine of the first database an org on the SNOWFLAKE_* env fallback adds:
 * it keeps LEGACY_WAREHOUSE_CONNECTION_ID, so the Snowflake SQL saved on the env
 * connection runs on it. Any other org's default may be any engine.
 */
export const LEGACY_WAREHOUSE_CONNECTION_TYPE = 'snowflake';
export const LEGACY_WAREHOUSE_TYPE_MESSAGE = `Queries run on the SNOWFLAKE_* environment today, and the dashboards, scheduled queries and workflow apps saved on it name it "${LEGACY_WAREHOUSE_CONNECTION_ID}". The first database takes that id, so it must be Snowflake: add that Snowflake account first, then other databases.`;

/** Max characters of a connection's description: the agent reads it to pick a connection. */
export const CONNECTION_DESCRIPTION_MAX_CHARS = 1_000;

/** The keys every entry has; the rest are its engine's settings. */
export const CONNECTION_COMMON_KEYS = ['type', 'label', 'description', 'default', 'enabled', 'healthCheck', 'controlPlane', 'answerCatalog'] as const;

const ID_RULE = 'A lowercase slug: a letter, then letters, digits or _, at most 40 characters (e.g. finance, app_db)';

const nonEmpty = z.string().trim().min(1);

// A Snowflake connection's answer-surface database and schemas go into check_data_availability's
// SHOW … IN SCHEMA <database>.<schema> as written (scoping.ts, runShowPerSchema). Snowflake's unquoted
// identifier, as assertObjectName's (adapters/snowflake/queries.ts): its names are matched case-insensitively,
// which a quoted one isn't. No other catalog name reaches SQL: another engine's surface is matched against its
// listTables, and the exclusions and defaultSchema are only compared.
const SNOWFLAKE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const SNOWFLAKE_NAME_RULE = 'A Snowflake name: a letter or _, then letters, digits, _ or $ (no quotes, dots, spaces, - or ;)';

/**
 * Adds an issue at `path` for the answer-surface database or a schema of a Snowflake connection's catalog that
 * isn't a Snowflake name. Saving only: a read takes a stored name as it is, and runShowPerSchema refuses it.
 */
export function refuseNonSnowflakeCatalogNames(catalog: { answerSurface?: { database: string; schemas: string[] } }, ctx: z.RefinementCtx, path: PropertyKey[] = []) {
  const surface = catalog.answerSurface;
  if (!surface) return;
  const check = (name: string, at: PropertyKey[]) => {
    if (!SNOWFLAKE_NAME_PATTERN.test(name)) ctx.addIssue({ code: 'custom', path: [...path, 'answerSurface', ...at], message: SNOWFLAKE_NAME_RULE });
  };
  check(surface.database, ['database']);
  surface.schemas.forEach((s, i) => check(s, ['schemas', i]));
}

/** What the prompts say about excludeSchemas and dbtOnlyLayers must match them: the top-level catalog's and an answerCatalog's. */
export function refineCatalogNotes(
  catalog: { excludeSchemas: string[]; excludeSchemaNotes: { schema: string }[]; dbtOnlyLayers: string[]; intermediateSchemas: string[] },
  ctx: z.RefinementCtx,
): void {
  catalog.excludeSchemaNotes.forEach((n, i) => {
    if (!catalog.excludeSchemas.some((s) => s.toUpperCase() === n.schema.toUpperCase())) {
      ctx.addIssue({ code: 'custom', path: ['excludeSchemaNotes', i, 'schema'], message: `"${n.schema}" is not in excludeSchemas` });
    }
  });
  // The prompts describe these schemas as where the int_ models live.
  if (catalog.intermediateSchemas.length && !catalog.dbtOnlyLayers.some((p) => p.toLowerCase() === 'int_')) {
    ctx.addIssue({ code: 'custom', path: ['intermediateSchemas'], message: 'intermediateSchemas needs "int_" in dbtOnlyLayers' });
  }
}

// A connection's own catalog: the keys of the top-level `catalog` that describe one connection's
// database, so a later change can move that one here unchanged and Make default moves them both ways without loss.
// Scope checks and certification read answerSurface, the exclusions and dbtOnlyLayers, the prompt its calendar
// table and join keys; the rest (answerSurface.defaultSchema, reportingSchemas, qualifiedNameExample,
// intermediateSchemas, excludeSchemaNotes) is kept for when it is the default again, and only read then, as the
// top-level catalog. Only a connection other than the default has one: the default's catalog is the top-level
// `catalog` until then. Not `catalog`: a Databricks entry's settings already name its Unity Catalog catalog that.
const ConnectionCatalogSchema = z.strictObject({
  answerSurface: z
    .strictObject({
      database: nonEmpty.describe("The database the reporting tables are in: a BigQuery project, a Databricks catalog. MySQL and ClickHouse name tables database.table, with nothing above: any name."),
      defaultSchema: nonEmpty
        .optional()
        .describe("The top-level catalog's answerSurface.defaultSchema, kept for when this connection is the default again: read only then. Until then a bare name resolves as this connection's settings start its sessions."),
      schemas: z.array(nonEmpty).min(1).describe('Schemas the agent answers from: BigQuery datasets, MySQL and ClickHouse databases.'),
    })
    .optional()
    .describe(
      "Where this connection's published, reporting-grade tables live. Scope checks and certification of its SQL read this. Unset (or no answerCatalog) = nothing on it is on the answer surface for certification, while check_data_availability falls back to the schemas, datasets or databases its settings name. check_data_availability reads only database and schemas: excludeSchemas, excludeSchemaPrefixes and dbtOnlyLayers apply to certification, not to it. On a Snowflake connection, database and schemas are Snowflake names: a letter or _, then letters, digits, _ or $.",
    ),
  dbtOnlyLayers: z.array(nonEmpty).default([]).describe('Table-name prefixes of dbt models that are not materialized here, e.g. ["stg_", "int_"].'),
  excludeSchemas: z.array(nonEmpty).default([]).describe('Schemas inside the answer-surface database that are not reporting data (sandboxes, snapshots, seeds).'),
  excludeSchemaPrefixes: z.array(nonEmpty).default([]).describe('Schema-name prefixes to exclude, e.g. ["DBT_"] for personal dbt dev schemas.'),
  calendarTable: nonEmpty.optional().describe('Fully qualified calendar/date dimension on this connection for business-day and fiscal questions.'),
  reportingSchemas: z
    .array(nonEmpty)
    .min(1)
    .optional()
    .describe("Every reporting schema of this connection's answer-surface database, as the top-level catalog's. Read only while this connection is the default."),
  qualifiedNameExample: nonEmpty
    .regex(/^[^\s.]+\.[^\s.]+\.[^\s.]+$/, 'A database.schema.table name')
    .optional()
    .describe("A table of this connection's database outside its default schema, fully qualified, as the top-level catalog's. Read only while this connection is the default."),
  intermediateSchemas: z
    .array(nonEmpty.regex(/^[^\s.]+\.[^\s.]+$/, 'A database.schema name'))
    .default([])
    .describe('Schemas (database.schema) of this connection where dbt intermediate models are visible, as the top-level catalog\'s. Needs "int_" in dbtOnlyLayers. Read only while this connection is the default.'),
  excludeSchemaNotes: z
    .array(z.strictObject({ schema: nonEmpty, note: nonEmpty }))
    .default([])
    .describe("Why an excludeSchemas entry of this connection is not reporting data, as the top-level catalog's. Read only while this connection is the default."),
  joins: z
    .array(z.strictObject({ from: nonEmpty, to: nonEmpty }))
    .default([])
    .describe('Join keys between its tables, e.g. from "dim_customers.user_id" to "dim_users.user_id".'),
}).superRefine(refineCatalogNotes);

/** The keys a connection's answerCatalog takes: Make default moves them out of the top-level catalog into one, and back (connection-yaml.ts). */
export const CONNECTION_CATALOG_KEYS = Object.keys(ConnectionCatalogSchema.shape);

const commonFields = {
  label: z.string().trim().min(1).max(60, 'At most 60 characters').describe('Display name, e.g. "Finance warehouse".'),
  description: z
    .string()
    .trim()
    .min(1)
    .max(CONNECTION_DESCRIPTION_MAX_CHARS, `At most ${CONNECTION_DESCRIPTION_MAX_CHARS.toLocaleString('en-US')} characters`)
    .optional()
    .describe('What lives in this database and when to use it: the agent picks a connection by it. Required once there are two or more connections.'),
  default: z.boolean().default(false).describe('The connection a query runs on when it names none. Exactly one connection sets true.'),
  enabled: z.boolean().default(true).describe('false hides the connection without deleting it. The default connection can\'t be disabled.'),
  healthCheck: z
    .boolean()
    .optional()
    .describe(
      'false: /api/health reports this connection as skipped instead of connecting to it. For a database whose compute resumes on any connection without its host saying so and that has no controlPlane: Aurora Serverless v2 with auto-pause, or a custom domain in front of Neon, ClickHouse Cloud or Redshift Serverless. Only the default connection is checked. A controlPlane, when set, is read instead.',
    ),
  controlPlane: ControlPlaneSchema.optional(),
  answerCatalog: ConnectionCatalogSchema.optional().describe(
    "Which of this connection's objects the agent answers from, with two or more connections. Not on the default connection: its catalog is the top-level catalog. Make default in Settings → Databases swaps them: the top-level catalog's keys this takes (everything that describes the default's database) move to the outgoing default's answerCatalog, and the new default's answerCatalog takes their place; the keys that describe the whole org (dataFlow, joinExamples, upstreamSources) stay top-level.",
  ),
};

/**
 * An entry of `spec`'s type: its settings (refinements kept) plus the common
 * fields. `stored`: validated with the spec's storedSettingsSchema, for a read
 * of a stored version.
 */
function entry<S extends z.ZodObject, T extends string>(spec: { type: T; label: string; settingsSchema: S; storedSettingsSchema?: z.ZodObject }, stored: boolean) {
  // Typed as settingsSchema: storedSettingsSchema has the same output, with looser checks.
  const settings = (stored && spec.storedSettingsSchema) || spec.settingsSchema;
  return (settings as S).safeExtend({ type: z.literal(spec.type).describe(`${spec.label}.`), ...commonFields });
}

const connectionEntrySchema = (stored: boolean) =>
  z.discriminatedUnion(
    'type',
    [
      entry(CONNECTION_SPECS.snowflake, stored),
      entry(CONNECTION_SPECS.postgres, stored),
      entry(CONNECTION_SPECS.redshift, stored),
      entry(CONNECTION_SPECS.bigquery, stored),
      entry(CONNECTION_SPECS.databricks, stored),
      entry(CONNECTION_SPECS.clickhouse, stored),
      entry(CONNECTION_SPECS.motherduck, stored),
      entry(CONNECTION_SPECS.spreadsheet, stored),
      entry(CONNECTION_SPECS.mysql, stored),
    ],
    { error: (issue) => (issue.code === 'invalid_union' ? `Must be one of: ${CONNECTION_TYPES.join(', ')}` : undefined) },
  );

const connectionsSection = (requireDefault: boolean, stored: boolean) =>
  z
    .record(z.string().regex(CONNECTION_ID_PATTERN, ID_RULE), connectionEntrySchema(stored), {
      error: (issue) => (issue.code === 'invalid_key' ? `Connection id: ${ID_RULE}` : undefined),
    })
    .superRefine((connections, ctx) => {
      const entries = Object.entries(connections);
      const defaults = entries.filter(([, c]) => c.default);
      if (requireDefault && defaults.length === 0) {
        ctx.addIssue({ code: 'custom', path: [], message: 'Exactly one connection must set default: true; none does' });
      }
      for (const [id] of defaults.slice(1)) {
        ctx.addIssue({ code: 'custom', path: [id, 'default'], message: `Only one connection may be the default; "${defaults[0][0]}" already is` });
      }
      for (const [id, c] of entries) {
        // Typed as the schemas' outputs: the entry union loses them.
        const controlPlane = c.controlPlane as ControlPlane | undefined;
        if (controlPlane && !CONTROL_PLANE_ENGINES[controlPlane.provider].includes(c.type as ConnectionType)) {
          const engines = CONTROL_PLANE_ENGINES[controlPlane.provider].join(', ');
          ctx.addIssue({ code: 'custom', path: [id, 'controlPlane', 'provider'], message: `A ${controlPlane.provider} control plane only serves ${engines} connections` });
        }
        if (c.default && !c.enabled) ctx.addIssue({ code: 'custom', path: [id, 'enabled'], message: 'The default connection can\'t be disabled' });
        // Two catalogs for one connection would disagree about its answer surface. Saving only: a read ignores it (catalog.ts).
        if (!stored && c.default && c.answerCatalog) {
          ctx.addIssue({ code: 'custom', path: [id, 'answerCatalog'], message: "The default connection's catalog is the top-level catalog: move it there" });
        }
        const answerCatalog = c.answerCatalog as ConnectionCatalog | undefined;
        if (!stored && answerCatalog && c.type === 'snowflake') refuseNonSnowflakeCatalogNames(answerCatalog, ctx, [id, 'answerCatalog']);
        if (entries.length > 1 && !c.description) {
          ctx.addIssue({ code: 'custom', path: [id, 'description'], message: 'Required once there are two or more connections: the agent picks a connection by its description' });
        }
      }
    });

export const ConnectionsSectionSchema = connectionsSection(true, false);

/** The section as a read of a stored version validates it (loader.ts): each engine's storedSettingsSchema. Saving takes ConnectionsSectionSchema. */
export const StoredConnectionsSectionSchema = connectionsSection(true, true);

/**
 * For a stored version a read left an entry out of (loader.ts, an unknown
 * type): that entry may have been the default, and none is promoted in its
 * place, which would send queries to another database unasked. So no default
 * is not an issue here; getDefaultConnection says why there is none.
 */
export const ConnectionsSectionAfterLeftOutSchema = connectionsSection(false, true);

export type ConnectionsSection = z.infer<typeof ConnectionsSectionSchema>;
export type ConnectionEntry = ConnectionsSection[string];
export type ConnectionCatalog = z.infer<typeof ConnectionCatalogSchema>;
