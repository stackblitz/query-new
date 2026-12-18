import { Document, isMap, isScalar, isSeq, parseDocument, type YAMLMap } from 'yaml';
import type { z } from 'zod';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { findCube, KNOWLEDGE_MAX_CHARS, OrgYamlSchema, SemanticYamlSchema, STARTER_QUESTION_MAX_CHARS } from '@/lib/org-config/schema';
import type { ConnectionType } from '@/lib/warehouse/settings/spec';
import { findModel, type DbtManifest, type DbtModel } from './dbt-manifest';
import type {
  DraftAnnotation,
  DraftAnnotations,
  DraftFileName,
  DraftFiles,
  DroppedItem,
  MetadataSemanticView,
  MetadataTable,
  Provenance,
  WarehouseMetadata,
} from './types';

// Turns collected warehouse metadata (plus a dbt manifest and the LLM's
// suggestions, when there are any) into draft org config files. Everything
// that can be read off the metadata is mapped here deterministically; the LLM
// only adds judgment (descriptions, required filters, metric kinds, routing,
// knowledge.md), and each of its suggestions is checked against the metadata
// before it is kept. Pure: no I/O.

type Catalog = NonNullable<z.input<typeof OrgYamlSchema.shape.catalog>>;
type Semantic = NonNullable<z.input<typeof SemanticYamlSchema>>;
type Cube = NonNullable<Semantic['cubes']>[number];
type Metric = NonNullable<Semantic['metrics']>[number];
type RoutingRule = NonNullable<Semantic['routingRules']>[number];

/** The LLM's judgment calls, already shape-checked (see ./llm.ts). Each is verified against the metadata before use. */
export interface DraftSuggestions {
  cubes: { name: string; description?: string; requiredFilters?: { column: string; values: string[] }[] }[];
  metrics: { name: string; kind?: 'level' | 'flow' | 'unknown'; description?: string }[];
  routingRules: { when: string; prefer: string; avoid?: string[]; note?: string }[];
  knowledge?: string;
  starterQuestions?: string[];
}

/**
 * Provenance by object identity, so dropping a list item can't misattribute
 * its neighbours'; paths are computed once the draft is final.
 */
class Provenances {
  private items = new Map<object, Provenance>();
  private fields = new Map<object, Map<string, Provenance>>();
  private elements = new Map<object, Map<string, Provenance>>();

  item<T extends object>(obj: T, p: Provenance): T {
    this.items.set(obj, p);
    return obj;
  }

  field<T extends object>(obj: T, key: keyof T & string, p: Provenance): void {
    const fields = this.fields.get(obj) ?? new Map<string, Provenance>();
    fields.set(key, p);
    this.fields.set(obj, fields);
  }

  /** One string of a string list. */
  element(list: string[], value: string, p: Provenance): void {
    const elements = this.elements.get(list) ?? new Map<string, Provenance>();
    elements.set(value, p);
    this.elements.set(list, elements);
  }

  annotate(file: DraftFileName, root: unknown, prefix: (string | number)[] = []): DraftAnnotation[] {
    const out: DraftAnnotation[] = [];
    const walk = (node: unknown, path: (string | number)[]) => {
      if (Array.isArray(node)) {
        const elements = this.elements.get(node);
        node.forEach((value, i) => {
          const p = elements?.get(String(value));
          if (p) out.push({ file, path: [...path, i], ...p });
          walk(value, [...path, i]);
        });
        return;
      }
      if (typeof node !== 'object' || node === null) return;
      const item = this.items.get(node);
      if (item) out.push({ file, path, ...item });
      const fields = this.fields.get(node);
      for (const [key, value] of Object.entries(node)) {
        const p = fields?.get(key);
        if (p && value !== undefined) out.push({ file, path: [...path, key], ...p });
        walk(value, [...path, key]);
      }
    };
    walk(root, prefix);
    return out;
  }
}

export interface WorkingDraft {
  catalog: Catalog;
  semantic: Semantic;
  knowledge: string;
  /** org.starterQuestions; written only into an org.yaml that has none (see finishDraft). */
  starterQuestions: string[];
  provenance: Provenances;
  dropped: DroppedItem[];
  notes: string[];
  /** The metadata the draft came from, for checking suggestions against. */
  metadata: WarehouseMetadata;
}

export interface DraftResult {
  files: DraftFiles;
  annotations: DraftAnnotations;
}

const fromInfoSchema = (confidence: Provenance['confidence'], note?: string): Provenance => ({ source: 'information_schema', confidence, ...(note && { note }) });
const fromSemanticView = (confidence: Provenance['confidence'], note?: string): Provenance => ({ source: 'semantic_view', confidence, ...(note && { note }) });
const fromDbt = (confidence: Provenance['confidence'], note?: string): Provenance => ({ source: 'dbt_manifest', confidence, ...(note && { note }) });
const fromLlm = (note?: string): Provenance => ({ source: 'llm', confidence: 'guess', ...(note && { note }) });

// Schema-name heuristics. Personal dbt dev schemas are DBT_<user> by dbt Cloud's default.
const DBT_DEV_SCHEMA = /^DBT_/i;
const SANDBOX_SCHEMA = /^(SANDBOX|SCRATCH|TMP|TEMP|TEST|TESTING|DEV|SNAPSHOTS?|SEEDS?|ARCHIVE|BACKUPS?)(_|$)|_(SANDBOX|SCRATCH|TMP|TEMP|DEV|BACKUPS?|ARCHIVE)$/i;
const RAW_SCHEMA = /^(RAW|LANDING|INGEST|STAGING|STG|SOURCES?|FIVETRAN|AIRBYTE|STITCH|SEGMENT|EXTERNAL|PUBLIC)(_|$)/i;
const REPORTING_SCHEMA = /^(MARTS?|ANALYTICS|REPORTING|REPORTS|SEMANTIC|CORE|GOLD|PRESENTATION|BI|METRICS)(_|$)/i;
const MART_FOLDERS = new Set(['marts', 'mart', 'reporting', 'core', 'presentation']);
const MART_PREFIX = /^(fct|fact|dim|mart|rpt)_/i;
const BUILT_MATERIALIZATIONS = new Set(['table', 'view', 'incremental', 'dynamic_table', 'materialized_view', 'snapshot']);
const CALENDAR_TABLE = /^(DIM_DATES?|DIM_CALENDAR|DIM_DAYS?|CALENDAR|DATE_SPINE|DATES)$/i;

// Each engine's built-in default schema, where an application database keeps
// its tables: never raw data or a sandbox by its name, unlike Snowflake's
// PUBLIC. MySQL and BigQuery have none.
const ENGINE_DEFAULT_SCHEMA: Partial<Record<ConnectionType, string>> = { postgres: 'public', redshift: 'public', databricks: 'default', clickhouse: 'default', motherduck: 'main', spreadsheet: 'main' };
// Engines whose tables are named database.table: the snapshot's schemas are their databases.
const TWO_PART_NAMES: ReadonlySet<ConnectionType> = new Set(['mysql', 'clickhouse']);

/** `name` is `engine`'s default schema. `engine` absent is Snowflake. */
export function isEngineDefaultSchema(name: string, engine?: ConnectionType): boolean {
  const schema = engine && ENGINE_DEFAULT_SCHEMA[engine];
  return !!schema && upper(name) === upper(schema);
}

/** Schemas that are not reporting data: personal dbt schemas and sandboxes, by name. */
function isNonReportingSchema(name: string, engine?: ConnectionType): boolean {
  return !isEngineDefaultSchema(name, engine) && (DBT_DEV_SCHEMA.test(name) || SANDBOX_SCHEMA.test(name));
}

function isRawSchema(name: string, engine?: ConnectionType): boolean {
  return !isEngineDefaultSchema(name, engine) && RAW_SCHEMA.test(name);
}

/** Schemas whose columns the draft never uses: not reporting data, or raw loads (never in the answer surface). `engine` absent is Snowflake. */
export function skipsColumns(name: string, engine?: ConnectionType): boolean {
  return isNonReportingSchema(name, engine) || isRawSchema(name, engine);
}

/** Schemas named like reporting data: the answer surface when no dbt marts or semantic views say otherwise. */
export function isReportingSchema(name: string): boolean {
  return REPORTING_SCHEMA.test(name);
}

// Metric-kind guesses from the name. Changes (new, churned, ...) are flows even
// when they move a stock such as ARR; stocks are levels; volumes are flows.
const CHANGE_METRIC = /(^|_)(NEW|CHURNED|CHURN|EXPANSION|CONTRACTION|REACTIVATION|NET_NEW|GROSS_NEW|ADDED|LOST)(_|$)/i;
const LEVEL_METRIC = /(^|_)(ARR|MRR|BALANCE|BACKLOG|HEADCOUNT|INVENTORY|SEATS|SUBSCRIBERS|CUSTOMERS|ACCOUNTS|ACTIVE|OPEN|OUTSTANDING|STOCK|DAU|WAU|MAU)(_|$)/i;
const FLOW_METRIC = /(REVENUE|SALES|SIGNUPS?|SIGN_UPS?|ORDERS?|BOOKINGS|SPEND|COSTS?|PAYMENTS|REFUNDS|SESSIONS|EVENTS|CLICKS|VISITS|PAGEVIEWS|TRANSACTIONS|GMV|VOLUME|AMOUNT|SHIPMENTS|DOWNLOADS|INSTALLS|TICKETS)/i;

/** level | flow from a metric's name; unknown when the name says neither. Always a guess. */
export function guessMetricKind(name: string): 'level' | 'flow' | 'unknown' {
  if (CHANGE_METRIC.test(name)) return 'flow';
  if (LEVEL_METRIC.test(name)) return 'level';
  if (FLOW_METRIC.test(name)) return 'flow';
  return 'unknown';
}

const upper = (s: string) => s.toUpperCase();
const MAX_JOINS = 50;
const MAX_SOURCES = 30;
const MAX_CUBE_DIMENSIONS = 30;
const MAX_ROUTING_RULES = 15;
// Fewer than the schema allows (STARTER_QUESTIONS_MAX), leaving the admin room to add their own.
const MAX_STARTER_QUESTIONS = 6;

/** The deterministic draft: everything metadata and the manifest state outright. */
export function draftFromMetadata(metadata: WarehouseMetadata, manifest: DbtManifest | null): WorkingDraft {
  const provenance = new Provenances();
  const draft: WorkingDraft = {
    catalog: {},
    semantic: {},
    knowledge: '',
    starterQuestions: [],
    provenance,
    dropped: [],
    notes: [...metadata.notes],
    metadata,
  };
  draftCatalog(draft, manifest);
  draftSemantic(draft, manifest);
  noteMisplacedModels(draft, manifest);
  return draft;
}

/** Semantic-view tables whose dbt model the manifest has only in other schemas (a dev target's dbt_<user>), so matched nothing. */
function noteMisplacedModels(draft: WorkingDraft, manifest: DbtManifest | null): void {
  if (!manifest) return;
  const tables: string[] = [];
  const schemas = new Set<string>();
  for (const t of draft.metadata.semanticViews.flatMap((v) => v.tables)) {
    if (!t.baseTable || tables.includes(t.baseTable) || findModel(manifest.models, t.baseTable)) continue;
    const named = manifest.models.filter((m) => upper(m.relation) === upper(t.baseTable!.split('.').at(-1)!));
    if (named.length === 0) continue;
    tables.push(t.baseTable);
    for (const m of named) if (m.schema) schemas.add(m.schema);
  }
  if (tables.length === 0) return;
  draft.notes.push(
    `The dbt manifest has models for ${tables.join(', ')} only in other schemas (${[...schemas].join(', ')}), so their dbt docs and accepted_values were not used. Was it compiled against a dev target? Upload one built against production.`,
  );
}

/**
 * The answer surface's database: the snapshot's, unless every table is in
 * another (BigQuery datasets of a project other than the billing one), then the
 * first of those.
 */
function surfaceDatabase(metadata: WarehouseMetadata): string {
  if (metadata.tables.length === 0 || metadata.tables.some((t) => t.database === undefined)) return metadata.database;
  return metadata.tables.map((t) => t.database!).sort()[0];
}

/** The name a query gives `table`: database.table on MySQL and ClickHouse, else database.schema.table. */
export function qualifiedTableName(metadata: WarehouseMetadata, table: Pick<MetadataTable, 'database' | 'schema' | 'name'>): string {
  if (metadata.engine && TWO_PART_NAMES.has(metadata.engine)) return `${table.schema}.${table.name}`;
  return `${table.database ?? metadata.database}.${table.schema}.${table.name}`;
}

function draftCatalog(draft: WorkingDraft, manifest: DbtManifest | null): void {
  const { metadata, catalog, provenance } = draft;
  const { engine } = metadata;
  const db = surfaceDatabase(metadata);
  const inSurfaceDb = (x: { database?: string }) => (x.database ?? metadata.database) === db;
  const schemaNames = metadata.schemas.filter(inSurfaceDb).map((s) => s.name);
  const otherDbSchemas = metadata.schemas.filter((s) => !inSurfaceDb(s)).map((s) => `${s.database ?? metadata.database}.${s.name}`);
  if (otherDbSchemas.length > 0) {
    draft.notes.push(`${otherDbSchemas.join(', ')} ${otherDbSchemas.length === 1 ? 'is' : 'are'} not in the answer surface, which has one database (${db}): add ${otherDbSchemas.length === 1 ? 'it' : 'them'} to its config by hand if the agent should answer from ${otherDbSchemas.length === 1 ? 'it' : 'them'}.`);
  }
  const bySchemaName = new Map(schemaNames.map((s) => [upper(s), s]));
  const schemasWithTables = new Set(metadata.tables.filter(inSurfaceDb).map((t) => upper(t.schema)));
  const inDatabase = (model: { database: string | null }) => !model.database || upper(model.database) === upper(db);

  // Answer surface: dbt marts schemas, then semantic-view schemas; else reporting-like names; else everything that isn't raw or excluded.
  const surface: string[] = [];
  const add = (schema: string, p: Provenance) => {
    const name = bySchemaName.get(upper(schema));
    if (!name || isNonReportingSchema(name, engine) || surface.some((s) => upper(s) === upper(name))) return;
    surface.push(name);
    provenance.element(surface, name, p);
  };
  for (const model of manifest?.models ?? []) {
    const isMart = MART_FOLDERS.has(model.folders[0]?.toLowerCase() ?? '') || MART_PREFIX.test(model.name);
    if (isMart && model.schema && inDatabase(model) && BUILT_MATERIALIZATIONS.has(model.materialized ?? '')) {
      add(model.schema, fromDbt('high', 'holds dbt marts models'));
    }
  }
  for (const view of metadata.semanticViews) add(view.schema, fromSemanticView('high', 'holds semantic views'));
  if (surface.length === 0) {
    for (const s of schemaNames) if (REPORTING_SCHEMA.test(s) && schemasWithTables.has(upper(s))) add(s, fromInfoSchema('guess', 'picked by its name'));
  }
  if (surface.length === 0) {
    for (const s of schemaNames) {
      if (!isRawSchema(s, engine) && schemasWithTables.has(upper(s))) add(s, fromInfoSchema('guess', 'every schema with tables that is not raw data or a sandbox'));
    }
  }
  if (surface.length > 0) {
    const defaultSchema = metadata.defaultSchema && surface.find((s) => upper(s) === upper(metadata.defaultSchema!));
    catalog.answerSurface = { database: db, ...(defaultSchema && { defaultSchema }), schemas: surface };
    provenance.field(catalog.answerSurface, 'database', fromInfoSchema('high', 'the connection\'s database'));
    if (defaultSchema) provenance.field(catalog.answerSurface, 'defaultSchema', fromInfoSchema('high', 'the connection\'s schema'));
  } else {
    draft.notes.push('No answer surface drafted: no schema with tables looked like reporting data.');
  }

  // Not reporting data, by name.
  const devSchemas = schemaNames.filter((s) => DBT_DEV_SCHEMA.test(s) && !isEngineDefaultSchema(s, engine));
  if (devSchemas.length > 0) {
    catalog.excludeSchemaPrefixes = ['DBT_'];
    provenance.field(catalog, 'excludeSchemaPrefixes', fromInfoSchema('high', `${devSchemas.length} personal dbt schema(s), e.g. ${devSchemas[0]}`));
  }
  const sandboxes = schemaNames.filter((s) => SANDBOX_SCHEMA.test(s) && !DBT_DEV_SCHEMA.test(s) && !isEngineDefaultSchema(s, engine));
  if (sandboxes.length > 0) {
    catalog.excludeSchemas = sandboxes;
    provenance.field(catalog, 'excludeSchemas', fromInfoSchema('guess', 'named like sandboxes, snapshots or seeds'));
  }

  const surfaceSet = new Set(surface.map(upper));
  const surfaceTables = metadata.tables.filter((t) => inSurfaceDb(t) && surfaceSet.has(upper(t.schema)));
  const calendar = surfaceTables.find((t) => CALENDAR_TABLE.test(t.name));
  if (calendar) {
    catalog.calendarTable = qualifiedTableName(metadata, calendar);
    provenance.field(catalog, 'calendarTable', fromInfoSchema('guess', 'named like a date dimension'));
  }

  if (!manifest) return;
  const tableNames = new Set(metadata.tables.map((t) => upper(t.name)));
  const surfaceNames = new Set(surfaceTables.map((t) => upper(t.name)));

  // dbt layers that never reach the warehouse: a name prefix none of whose models is a relation in it.
  const byPrefix = new Map<string, typeof manifest.models>();
  for (const model of manifest.models.filter(inDatabase)) {
    const prefix = /^([a-z]+_)/i.exec(model.name)?.[1]?.toLowerCase();
    if (prefix) byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), model]);
  }
  const layers: string[] = [];
  for (const [prefix, models] of byPrefix) {
    if (models.some((m) => tableNames.has(upper(m.relation)))) continue;
    layers.push(prefix);
    const allEphemeral = models.every((m) => m.materialized === 'ephemeral');
    provenance.element(layers, prefix, fromDbt(allEphemeral ? 'high' : 'guess', allEphemeral ? 'ephemeral models' : `none of its ${models.length} model(s) is a table or view in ${db}`));
  }
  if (layers.length > 0) catalog.dbtOnlyLayers = layers;

  const joins: { from: string; to: string }[] = [];
  const seen = new Set<string>();
  for (const r of manifest.relationships) {
    const from = manifest.models.find((m) => m.name === r.model);
    const to = manifest.models.find((m) => m.name === r.toModel);
    if (!from || !to || !surfaceNames.has(upper(from.relation)) || !surfaceNames.has(upper(to.relation))) continue;
    const join = { from: `${from.relation}.${r.column}`.toLowerCase(), to: `${to.relation}.${r.toColumn}`.toLowerCase() };
    const key = `${join.from}>${join.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    joins.push(provenance.item(join, fromDbt('high', 'dbt relationships test')));
  }
  if (joins.length > MAX_JOINS) draft.notes.push(`Only ${MAX_JOINS} of ${joins.length} dbt relationships were drafted as joins.`);
  if (joins.length > 0) catalog.joins = joins.slice(0, MAX_JOINS);

  const sources = new Map<string, { tables: string[]; description: string | null }>();
  for (const s of manifest.sources) {
    const entry = sources.get(s.sourceName) ?? { tables: [], description: s.description };
    entry.tables.push(s.name);
    sources.set(s.sourceName, entry);
  }
  const upstream = [...sources].slice(0, MAX_SOURCES).map(([name, { tables, description }]) =>
    provenance.item(
      { name, description: description ?? `Tables: ${tables.slice(0, 10).join(', ')}${tables.length > 10 ? ', ...' : ''}` },
      fromDbt('high', 'dbt source'),
    ),
  );
  if (upstream.length > 0) catalog.upstreamSources = upstream;
}

/** database.schema.name of a semantic view. */
export function semanticViewName(metadata: WarehouseMetadata, view: Pick<MetadataSemanticView, 'schema' | 'name'>): string {
  return `${metadata.database}.${view.schema}.${view.name}`;
}

function draftSemantic(draft: WorkingDraft, manifest: DbtManifest | null): void {
  const { metadata, semantic, provenance } = draft;
  const cubes: Cube[] = [];
  const metrics: Metric[] = [];

  for (const view of metadata.semanticViews) {
    const name = semanticViewName(metadata, view);
    const cube: Cube = provenance.item({ name }, fromSemanticView('high', 'a semantic view'));
    // A semantic view built by dbt: its model.
    const model = manifest?.models.find((m) => upper(m.relation) === upper(view.name) && upper(m.schema ?? '') === upper(view.schema));
    if (view.comment) {
      cube.description = view.comment;
      provenance.field(cube, 'description', fromSemanticView('high', 'the semantic view\'s comment'));
    } else if (model?.description) {
      cube.description = model.description;
      provenance.field(cube, 'description', fromDbt('high', `dbt docs of model ${model.name}`));
    }

    const inputTables: string[] = [];
    for (const t of view.tables) {
      if (t.baseTable && !inputTables.some((x) => upper(x) === upper(t.baseTable!))) {
        inputTables.push(t.baseTable);
        provenance.element(inputTables, t.baseTable, fromSemanticView('high', `base table of logical table ${t.name}`));
      }
    }
    // The tables its dbt model selects from.
    for (const dep of model?.dependsOn ?? []) {
      const depModel = manifest!.models.find((m) => m.name === dep);
      const table = depModel && metadata.tables.find((t) => upper(t.name) === upper(depModel.relation) && upper(t.schema) === upper(depModel.schema ?? ''));
      const qualified = table ? `${metadata.database}.${table.schema}.${table.name}` : null;
      if (qualified && !inputTables.some((x) => upper(x) === upper(qualified))) {
        inputTables.push(qualified);
        provenance.element(inputTables, qualified, fromDbt('high', `depends_on of dbt model ${model!.name}`));
      }
    }
    if (inputTables.length > 0) cube.inputTables = inputTables;

    const dimensions: NonNullable<Cube['dimensions']> = [];
    for (const d of view.dimensions) {
      const dimension: NonNullable<Cube['dimensions']>[number] = provenance.item({ name: d.name }, fromSemanticView('high'));
      const column = dbtColumnOf(view, d, manifest);
      const documented = column?.model.columns.find((c) => upper(c.name) === upper(column.column))?.description;
      if (d.comment) {
        dimension.description = d.comment;
      } else if (documented) {
        dimension.description = documented;
        provenance.field(dimension, 'description', fromDbt('high', `dbt docs of ${column!.model.name}.${column!.column}`));
      }
      const accepted = column && manifest!.acceptedValues.find((a) => a.model === column.model.name && upper(a.column) === upper(column.column))?.values;
      const profile = metadata.profiles.find((p) => p.semanticView === name && p.table === d.table && p.dimension === d.name);
      if (accepted) {
        dimension.values = accepted;
        provenance.field(dimension, 'values', fromDbt('high', 'dbt accepted_values test'));
      } else if (profile) {
        dimension.values = profile.values;
        provenance.field(dimension, 'values', fromSemanticView('high', `all ${profile.values.length} distinct values, profiled`));
      }
      if (dimension.description || dimension.values) dimensions.push(dimension);
    }
    if (dimensions.length > MAX_CUBE_DIMENSIONS) draft.notes.push(`${name}: only ${MAX_CUBE_DIMENSIONS} of ${dimensions.length} dimensions were drafted.`);
    if (dimensions.length > 0) cube.dimensions = dimensions.slice(0, MAX_CUBE_DIMENSIONS);
    cubes.push(cube);

    for (const m of view.metrics) {
      const metric: Metric = provenance.item({ name: m.name, kind: guessMetricKind(m.name), cube: name }, fromSemanticView('high', `published by ${name}`));
      provenance.field(metric, 'kind', fromSemanticView('guess', 'guessed from the metric name; needs confirmation'));
      const dbtMetric = manifest?.metrics.find((x) => upper(x.name) === upper(m.name));
      if (m.comment) {
        metric.description = m.comment;
      } else if (dbtMetric?.description) {
        metric.description = dbtMetric.description;
        provenance.field(metric, 'description', fromDbt('high', `dbt docs of metric ${dbtMetric.name}`));
      }
      metrics.push(metric);
    }
  }

  for (const m of manifest?.metrics ?? []) {
    if (metrics.some((x) => upper(x.name) === upper(m.name))) continue;
    const metric: Metric = provenance.item(
      { name: m.name, kind: guessMetricKind(m.name) },
      fromDbt('high', 'a MetricFlow metric no semantic view publishes; set cube once one does'),
    );
    provenance.field(metric, 'kind', fromDbt('guess', 'guessed from the metric name; needs confirmation'));
    const description = m.description ?? m.label;
    if (description) metric.description = description;
    metrics.push(metric);
  }

  if (cubes.length > 0) semantic.cubes = cubes;
  if (metrics.length > 0) semantic.metrics = metrics;
}

/** The dbt model column a dimension reads, when its expression is a bare column of its own table (qualified by that table or not). */
function dbtColumnOf(view: MetadataSemanticView, dimension: MetadataSemanticView['dimensions'][number], manifest: DbtManifest | null): { model: DbtModel; column: string } | null {
  if (!manifest || !dimension.expression) return null;
  const [, qualifier, column] = /^(?:([A-Za-z_][\w$]*)\.)?([A-Za-z_][\w$]*)$/.exec(dimension.expression.trim()) ?? [];
  if (qualifier && upper(qualifier) !== upper(dimension.table ?? '')) return null;
  const baseTable = view.tables.find((t) => t.name === dimension.table)?.baseTable;
  if (!column || !baseTable) return null;
  const model = findModel(manifest.models, baseTable);
  return model ? { model, column } : null;
}

/**
 * Applies the LLM's suggestions the metadata supports and drops the rest,
 * recording why. Only fills gaps: a description the warehouse already has is kept.
 */
export function applySuggestions(draft: WorkingDraft, suggestions: DraftSuggestions): void {
  const { semantic, provenance, metadata } = draft;
  const cubes = semantic.cubes ?? [];
  const drop = (item: string, reason: string) => draft.dropped.push({ file: 'semantic.yaml', item, reason });

  for (const s of suggestions.cubes) {
    const cube = findCube(cubes, s.name);
    if (!cube) {
      drop(`cubes: "${s.name}"`, 'not a semantic view in the warehouse');
      continue;
    }
    if (s.description && !cube.description) {
      cube.description = s.description;
      provenance.field(cube, 'description', fromLlm());
    }
    const view = metadata.semanticViews.find((v) => semanticViewName(metadata, v) === cube.name)!;
    for (const f of s.requiredFilters ?? []) {
      const what = `cubes: "${cube.name}" requiredFilters ${f.column}`;
      const dimension = view.dimensions.find((d) => upper(d.name) === upper(f.column));
      const profile = dimension && metadata.profiles.find((p) => p.semanticView === cube.name && p.table === dimension.table && p.dimension === dimension.name);
      if (!dimension) {
        drop(what, 'not a dimension of the semantic view');
      } else if (!profile || f.values.length === 0 || !f.values.every((v) => profile.values.includes(v))) {
        drop(what, 'its values are not among the profiled values of that dimension');
      } else {
        const filter = { column: dimension.name, values: f.values };
        cube.requiredFilters = [...(cube.requiredFilters ?? []), provenance.item(filter, fromLlm('suggested from the profiled values; confirm every query must filter on it'))];
      }
    }
  }

  const metrics = semantic.metrics ?? [];
  for (const s of suggestions.metrics) {
    const metric = metrics.find((m) => upper(m.name) === upper(s.name));
    if (!metric) {
      drop(`metrics: "${s.name}"`, 'not a metric of any semantic view or the dbt manifest');
      continue;
    }
    if (s.kind && s.kind !== 'unknown') {
      metric.kind = s.kind;
      provenance.field(metric, 'kind', fromLlm('needs confirmation'));
    }
    if (s.description && !metric.description) {
      metric.description = s.description;
      provenance.field(metric, 'description', fromLlm());
    }
  }

  const known = knownObjects(draft);
  const rules: RoutingRule[] = [];
  for (const s of suggestions.routingRules) {
    const prefer = known(s.prefer);
    if (!prefer) {
      drop(`routingRules: prefer "${s.prefer}"`, 'not a table, view or semantic view in the answer surface');
      continue;
    }
    const avoid = (s.avoid ?? []).map(known).filter((x): x is string => Boolean(x));
    const rule: RoutingRule = { when: s.when, prefer, ...(avoid.length > 0 && { avoid }), ...(s.note && { note: s.note }) };
    rules.push(provenance.item(rule, fromLlm()));
  }
  if (rules.length > MAX_ROUTING_RULES) draft.notes.push(`Only ${MAX_ROUTING_RULES} of ${rules.length} suggested routing rules were kept.`);
  if (rules.length > 0) semantic.routingRules = rules.slice(0, MAX_ROUTING_RULES);

  const knowledge = suggestions.knowledge?.trim() ?? '';
  if (knowledge.length > KNOWLEDGE_MAX_CHARS) {
    const cut = knowledge.lastIndexOf('\n\n', KNOWLEDGE_MAX_CHARS);
    draft.knowledge = knowledge.slice(0, cut > 0 ? cut : KNOWLEDGE_MAX_CHARS).trimEnd();
    draft.dropped.push({ file: 'knowledge.md', item: 'the end of knowledge.md', reason: `longer than ${KNOWLEDGE_MAX_CHARS.toLocaleString('en-US')} characters` });
  } else {
    draft.knowledge = knowledge;
  }

  // Free text, so nothing to check against the metadata: the admin confirms each one answers.
  const seen = new Set<string>();
  for (const raw of suggestions.starterQuestions ?? []) {
    const question = raw.replace(/\s+/g, ' ').trim();
    if (!question || seen.has(question.toLowerCase())) continue;
    if (question.length > STARTER_QUESTION_MAX_CHARS) {
      draft.dropped.push({ file: 'org.yaml', item: `org.starterQuestions: "${question.slice(0, 60)}…"`, reason: `longer than ${STARTER_QUESTION_MAX_CHARS} characters` });
      continue;
    }
    seen.add(question.toLowerCase());
    draft.starterQuestions.push(question);
  }
  if (draft.starterQuestions.length > MAX_STARTER_QUESTIONS) {
    draft.notes.push(`Only ${MAX_STARTER_QUESTIONS} of ${draft.starterQuestions.length} suggested starter questions were kept.`);
    draft.starterQuestions.length = MAX_STARTER_QUESTIONS;
  }
  for (const q of draft.starterQuestions) {
    draft.provenance.element(draft.starterQuestions, q, fromLlm('drafted from the metrics and tables; check it can be answered'));
  }
}

/**
 * Resolves a table or semantic view name the LLM wrote to the name as the
 * warehouse has it: database.schema.name, schema.name or a bare name that is
 * unique in the answer surface (or among the cubes). Null when it names nothing there.
 * Only the surface's database counts: a BigQuery dataset of another project is
 * not in it, even under the same dataset name. Named schema.name,
 * or database.schema.name when that database isn't the connection's.
 */
function knownObjects(draft: WorkingDraft): (ref: string) => string | null {
  const { metadata } = draft;
  const surfaceDb = draft.catalog.answerSurface?.database ?? metadata.database;
  const surface = new Set((draft.catalog.answerSurface?.schemas ?? []).map(upper));
  // INFORMATION_SCHEMA lists a semantic view as a view too: one entry per schema.name.
  const unique = new Map<string, { database: string; schema: string; name: string }>();
  for (const n of [
    ...metadata.tables
      .filter((t) => upper(t.database ?? metadata.database) === upper(surfaceDb) && surface.has(upper(t.schema)))
      .map((t) => ({ database: t.database ?? metadata.database, schema: t.schema, name: t.name })),
    ...metadata.semanticViews.map((v) => ({ database: metadata.database, schema: v.schema, name: v.name })),
  ]) {
    unique.set(`${upper(n.database)}.${upper(n.schema)}.${upper(n.name)}`, n);
  }
  const names = [...unique.values()];
  return (ref) => {
    const parts = ref.trim().replace(/["`]/g, '').split('.').map(upper);
    const matches = names.filter(
      (n) =>
        upper(n.name) === parts.at(-1) &&
        (parts.length === 1 || upper(n.schema) === parts.at(-2)) &&
        (parts.length < 3 || upper(n.database) === parts.at(-3)),
    );
    if (matches.length !== 1 || parts.length > 3) return null;
    const [match] = matches;
    return upper(match.database) === upper(metadata.database) ? `${match.schema}.${match.name}` : `${match.database}.${match.schema}.${match.name}`;
  };
}

/**
 * Drops every list item (or, outside lists, the field) a strict validation
 * rejects, recording why, until `value` validates. Generated values can break a
 * rule the drafter doesn't model (duplicate names across semantic views, a
 * comment that is only whitespace); leaving one out beats failing the draft.
 */
function dropInvalid(file: DraftFileName, schema: z.ZodType, root: Record<string, unknown>, prefix: string, dropped: DroppedItem[]): void {
  for (let round = 0; round < 20; round++) {
    const result = schema.safeParse(root);
    if (result.success) return;
    const removals = new Map<unknown[], Set<number>>();
    for (const issue of result.error.issues) {
      const path = issue.path as (string | number)[];
      const at = path.findLastIndex((seg) => typeof seg === 'number');
      const where = [prefix, ...path].filter((s) => s !== '').join('.');
      if (at >= 0) {
        const list = getIn(root, path.slice(0, at)) as unknown[];
        const index = path[at] as number;
        const item = list[index] as { name?: unknown } | undefined;
        const label = typeof item === 'object' && item && 'name' in item ? ` "${String(item.name)}"` : '';
        if (!removals.has(list)) removals.set(list, new Set());
        removals.get(list)!.add(index);
        dropped.push({ file, item: `${[prefix, ...path.slice(0, at + 1)].filter((s) => s !== '').join('.')}${label}`, reason: issue.message });
        continue;
      }
      // No list on the path: remove the deepest field that exists.
      let fieldPath = path;
      while (fieldPath.length > 0 && getIn(root, fieldPath) === undefined) fieldPath = fieldPath.slice(0, -1);
      if (fieldPath.length === 0) throw new Error(`The drafted ${file} does not validate: ${where}: ${issue.message}`);
      const parent = getIn(root, fieldPath.slice(0, -1)) as Record<string, unknown>;
      delete parent[fieldPath.at(-1) as string];
      dropped.push({ file, item: [prefix, ...fieldPath].filter((s) => s !== '').join('.'), reason: issue.message });
    }
    for (const [list, indexes] of removals) {
      for (const i of [...indexes].sort((a, b) => b - a)) list.splice(i, 1);
    }
  }
  throw new Error(`The drafted ${file} still does not validate after dropping invalid items`);
}

function getIn(root: unknown, path: (string | number)[]): unknown {
  return path.reduce<unknown>((node, key) => (node && typeof node === 'object' ? (node as Record<string | number, unknown>)[key] : undefined), root);
}

/** Leaves out empty lists, so the YAML holds only what was drafted. */
function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (!value || typeof value !== 'object') return value;
  for (const [key, v] of Object.entries(value)) {
    if (Array.isArray(v) && v.length === 0) delete (value as Record<string, unknown>)[key];
    else compact(v);
  }
  return value;
}

/**
 * Removes the keys of the stored org.yaml that this build doesn't know,
 * recording each. A stored version was validated strictly when saved, so such
 * a key was saved by a newer build; like the live config's read
 * (readStoredOrgConfig), the draft leaves it out instead of failing on it.
 */
function dropUnknownKeys(doc: Document, dropped: DroppedItem[]): void {
  for (let round = 0; round < 20; round++) {
    const result = OrgYamlSchema.safeParse(doc.toJS());
    if (result.success) return;
    let removed = false;
    for (const issue of result.error.issues) {
      if (issue.code !== 'unrecognized_keys') continue;
      for (const key of issue.keys) {
        const path = [...(issue.path as (string | number)[]), key];
        if (!doc.deleteIn(path)) continue;
        removed = true;
        dropped.push({ file: 'org.yaml', item: path.join('.'), reason: 'unknown to this build (saved by a newer one); applying this draft removes it' });
      }
    }
    // Anything else is a real problem: the strict validation below reports it.
    if (!removed) return;
  }
}

/**
 * Sets org.starterQuestions to the drafted ones unless the org.yaml already
 * lists some: those are the admin's. Returns the list written, if any.
 */
function writeStarterQuestions(orgDoc: Document, draft: WorkingDraft, stamp: string): string[] | null {
  const questions = draft.starterQuestions;
  if (questions.length === 0) return null;
  const org = orgDoc.get('org', true);
  const existing = isMap(org) ? org.get('starterQuestions', true) : undefined;
  if (isSeq(existing) && existing.items.length > 0) {
    draft.notes.push(`org.yaml already lists ${existing.items.length} starter question(s), kept as written; the ${questions.length} drafted were left out.`);
    return null;
  }
  const node = orgDoc.createNode(questions);
  node.commentBefore = stamp;
  if (isMap(org)) {
    org.set('starterQuestions', node);
  } else if (org === undefined || (isScalar(org) && org.value === null)) {
    // First in the file, where org: usually sits.
    orgDoc.delete('org');
    (orgDoc.contents as YAMLMap).items.unshift(orgDoc.createPair('org', { starterQuestions: node }));
  } else {
    // Not a mapping: the validation below rejects the file either way.
    return null;
  }
  return questions;
}

/**
 * The draft as files: `baseOrgYaml` (the stored org.yaml, '' when none) with
 * its catalog section replaced, org.starterQuestions added when it has none,
 * and everything else kept as written, a new
 * semantic.yaml and knowledge.md. Throws when the result does not pass the
 * strict validation saving uses; a draft is only ever stored valid.
 */
export function finishDraft(draft: WorkingDraft, baseOrgYaml: string, draftedAt: Date): DraftResult {
  const catalog = compact(draft.catalog) as Record<string, unknown>;
  const semantic = compact(draft.semantic) as Record<string, unknown>;
  dropInvalid('org.yaml', OrgYamlSchema.shape.catalog, catalog, 'catalog', draft.dropped);
  dropInvalid('semantic.yaml', SemanticYamlSchema, semantic, '', draft.dropped);

  const stamp = ` Drafted from warehouse metadata (${draft.metadata.database}) on ${draftedAt.toISOString().slice(0, 10)}. Review before applying.`;
  const orgDoc = parseDocument(baseOrgYaml);
  if (orgDoc.errors.length > 0) throw new Error(`The stored org.yaml isn't valid YAML (${orgDoc.errors[0].message})`);
  if (orgDoc.contents !== null && !isMap(orgDoc.contents)) throw new Error("The stored org.yaml isn't a mapping");
  // The drafted catalog replaces the stored one whole: list what that loses, for the review.
  const storedCatalog = orgDoc.get('catalog', true);
  if (isMap(storedCatalog)) {
    for (const { key } of storedCatalog.items) {
      const name = isScalar(key) ? String(key.value) : String(key);
      if (!(name in catalog)) {
        draft.dropped.push({ file: 'org.yaml', item: `catalog.${name}`, reason: "in the stored catalog but not drafted; applying this draft removes it" });
      }
    }
  }
  const catalogNode = orgDoc.createNode(catalog);
  catalogNode.commentBefore = stamp;
  orgDoc.set('catalog', catalogNode);
  dropUnknownKeys(orgDoc, draft.dropped);
  const starterQuestions = writeStarterQuestions(orgDoc, draft, stamp);
  // lineWidth 0, as in warehouse-form.ts: the kept sections stay as written, long lines included.
  const orgYaml = orgDoc.toString({ flowCollectionPadding: false, lineWidth: 0 });

  const semanticDoc = new Document(semantic);
  semanticDoc.commentBefore = stamp;
  const files: DraftFiles = { orgYaml, semanticYaml: semanticDoc.toString(), knowledgeMd: draft.knowledge ? `${draft.knowledge}\n` : '' };

  // The same validation saving runs, over the whole config (the kept sections of the base included).
  parseOrgConfigFiles(files);

  return {
    files,
    annotations: {
      items: [
        ...draft.provenance.annotate('org.yaml', catalog, ['catalog']),
        ...(starterQuestions ? draft.provenance.annotate('org.yaml', starterQuestions, ['org', 'starterQuestions']) : []),
        ...draft.provenance.annotate('semantic.yaml', semantic),
        ...(draft.knowledge ? [{ file: 'knowledge.md' as const, path: [], ...fromLlm('drafted prose; check every statement') }] : []),
      ],
      dropped: draft.dropped,
      notes: draft.notes,
    },
  };
}
