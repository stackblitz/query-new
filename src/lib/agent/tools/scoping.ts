import { z } from 'zod';
import { findModel, qualifiedRelation, type DbtManifest, type DbtModel } from '@/lib/onboarding/dbt-manifest';
import type { CatalogScope } from '@/lib/org-config/catalog';
import { queryDeadline, type QueryDeadline } from '@/lib/warehouse/deadlines';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { TableAccessRefusedError } from '@/lib/warehouse/table-access';
import { assertObjectName } from '@/lib/warehouse/adapters/snowflake/queries';
import { QueryTimeoutError } from '@/lib/warehouse/errors';
import { lookupFailure } from '@/lib/warehouse/query-failure';
import type { ConnectionType, JsonValue, QueryResult, SqlDialect, TableDescription, TableInfo, WarehouseClient } from '@/lib/warehouse/types';

// ===========================================================================
// check_data_availability — scope-check tool for the prod marts layer.
//
// Given a restated analytical question plus the agent's guessed candidate
// tables and/or concepts, this tool checks the prod marts catalog (Snowflake
// `SHOW OBJECTS` / `SHOW SEMANTIC VIEWS` / `SHOW COLUMNS`, metadata-only, no
// warehouse) and returns a structured verdict:
//   - available   — everything asked for exists in prod marts
//   - partial     — some of it exists; a data-team request is drafted for the gap
//   - upstream_only — none of it is in prod marts, but every missing item is
//                   in a dbt model upstream of marts (only with a dbt
//                   manifest configured); a data-team request is drafted
//   - unavailable — none of it exists; a data-team request is drafted
//   - error       — the catalog check itself failed (auth / no access) — NOT
//                   the same as "checked and found nothing" (D8)
//
// The matching / verdict-shaping logic is a pure function (`buildVerdict`) over
// already-fetched plain catalog rows, so it is exhaustively unit-testable with
// no I/O. The one genuine side effect — writing a pending draft row — is an
// injectable dependency on the executor's context, so it too is testable with a
// plain fake. See tasks/dat-846-scope-prod-marts-tool/{plan,decisions}.md.
//
// On a default connection of another engine the catalog comes from
// the adapter's listTables / describeTable instead, the list_tables and
// describe_table tools' path: no semantic views there, and each matched table
// with a date or timestamp column also gets its freshness (that column's
// latest value). The Snowflake path is unchanged.
//
// The lookups are metadata, like list_tables and describe_table: not in the
// org's query history, nor counted against its warehouse limits. A freshness
// MAX() reads the customer's table (a billed scan on BigQuery), so it goes
// through both, as the run's own run_sql does (AdapterCatalog.queryLog):
// one a limit refuses says so in its freshness, and the verdict
// stands.
// ===========================================================================

// D31 — filed tickets note that only prod marts was checked, since v1 does not
// run dbt near-miss enrichment (D23). Kept as an exported constant so the
// deterministic draft assembly and its test reference the exact same string.
export const DBT_NOT_CHECKED_CAVEAT =
  'Note: this reflects the answer surface only; whether an upstream (staging/intermediate) model already exists was not checked.';

// With a dbt manifest, missing items are also looked up in the dbt
// models outside the marts schemas, and the ticket says so instead.
export const DBT_CHECKED_NOTE =
  'Note: upstream (staging/intermediate) dbt models were checked against the dbt manifest; any that exist are named above.';

export const UPSTREAM_REASON = 'Not in prod marts, but a dbt model upstream of marts has it (see upstream).';

/** Another of the run's connections, checked instead of the default's prod marts: its reasons and draft name it. */
export interface CheckedConnection {
  id: string;
  label: string;
}

const placeOf = (connection: CheckedConnection | undefined) => (connection ? `\`${connection.id}\` (${connection.label})` : 'prod marts');

// === Schema (D25/D30 — bounds pinned) ===

export const checkDataAvailabilitySchema = z
  .object({
    question: z
      .string()
      .min(1)
      .max(2000)
      .describe("The user's analytical request, restated in your own words."),
    candidate_tables: z
      .array(z.string())
      .max(20)
      .optional()
      .describe(
        'Prod marts tables you believe are needed. May be bare (`dim_customers`) or fully qualified (`analytics.marts.dim_customers`); a known db.schema. prefix is stripped before matching.',
      ),
    concepts: z
      .array(z.string())
      .max(20)
      .optional()
      .describe(
        'Metrics / entities / breakdowns to look for when you have no specific table candidate (e.g. "ad spend by keyword", "acquisition channel").',
      ),
  })
  .refine(
    (v) =>
      (Array.isArray(v.candidate_tables) && v.candidate_tables.length > 0) ||
      (Array.isArray(v.concepts) && v.concepts.length > 0),
    {
      message: 'Provide at least one of candidate_tables or concepts (a non-empty array).',
    },
  );

export type CheckDataAvailabilityInput = z.infer<typeof checkDataAvailabilitySchema>;

// === Types ===

export interface MartsConfig {
  database: string;
  schemas: string[];
}

/** Plain catalog rows already fetched from Snowflake, scoped to the configured
 * prod-marts schemas (one `IN SCHEMA` call per schema, concatenated).
 * `enrichmentDegraded` is set by the executor when a supplementary catalog call
 * (e.g. SHOW SEMANTIC VIEWS) failed, or a SHOW may have been cut;
 * `degradedReasons` says why, when the cause can be named. */
export interface CatalogSnapshot {
  objects: Array<{
    name: unknown;
    schema_name: unknown;
    kind: unknown;
    comment?: unknown;
    /** What matched[].table names it as, when not its bare name (another engine's: catalog.schema.name). */
    qualified_name?: string;
  }>;
  semanticViews: Array<{
    name: unknown;
    schema_name: unknown;
  }>;
  columns: Array<{
    table_name: unknown;
    schema_name: unknown;
    column_name: unknown;
    comment?: unknown;
    /** Another engine's: its table's qualified_name. */
    qualified_name?: string;
  }>;
  enrichmentDegraded?: boolean;
  degradedReasons?: string[];
}

export type MatchKind = 'table' | 'view' | 'semantic_view';

export interface MatchedEntry {
  table: string;
  matched_on: string;
  /** The synonym (from the metrics doc) that matched, when the concept itself did not. */
  matched_via?: string;
  kind: MatchKind;
  description?: string;
  /** Another engine's: the latest value of the table's first date or timestamp column. */
  freshness?: Freshness;
}

/** `latest` is null for an empty table; `error` (plain words, never the driver's) when it couldn't be read. */
export type Freshness = { column: string; latest: JsonValue } | { column: string; error: string };

/** A dbt model outside the marts schemas that has a missing item. */
export interface UpstreamModel {
  model: string;
  /** database.schema.relation, as far as the manifest knows it. */
  relation: string;
  materialized: string | null;
}

export interface MissingEntry {
  concept_or_table: string;
  reason: string;
  related_table?: string;
  /** Set when a dbt manifest was checked and upstream models have the item. */
  upstream?: UpstreamModel[];
}

/** What buildVerdict reads besides the catalog. */
export interface VerdictSources {
  /** Synonym groups (metricsDocSynonyms) to retry a concept with when it matches nothing. */
  synonyms?: readonly string[][];
  /** The dbt manifest, to look missing items up upstream of marts. */
  manifest?: DbtManifest;
  /** Set when another connection was checked: missing[].reason and the draft name it, not prod marts. */
  connection?: CheckedConnection;
}

export type Verdict = 'available' | 'partial' | 'upstream_only' | 'unavailable';

export interface VerdictResult {
  verdict: Verdict;
  matched: MatchedEntry[];
  missing: MissingEntry[];
  enrichment_degraded?: boolean;
  /** Present for partial/unavailable — the deterministic draft the executor
   * persists and returns as `data_team_request` (with a `draft_id`). */
  draft?: { title: string; description: string };
}

// === Pure matching / verdict logic ===

function norm(s: unknown): string {
  return String(s ?? '')
    .trim()
    .toUpperCase();
}

function objKey(schema: unknown, name: unknown): string {
  return `${norm(schema)}.${norm(name)}`;
}

/** Text as padded, space-separated words: "fact_ad-spend" → " FACT AD SPEND ". */
function words(s: unknown): string {
  const w = norm(s).replace(/[^A-Z0-9]+/g, ' ').trim();
  return w ? ` ${w} ` : '';
}

/**
 * The concept with each synonym it contains swapped for the other terms of
 * its group, as padded words, so a needle only matches whole words: "ARR by
 * plan" gives " ANNUAL RECURRING REVENUE BY PLAN ", and " ARR " never matches
 * "CARRIER".
 */
export function synonymNeedles(concept: string, groups: readonly string[][]): string[] {
  const phrase = words(concept);
  const needles = new Set<string>();
  for (const group of groups) {
    const terms = group.map(words).filter(Boolean);
    for (const term of terms) {
      if (!phrase.includes(term)) continue;
      for (const other of terms) if (other !== term) needles.add(phrase.replace(term, other));
    }
  }
  needles.delete(phrase);
  return [...needles];
}

const MAX_UPSTREAM_MODELS = 5;

const STOP_WORDS = new Set(['A', 'AN', 'AND', 'BY', 'FOR', 'FROM', 'IN', 'OF', 'ON', 'OR', 'PER', 'THE', 'TO', 'WITH']);

/** A concept's words, without stop words: "zones by ZIP code" → ["ZONES", "ZIP", "CODE"]. */
function conceptWords(concept: string): string[] {
  return words(concept)
    .trim()
    .split(' ')
    .filter((w) => w && !STOP_WORDS.has(w));
}

/**
 * A concept word as written, its plurals ("s", "es") and, for a plural, its
 * singular: "ZONES" → ZONE; "ADDRESSES" → ADDRESS; "ADDRESS" stays itself,
 * so its plural ADDRESSES still matches.
 */
function wordForms(w: string): string[] {
  const forms = [w, `${w}S`, `${w}ES`];
  if (w.length > 3 && w.endsWith('S') && !w.endsWith('SS')) forms.push(w.slice(0, -1));
  if (w.length > 4 && w.endsWith('ES')) forms.push(w.slice(0, -2));
  return forms;
}

/** A model's name, relation, description and columns, as words. */
function modelText(m: DbtModel): string {
  return words([m.name, m.relation, m.description, ...m.columns.flatMap((c) => [c.name, c.description])].join(' '));
}

function upstreamModel(m: DbtModel): UpstreamModel {
  return { model: m.name, relation: qualifiedRelation(m), materialized: m.materialized };
}

/**
 * Strip a recognized `<db>.<schema>.` (or `<schema>.`) prefix from a candidate
 * table identifier, so a fully-qualified name the prompt trained the model to
 * produce still matches against the bare `name` column of SHOW OBJECTS (D30).
 * Only known prefixes are stripped — an unrecognized prefix is left intact.
 */
export function stripSchemaPrefix(candidate: string, config: MartsConfig): string {
  const parts = candidate.split('.');
  const dbU = norm(config.database);
  const schemasU = new Set(config.schemas.map(norm));
  if (parts.length === 3 && norm(parts[0]) === dbU && schemasU.has(norm(parts[1]))) {
    return parts[2].trim();
  }
  if (parts.length === 2 && schemasU.has(norm(parts[0]))) {
    return parts[1].trim();
  }
  return candidate.trim();
}

export function buildVerdict(
  input: { question: string; candidate_tables?: string[]; concepts?: string[] },
  catalog: CatalogSnapshot,
  config: MartsConfig,
  sources: VerdictSources = {},
): VerdictResult {
  const candidateInputs = input.candidate_tables ?? [];
  const conceptInputs = input.concepts ?? [];
  const synonyms = sources.synonyms ?? [];

  // The manifest's models outside the marts schemas; one with no schema can't be placed.
  const martsSchemas = new Set(config.schemas.map(norm));
  const upstream = (sources.manifest?.models ?? []).filter(
    (m) => m.schema !== null && !(martsSchemas.has(norm(m.schema)) && (m.database === null || norm(m.database) === norm(config.database))),
  );
  const upstreamText = new Map(upstream.map((m) => [m, modelText(m)]));

  const semanticKeys = new Set(catalog.semanticViews.map((v) => objKey(v.schema_name, v.name)));

  const kindOf = (obj: CatalogSnapshot['objects'][number]): MatchKind => {
    if (semanticKeys.has(objKey(obj.schema_name, obj.name))) return 'semantic_view';
    return norm(obj.kind) === 'TABLE' ? 'table' : 'view';
  };

  // Dedupe matches by schema-qualified object identity; first matched_on wins.
  // Another engine's by its full name: two BigQuery projects can hold the same dataset.table.
  const matchedMap = new Map<string, MatchedEntry>();
  const addMatch = (obj: CatalogSnapshot['objects'][number], matchedOn: string, via?: string) => {
    const key = obj.qualified_name !== undefined ? norm(obj.qualified_name) : objKey(obj.schema_name, obj.name);
    if (matchedMap.has(key)) return;
    const entry: MatchedEntry = {
      table: obj.qualified_name ?? String(obj.name),
      matched_on: matchedOn,
      ...(via && { matched_via: via }),
      kind: kindOf(obj),
    };
    const comment = obj.comment;
    if (comment != null && String(comment).trim() !== '') {
      entry.description = String(comment);
    }
    matchedMap.set(key, entry);
  };

  const missing: MissingEntry[] = [];
  // Missing entries that came from a *concept* (as opposed to a whole missing
  // table) — candidates for related_table attribution (D35).
  const missingConceptEntries: MissingEntry[] = [];

  // --- Candidate tables: exact (bare) name match. ---
  for (const cand of candidateInputs) {
    const bare = norm(stripSchemaPrefix(cand, config));
    // Another engine's tables match by the name matched[] gives them (a BigQuery table of another project keeps its project) first,
    // then by schema.name (with <database>. before it only for an engine without catalogs, so a full name never takes another project's table);
    // by bare name only for an unqualified candidate, so a qualified one never takes a same-named table of another surface schema.
    // Snowflake's SHOW rows have no qualified_name and match on the bare name alone, as before: there `finance.orders` can still take `marts.orders`.
    const parts = cand.split('.').map(norm);
    const schemaName = parts.length === 2 || (parts.length === 3 && parts[0] === norm(config.database)) ? parts.slice(-2).join('.') : undefined;
    const obj =
      catalog.objects.find((o) => o.qualified_name !== undefined && norm(o.qualified_name) === norm(cand)) ??
      catalog.objects.find((o) => o.qualified_name !== undefined && objKey(o.schema_name, o.name) === schemaName && (parts.length === 2 || norm(o.qualified_name) === schemaName)) ??
      catalog.objects.find((o) => norm(o.name) === bare && (o.qualified_name === undefined || parts.length === 1));
    if (obj) {
      addMatch(obj, cand);
    } else {
      const model = findModel(upstream, stripSchemaPrefix(cand, config));
      missing.push(
        model
          ? { concept_or_table: cand, reason: UPSTREAM_REASON, upstream: [upstreamModel(model)] }
          : { concept_or_table: cand, reason: sources.connection ? `Not found in ${placeOf(sources.connection)}.` : 'Not found in the prod marts catalog.' },
      );
    }
  }

  // An object whose name / comment matches, else the object of the first
  // column whose name / comment does.
  const findObject = (matches: (text: unknown) => boolean) => {
    const obj = catalog.objects.find((o) => matches(o.name) || matches(o.comment));
    if (obj) return obj;
    const col = catalog.columns.find((c) => matches(c.column_name) || matches(c.comment));
    // Another engine's column rows name their table in full: the column's own table, not a same-named one of another schema or project.
    return col
      ? catalog.objects.find((o) => norm(o.name) === norm(col.table_name) && (o.qualified_name === undefined || (col.qualified_name !== undefined ? norm(o.qualified_name) === norm(col.qualified_name) : norm(o.schema_name) === norm(col.schema_name))))
      : undefined;
  };

  // --- Concepts: case-insensitive substring against object names / comments,
  //     then column names / comments (D30, D36 — comment scan widens recall);
  //     failing that, the same ignoring separators ("ad spend" in AD_SPEND),
  //     then with each synonym, on whole words. ---
  for (const concept of conceptInputs) {
    const needle = norm(concept);
    const phrase = words(concept);
    const needles = synonymNeedles(concept, synonyms);
    const exact = (text: unknown) => norm(text).includes(needle);
    const loose = (text: unknown) => phrase !== '' && words(text).includes(phrase);
    let matchedObj = findObject(exact) ?? findObject(loose);
    let via: string | undefined;
    for (const synonym of needles) {
      if (matchedObj) break;
      matchedObj = findObject((text) => words(text).includes(synonym));
      if (matchedObj) via = synonym.trim();
    }
    if (matchedObj) {
      addMatch(matchedObj, concept, via);
    } else {
      // Upstream only on whole words: a substring ("ARR" in CARRIER) would
      // turn "unavailable" into an upstream_only verdict naming the wrong model.
      const tests = [loose, ...needles.map((s) => (text: unknown) => words(text).includes(s))];
      const has = (text: unknown) => tests.some((test) => test(text));
      // A concept rarely names a model word for word ("evacuation zone overlap
      // by ZIP code" vs int_evac_zone_overlap_by_zip), so upstream a model
      // also counts when its text has every word of the concept (whole, or
      // as its plural or singular, so "zone" finds "zones" and "address"
      // "addresses", but "arr" not "arrival"). Models named for the concept
      // first, then those whose description or columns mention it, then
      // those with every word.
      const all = conceptWords(concept);
      const hasWord = (text: string, w: string) => wordForms(w).some((form) => text.includes(` ${form} `));
      const hasAll = (m: DbtModel) => all.length > 0 && all.every((w) => hasWord(upstreamText.get(m)!, w));
      const named = upstream.filter((m) => has(m.name) || has(m.relation));
      const mentioned = upstream.filter((m) => !named.includes(m) && (has(m.description) || m.columns.some((c) => has(c.name) || has(c.description))));
      const models = [...named, ...mentioned, ...upstream.filter((m) => !named.includes(m) && !mentioned.includes(m) && hasAll(m))].slice(0, MAX_UPSTREAM_MODELS);
      const entry: MissingEntry = models.length
        ? { concept_or_table: concept, reason: UPSTREAM_REASON, upstream: models.map(upstreamModel) }
        : { concept_or_table: concept, reason: `No matching table, column, or description found in ${sources.connection ? placeOf(sources.connection) : 'the prod marts catalog'}.` };
      missing.push(entry);
      missingConceptEntries.push(entry);
    }
  }

  const matched = [...matchedMap.values()];

  // related_table (D35): attribute a missing *concept* to a base table only on
  // a strict 1:1 pairing — exactly one table matched AND exactly one thing is
  // missing overall. That is the actionable "this table exists but lacks the
  // specific breakdown" case. With 2+ misses there is no safe signal for which
  // (if any) the matched table is a base for, so guessing would render a false
  // claim ("aws costs, a breakdown of FACT_CHURN"); leave it blank instead. A
  // missing whole *table* is never in missingConceptEntries, so it is unaffected.
  if (matched.length === 1 && missing.length === 1) {
    for (const entry of missingConceptEntries) {
      entry.related_table = matched[0].table;
    }
  }

  let verdict: Verdict;
  if (missing.length === 0) verdict = 'available';
  else if (matched.length > 0) verdict = 'partial';
  else if (missing.every((m) => m.upstream)) verdict = 'upstream_only';
  else verdict = 'unavailable';

  const result: VerdictResult = { verdict, matched, missing };
  if (catalog.enrichmentDegraded) result.enrichment_degraded = true;
  if (verdict !== 'available') {
    // A degraded check's draft says so: what reads as missing may only be past what was read.
    const incomplete = catalog.enrichmentDegraded ? (catalog.degradedReasons ?? []) : undefined;
    result.draft = assembleDraft(input.question, matched, missing, sources.manifest !== undefined, sources.connection, incomplete);
  }
  return result;
}

/** Deterministic, ticket-ready title + markdown description (D31). Never left
 * to the model to compose — the executor persists these verbatim into the
 * draft row and returns them so the filing tool can use them unchanged.
 * `incomplete`, set for a degraded check, lists why it was. */
export function assembleDraft(
  question: string,
  matched: MatchedEntry[],
  missing: MissingEntry[],
  upstreamChecked = false,
  connection?: CheckedConnection,
  incomplete?: readonly string[],
): { title: string; description: string } {
  const place = placeOf(connection);
  const q = question.trim();
  const shortQ = q.length > 80 ? `${q.slice(0, 77)}...` : q;
  const title = `Data request: ${shortQ}`;

  const missingList = missing.length
    ? missing
        .map((m) => {
          const rel = m.related_table
            ? ` (a breakdown of the existing \`${m.related_table}\`)`
            : '';
          const upstream = m.upstream
            ? ` Upstream: ${m.upstream.map((u) => `\`${u.model}\` (${u.relation}${u.materialized ? `, ${u.materialized}` : ''})`).join(', ')}.`
            : '';
          return `- ${m.concept_or_table}${rel} — ${m.reason}${upstream}`;
        })
        .join('\n')
    : '- (none)';

  const matchedList = matched.length
    ? matched
        .map((m) => `- \`${m.table}\` (${m.kind})${m.description ? ` — ${m.description}` : ''}`)
        .join('\n')
    : `_None of the requested data was found in ${place}._`;

  const incompleteSection = incomplete
    ? [
        '**The check was incomplete**',
        `Part of the ${place} catalog was not read, so some of what is listed below as not found may already exist. Check for it before building anything new:`,
        ...(incomplete.length ? incomplete.map((r) => `- ${r}`) : ['- Part of the catalog lookup failed or was cut short.']),
        '',
      ]
    : [];

  const description = [
    '**Request**',
    q,
    '',
    ...incompleteSection,
    incomplete ? `**Not found in ${place} (the check was incomplete)**` : `**Not available in ${place}**`,
    missingList,
    '',
    `**Closest existing in ${place}**`,
    matchedList,
    '',
    // No manifest is read for another connection: its marts are the default's.
    connection ? `Note: this reflects ${place} only; dbt models were not checked.` : upstreamChecked ? DBT_CHECKED_NOTE : DBT_NOT_CHECKED_CAVEAT,
  ].join('\n');

  return { title, description };
}

// === Executor ===

/** Pending draft rows live for 30 minutes (D22) — enough to read the draft,
 * decide, and confirm in a later run, without lingering. */
const DRAFT_TTL_MS = 30 * 60 * 1000;

export type InsertDraftFn = (row: {
  runId: string;
  userId: string;
  title: string;
  description: string;
  expiresAt: Date;
}) => Promise<{ id: string }>;

/** Another engine's client, and what reading its catalog needs. */
export interface AdapterCatalog {
  client: Pick<WarehouseClient, 'listTables' | 'describeTable' | 'runQuery' | 'isOpen'>;
  /** The connection's engine: its adapter's rule reads a failed listing. */
  type: ConnectionType;
  dialect: SqlDialect;
  /** queryDeadline('metadata', <the run's signal>): each lookup's, and the budget of all the describes, then of all the freshness queries. */
  deadline: QueryDeadline;
  /** Runs a freshness query in the org's query history and under its warehouse limits (withQueryLog); unset, unlogged. */
  queryLog?: (sql: string, run: () => Promise<QueryResult>) => Promise<QueryResult>;
  now?: () => number;
}

/** Executor context. `runShow` runs a single SHOW statement and returns its
 * rows (wired to the caller's Snowflake connection in mcp-server); `adapter`,
 * when set, reads another engine's catalog instead. One of the two. `insertDraft`
 * defaults to the real DB insert but is injectable so the draft-row side effect
 * is testable with a plain fake. `userId`/`runId` follow research.ts's optional
 * `attribution` shape (a draft is only filed when both are present). */
export interface CheckDataAvailabilityCtx {
  userId?: string;
  runId?: string;
  runShow?: (sql: string) => Promise<Array<Record<string, unknown>>>;
  adapter?: AdapterCatalog;
  insertDraft?: InsertDraftFn;
  /** The caller's getCatalogScope(orgId). */
  catalogScope: CatalogScope;
  /** Synonym groups for concept matching (the metrics doc's); unset or failing = none. */
  synonyms?: () => Promise<string[][]>;
  /** The dbt manifest, when one is configured: missing items are then looked up upstream of marts. */
  manifest?: () => Promise<DbtManifest>;
  /** Another of the run's connections, checked instead of the default: the verdict names it. */
  connection?: CheckedConnection;
  /** Where catalogScope's database and schemas are set, named in the log when SHOW can't take one. Unset: by catalogScope.source. */
  namesFrom?: string;
}

export interface CheckDataAvailabilityResult {
  verdict: Verdict | 'error';
  matched: MatchedEntry[];
  missing: MissingEntry[];
  enrichment_degraded?: boolean;
  /** Why enrichment_degraded is set, when the cause can be named: each SHOW that hit Snowflake's row cap or failed. */
  degraded_reasons?: string[];
  /** With a manifest configured and something missing: whether it could be read for the upstream check. */
  upstream_checked?: boolean;
  error?: string;
  data_team_request?: {
    title: string;
    description: string;
    draft_id: string;
  };
}

/**
 * The answer-surface catalog target from the shared catalog scope
 * (src/lib/org-config/catalog.ts: org config catalog.answerSurface, else the
 * ANSWER_SURFACE_DATABASE / ANSWER_SURFACE_SCHEMAS env), failing closed with a clear
 * config error if neither sets it (D30/D38, symmetric to LINEAR_DATA_TEAM_KEY).
 * Deliberately NOT SNOWFLAKE_DATABASE/SNOWFLAKE_SCHEMA — those are the default
 * *connection* fallback, and conflating them would reintroduce the "assume the
 * connection's default database" bug D8 rejected.
 */
export function getMartsConfig(scope: CatalogScope): MartsConfig {
  if (scope.source === 'default' || scope.schemas.length === 0) {
    throw new Error(
      'check_data_availability is not configured: ANSWER_SURFACE_DATABASE and ANSWER_SURFACE_SCHEMAS (comma-separated) must be set.',
    );
  }
  return { database: scope.database, schemas: [...scope.schemas] };
}

const defaultInsertDraft: InsertDraftFn = async (row) => {
  // Imported lazily so this module stays import-pure (no DB client constructed)
  // for the pure-logic unit tests, which always inject their own insert.
  const { db } = await import('@/lib/db');
  const { dataTeamRequestDrafts } = await import('@/lib/db/schema');
  const [inserted] = await db
    .insert(dataTeamRequestDrafts)
    .values({
      runId: row.runId,
      userId: row.userId,
      title: row.title,
      description: row.description,
      expiresAt: row.expiresAt,
    })
    .returning({ id: dataTeamRequestDrafts.id });
  return { id: inserted.id };
};

/**
 * Issue a SHOW command once per configured schema, scoped with
 * `IN SCHEMA <db>.<schema>`, and concatenate the rows. Per-schema rather than a
 * single `IN DATABASE <db>` call because a whole-database SHOW returns one row
 * per object (or column) across *every* schema — including schemas this tool
 * excludes — and Snowflake caps SHOW at 10,000 rows, so a whole-database call
 * could silently truncate (causing false "unavailable") or error on a real
 * production database before any client-side schema filter runs. All calls
 * remain metadata-only (no warehouse resume), so the extra round trips are a
 * latency cost, not a billing cost (D24). `command` is one of
 * `SHOW OBJECTS` / `SHOW SEMANTIC VIEWS` / `SHOW COLUMNS`, sent as written:
 * runShowOn's runQuery appends no LIMIT above Snowflake's 10,000-row SHOW
 * ceiling (RowLimitSyntax.appendLimitMax), and SHOW COLUMNS has no
 * LIMIT clause.
 *
 * One schema can still hold more than that (300 tables of 40 columns), and
 * Snowflake drops the rest without an error. A schema's SHOW that returns
 * SHOW_MAX_ROWS rows may have been cut, so it is added to `capped` and the
 * verdict is degraded. Only once every schema's SHOW succeeded: a
 * later failure throws the rows away, and the caller names that instead. runShowOn reads no more than SHOW_MAX_ROWS,
 * so a runQuery result marked truncated is caught by the same count. Paging
 * with `LIMIT … FROM '<name>'` isn't an option: SHOW COLUMNS has no LIMIT.
 *
 * The names go into the SQL as written, so each must be a Snowflake name (assertObjectName, as list_tables'
 * schema filter): a catalog saved before the save rule on names, a Snowflake connection's database and schema
 * settings, or the ANSWER_SURFACE_* env may hold one that isn't. It throws here, before any SHOW is sent, as a
 * failed SHOW does; the log says where the names are set (`namesFrom`), never the name.
 */
async function runShowPerSchema(
  runShow: (sql: string) => Promise<Array<Record<string, unknown>>>,
  config: MartsConfig,
  command: 'SHOW OBJECTS' | 'SHOW SEMANTIC VIEWS' | 'SHOW COLUMNS',
  capped: string[],
  namesFrom: string,
): Promise<Array<Record<string, unknown>>> {
  try {
    assertObjectName(config.database, 'database', 1);
    for (const schema of config.schemas) assertObjectName(schema, 'schema', 1);
  } catch (error) {
    console.warn(`[check_data_availability] ${command} not sent: the database or a schema set in ${namesFrom} is not a Snowflake name`);
    throw error;
  }
  const rows: Array<Record<string, unknown>> = [];
  const cut: string[] = [];
  for (const schema of config.schemas) {
    const sql = `${command} IN SCHEMA ${config.database}.${schema}`;
    const schemaRows = await runShow(sql);
    if (schemaRows.length >= SHOW_MAX_ROWS) cut.push(showCapReason(sql));
    rows.push(...schemaRows);
  }
  capped.push(...cut);
  return rows;
}

// Code-quoted: the reason is also a line of the drafted ticket's markdown.
const showCapReason = (sql: string) =>
  `\`${sql}\` returned ${SHOW_MAX_ROWS.toLocaleString('en-US')} rows, the most Snowflake returns for a SHOW: anything past them was not checked.`;

/** The most rows Snowflake returns for a SHOW, whatever its LIMIT: the cap runShowOn reads up to. */
export const SHOW_MAX_ROWS = 10_000;

/**
 * runShow on the run's Snowflake client, through its runQuery: each SHOW passes the read-only guard,
 * at most SHOW_MAX_ROWS rows are read, and it has the metadata deadline and is cancelled when the run stops.
 * Metadata, as list_tables' and describe_table's lookups are: not in the org's query history, nor
 * counted against its warehouse limits.
 */
export function runShowOn(client: Pick<WarehouseClient, 'runQuery'>, signal?: AbortSignal): (sql: string) => Promise<Array<Record<string, unknown>>> {
  return async (sql) => (await client.runQuery(sql, { maxRows: SHOW_MAX_ROWS, ...queryDeadline('metadata', signal) })).rows;
}

// The driver's text for a login or network failure can name the host, the account or the user: the agent
// gets plain words, or the SQL's own error redacted, and the code is logged.
const errorResult = async (error: unknown, type: ConnectionType): Promise<{ type: 'data'; data: CheckDataAvailabilityResult }> => ({
  type: 'data',
  data: { verdict: 'error', matched: [], missing: [], error: await lookupFailure(error, type, '[check_data_availability] catalog listing failed') },
});

// A stopped run (its signal cancelled the lookup) ends here: no verdict, and no draft filed for it.
const stopped = (error: unknown, signal?: AbortSignal) => signal?.aborted === true || (error instanceof QueryTimeoutError && error.reason === 'aborted');

/** Tables described for concept matching: the rest of a larger surface is matched on names and descriptions only (enrichment_degraded). */
export const MAX_DESCRIBED_TABLES = 200;
/** Matched tables whose freshness is read, in matched[] order: one MAX() query each. */
export const MAX_FRESHNESS_TABLES = 5;

/** A column type that holds a date or a point in time, in any engine's words (date, timestamptz, DATETIME, Nullable(DateTime64(3)), TIMESTAMP_NTZ). */
const DATE_TYPE = /\b(date|date32|datetime|datetime2|datetime64|smalldatetime|timestamp\w*)\b/i;
const CONTAINER_TYPE = /\b(array|map|struct|tuple|list|range)\b|\[\]/i;

export function freshnessColumn(columns: TableDescription['columns']): string | undefined {
  // BigQuery lists a STRUCT's fields after it as parent.child: no MAX() can name one as a column.
  const fieldsOf = columns.filter((c) => CONTAINER_TYPE.test(c.type)).map((c) => `${c.name}.`);
  return columns.find((c) => DATE_TYPE.test(c.type) && !CONTAINER_TYPE.test(c.type) && !fieldsOf.some((prefix) => c.name.startsWith(prefix)))?.name;
}

/**
 * The catalog of another engine's connection, as the Snowflake
 * rows buildVerdict reads: the answer-surface schemas' tables from one
 * listTables (schemas matched case-insensitively, as the SHOW path's), and,
 * with a concept no table name or description matches, each table's columns from describeTable, up to
 * MAX_DESCRIBED_TABLES within one metadata deadline. A table that can't be
 * described, or the budget running out, degrades the verdict; a failed
 * listing is the caller's `error`.
 */
class AdapterCatalogReader {
  private readonly now: () => number;
  private readonly described = new Map<string, Promise<TableDescription | undefined>>();
  private readonly tables = new Map<string, TableInfo>();
  /** Set once a warehouse limit refused a freshness query: the rest would be refused too, so they aren't tried. */
  private refused: string | undefined;
  degraded = false;

  constructor(
    private readonly adapter: AdapterCatalog,
    private readonly config: MartsConfig,
  ) {
    this.now = adapter.now ?? Date.now;
  }

  static qualified(t: TableInfo): string {
    return [t.catalog, t.schema, t.name].filter((p): p is string => p !== undefined && p !== '').join('.');
  }

  async objects(): Promise<CatalogSnapshot['objects']> {
    const schemas = new Set(this.config.schemas.map(norm));
    const listed = await this.adapter.client.listTables({}, this.adapter.deadline);
    const onSurface = listed.filter((t) => schemas.has(norm(t.schema)) && t.kind !== 'SEMANTIC_VIEW');
    for (const t of onSurface) this.tables.set(AdapterCatalogReader.qualified(t), t);
    return onSurface.map((t) => ({
      name: t.name,
      schema_name: t.schema,
      kind: t.kind,
      ...(t.description && { comment: t.description }),
      qualified_name: AdapterCatalogReader.qualified(t),
    }));
  }

  /** Every surface table's columns, as SHOW COLUMNS rows. */
  async columns(): Promise<CatalogSnapshot['columns']> {
    const all = [...this.tables.values()];
    if (all.length > MAX_DESCRIBED_TABLES) this.degraded = true;
    const budget = this.budget();
    const rows: CatalogSnapshot['columns'] = [];
    for (const t of all.slice(0, MAX_DESCRIBED_TABLES)) {
      const described = await this.describe(t, budget);
      if (described === 'stop') break;
      for (const c of described?.columns ?? []) rows.push({ table_name: t.name, schema_name: t.schema, column_name: c.name, ...(c.comment && { comment: c.comment }), qualified_name: AdapterCatalogReader.qualified(t) });
    }
    return rows;
  }

  /** matched[] with the freshness of its first MAX_FRESHNESS_TABLES tables that have a date or timestamp column. */
  async withFreshness(matched: MatchedEntry[]): Promise<MatchedEntry[]> {
    const describeBudget = this.budget();
    const queryBudget = this.budget();
    const out: MatchedEntry[] = [];
    let read = 0;
    for (const entry of matched) {
      const table = this.tables.get(entry.table);
      if (!table || entry.kind === 'semantic_view' || read >= MAX_FRESHNESS_TABLES) {
        out.push(entry);
        continue;
      }
      const described = await this.describe(table, describeBudget);
      const column = described && described !== 'stop' ? freshnessColumn(described.columns) : undefined;
      if (!column) {
        out.push(entry);
        continue;
      }
      read++;
      out.push({ ...entry, freshness: await this.latest(table, column, queryBudget) });
    }
    return out;
  }

  private budget(): () => number {
    const end = this.now() + this.adapter.deadline.timeoutMs;
    return () => end - this.now();
  }

  /** Cached per table; 'stop' once the budget is spent or the session dropped. Rethrows when the run stopped. */
  private async describe(t: TableInfo, left: () => number): Promise<TableDescription | undefined | 'stop'> {
    const key = AdapterCatalogReader.qualified(t);
    const cached = this.described.get(key);
    if (cached) return cached;
    const timeoutMs = left();
    if (timeoutMs <= 0 || this.adapter.client.isOpen?.() === false) {
      this.degraded = true;
      return 'stop';
    }
    const { signal } = this.adapter.deadline;
    const pending = this.adapter.client
      .describeTable({ ...(t.catalog !== undefined && { catalog: t.catalog }), schema: t.schema, name: t.name }, { timeoutMs, ...(signal && { signal }) })
      .catch((error: unknown) => {
        if (stopped(error, signal)) throw error;
        this.degraded = true;
        return undefined;
      });
    this.described.set(key, pending);
    return pending;
  }

  private async latest(t: TableInfo, column: string, left: () => number): Promise<Freshness> {
    const timeoutMs = left();
    if (this.refused !== undefined) return { column, error: this.refused };
    if (timeoutMs <= 0) return { column, error: 'Not read: the time for freshness checks ran out.' };
    const q = DIALECTS[this.adapter.dialect].quoteIdentifier;
    const from = [t.catalog, t.schema, t.name].filter((p): p is string => p !== undefined && p !== '').map(q).join('.');
    const { signal } = this.adapter.deadline;
    try {
      const sql = `SELECT MAX(${q(column)}) AS latest FROM ${from}`;
      const run = () => this.adapter.client.runQuery(sql, { maxRows: 1, timeoutMs, ...(signal && { signal }) });
      const result = await (this.adapter.queryLog ? this.adapter.queryLog(sql, run) : run());
      const row = result.rows[0];
      return { column, latest: row && result.columns[0] !== undefined ? (row[result.columns[0]] ?? null) : null };
    } catch (error) {
      if (stopped(error, signal)) throw error;
      // The org's own limit, written for the user (run_sql returns it as is): nothing ran.
      if (error instanceof WarehouseLimitError) {
        this.refused = `Not read: ${error.message}`;
        return { column, error: this.refused };
      }
      // The org's tableAccess rules keep the user from this table: the reason names the table and role.
      if (error instanceof TableAccessRefusedError) return { column, error: `Not read: ${error.message}` };
      // The driver's text can quote the statement or the server: the agent gets plain words.
      return { column, error: error instanceof QueryTimeoutError ? 'Not read: the query timed out.' : 'Not read: the query failed.' };
    }
  }
}

export async function executeCheckDataAvailability(
  args: { question: string; candidate_tables?: string[]; concepts?: string[] },
  ctx: CheckDataAvailabilityCtx,
): Promise<{ type: 'data'; data: CheckDataAvailabilityResult }> {
  // Fail closed on missing config before any Snowflake round trip (D30/D38).
  const config = getMartsConfig(ctx.catalogScope);
  const insertDraft = ctx.insertDraft ?? defaultInsertDraft;
  const namesFrom = ctx.namesFrom ?? (ctx.catalogScope.source === 'env' ? 'ANSWER_SURFACE_DATABASE / ANSWER_SURFACE_SCHEMAS' : 'catalog.answerSurface');

  let snapshot: CatalogSnapshot;
  let reader: AdapterCatalogReader | undefined;
  // Why the check is degraded: each SHOW that failed or hit Snowflake's row cap, named in degraded_reasons.
  const degradedReasons: string[] = [];
  if (ctx.adapter) {
    // Another engine: the listing is authoritative, as SHOW OBJECTS is below; columns are enrichment.
    reader = new AdapterCatalogReader(ctx.adapter, config);
    let objects: CatalogSnapshot['objects'];
    try {
      objects = await reader.objects();
    } catch (error) {
      if (stopped(error, ctx.adapter.deadline.signal)) throw error;
      return errorResult(error, ctx.adapter.type);
    }
    // Columns cost a describe per table (a job each on BigQuery): read only when a concept matches no table name or description.
    const byName = args.concepts?.length ? buildVerdict({ question: args.question, concepts: args.concepts }, { objects, semanticViews: [], columns: [] }, config) : undefined;
    const columns = byName && byName.missing.length > 0 ? await reader.columns() : [];
    snapshot = { objects, semanticViews: [], columns, enrichmentDegraded: reader.degraded };
  } else {
    const { runShow } = ctx;
    if (!runShow) throw new Error('check_data_availability needs a catalog to read: runShow or adapter');
    // (1) Authoritative catalog read: SHOW OBJECTS once per configured schema
    // (IN SCHEMA <db>.<schema>). A failure here is a genuine catalog-check failure
    // (auth / no access) — surface it as `error`, never coerce into
    // `unavailable` (D8).
    let objects: Array<Record<string, unknown>>;
    try {
      objects = await runShowPerSchema(runShow, config, 'SHOW OBJECTS', degradedReasons, namesFrom);
    } catch (error) {
      if (stopped(error)) throw error;
      return errorResult(error, 'snowflake');
    }

    // (2) Supplementary catalog calls, also per schema. These are enrichment: a
    // failure degrades the verdict's completeness (D17/D23) but must NOT turn it
    // into `error`. The reason is plain words: the driver's text can name the account or user.
    let semanticViews: Array<Record<string, unknown>> = [];
    try {
      semanticViews = await runShowPerSchema(runShow, config, 'SHOW SEMANTIC VIEWS', degradedReasons, namesFrom);
    } catch (error) {
      if (stopped(error)) throw error;
      degradedReasons.push('SHOW SEMANTIC VIEWS failed: semantic views were not checked.');
    }

    // (3) Columns per schema (D24) — not a per-candidate loop, and not a single
    // whole-database call (see runShowPerSchema for the 10,000-row-cap rationale).
    let columns: Array<Record<string, unknown>> = [];
    try {
      columns = await runShowPerSchema(runShow, config, 'SHOW COLUMNS', degradedReasons, namesFrom);
    } catch (error) {
      if (stopped(error)) throw error;
      degradedReasons.push('SHOW COLUMNS failed: no column names or comments were checked.');
    }

    snapshot = {
      objects: objects as CatalogSnapshot['objects'],
      semanticViews: semanticViews as CatalogSnapshot['semanticViews'],
      columns: columns as CatalogSnapshot['columns'],
      // A capped SHOW OBJECTS too: the verdict stands on the rows read, but a table past the cap reads as missing.
      enrichmentDegraded: degradedReasons.length > 0,
      degradedReasons,
    };
  }
  // (4) Optional sources, read only when they can change the answer. Neither
  // failing is a catalog failure: synonyms just widen recall, and the
  // manifest's absence is reported as upstream_checked: false.
  const synonyms = args.concepts?.length && ctx.synonyms ? await ctx.synonyms().catch(() => []) : [];
  let verdict = buildVerdict(args, snapshot, config, { synonyms, ...(ctx.connection && { connection: ctx.connection }) });
  let upstreamChecked: boolean | undefined;
  if (ctx.manifest && verdict.missing.length > 0) {
    try {
      verdict = buildVerdict(args, snapshot, config, { synonyms, manifest: await ctx.manifest() });
      upstreamChecked = true;
    } catch (error) {
      console.warn(`[check_data_availability] dbt manifest not read, upstream not checked: ${error instanceof Error ? error.message : String(error)}`);
      upstreamChecked = false;
    }
  }

  const data: CheckDataAvailabilityResult = {
    verdict: verdict.verdict,
    matched: reader ? await reader.withFreshness(verdict.matched) : verdict.matched,
    missing: verdict.missing,
  };
  // The freshness step describes tables too, after the snapshot took reader.degraded.
  if (verdict.enrichment_degraded || reader?.degraded) data.enrichment_degraded = true;
  if (degradedReasons.length > 0) data.degraded_reasons = degradedReasons;
  if (upstreamChecked !== undefined) data.upstream_checked = upstreamChecked;

  // Persist the pending draft and attach the filing handle. Only when we can
  // attribute it (both userId and runId present) — an unattributable draft
  // can't be filed anyway (D20), and we avoid an FK violation.
  if (verdict.draft && ctx.userId && ctx.runId) {
    const { id } = await insertDraft({
      runId: ctx.runId,
      userId: ctx.userId,
      title: verdict.draft.title,
      description: verdict.draft.description,
      expiresAt: new Date(Date.now() + DRAFT_TTL_MS),
    });
    data.data_team_request = {
      title: verdict.draft.title,
      description: verdict.draft.description,
      draft_id: id,
    };
  }

  return { type: 'data', data };
}

// === Tool definition for Claude API ===

export const scopingTools = [
  {
    name: 'check_data_availability',
    description: `Check whether the data needed to answer a question actually exists in the prod marts layer, and — if it does not — draft a data-team request for the gap.

Use this as a FALLBACK, only after your usual discovery steps come up empty: call get_metrics_docs first for any metric, check list_tables and the table descriptions from describe_table, and never call this for ARR/MRR/customer-metric questions (those are always served by the semantic view). Reach for this tool when you are about to query unfamiliar data and want to confirm it is really in prod marts before answering.

Decompose a compound question into separate candidate_tables / concepts entries so partial coverage is detected per component. Returns a verdict:
- available: everything asked for exists — proceed to query it.
- partial: some exists — answer the covered slice using matched[], and offer (do not block on) the drafted data_team_request for the gap.
- unavailable: none exists — refuse rather than fabricate, and present the drafted data_team_request.
- error: the catalog check itself failed (e.g. this connection cannot see prod marts) — this is NOT the same as "the data doesn't exist"; do not draft a request.

Read any matched[].description (the object's Snowflake comment) before answering confidently — a name match alone does not guarantee the data means what was asked (currency, forecast-vs-actual, deprecation, etc.).`,
    input_schema: {
      type: 'object' as const,
      properties: {
        question: {
          type: 'string',
          description: "The user's analytical request, restated in your own words.",
        },
        candidate_tables: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Prod marts tables you believe are needed. May be bare or fully qualified (a known db.schema. prefix is stripped before matching).',
        },
        concepts: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Metrics / entities / breakdowns to look for when you have no specific table candidate (e.g. "ad spend by keyword").',
        },
      },
      required: ['question'],
    },
  },
];
