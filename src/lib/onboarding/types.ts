import type { ConnectionType } from '@/lib/warehouse/settings/spec';

// Shapes shared by the onboarding drafter, its storage
// (app.org_config_drafts) and the review UI that reads a draft.

/** What a drafted item was read from. */
export type DraftSource = 'information_schema' | 'semantic_view' | 'dbt_manifest' | 'llm';

/** high: read from metadata as written. guess: inferred, to be confirmed by an admin. */
export type DraftConfidence = 'high' | 'guess';

export interface Provenance {
  source: DraftSource;
  confidence: DraftConfidence;
  /** Why the value is what it is, e.g. "kind guessed from the metric name; needs confirmation". */
  note?: string;
}

export type DraftFileName = 'org.yaml' | 'semantic.yaml' | 'knowledge.md';

/** Provenance of one drafted value, at its path in the drafted file (zod-style: keys and list indexes). */
export interface DraftAnnotation extends Provenance {
  file: DraftFileName;
  path: (string | number)[];
}

/** Something the drafter left out, and why. */
export interface DroppedItem {
  file: DraftFileName;
  /** What it was, e.g. 'routingRules: prefer "FOO"'. */
  item: string;
  reason: string;
}

export interface DraftAnnotations {
  items: DraftAnnotation[];
  dropped: DroppedItem[];
  /** Run-level remarks: limits hit, sources unavailable, the LLM step skipped. */
  notes: string[];
  /** Refresh drafts only: what they propose, one change per item. */
  changes?: RefreshChange[];
}

/**
 * onboarding: a whole catalog and semantic layer, reviewed section by section.
 * refresh: only what the stored config lacks, reviewed item by item.
 */
export type DraftKind = 'onboarding' | 'refresh';

/** What a draft was made from, besides the LLM. */
export interface DraftInputs {
  /** The warehouse database read. */
  warehouse: string | null;
  /** Where the dbt manifest came from; null when none was read. An upload is not kept, only its name and size. */
  manifest: { from: 'repo'; path: string } | { from: 'upload'; name: string; bytes: number } | null;
}

/** A list item picked by its name rather than its index, so a change still finds it after the list is edited. */
export interface NamedItem {
  name: string;
}

export type ChangePath = (string | NamedItem)[];

export type RefreshChangeGroup = 'catalog' | 'cubes' | 'dimensions' | 'metrics' | 'routingRules' | 'descriptions';

/** One proposed edit of the stored config, accepted or rejected on its own. */
export interface RefreshChange {
  /** Unique within the draft. */
  id: string;
  file: 'org.yaml' | 'semantic.yaml';
  group: RefreshChangeGroup;
  /** add: append value to the list at path (created when missing). set: write value at path. */
  action: 'add' | 'set';
  path: ChangePath;
  value: unknown;
  /** set only: the value it replaces, when there is one. */
  before?: unknown;
  /** One line for the review, e.g. "New cube ANALYTICS.MARTS.SV_RENTALS". */
  label: string;
  provenance?: Provenance;
  /** Values inside it that were inferred, e.g. "kind: guessed from the metric name". */
  guesses: string[];
}

export interface DraftFiles {
  orgYaml: string;
  semanticYaml: string;
  knowledgeMd: string;
}

export type DraftStatus = 'running' | 'ready' | 'failed' | 'applied' | 'discarded';

// ---------------------------------------------------------------------------
// Warehouse metadata (the collector's output, stored with the draft)
// ---------------------------------------------------------------------------

export interface MetadataColumn {
  name: string;
  dataType: string;
  comment: string | null;
}

export interface MetadataTable {
  /** The table's database (a BigQuery dataset's project) when it isn't WarehouseMetadata.database. */
  database?: string;
  schema: string;
  name: string;
  /** INFORMATION_SCHEMA.TABLES.TABLE_TYPE: BASE TABLE, VIEW, ... */
  type: string;
  /** Snowflake's estimate; null for views. */
  rowCount: number | null;
  comment: string | null;
  /** Empty when the table's schema was not described (excluded, or the column limit was hit). */
  columns: MetadataColumn[];
}

export interface SemanticViewMember {
  name: string;
  /** The logical table it belongs to. */
  table: string | null;
  dataType: string | null;
  comment: string | null;
  expression: string | null;
}

export interface MetadataSemanticView {
  schema: string;
  name: string;
  comment: string | null;
  /** Logical tables and the physical table each reads (database.schema.table), when DESCRIBE names it. */
  tables: { name: string; baseTable: string | null }[];
  dimensions: SemanticViewMember[];
  metrics: SemanticViewMember[];
}

/** The complete value set of a low-cardinality semantic-view dimension. */
export interface DimensionProfile {
  /** database.schema.name of the semantic view. */
  semanticView: string;
  /** The logical table the dimension belongs to: names are unique per table, not per view. */
  table: string | null;
  dimension: string;
  values: string[];
}

export interface WarehouseMetadata {
  /** The engine read; absent for Snowflake, whose snapshot predates it. */
  engine?: ConnectionType;
  database: string;
  /** The connection's current schema, when it has one. */
  defaultSchema: string | null;
  /** `database` as on MetadataTable. */
  schemas: { database?: string; name: string; comment: string | null }[];
  tables: MetadataTable[];
  semanticViews: MetadataSemanticView[];
  profiles: DimensionProfile[];
  /** Limits hit and sources that could not be read; the metadata is partial where these say so. */
  notes: string[];
  /** Statements run. */
  queries: number;
}
