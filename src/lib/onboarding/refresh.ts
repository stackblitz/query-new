import { isMap, isScalar, isSeq, parseDocument, type Document, type Node } from 'yaml';
import { OrgConfigError, parseOrgConfigFiles, type OrgConfigFiles } from '@/lib/org-config/loader';
import { OrgYamlSchema, type DismissedChange } from '@/lib/org-config/schema';
import { findModel, type DbtManifest } from './dbt-manifest';
import { finishDraft, type DraftResult, type WorkingDraft } from './draft';
import { CONFIG_SECTION, parsePath, TO_STRING, type ReviewIssue } from './review';
import type { ChangePath, DraftAnnotation, DroppedItem, Provenance, RefreshChange, RefreshChangeGroup } from './types';

// Refreshing the semantic layer: the drafter re-run against the
// stored config proposes only what that config lacks (cubes, dimensions,
// input tables, metrics, routing rules, catalog entries) and description
// updates, each as a change an admin accepts or rejects on its own. Applying
// edits the stored files in place, so everything else, comments included,
// stays as written. A change left out when saving is remembered in
// org.yaml's onboarding.dismissedChanges, and later refreshes
// don't propose it again until it is brought back. Pure: no I/O.

type Json = Record<string, unknown>;
type StoredFiles = Required<Omit<OrgConfigFiles, 'evalsYaml'>>;
type YamlFile = RefreshChange['file'];

const upper = (s: string) => s.toUpperCase();
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asRecord = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
const nameOf = (item: unknown): string => String(asRecord(item).name ?? '');
/** Joins are matched by their ends, case-insensitively. */
const joinKey = (j: unknown) => `${String(asRecord(j).from).toLowerCase()}>${String(asRecord(j).to).toLowerCase()}`;
/** Whether two names are the same table: one may leave out the database or schema the other gives, but none may differ. */
function sameTable(a: string, b: string): boolean {
  const [x, y] = [upper(a).split('.'), upper(b).split('.')];
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.every((seg, i) => seg === long[long.length - short.length + i]);
}
/** Routing rules are matched by the table they prefer: the drafter words them afresh each run. */
const sameRule = (a: unknown, b: unknown) => sameTable(String(asRecord(a).prefer), String(asRecord(b).prefer));

function readMapping(text: string, file: YamlFile): Json {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`The stored ${file} isn't valid YAML (${doc.errors[0].message})`);
  if (doc.contents !== null && !isMap(doc.contents)) throw new Error(`The stored ${file} isn't a mapping`);
  return asRecord(doc.toJS());
}

/** The current cube a drafted one is, by its full or unqualified name (a config may name cubes either way). */
function matchCube<C extends { name: string }>(cubes: C[], name: string): C | undefined {
  const exact = cubes.find((c) => upper(c.name) === upper(name));
  if (exact) return exact;
  const matches = cubes.filter((c) => sameTable(c.name, name));
  return matches.length === 1 ? matches[0] : undefined;
}

const pathText = (path: ChangePath) => path.map((seg) => (typeof seg === 'string' ? seg : `[${seg.name}]`)).join('.');

const CATALOG_LISTS: { key: string; label: string }[] = [
  { key: 'dbtOnlyLayers', label: 'dbt-only layer' },
  { key: 'excludeSchemas', label: 'Excluded schema' },
  { key: 'excludeSchemaPrefixes', label: 'Excluded schema prefix' },
];

/**
 * The changes taking `current` to what `drafted` (a full draft, see finishDraft)
 * adds: items it lacks, matched by name, and descriptions that differ. A
 * description read from metadata replaces the current one (the review shows
 * both); the LLM's only fills a gap. `manifest` also syncs the descriptions
 * of the config's productTables, which the drafter doesn't draft, from their
 * dbt models.
 */
export function refreshChanges(drafted: DraftResult, current: StoredFiles, manifest: DbtManifest | null = null): { changes: RefreshChange[]; notes: string[] } {
  const changes: RefreshChange[] = [];
  const notes: string[] = [];
  const annotations = new Map(drafted.annotations.items.map((a) => [`${a.file}:${a.path.join('.')}`, a]));
  const at = (file: YamlFile, path: (string | number)[]) => annotations.get(`${file}:${path.join('.')}`);
  const provenanceOf = (a: DraftAnnotation | undefined): Provenance | undefined =>
    a && { source: a.source, confidence: a.confidence, ...(a.note && { note: a.note }) };
  const guessesUnder = (file: YamlFile, path: (string | number)[]) => {
    const prefix = path.join('.');
    return drafted.annotations.items
      .filter((a) => a.file === file && a.confidence === 'guess' && a.path.length > path.length && a.path.join('.').startsWith(`${prefix}.`))
      .map((a) => `${a.path.slice(path.length).join('.')}: ${a.note ?? `guessed (${a.source})`}`);
  };
  const push = (change: Omit<RefreshChange, 'id' | 'guesses'> & { guesses?: string[] }, key: string) => {
    const base = `${change.file}:${pathText(change.path)}${change.action === 'add' ? `+${key}` : ''}`;
    let id = base;
    for (let n = 2; changes.some((c) => c.id === id); n++) id = `${base}#${n}`;
    changes.push({ ...change, id, guesses: change.guesses ?? [] });
  };
  /** The item's own annotation, else the one on its field. */
  const add = (file: YamlFile, group: RefreshChangeGroup, path: ChangePath, value: unknown, key: string, label: string, from: (string | number)[]) =>
    push({ file, group, action: 'add', path, value, label, provenance: provenanceOf(at(file, from)), guesses: guessesUnder(file, from) }, key);
  const describe = (file: YamlFile, path: ChangePath, label: string, value: unknown, before: unknown, from: (string | number)[]) => {
    if (typeof value !== 'string' || value === before) return;
    const annotation = at(file, [...from, 'description']) ?? at(file, from);
    if (before !== undefined && annotation?.source === 'llm') return;
    push({ file, group: 'descriptions', action: 'set', path: [...path, 'description'], value, ...(before !== undefined && { before }), label, provenance: provenanceOf(annotation) }, '');
  };

  // org.yaml: catalog
  const draftedCatalog = asRecord(readMapping(drafted.files.orgYaml, 'org.yaml').catalog);
  const catalog = asRecord(readMapping(current.orgYaml, 'org.yaml').catalog);
  const draftedSurface = draftedCatalog.answerSurface as Json | undefined;
  const surface = catalog.answerSurface as Json | undefined;
  if (draftedSurface && !surface) {
    push(
      {
        file: 'org.yaml',
        group: 'catalog',
        action: 'set',
        path: ['catalog', 'answerSurface'],
        value: draftedSurface,
        label: `Answer surface: ${asList(draftedSurface.schemas).join(', ')} in ${String(draftedSurface.database)}`,
        provenance: provenanceOf(at('org.yaml', ['catalog', 'answerSurface', 'schemas', 0])),
      },
      '',
    );
  } else if (draftedSurface && surface) {
    if (upper(String(draftedSurface.database)) !== upper(String(surface.database))) {
      notes.push(`The warehouse's database is ${String(draftedSurface.database)}, not ${String(surface.database)} as the answer surface says: no schemas were proposed for it.`);
    } else {
      const have = new Set(asList(surface.schemas).map((s) => upper(String(s))));
      asList(draftedSurface.schemas).forEach((schema, i) => {
        if (have.has(upper(String(schema)))) return;
        add('org.yaml', 'catalog', ['catalog', 'answerSurface', 'schemas'], schema, String(schema), `New answer-surface schema ${String(schema)}`, ['catalog', 'answerSurface', 'schemas', i]);
      });
    }
  }
  for (const { key, label } of CATALOG_LISTS) {
    const have = new Set(asList(catalog[key]).map((s) => upper(String(s))));
    asList(draftedCatalog[key]).forEach((value, i) => {
      if (have.has(upper(String(value)))) return;
      add('org.yaml', 'catalog', ['catalog', key], value, String(value), `${label} ${String(value)}`, ['catalog', key, i]);
    });
  }
  if (draftedCatalog.calendarTable && !catalog.calendarTable) {
    push({ file: 'org.yaml', group: 'catalog', action: 'set', path: ['catalog', 'calendarTable'], value: draftedCatalog.calendarTable, label: `Calendar table ${String(draftedCatalog.calendarTable)}`, provenance: provenanceOf(at('org.yaml', ['catalog', 'calendarTable'])) }, '');
  }
  const joins = new Set(asList(catalog.joins).map(joinKey));
  asList(draftedCatalog.joins).forEach((join, i) => {
    if (joins.has(joinKey(join))) return;
    add('org.yaml', 'catalog', ['catalog', 'joins'], join, joinKey(join), `New join ${String(asRecord(join).from)} → ${String(asRecord(join).to)}`, ['catalog', 'joins', i]);
  });
  const sources = new Set(asList(catalog.upstreamSources).map((s) => upper(nameOf(s))));
  asList(draftedCatalog.upstreamSources).forEach((source, i) => {
    if (sources.has(upper(nameOf(source)))) return;
    add('org.yaml', 'catalog', ['catalog', 'upstreamSources'], source, nameOf(source), `New upstream source ${nameOf(source)}`, ['catalog', 'upstreamSources', i]);
  });

  // semantic.yaml
  const draftedSemantic = readMapping(drafted.files.semanticYaml, 'semantic.yaml');
  const semantic = readMapping(current.semanticYaml, 'semantic.yaml');
  const cubes = asList(semantic.cubes).map(asRecord) as (Json & { name: string })[];
  /** Drafted cube name → the name the config gives it, so drafted metrics point at the config's cube. */
  const cubeNames = new Map<string, string>();
  asList(draftedSemantic.cubes).forEach((raw, i) => {
    const cube = asRecord(raw) as Json & { name: string };
    const from = ['cubes', i];
    const now = matchCube(cubes, cube.name);
    if (!now) {
      add('semantic.yaml', 'cubes', ['cubes'], cube, cube.name, `New cube ${cube.name}`, from);
      return;
    }
    cubeNames.set(upper(cube.name), now.name);
    const path: ChangePath = ['cubes', { name: now.name }];
    describe('semantic.yaml', path, `Description of cube ${now.name}`, cube.description, now.description, from);
    const tables = new Set(asList(now.inputTables).map((t) => upper(String(t))));
    asList(cube.inputTables).forEach((table, j) => {
      if (tables.has(upper(String(table)))) return;
      add('semantic.yaml', 'cubes', [...path, 'inputTables'], table, String(table), `${now.name}: new input table ${String(table)}`, [...from, 'inputTables', j]);
    });
    const dimensions = asList(now.dimensions).map(asRecord);
    asList(cube.dimensions).forEach((rawDimension, j) => {
      const dimension = asRecord(rawDimension);
      const existing = dimensions.find((d) => upper(nameOf(d)) === upper(nameOf(dimension)));
      if (!existing) {
        add('semantic.yaml', 'dimensions', [...path, 'dimensions'], dimension, nameOf(dimension), `New dimension ${nameOf(dimension)} on ${now.name}`, [...from, 'dimensions', j]);
        return;
      }
      describe('semantic.yaml', [...path, 'dimensions', { name: nameOf(existing) }], `Description of dimension ${nameOf(existing)} on ${now.name}`, dimension.description, existing.description, [...from, 'dimensions', j]);
    });
  });

  const metrics = asList(semantic.metrics).map(asRecord);
  asList(draftedSemantic.metrics).forEach((raw, i) => {
    const metric = asRecord(raw);
    const from = ['metrics', i];
    const existing = metrics.find((m) => upper(nameOf(m)) === upper(nameOf(metric)));
    if (!existing) {
      const cube = typeof metric.cube === 'string' ? (cubeNames.get(upper(metric.cube)) ?? metric.cube) : undefined;
      add('semantic.yaml', 'metrics', ['metrics'], { ...metric, ...(cube && { cube }) }, nameOf(metric), `New metric ${nameOf(metric)}`, from);
      return;
    }
    describe('semantic.yaml', ['metrics', { name: nameOf(existing) }], `Description of metric ${nameOf(existing)}`, metric.description, existing.description, from);
  });

  for (const table of asList(semantic.productTables).map(asRecord)) {
    const model = manifest && findModel(manifest.models, nameOf(table));
    if (!model?.description || model.description === table.description) continue;
    push(
      {
        file: 'semantic.yaml',
        group: 'descriptions',
        action: 'set',
        path: ['productTables', { name: nameOf(table) }, 'description'],
        value: model.description,
        ...(table.description !== undefined && { before: table.description }),
        label: `Description of product table ${nameOf(table)}`,
        provenance: { source: 'dbt_manifest', confidence: 'high', note: `dbt docs of model ${model.name}` },
      },
      '',
    );
  }

  // A rule is new when no current rule prefers the same table.
  const rules = asList(semantic.routingRules);
  asList(draftedSemantic.routingRules).forEach((raw, i) => {
    const rule = asRecord(raw);
    const prefer = String(rule.prefer);
    if (rules.some((r) => sameRule(r, rule))) return;
    add('semantic.yaml', 'routingRules', ['routingRules'], rule, `${prefer}:${String(rule.when)}`, `Routing rule: for "${String(rule.when)}", prefer ${prefer}`, ['routingRules', i]);
  });

  return { changes, notes };
}

/** Indexes for the named items on `path`; null when one isn't in the document any more. */
function resolvePath(doc: Document, path: ChangePath): (string | number)[] | null {
  const out: (string | number)[] = [];
  for (const seg of path) {
    if (typeof seg === 'string') {
      out.push(seg);
      continue;
    }
    const list = doc.getIn(out, true);
    const index = isSeq(list) ? list.items.findIndex((item) => isMap(item) && upper(String(item.get('name'))) === upper(seg.name)) : -1;
    if (index < 0) return null;
    out.push(index);
  }
  return out;
}

/** Whether two items of the list at `path` are the same one, by the key refreshChanges matches that list on. */
function sameItem(path: ChangePath, a: unknown, b: unknown): boolean {
  const list = path.at(-1);
  if (list === 'joins') return joinKey(a) === joinKey(b);
  if (list === 'routingRules') return sameRule(a, b);
  if (list === 'cubes') return matchCube([asRecord(a) as Json & { name: string }], nameOf(b)) !== undefined;
  if (typeof a === 'string' && typeof b === 'string') return upper(a) === upper(b);
  return nameOf(a) !== '' ? upper(nameOf(a)) === upper(nameOf(b)) : JSON.stringify(a) === JSON.stringify(b);
}

/** Whether `files` already hold what `change` would write. */
function alreadyIn(docs: Record<YamlFile, Document>, change: RefreshChange): boolean {
  const doc = docs[change.file];
  const at = resolvePath(doc, change.path);
  if (!at) return false;
  const node = doc.getIn(at, true) as Node | undefined;
  const value = node && typeof node === 'object' && 'toJSON' in node ? node.toJSON() : node;
  if (change.action === 'set') return JSON.stringify(value) === JSON.stringify(change.value);
  return Array.isArray(value) && value.some((item) => sameItem(change.path, item, change.value));
}

function editableDocs(current: StoredFiles): Record<YamlFile, Document> {
  return { 'org.yaml': parseDocument(current.orgYaml), 'semantic.yaml': parseDocument(current.semanticYaml) };
}

/** The proposals the stored org.yaml's onboarding.dismissedChanges holds; none when that section doesn't read. */
export function dismissedChanges(orgYaml: string): DismissedChange[] {
  let raw: Json;
  try {
    raw = readMapping(orgYaml, 'org.yaml');
  } catch {
    return [];
  }
  const parsed = OrgYamlSchema.shape.onboarding.safeParse(raw.onboarding);
  return parsed.success ? parsed.data.dismissedChanges : [];
}

const RULE_ID = 'semantic.yaml:routingRules+';

/**
 * Whether `change` was dismissed. What the drafter words afresh each run can't
 * match on its wording: a routing rule matches by the table it prefers (as
 * sameRule), an LLM-filled value by its id alone. Any other addition matches
 * by its id, any other value set by its id and that value (another value is
 * proposed again).
 */
function isDismissed(change: RefreshChange, dismissed: readonly DismissedChange[]): boolean {
  return dismissed.some((d) => {
    if (change.group === 'routingRules') return d.id.startsWith(RULE_ID) && d.value !== undefined && sameRule(d.value, change.value);
    if (d.id !== change.id) return false;
    return change.action === 'add' || change.provenance?.source === 'llm' || JSON.stringify(d.value) === JSON.stringify(change.value);
  });
}

const DISMISSED_PATH = ['onboarding', 'dismissedChanges'];

/**
 * `files` with `changes` added to org.yaml's onboarding.dismissedChanges,
 * replacing an earlier dismissal of another value at the same place; those
 * already dismissed are skipped. Unchanged files when nothing is new.
 */
export function dismissChanges(files: StoredFiles, changes: readonly RefreshChange[]): StoredFiles {
  const dismissed = dismissedChanges(files.orgYaml);
  const fresh = changes.filter((c) => !isDismissed(c, dismissed));
  if (fresh.length === 0) return files;
  const entries = fresh.map((c) => ({ id: c.id, label: c.label, ...((c.action === 'set' || c.group === 'routingRules') && { value: c.value }) }));
  const doc = parseDocument(files.orgYaml);
  const list = doc.getIn(DISMISSED_PATH, true);
  if (isSeq(list)) {
    const ids = new Set(fresh.map((c) => c.id));
    list.items = list.items.filter((item) => !(isMap(item) && ids.has(String(item.get('id')))));
    // A block item in a flow list ([]) would print as one long line.
    list.flow = false;
    for (const entry of entries) list.add(doc.createNode(entry));
  } else {
    doc.setIn(DISMISSED_PATH, doc.createNode(entries));
  }
  return { ...files, orgYaml: doc.toString(TO_STRING) };
}

/** `orgYaml` without the dismissals of `ids`, so refreshes propose them again; the section goes when it empties. */
export function bringBackChanges(orgYaml: string, ids: ReadonlySet<string>): string {
  const doc = parseDocument(orgYaml);
  const list = doc.getIn(DISMISSED_PATH, true);
  if (!isSeq(list)) return orgYaml;
  list.items = list.items.filter((item) => !(isMap(item) && ids.has(String(item.get('id')))));
  if (list.items.length === 0) {
    doc.deleteIn(DISMISSED_PATH);
    const section = doc.get('onboarding', true);
    if (isMap(section) && section.items.length === 0) doc.delete('onboarding');
  }
  return doc.toString(TO_STRING);
}

/**
 * The changes `current` doesn't hold yet: one saved meanwhile (by hand, or an
 * earlier refresh) has nothing left to review. A description change is
 * re-read against `current`: the LLM's is dropped once a description exists
 * (it only fills a gap), and any other one replaces what is there now. One
 * dismissed meanwhile is left out too.
 */
export function pendingChanges(changes: readonly RefreshChange[], current: StoredFiles): RefreshChange[] {
  const docs = editableDocs(current);
  const dismissed = dismissedChanges(current.orgYaml);
  return changes.flatMap((change) => {
    if (alreadyIn(docs, change) || isDismissed(change, dismissed)) return [];
    if (change.group === 'catalog' && change.action === 'set') {
      // Proposed only to fill a gap: a value saved there meanwhile is the config's own.
      const at = resolvePath(docs[change.file], change.path);
      return at && docs[change.file].getIn(at) != null ? [] : [change];
    }
    if (change.group !== 'descriptions') return [change];
    const at = resolvePath(docs[change.file], change.path);
    // Gone: left for mergeRefresh to refuse.
    if (!at) return [change];
    const now: unknown = docs[change.file].getIn(at);
    const { before: _drafted, ...rest } = change;
    if (now === undefined) return [rest];
    if (change.provenance?.source === 'llm') return [];
    return [{ ...rest, before: now }];
  });
}

export type RefreshMergeResult = { ok: true; files: StoredFiles; changed: boolean } | { ok: false; issues: ReviewIssue[] };

/**
 * `current` with the accepted changes written in, validated strictly as saving
 * does. Issues are placed on the change (its id as the section) that wrote the
 * value they are about, else on 'config'.
 */
export function mergeRefresh(current: StoredFiles, changes: readonly RefreshChange[], accepted: readonly string[]): RefreshMergeResult {
  const issues: ReviewIssue[] = [];
  const byId = new Map(changes.map((c) => [c.id, c]));
  for (const id of accepted) {
    if (!byId.has(id)) issues.push({ section: id, file: 'semantic.yaml', path: '', message: 'Not a change of this draft' });
  }
  const docs = editableDocs(current);
  for (const file of ['org.yaml', 'semantic.yaml'] as const) {
    const doc = docs[file];
    if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) {
      issues.push({ section: CONFIG_SECTION, file, path: '', message: `The current ${file} isn't a valid YAML mapping; fix it through the org config import first` });
    }
  }
  if (issues.length > 0) return { ok: false, issues };

  const written = new Map<string, { file: YamlFile; at: (string | number)[] }>();
  const edited = new Set<YamlFile>();
  const take = new Set(accepted);
  // In draft order, so the files come out the same whatever order the review sends.
  for (const change of changes.filter((c) => take.has(c.id))) {
    const { id } = change;
    const doc = docs[change.file];
    if (alreadyIn(docs, change)) continue;
    const at = resolvePath(doc, change.path);
    if (!at) {
      issues.push({ section: id, file: change.file, path: pathText(change.path), message: 'What this change edits is no longer in the config' });
      continue;
    }
    if (change.action === 'set') {
      const node = doc.getIn(at, true);
      // In place, so a comment on the value stays.
      if (isScalar(node) && (change.value === null || typeof change.value !== 'object')) node.value = change.value;
      else doc.setIn(at, doc.createNode(change.value));
      written.set(id, { file: change.file, at });
    } else {
      const list = doc.getIn(at, true);
      if (list === undefined || (isScalar(list) && list.value === null)) {
        doc.setIn(at, doc.createNode([change.value]));
        written.set(id, { file: change.file, at: [...at, 0] });
      } else if (isSeq(list)) {
        // A block item in a flow list ([]) would print as one long line.
        if (list.flow && typeof change.value === 'object') list.flow = false;
        list.add(doc.createNode(change.value));
        written.set(id, { file: change.file, at: [...at, list.items.length - 1] });
      } else {
        issues.push({ section: id, file: change.file, path: pathText(change.path), message: 'Not a list in the current config' });
        continue;
      }
    }
    edited.add(change.file);
  }
  if (issues.length > 0) return { ok: false, issues };

  // An untouched file is kept byte for byte rather than reprinted.
  const files: StoredFiles = {
    orgYaml: edited.has('org.yaml') ? docs['org.yaml'].toString(TO_STRING) : current.orgYaml,
    semanticYaml: edited.has('semantic.yaml') ? docs['semantic.yaml'].toString(TO_STRING) : current.semanticYaml,
    knowledgeMd: current.knowledgeMd,
  };
  try {
    parseOrgConfigFiles(files);
  } catch (err) {
    if (!(err instanceof OrgConfigError)) throw err;
    return {
      ok: false,
      issues: err.issues.map((issue) => {
        const segments = parsePath(issue.path);
        let best: { id: string; depth: number } | null = null;
        for (const [id, { file, at }] of written) {
          const prefix = file === issue.file && at.every((seg, i) => segments[i] === seg);
          if (prefix && (!best || at.length > best.depth)) best = { id, depth: at.length };
        }
        return { ...issue, section: best?.id ?? CONFIG_SECTION };
      }),
    };
  }
  return { ok: true, files, changed: edited.size > 0 };
}

/**
 * A refresh draft: the full draft of `working` (finishDraft) turned into the
 * changes `current` lacks, less those an admin dismissed. A change that
 * would make the config invalid is left out, saying why; the files are
 * `current` with every kept change in, so the draft is only ever stored valid.
 */
export function finishRefresh(working: WorkingDraft, current: StoredFiles, draftedAt: Date, manifest: DbtManifest | null = null): DraftResult {
  // The draft is compared with the stored config, not written into it.
  const drafted = finishDraft(working, '', draftedAt);
  const found = refreshChanges(drafted, current, manifest);
  const { notes } = found;
  const dismissed = dismissedChanges(current.orgYaml);
  const changes = found.changes.filter((c) => !isDismissed(c, dismissed));
  const skipped = found.changes.length - changes.length;
  if (skipped > 0) {
    notes.push(`${skipped === 1 ? '1 change you dismissed earlier is' : `${skipped} changes you dismissed earlier are`} not proposed again; bring ${skipped === 1 ? 'it' : 'them'} back under Dismissed proposals.`);
  }
  const dropped: DroppedItem[] = [];
  let kept = changes;
  let merged = mergeRefresh(current, kept, kept.map((c) => c.id));
  if (!merged.ok) {
    // One at a time, so a change only depending on an earlier one (a metric on a new cube) stays.
    kept = [];
    for (const change of changes) {
      const trial = mergeRefresh(current, [...kept, change], [...kept, change].map((c) => c.id));
      if (trial.ok) kept.push(change);
      else dropped.push({ file: change.file, item: change.label, reason: trial.issues[0].message });
    }
    merged = mergeRefresh(current, kept, kept.map((c) => c.id));
    if (!merged.ok) throw new Error('The refresh draft does not validate after dropping invalid changes');
  }
  if (kept.length === 0) notes.push('Nothing new: the config already has every cube, dimension, metric, routing rule and catalog entry the warehouse metadata suggests.');
  return {
    files: merged.files,
    annotations: {
      items: [],
      // The drafter's own drops (bad LLM suggestions) still explain what isn't proposed.
      dropped: [...drafted.annotations.dropped.filter((d) => d.file !== 'knowledge.md' && !d.item.startsWith('org.starterQuestions')), ...dropped],
      notes: [...drafted.annotations.notes, ...notes, 'A refresh leaves knowledge.md and the starter questions as they are.'],
      changes: kept,
    },
  };
}
