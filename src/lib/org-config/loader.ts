import { isMap, isScalar, LineCounter, parseDocument, type Document } from 'yaml';
import { z } from 'zod';
// Relative, as is everything this module imports: vitest.eval.config.ts loads it
// (evals/harness/pack.ts) before the "@/" alias exists (evals-config-load.test.ts).
import { parseEvalsYaml } from '../evals/case-schema';
import { connectionDialect } from '../warehouse/dialect-hints';
import { CONTROL_PLANE_ENGINES } from '../warehouse/settings/control-plane';
import { CONNECTION_TYPES } from '../warehouse/settings/spec';
import type { SqlDialect } from '../warehouse/types';
import { orgConnections } from './connections';
import { CONNECTION_ID_PATTERN, ConnectionsSectionAfterLeftOutSchema, LEGACY_WAREHOUSE_CONNECTION_ID, refuseNonSnowflakeCatalogNames, StoredConnectionsSectionSchema } from './connections-schema';
import { migrateOrgConfigDocuments, type OrgConfigDocuments, type OrgConfigMigration } from './migrations';
import {
  findCube,
  INTEGRATION_SCHEMA_KIT,
  isOidcClientSecretRef,
  KnowledgeSchema,
  OrgYamlAuthSchema,
  OrgYamlBrandingSchema,
  OrgYamlSchema,
  PACK_INTEGRATIONS,
  PROMPT_NOTES_MAX_CHARS,
  SecretRefSchema,
  SemanticYamlSchema,
  STARTER_QUESTION_MAX_CHARS,
  STARTER_QUESTIONS_MAX,
  StoredEmailSectionSchema,
  StoredWarehouseSectionSchema,
  type BrandingSections,
  type OrgConfig,
  type OrgYaml,
  type SemanticYaml,
  type StoredAuthSections,
} from './schema';
import { withoutStoredCredentials } from './url-credentials';

export interface OrgConfigFiles {
  /** Contents of org.yaml. Missing or empty = all defaults. */
  orgYaml?: string;
  /** Contents of semantic.yaml. Missing or empty = all defaults. */
  semanticYaml?: string;
  /** Contents of knowledge.md. */
  knowledgeMd?: string;
  /** Contents of evals.yaml. Missing or empty = no eval cases. Not part of {@link OrgConfig}: the eval runner reads it (src/lib/evals/case-schema.ts). */
  evalsYaml?: string;
}

export interface OrgConfigIssue {
  file: 'org.yaml' | 'semantic.yaml' | 'knowledge.md' | 'evals.yaml';
  /** Dotted path into the file, e.g. "auth.providers[0].clientSecretRef"; "" for the file itself. */
  path: string;
  /** 1-based source line, when the path (or its nearest parent) exists in the YAML. */
  line?: number;
  message: string;
}

export class OrgConfigError extends Error {
  constructor(public readonly issues: OrgConfigIssue[]) {
    super(`Invalid org config:\n${issues.map(formatIssue).join('\n')}`);
    this.name = 'OrgConfigError';
  }
}

function formatIssue(issue: OrgConfigIssue): string {
  const where = issue.line ? `${issue.file}:${issue.line}` : issue.file;
  return issue.path ? `  ${where} ${issue.path}: ${issue.message}` : `  ${where}: ${issue.message}`;
}

function formatPath(path: PropertyKey[]): string {
  return path
    .map((seg, i) => (typeof seg === 'number' ? `[${seg}]` : i === 0 ? String(seg) : `.${String(seg)}`))
    .join('');
}

/** Line of the deepest node along `path` that exists in the document. */
function lineOf(doc: Document, lines: LineCounter, path: PropertyKey[]): number | undefined {
  for (let depth = path.length; depth >= 0; depth--) {
    const node = doc.getIn(path.slice(0, depth), true) as { range?: [number, number, number] } | undefined;
    if (node?.range) return lines.linePos(node.range[0]).line;
  }
  return undefined;
}

/** "auth.providers[0].issuer" as ['auth', 'providers', 0, 'issuer']: the inverse of formatPath for keys without dots. */
function parsePath(path: string): PropertyKey[] {
  return path.split(/\.|(?=\[)/).flatMap((seg): PropertyKey[] => {
    const index = /^\[(\d+)\]$/.exec(seg);
    return index ? [Number(index[1])] : seg ? [seg] : [];
  });
}

/**
 * `issues` with their line in `source` (the file they are about), for checks
 * made outside the schema, such as the save-time secret and host checks.
 */
export function withIssueLines(source: string | undefined, issues: OrgConfigIssue[]): OrgConfigIssue[] {
  const lines = new LineCounter();
  const doc = parseDocument(source ?? '', { lineCounter: lines });
  return issues.map((issue) => {
    if (issue.line !== undefined) return issue;
    const line = lineOf(doc, lines, parsePath(issue.path));
    return line === undefined ? issue : { ...issue, line };
  });
}

/** Line of `key` itself inside the mapping at `parentPath`, falling back to the parent's line. */
function keyLineOf(doc: Document, lines: LineCounter, parentPath: PropertyKey[], key: string): number | undefined {
  const parent = parentPath.length === 0 ? doc.contents : doc.getIn(parentPath, true);
  if (isMap(parent)) {
    const pair = parent.items.find((p) => isScalar(p.key) && p.key.value === key);
    const range = isScalar(pair?.key) ? pair.key.range : undefined;
    if (range) return lines.linePos(range[0]).line;
  }
  return lineOf(doc, lines, parentPath);
}

// Just enough of Zod's internal schema definitions to walk an object shape by path.
interface SchemaDef {
  type: string;
  innerType?: z.core.$ZodType;
  in?: z.core.$ZodType;
  shape?: Record<string, z.core.$ZodType>;
  element?: z.core.$ZodType;
  valueType?: z.core.$ZodType;
  options?: z.core.$ZodType[];
  discriminator?: string;
  values?: unknown[];
}

const defOf = (schema: z.core.$ZodType) => schema._zod.def as unknown as SchemaDef;

/** Strips optional/default/prefault/pipe wrappers down to the schema that does the validating. */
function unwrap(schema: z.core.$ZodType): z.core.$ZodType {
  for (;;) {
    const def = defOf(schema);
    const inner = def.innerType ?? (def.type === 'pipe' ? def.in : undefined);
    if (!inner) return schema;
    schema = inner;
  }
}

const asRecord = (v: unknown) => (typeof v === 'object' && v !== null ? (v as Record<PropertyKey, unknown>) : undefined);

/** For a discriminated union, the option matching the input's discriminator. */
function pickOption(schema: z.core.$ZodType, input: unknown): z.core.$ZodType | undefined {
  const def = defOf(schema);
  if (def.type !== 'union') return schema;
  const tag = def.discriminator ? asRecord(input)?.[def.discriminator] : undefined;
  return def.options?.map(unwrap).find((option) => {
    const field = def.discriminator ? defOf(option).shape?.[def.discriminator] : undefined;
    return field ? defOf(unwrap(field)).values?.includes(tag) : false;
  });
}

/** Keys the object schema at `path` accepts, or [] when the path doesn't lead to an object. */
function knownKeysAt(root: z.core.$ZodType, path: PropertyKey[], input: unknown): string[] {
  let schema: z.core.$ZodType | undefined = unwrap(root);
  let value = input;
  for (const seg of [...path, null]) {
    schema = schema && pickOption(schema, value);
    if (!schema) return [];
    const def = defOf(schema);
    if (seg === null) return def.type === 'object' && def.shape ? Object.keys(def.shape) : [];
    const next = def.type === 'object' ? def.shape?.[String(seg)] : def.type === 'array' ? def.element : def.type === 'record' ? def.valueType : undefined;
    schema = next && unwrap(next);
    value = asRecord(value)?.[seg];
  }
  return [];
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

function unknownKeyMessage(key: string, known: string[]): string {
  // Scale with key length: two edits turn any 2-letter key into "id", so short keys only match exactly.
  const maxDistance = Math.min(2, Math.floor(key.length / 3));
  let best: { name: string; distance: number } | undefined;
  for (const name of known) {
    const distance = editDistance(key, name);
    if (distance <= maxDistance && (!best || distance < best.distance)) best = { name, distance };
  }
  return best ? `Unknown key "${key}"; did you mean ${best.name}?` : `Unknown key "${key}"`;
}

// A key that is absent reads as "expected string, received undefined" by default.
const requiredErrorMap: z.core.$ZodErrorMap = (iss) =>
  iss.code === 'invalid_type' && iss.input === undefined ? 'Required' : undefined;

type YamlFileName = 'org.yaml' | 'semantic.yaml';

interface LoadedYamlFile {
  file: YamlFileName;
  doc: Document;
  lines: LineCounter;
  value: Record<string, unknown>;
  /** Maps a path into `value` back to the stored file's, when a read pass dropped array entries. */
  toStoredPath?: (path: PropertyKey[]) => PropertyKey[];
}

/** Called for each key a tolerant read drops, with its dotted path (never its value). */
export type UnknownKeyHandler = (file: YamlFileName, path: string) => void;

/** Parses the YAML of one file into a mapping; pushes the problems to `issues` and returns undefined when it isn't one. */
function loadYamlFile(file: YamlFileName, source: string | undefined, issues: OrgConfigIssue[]): LoadedYamlFile | undefined {
  const lines = new LineCounter();
  const doc = parseDocument(source ?? '', { lineCounter: lines });
  if (doc.errors.length > 0) {
    for (const err of doc.errors) {
      // yaml appends " at line L, column C:" and a source excerpt; the line is reported separately.
      const message = err.message.split('\n')[0].replace(/ at line \d+, column \d+:?$/, '');
      issues.push({ file, path: '', line: err.linePos?.[0].line, message });
    }
    return undefined;
  }

  let value: unknown;
  try {
    value = doc.toJS() ?? {};
  } catch (err) {
    // Unresolved aliases and the alias-count guard throw here instead of landing in doc.errors.
    issues.push({ file, path: '', message: (err instanceof Error ? err.message : String(err)).split('\n')[0] });
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    issues.push({ file, path: '', line: 1, message: 'Top level must be a mapping' });
    return undefined;
  }
  return { file, doc, lines, value: value as Record<string, unknown> };
}

/** The object or array at `path` inside `value`, if there is one. */
function containerAt(value: unknown, path: PropertyKey[]): Record<PropertyKey, unknown> | undefined {
  let node = asRecord(value);
  for (const seg of path) node = asRecord(node?.[seg]);
  return node;
}

/**
 * Validates a loaded file against `schema`; pushes every problem to `issues`
 * and returns undefined when it doesn't validate. With `onUnknownKey`, keys the
 * schema doesn't know are dropped (and reported to it) instead of rejected.
 */
function validateYamlFile<T extends z.ZodType>(
  { file, doc, lines, value: loaded, toStoredPath = (path) => path }: LoadedYamlFile,
  schema: T,
  issues: OrgConfigIssue[],
  onUnknownKey?: UnknownKeyHandler,
): z.output<T> | undefined {
  // Dropping keys edits the input, so a tolerant read works on its own copy.
  const value = onUnknownKey ? structuredClone(loaded) : loaded;
  let result = schema.safeParse(value, { error: requiredErrorMap });
  // Repeats because zod skips refinements (and the options of a union) under an
  // object with issues, so a parse without the dropped keys can surface more.
  while (onUnknownKey && !result.success) {
    let dropped = false;
    for (const issue of result.error.issues) {
      if (issue.code !== 'unrecognized_keys') continue;
      const parent = containerAt(value, issue.path);
      for (const key of issue.keys) {
        if (!parent || !Object.hasOwn(parent, key)) continue;
        delete parent[key];
        dropped = true;
        onUnknownKey(file, formatPath(toStoredPath([...issue.path, key])));
      }
    }
    if (!dropped) break;
    result = schema.safeParse(value, { error: requiredErrorMap });
  }
  if (result.success) return result.data;
  for (const issue of result.error.issues) {
    // `doc` is the stored file, so its lines are looked up by the stored path.
    const storedPath = toStoredPath(issue.path);
    if (issue.code === 'unrecognized_keys') {
      // Zod reports these once, on the parent object; report each key on its own line.
      const known = knownKeysAt(schema, issue.path, value);
      for (const key of issue.keys) {
        issues.push({
          file,
          path: formatPath([...storedPath, key]),
          line: keyLineOf(doc, lines, storedPath, key),
          message: unknownKeyMessage(key, known),
        });
      }
      continue;
    }
    // A record key that doesn't validate (a connection id): the key's own line, not its value's.
    const line =
      issue.code === 'invalid_key' && storedPath.length > 0
        ? keyLineOf(doc, lines, storedPath.slice(0, -1), String(storedPath.at(-1)))
        : lineOf(doc, lines, storedPath);
    issues.push({ file, path: formatPath(storedPath), line, message: issue.message });
  }
  return undefined;
}

function parseYamlFile<T extends z.ZodType>(
  file: YamlFileName,
  source: string | undefined,
  schema: T,
  issues: OrgConfigIssue[],
): z.output<T> | undefined {
  const loaded = loadYamlFile(file, source, issues);
  return loaded && validateYamlFile(loaded, schema, issues);
}

function validateKnowledge(knowledgeMd: string | undefined, issues: OrgConfigIssue[]): string | undefined {
  const knowledge = KnowledgeSchema.safeParse(knowledgeMd ?? '');
  if (knowledge.success) return knowledge.data;
  issues.push(...knowledge.error.issues.map((i) => ({ file: 'knowledge.md' as const, path: '', message: i.message })));
  return undefined;
}

function toOrgConfig(
  org: OrgYaml | undefined,
  semantic: SemanticYaml | undefined,
  knowledge: string | undefined,
  issues: OrgConfigIssue[],
): OrgConfig | OrgConfigError {
  if (issues.length > 0 || !org || !semantic || knowledge === undefined) {
    const unique = [...new Map(issues.map((i) => [formatIssue(i), i])).values()];
    return new OrgConfigError(unique);
  }
  return { org, semantic, knowledge };
}

/**
 * The dialect of each connection `org` has, by id, for evals.yaml's reference
 * SQL. With neither `connections` nor `warehouse`, `envFallback`'s
 * `warehouse` is the SNOWFLAKE_* env connection, which reference SQL can name
 * (evalConnections). Also what "Save as eval" checks a drafted case with, so
 * its live check is the save's.
 */
export function evalConnectionDialects(org: Partial<Pick<OrgYaml, 'connections' | 'warehouse'>>, envFallback: boolean): Record<string, SqlDialect> {
  if (!org.connections && !org.warehouse) return envFallback ? { [LEGACY_WAREHOUSE_CONNECTION_ID]: 'snowflake' } : {};
  return Object.fromEntries(orgConnections(org).map((c) => [c.id, connectionDialect(c.type, c.type === 'mysql' ? c.settings : undefined)]));
}

/** The dialect of the connection `id` names in `org`; undefined when org.yaml has no such connection. */
function connectionDialects(org: OrgYaml, envFallback: boolean): (id: string) => SqlDialect | undefined {
  const dialects = evalConnectionDialects(org, envFallback);
  return (id) => (Object.hasOwn(dialects, id) ? dialects[id] : undefined);
}

/**
 * semantic.yaml as a save validates it beside `org`: each cube's
 * `connection` names one of org.yaml's connections, a Snowflake one, since a
 * semantic view is queried through SEMANTIC_VIEW, which only Snowflake has;
 * each routing rule's, reference query's and retired table's names one of any
 * engine; a routing rule that names one and prefers a cube names
 * the cube's.
 * Without a valid org.yaml, the file on its own. Only org.yaml's own
 * connections, not the deployment org's env one: most saves check the stored
 * semantic.yaml without that fallback (the settings pages' routes), so a cube
 * naming it would refuse them all; unset, a cube is on it anyway.
 */
function semanticYamlSchemaFor(org: OrgYaml | undefined) {
  if (!org) return SemanticYamlSchema;
  const dialectOf = connectionDialects(org, false);
  return SemanticYamlSchema.superRefine((semantic, ctx) => {
    semantic.cubes.forEach((cube, i) => {
      // One that isn't an id is already refused as one.
      if (cube.connection === undefined || !CONNECTION_ID_PATTERN.test(cube.connection)) return;
      const dialect = dialectOf(cube.connection);
      if (dialect === 'snowflake') return;
      ctx.addIssue({
        code: 'custom',
        path: ['cubes', i, 'connection'],
        message:
          dialect === undefined
            ? `"${cube.connection}" is not a connection in org.yaml`
            : `"${cube.connection}" is not a Snowflake connection: a semantic view is queried through SEMANTIC_VIEW, which only Snowflake has`,
      });
    });
    (['routingRules', 'referenceQueries', 'retiredTables'] as const).forEach((list) =>
      semantic[list].forEach(({ connection }, i) => {
        if (connection === undefined || !CONNECTION_ID_PATTERN.test(connection) || dialectOf(connection) !== undefined) return;
        ctx.addIssue({ code: 'custom', path: [list, i, 'connection'], message: `"${connection}" is not a connection in org.yaml` });
      }),
    );
    // An unset cube is on the default connection when it is Snowflake, else the only Snowflake one
    // (semanticViewConnection), among the enabled ones as the prompts place it (runConnectionList). An unset rule is left
    // alone: the prompts show it with its cube, wherever that is, as before rules named connections, so refusing it
    // would refuse saves of configs that predate them.
    const connections = orgConnections(org).filter((c) => c.enabled);
    const byDefault = connections.find((c) => c.default);
    const snowflakes = connections.filter((c) => c.type === 'snowflake');
    const cubeDefault = byDefault?.type === 'snowflake' ? byDefault : snowflakes.length === 1 ? snowflakes[0] : undefined;
    semantic.routingRules.forEach(({ prefer, connection }, i) => {
      // A connection already refused above isn't refused again.
      if (connection === undefined || !dialectOf(connection)) return;
      const cube = findCube(semantic.cubes, prefer);
      const cubeOn = cube?.connection ?? cubeDefault?.id;
      // No cube, or one whose connection isn't determined or is refused above (not one, or not Snowflake).
      if (!cube || cubeOn === undefined || connection === cubeOn || dialectOf(cubeOn) !== 'snowflake') return;
      ctx.addIssue({
        code: 'custom',
        path: ['routingRules', i, 'connection'],
        message: `"${connection}" is not the connection of the cube it prefers, ${cube.name}, which is on "${cubeOn}"${cube.connection === undefined ? ' (unset)' : ''}: name "${cubeOn}" or leave it unset`,
      });
    });
  });
}

/**
 * org.yaml as a save validates it: the top-level catalog's answer-surface names as check_data_availability's SHOW
 * sends them, when the default connection is Snowflake (the warehouse section, or with neither section the
 * SNOWFLAKE_* env's when `envFallback`). Not in OrgYamlSchema, whose refinements a read keeps
 * (StoredOrgYamlSchema): a read takes a name saved before this rule as it is.
 */
const orgYamlSaveSchema = (envFallback: boolean) =>
  OrgYamlSchema.superRefine((org, ctx) => {
    const engine = org.connections ? Object.values(org.connections).find((c) => c.default)?.type : org.warehouse || envFallback ? 'snowflake' : undefined;
    if (engine === 'snowflake') refuseNonSnowflakeCatalogNames(org.catalog, ctx, ['catalog']);
    // A rule naming no connection there would restrict nothing: a typo must not leave a role unrestricted.
    // Save-only: a read that leaves out a connection of an unknown type keeps the rule.
    const ids = orgConnections(org).map((c) => c.id);
    const known = ids.length > 0 ? ids : [LEGACY_WAREHOUSE_CONNECTION_ID];
    org.tableAccess?.rules.forEach((rule, i) =>
      rule.connections?.forEach((id, j) => {
        if (!known.includes(id)) ctx.addIssue({ code: 'custom', path: ['tableAccess', 'rules', i, 'connections', j], message: `"${id}" is not a connection in org.yaml` });
      }),
    );
  });

/**
 * Parse and validate an org's config files into an {@link OrgConfig}; evals.yaml
 * is validated too, though the config doesn't carry it: its reference SQL in
 * the dialect of the connection it names, from this org.yaml, and
 * semantic.yaml's entries on its connections (semanticYamlSchemaFor).
 * Throws {@link OrgConfigError} listing every problem across all files, each
 * with its file, dotted path and source line. Strict: an unknown key is an
 * error (usually a typo), so this is what saving and importing use.
 * `envFallbackConnection`: the org is the deployment's own, whose env
 * connection is `warehouse` while org.yaml has none (parseOrgConfigForSave).
 */
export function parseOrgConfigFiles(files: OrgConfigFiles, { envFallbackConnection = false }: { envFallbackConnection?: boolean } = {}): OrgConfig {
  // The database stores these as text, which cannot hold a NUL (a file saved as
  // UTF-16 is full of them): refused here, before the insert fails on it.
  const binary = (
    [
      ['org.yaml', files.orgYaml],
      ['semantic.yaml', files.semanticYaml],
      ['knowledge.md', files.knowledgeMd],
      ['evals.yaml', files.evalsYaml],
    ] as const
  ).filter(([, text]) => text?.includes('\0'));
  if (binary.length > 0) throw new OrgConfigError(binary.map(([file]) => ({ file, path: '', message: 'Contains a NUL byte: save it as UTF-8 text' })));
  const issues: OrgConfigIssue[] = [];
  const org = parseYamlFile('org.yaml', files.orgYaml, orgYamlSaveSchema(envFallbackConnection), issues);
  const semantic = parseYamlFile('semantic.yaml', files.semanticYaml, semanticYamlSchemaFor(org), issues);
  const knowledge = validateKnowledge(files.knowledgeMd, issues);
  const evals = parseEvalsYaml(files.evalsYaml ?? '', org ? { dialectOf: connectionDialects(org, envFallbackConnection) } : {});
  if (!evals.ok) issues.push(...evals.issues.map((issue) => ({ file: 'evals.yaml' as const, ...issue })));
  const config = toOrgConfig(org, semantic, knowledge, issues);
  if (config instanceof OrgConfigError) throw config;
  return config;
}

/** Every section of a config: org.yaml's top-level sections, plus semantic.yaml and knowledge.md as one each. */
export type OrgSections = OrgYaml & { semantic: SemanticYaml; knowledge: string };
export type OrgSectionName = keyof OrgSections;

const ORG_YAML_SECTIONS = Object.keys(OrgYamlSchema.shape) as (keyof OrgYaml)[];

// What a read validates: a connection's settings as its engine's
// storedSettingsSchema takes them, so a value saved before a rule (on a
// host, or on email.smtp.host) still loads; saving (parseOrgConfigFiles)
// refuses it. safeExtend keeps OrgYamlSchema's refinements.
const StoredOrgYamlSchema = OrgYamlSchema.safeExtend({
  connections: StoredConnectionsSectionSchema.optional(),
  warehouse: StoredWarehouseSectionSchema.optional(),
  email: StoredEmailSectionSchema.optional(),
});

// Each org.yaml section on its own: the other keys are ignored, not validated.
const orgYamlSectionSchemas = Object.fromEntries(
  ORG_YAML_SECTIONS.map((name) => [name, z.object({ [name]: StoredOrgYamlSchema.shape[name] })]),
) as unknown as Record<keyof OrgYaml, z.ZodType<Partial<OrgYaml>>>;

// What a read validates once leaveOutUnknownConnectionTypes left an entry out.
const OrgYamlAfterConnectionLeftOutSchema = StoredOrgYamlSchema.safeExtend({ connections: ConnectionsSectionAfterLeftOutSchema.optional() });
const connectionsAfterLeftOutSectionSchema: z.ZodType<Partial<OrgYaml>> = z.object({ connections: ConnectionsSectionAfterLeftOutSchema.optional() });

export interface StoredOrgConfigFiles extends OrgConfigFiles {
  /** The ORG_CONFIG_SCHEMA_VERSION of the build that saved them. */
  schemaVersion: number;
}

export interface StoredOrgConfigOptions {
  /** Told about every key dropped as unknown; dropped silently without one. */
  onUnknownKey?: UnknownKeyHandler;
  /** Defaults to ORG_CONFIG_MIGRATIONS; tests inject their own. */
  migrations?: readonly OrgConfigMigration[];
  /** Told about every stored entry a read turns off (turnOffUnsafeSecretRefs); turned off silently without one. */
  onTurnedOff?: TurnedOffHandler;
  /** Told about every stored value a read removed credentials from (removeStoredCredentials); removed silently without one. */
  onCredentialsRemoved?: CredentialsRemovedHandler;
}

/** Called with the stored dotted path of each value a read removed credentials from (never the value). */
export type CredentialsRemovedHandler = (file: YamlFileName, path: string) => void;

/** Called for each entry a read turns off, with its stored dotted path and what was done and why (never a secret ref). */
export type TurnedOffHandler = (file: YamlFileName, path: string, reason: string) => void;

/** A stored version read section by section: each is its value or why it doesn't validate. */
export interface StoredOrgConfig {
  /** The whole config: an error if any section is invalid. */
  config: OrgConfig | OrgConfigError;
  sections: { [K in OrgSectionName]: OrgSections[K] | OrgConfigError };
  /** `org` + `auth` with the rule tying them (OrgYamlAuthSchema). */
  auth: StoredAuthSections | OrgConfigError;
  /** `org` + `branding` (OrgYamlBrandingSchema). */
  branding: BrandingSections | OrgConfigError;
}

/**
 * org.starterQuestions gained limits (count, length, no case-insensitive
 * duplicates) after versions were stored without them, and the org section is
 * what sign-in reads. So a read keeps only the questions saving would accept:
 * drops non-strings, blank, too-long and duplicate ones, then keeps the first
 * ones. Saving stays strict. Documents with nothing to drop are returned as they are.
 */
function keepValidStarterQuestions(docs: OrgConfigDocuments): OrgConfigDocuments {
  const org = asRecord(docs.org.org);
  const questions = org?.starterQuestions;
  if (!org || Array.isArray(org) || !Array.isArray(questions)) return docs;
  const seen = new Set<string>();
  const kept = questions.filter((q): q is string => {
    // Compared as the schema does: trimmed, then case-insensitively.
    const trimmed = typeof q === 'string' ? q.trim() : '';
    const key = trimmed.toLowerCase();
    if (!trimmed || trimmed.length > STARTER_QUESTION_MAX_CHARS || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, STARTER_QUESTIONS_MAX);
  if (kept.length === questions.length) return docs;
  return { ...docs, org: { ...docs.org, org: { ...org, starterQuestions: kept } } };
}

/**
 * semantic.compositeGuidance.body and dashboardSourceNotes gained a length cap
 * (PROMPT_NOTES_MAX_CHARS) after versions were stored without one, and
 * semantic.yaml is validated as one section. So a read cuts the body to the cap
 * and keeps the notes that fit, first ones first. Saving stays strict. No
 * schema version bump: nothing stored changes meaning.
 */
function capPromptNotes(docs: OrgConfigDocuments): OrgConfigDocuments {
  const semantic = { ...docs.semantic };
  const guidance = asRecord(semantic.compositeGuidance);
  // Lengths are counted trimmed, as the schema counts them.
  if (typeof guidance?.body === 'string' && guidance.body.trim().length > PROMPT_NOTES_MAX_CHARS) {
    // Not between the halves of a surrogate pair (an emoji), which would leave a lone one.
    const cut = guidance.body.trim().slice(0, PROMPT_NOTES_MAX_CHARS);
    semantic.compositeGuidance = { ...guidance, body: /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut };
  }
  const notes = semantic.dashboardSourceNotes;
  if (Array.isArray(notes)) {
    let total = 0;
    const fits = notes.findIndex((note) => (total += typeof note === 'string' ? note.trim().length : 0) > PROMPT_NOTES_MAX_CHARS);
    if (fits !== -1) semantic.dashboardSourceNotes = notes.slice(0, fits);
  }
  const changed = semantic.compositeGuidance !== docs.semantic.compositeGuidance || semantic.dashboardSourceNotes !== docs.semantic.dashboardSourceNotes;
  return changed ? { ...docs, semantic } : docs;
}

/**
 * Secret rules came after versions were stored without them: an OIDC
 * clientSecretRef must be "secret:NAME" or env:AUTH_OIDC_SECRET, and a pack
 * integration may have its own (PackIntegration.offOnRead). A stored entry
 * breaking one would fail its whole section, so all of sign-in or every agent
 * run, not just that method or connector. So a read leaves that OIDC method out
 * and turns that integration off, telling `onTurnedOff`; nothing is sent with
 * the env secret. Saving stays strict. A ref that is invalid under any rule is
 * left for the schema to reject. Leaving a method out shifts the ones after it, so
 * `toStoredPath` maps issue paths back to the stored indices (and lines).
 * `allProvidersLeftOut` says every stored method was left out, which sign-in
 * must not read as an empty list (the env fallback).
 */
function turnOffUnsafeSecretRefs(
  docs: OrgConfigDocuments,
  onTurnedOff: TurnedOffHandler,
): { docs: OrgConfigDocuments; toStoredPath?: (path: PropertyKey[]) => PropertyKey[]; allProvidersLeftOut: boolean } {
  let org = docs.org;
  let toStoredPath: ((path: PropertyKey[]) => PropertyKey[]) | undefined;
  let allProvidersLeftOut = false;
  const auth = asRecord(org.auth);
  const providers = auth?.providers;
  if (auth && Array.isArray(providers)) {
    // storedIndex[kept index] = stored index.
    const storedIndex: number[] = [];
    const kept = providers.filter((p, i) => {
      const spec = asRecord(p);
      const ref = spec?.clientSecretRef;
      if (spec?.type !== 'oidc' || typeof ref !== 'string' || !SecretRefSchema.safeParse(ref).success || isOidcClientSecretRef(ref)) {
        storedIndex.push(i);
        return true;
      }
      // The issuer tells the admin which method it was; it is not a secret.
      const which = typeof spec.issuer === 'string' ? ` (oidc, issuer ${spec.issuer})` : ' (oidc)';
      onTurnedOff('org.yaml', formatPath(['auth', 'providers', i]), `left out${which}: an oidc clientSecretRef must be a "secret:NAME" ref or env:AUTH_OIDC_SECRET; save it with a "secret:NAME" ref`);
      return false;
    });
    if (kept.length !== providers.length) {
      allProvidersLeftOut = kept.length === 0;
      org = { ...org, auth: { ...auth, providers: kept } };
      toStoredPath = (path) =>
        path[0] === 'auth' && path[1] === 'providers' && typeof path[2] === 'number'
          ? ['auth', 'providers', storedIndex[path[2]] ?? path[2], ...path.slice(3)]
          : path;
    }
  }
  for (const [key, integration] of Object.entries(PACK_INTEGRATIONS)) {
    const integrations = asRecord(org.integrations);
    const settings = asRecord(integrations?.[key]);
    const reason = settings && integration.offOnRead?.(settings, INTEGRATION_SCHEMA_KIT);
    if (!reason) continue;
    onTurnedOff('org.yaml', `integrations.${key}`, reason);
    org = { ...org, integrations: { ...integrations, [key]: { ...settings, enabled: false } } };
  }
  return { docs: org === docs.org ? docs : { ...docs, org }, toStoredPath, allProvidersLeftOut };
}

/**
 * Saving refuses credentials in a URL or host, and versions were
 * stored before it did. A read drops them rather than failing the section:
 * nothing could send them (fetch refuses a URL with credentials, a host with
 * an "@" doesn't resolve), and the live config then never shows or logs them.
 * Saving stays strict.
 */
function removeStoredCredentials(docs: OrgConfigDocuments, onRemoved: CredentialsRemovedHandler): OrgConfigDocuments {
  const org = withoutStoredCredentials(docs.org, (path) => onRemoved('org.yaml', formatPath(path))) as OrgConfigDocuments['org'];
  return org === docs.org ? docs : { ...docs, org };
}

/**
 * A newer build can know more engines (connections.<id>.type) than this one,
 * and an entry of an unknown type fails the whole connections section, and
 * with it the whole config. So a read leaves such an entry out, telling
 * `onTurnedOff`, and keeps the others; nothing can connect to it here anyway.
 * `leftOut` says one was, so the section is read without the one-default rule
 * (ConnectionsSectionAfterLeftOutSchema). Saving stays strict. A missing or
 * non-string type is left for the schema.
 */
function leaveOutUnknownConnectionTypes(docs: OrgConfigDocuments, onTurnedOff: TurnedOffHandler): { docs: OrgConfigDocuments; leftOut: boolean } {
  const connections = asRecord(docs.org.connections);
  if (!connections || Array.isArray(connections)) return { docs, leftOut: false };
  const entries = Object.entries(connections);
  const kept = entries.filter(([id, entry]) => {
    const type = asRecord(entry)?.type;
    if (typeof type !== 'string' || (CONNECTION_TYPES as readonly string[]).includes(type)) return true;
    onTurnedOff('org.yaml', `connections.${id}`, `left out: type "${type}" is unknown to this build`);
    return false;
  });
  return kept.length === entries.length
    ? { docs, leftOut: false }
    : { docs: { ...docs, org: { ...docs.org, connections: Object.fromEntries(kept) } }, leftOut: true };
}

/**
 * As for connection types: a newer build can know more control-plane
 * providers (connections.<id>.controlPlane.provider), or let one
 * serve more engines, and either fails the whole connections section here. So
 * a read leaves such a controlPlane out, telling `onTurnedOff`, and keeps the
 * connection: /api/health then skips or checks it as without one. Saving
 * stays strict. A missing or non-string provider is left for the schema.
 */
function leaveOutUnknownControlPlanes(docs: OrgConfigDocuments, onTurnedOff: TurnedOffHandler): OrgConfigDocuments {
  const connections = asRecord(docs.org.connections);
  if (!connections || Array.isArray(connections)) return docs;
  let changed = false;
  const kept = Object.entries(connections).map(([id, entry]) => {
    const fields = asRecord(entry);
    const provider = asRecord(fields?.controlPlane)?.provider;
    if (!fields || typeof provider !== 'string') return [id, entry];
    const engines: readonly string[] | undefined = Object.hasOwn(CONTROL_PLANE_ENGINES, provider) ? CONTROL_PLANE_ENGINES[provider as keyof typeof CONTROL_PLANE_ENGINES] : undefined;
    if (engines?.includes(String(fields.type))) return [id, entry];
    const reason = engines ? `provider "${provider}" doesn't serve type "${String(fields.type)}" in this build` : `provider "${provider}" is unknown to this build`;
    onTurnedOff('org.yaml', `connections.${id}.controlPlane`, `left out: ${reason}`);
    changed = true;
    const { controlPlane: _controlPlane, ...rest } = fields;
    return [id, rest];
  });
  return changed ? { ...docs, org: { ...docs.org, connections: Object.fromEntries(kept) } } : docs;
}

/**
 * Reads a stored version, which the build that saved it validated strictly.
 * Tolerant where saving is strict, because that build may be newer than this
 * one (a rollback, a rolling deploy, previews sharing a database): keys this
 * build doesn't know are dropped, not rejected, and each section is validated
 * on its own so one that doesn't validate here can't take down the others.
 * Versions saved under an older schema are migrated forward first.
 */
export function readStoredOrgConfig(files: StoredOrgConfigFiles, options: StoredOrgConfigOptions = {}): StoredOrgConfig {
  // Always tolerant: a caller without a handler still drops unknown keys. Strict
  // validation is for saving (parseOrgConfigFiles), never for a stored row.
  const onUnknownKey = options.onUnknownKey ?? (() => {});
  const orgLoadIssues: OrgConfigIssue[] = [];
  const semanticLoadIssues: OrgConfigIssue[] = [];
  const org = loadYamlFile('org.yaml', files.orgYaml, orgLoadIssues);
  const semantic = loadYamlFile('semantic.yaml', files.semanticYaml, semanticLoadIssues);
  // A file that doesn't load fails its own sections; the migrations still run over the rest.
  const onTurnedOff = options.onTurnedOff ?? (() => {});
  // First, so no message below (an oidc issuer, say) can carry a credential.
  const connectionsRead = leaveOutUnknownConnectionTypes(
    removeStoredCredentials(
      migrateOrgConfigDocuments(
        { org: org?.value ?? {}, semantic: semantic?.value ?? {}, knowledge: files.knowledgeMd ?? '' },
        files.schemaVersion,
        options.migrations,
      ),
      options.onCredentialsRemoved ?? (() => {}),
    ),
    onTurnedOff,
  );
  const { docs, toStoredPath, allProvidersLeftOut } = turnOffUnsafeSecretRefs(
    capPromptNotes(keepValidStarterQuestions(leaveOutUnknownControlPlanes(connectionsRead.docs, onTurnedOff))),
    onTurnedOff,
  );
  const orgYamlSchema = connectionsRead.leftOut ? OrgYamlAfterConnectionLeftOutSchema : StoredOrgYamlSchema;
  const orgFile = org && { ...org, value: docs.org, toStoredPath };
  const semanticFile = semantic && { ...semantic, value: docs.semantic };

  function validate<T extends z.ZodType>(loaded: LoadedYamlFile | undefined, loadIssues: OrgConfigIssue[], schema: T) {
    if (!loaded) return new OrgConfigError(loadIssues);
    const issues: OrgConfigIssue[] = [];
    const parsed = validateYamlFile(loaded, schema, issues, onUnknownKey);
    return parsed === undefined || issues.length > 0 ? new OrgConfigError(issues) : parsed;
  }

  const sections = {} as Record<OrgSectionName, unknown>;
  for (const name of ORG_YAML_SECTIONS) {
    const parsed = validate(
      orgFile,
      orgLoadIssues,
      name === 'connections' && connectionsRead.leftOut ? connectionsAfterLeftOutSectionSchema : orgYamlSectionSchemas[name],
    );
    sections[name] = parsed instanceof OrgConfigError ? parsed : parsed[name];
  }
  sections.semantic = validate(semanticFile, semanticLoadIssues, SemanticYamlSchema);
  const knowledgeIssues: OrgConfigIssue[] = [];
  const knowledge = validateKnowledge(docs.knowledge, knowledgeIssues);
  sections.knowledge = knowledge ?? new OrgConfigError(knowledgeIssues);

  const configIssues = [...orgLoadIssues, ...semanticLoadIssues];
  const config = toOrgConfig(
    orgFile && validateYamlFile(orgFile, orgYamlSchema, configIssues, onUnknownKey),
    semanticFile && validateYamlFile(semanticFile, SemanticYamlSchema, configIssues, onUnknownKey),
    validateKnowledge(docs.knowledge, configIssues),
    configIssues,
  );

  const auth = validate(orgFile, orgLoadIssues, OrgYamlAuthSchema);
  return {
    config,
    sections: sections as StoredOrgConfig['sections'],
    auth: allProvidersLeftOut && !(auth instanceof OrgConfigError) ? { ...auth, allProvidersLeftOut: true } : auth,
    branding: validate(orgFile, orgLoadIssues, OrgYamlBrandingSchema),
  };
}
