import { Document, isAlias, isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, visit, type Node, type Pair, type YAMLMap } from 'yaml';
import { z } from 'zod';
import { TO_STRING, withAliasesExpanded } from '@/lib/onboarding/review';
import { YAML_FILE_MAX_CHARS } from './config-files';
import { OrgYamlEditError } from './warehouse-form';

// Settings → Admin → Semantic layer: semantic.yaml's cubes, metrics
// and routing rules as the items the page lists, and one item's edit. The form
// owns a few common fields of an item and leaves the rest as written; the
// item's YAML replaces it whole. Edits go through the yaml Document, so
// comments and formatting elsewhere survive. Validates YAML syntax and shape
// only: saving runs the strict org config validation. Aliases (*name) are
// read as the values they stand for; the form refuses to replace one, which
// would cut the link to its anchor, and leaves that to the item's YAML.
// The item's YAML keeps the item's own anchors, so saving it doesn't cut
// another item's alias to one.
//
// The top-level keys that aren't lists of mappings (compositeGuidance and the
// lists of strings) are "sections", edited whole the same way: a form for
// their fields, or their YAML, or removed.

export const SEMANTIC_LISTS = ['cubes', 'metrics', 'routingRules', 'glossary', 'referenceQueries', 'retiredTables', 'productTables'] as const;
export type SemanticList = (typeof SEMANTIC_LISTS)[number];

export const SEMANTIC_SECTIONS = ['compositeGuidance', 'dashboardSourceNotes', 'siblingTables', 'metricExamples', 'metricsDocTopics'] as const;
export type SemanticSectionName = (typeof SEMANTIC_SECTIONS)[number];
/** The sections that are a list of strings. */
export const STRING_SECTIONS = ['dashboardSourceNotes', 'siblingTables', 'metricExamples', 'metricsDocTopics'] as const;
export type StringSectionName = (typeof STRING_SECTIONS)[number];

const text = z.string().max(20_000);
const names = z.array(z.string().max(1_000)).max(500);
/**
 * An entry's connection id, checked against org.yaml's connections
 * on save. Left out, the stored one stays: the page sends it only with two or
 * more connections to pick from, and the agent needn't name it.
 */
const connection = text.optional();

/** '' and [] mean "not set": the field is removed from the item. */
export const CubeFieldsSchema = z.strictObject({
  name: text,
  description: text,
  requiredFilters: z.array(z.strictObject({ column: text, values: names })).max(50),
  inputTables: names,
  connection,
});
export const MetricFieldsSchema = z.strictObject({
  name: text,
  description: text,
  kind: z.enum(['level', 'flow', 'unknown']),
  cube: text,
  /** null removes the composite, widgetCheck included. */
  composite: z.strictObject({ of: names, rule: text }).nullable(),
});
export const RoutingRuleFieldsSchema = z.strictObject({ when: text, prefer: text, avoid: names, note: text, connection });
export const GlossaryFieldsSchema = z.strictObject({ term: text, definition: text });
export const ReferenceQueryFieldsSchema = z.strictObject({ question: text, sql: z.string().max(100_000), connection });
export const RetiredTableFieldsSchema = z.strictObject({ name: text, replacement: text, connection });
export const ProductTableFieldsSchema = z.strictObject({ name: text, description: text, shortDescription: text });
export const CompositeGuidanceFieldsSchema = z.strictObject({ heading: text, body: text });
/** A list of strings: at most 200 entries and, together, a whole semantic.yaml's worth (YAML_FILE_MAX_CHARS). */
const strings = z
  .array(text)
  .max(200)
  .refine((list) => list.reduce((n, s) => n + s.length, 0) <= YAML_FILE_MAX_CHARS, { error: `At most ${YAML_FILE_MAX_CHARS.toLocaleString('en-US')} characters in all` });

export type CubeFields = z.infer<typeof CubeFieldsSchema>;
export type MetricFields = z.infer<typeof MetricFieldsSchema>;
export type RoutingRuleFields = z.infer<typeof RoutingRuleFieldsSchema>;
export type GlossaryFields = z.infer<typeof GlossaryFieldsSchema>;
export type ReferenceQueryFields = z.infer<typeof ReferenceQueryFieldsSchema>;
export type RetiredTableFields = z.infer<typeof RetiredTableFieldsSchema>;
export type ProductTableFields = z.infer<typeof ProductTableFieldsSchema>;
export type CompositeGuidanceFields = z.infer<typeof CompositeGuidanceFieldsSchema>;
export type SemanticFields = {
  cubes: CubeFields;
  metrics: MetricFields;
  routingRules: RoutingRuleFields;
  glossary: GlossaryFields;
  referenceQueries: ReferenceQueryFields;
  retiredTables: RetiredTableFields;
  productTables: ProductTableFields;
};
export type SectionFields = { compositeGuidance: CompositeGuidanceFields } & { [S in StringSectionName]: string[] };

/** The lists whose items are a few strings, each a form field as is. */
const PLAIN_FIELDS = {
  glossary: ['term', 'definition'],
  referenceQueries: ['question', 'sql', 'connection'],
  retiredTables: ['name', 'replacement', 'connection'],
  productTables: ['name', 'description', 'shortDescription'],
} as const satisfies Partial<Record<SemanticList, readonly string[]>>;

/** The key an item is listed by. */
const TITLE_KEY: Record<SemanticList, string> = {
  cubes: 'name',
  metrics: 'name',
  routingRules: 'when',
  glossary: 'term',
  referenceQueries: 'question',
  retiredTables: 'name',
  productTables: 'name',
};

/** null = a new item, added at the end of the list. */
const index = z.number().int().nonnegative();
const yamlText = z.string().max(200_000);

export const SemanticEditSchema = z.union([
  z.strictObject({ list: z.literal('cubes'), index: index.nullable(), fields: CubeFieldsSchema }),
  z.strictObject({ list: z.literal('metrics'), index: index.nullable(), fields: MetricFieldsSchema }),
  z.strictObject({ list: z.literal('routingRules'), index: index.nullable(), fields: RoutingRuleFieldsSchema }),
  z.strictObject({ list: z.literal('glossary'), index: index.nullable(), fields: GlossaryFieldsSchema }),
  z.strictObject({ list: z.literal('referenceQueries'), index: index.nullable(), fields: ReferenceQueryFieldsSchema }),
  z.strictObject({ list: z.literal('retiredTables'), index: index.nullable(), fields: RetiredTableFieldsSchema }),
  z.strictObject({ list: z.literal('productTables'), index: index.nullable(), fields: ProductTableFieldsSchema }),
  z.strictObject({ list: z.enum(SEMANTIC_LISTS), index: index.nullable(), yaml: yamlText }),
  z.strictObject({ list: z.enum(SEMANTIC_LISTS), index, delete: z.literal(true) }),
  // A section: set from the form or its YAML (blank YAML removes it), or removed.
  z.strictObject({ section: z.literal('compositeGuidance'), fields: CompositeGuidanceFieldsSchema }),
  z.strictObject({ section: z.enum(STRING_SECTIONS), fields: strings }),
  z.strictObject({ section: z.enum(SEMANTIC_SECTIONS), yaml: yamlText }),
  z.strictObject({ section: z.enum(SEMANTIC_SECTIONS), delete: z.literal(true) }),
]);
export type SemanticEdit = z.infer<typeof SemanticEditSchema>;
type ItemEdit = Extract<SemanticEdit, { list: SemanticList }>;
type SectionEdit = Extract<SemanticEdit, { section: SemanticSectionName }>;

export interface SemanticItem<L extends SemanticList = SemanticList> {
  index: number;
  /** A cube's or metric's name, a routing rule's "when", a glossary term, a reference query's question. */
  title: string;
  description: string | null;
  fields: SemanticFields[L];
  /** The item as written, comments inside it kept. */
  yaml: string;
  /** 1-based line in semantic.yaml where the item starts. */
  line: number;
}

export type SemanticItems = { [L in SemanticList]: SemanticItem<L>[] } & {
  /** Each stored list's length, entries that aren't mappings included: a new item's index. */
  lengths: Record<SemanticList, number>;
};

export interface SemanticSection<S extends SemanticSectionName = SemanticSectionName> {
  /** Whether semantic.yaml has the key (with a value). */
  set: boolean;
  fields: SectionFields[S];
  /** The section's value as written, comments inside it kept; '' when unset. */
  yaml: string;
  /** 1-based line of its key in semantic.yaml; null when unset. */
  line: number | null;
}

export type SemanticSections = { [S in SemanticSectionName]: SemanticSection<S> };

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function fieldsOf<L extends SemanticList>(list: L, item: Json): SemanticFields[L] {
  if (list === 'cubes') {
    const filters = Array.isArray(item.requiredFilters) ? item.requiredFilters : [];
    return {
      name: str(item.name),
      description: str(item.description),
      requiredFilters: filters.map((f: Json) => ({ column: str(f?.column), values: strs(f?.values) })),
      inputTables: strs(item.inputTables),
      connection: str(item.connection),
    } as SemanticFields[L];
  }
  if (list === 'metrics') {
    const composite = item.composite as Json | undefined;
    const kind = item.kind === 'level' || item.kind === 'flow' ? item.kind : 'unknown';
    return {
      name: str(item.name),
      description: str(item.description),
      kind,
      cube: str(item.cube),
      composite: composite && typeof composite === 'object' ? { of: strs(composite.of), rule: str(composite.rule) } : null,
    } as SemanticFields[L];
  }
  if (list === 'routingRules') {
    return { when: str(item.when), prefer: str(item.prefer), avoid: strs(item.avoid), note: str(item.note), connection: str(item.connection) } as SemanticFields[L];
  }
  const keys: readonly string[] = PLAIN_FIELDS[list as keyof typeof PLAIN_FIELDS];
  return Object.fromEntries(keys.map((key) => [key, str(item[key])])) as SemanticFields[L];
}

function describeItem(item: Json): string | null {
  const replacement = str(item.replacement);
  return str(item.description) || str(item.note) || str(item.definition) || (replacement && `Replaced by ${replacement}`) || null;
}

function sectionFields<S extends SemanticSectionName>(section: S, value: unknown): SectionFields[S] {
  if (section === 'compositeGuidance') {
    const v = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
    return { heading: str(v.heading), body: str(v.body) } as SectionFields[S];
  }
  return strs(value) as SectionFields[S];
}

function editableDoc(semanticYaml: string, lineCounter?: LineCounter): Document {
  const doc = parseDocument(semanticYaml, { lineCounter });
  if (doc.errors.length > 0) {
    throw new OrgYamlEditError(`The stored semantic.yaml isn't valid YAML (${doc.errors[0].message}); fix it through the org config import first`);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new OrgYamlEditError("The stored semantic.yaml isn't a mapping; fix it through the org config import first");
  }
  return doc;
}

/**
 * `item` as a YAML document of its own, comments kept. Its anchors, and its
 * aliases to them, stay; an alias to an anchor outside it is expanded, which
 * the item's YAML alone couldn't resolve.
 */
function itemYaml(item: Node, doc: Document): string {
  if (isAlias(item)) {
    // A whole value that is an alias (metricsDocTopics: *ex) reads as the value it stands for, without its anchor.
    if (!item.resolve(doc)) throw new OrgYamlEditError(`Unresolvable alias: *${item.source}`);
    // Expanded on the stored target, so a nested alias finds the anchor before it, not the file's last of that name.
    return itemYaml(withAliasesExpanded(item, doc), doc);
  }
  const expanded: Node[] = [];
  const own = new Set<string>();
  visit(item, {
    Alias(_key, alias) {
      if (own.has(alias.source)) return;
      // Resolved from the stored node: a clone isn't in `doc`, so it couldn't find the anchor before it.
      const target = alias.resolve(doc);
      if (!target) throw new Error(`Unresolvable alias: ${alias.source}`);
      expanded.push(withAliasesExpanded(target, doc));
    },
    Node(_key, node) {
      if (node.anchor) own.add(node.anchor);
    },
  });
  // The clone is walked in the same order, so its outside aliases meet their expansions in turn.
  const node = item.clone() as Node;
  own.clear();
  let next = 0;
  visit(node, {
    Alias(_key, alias) {
      if (own.has(alias.source)) return;
      return expanded[next++];
    },
    Node(_key, n) {
      if (n.anchor) own.add(n.anchor);
    },
  });
  const out = new Document();
  out.contents = node;
  return out.toString(TO_STRING);
}

/** The stored items of each list, read leniently: an entry that isn't a mapping is skipped. */
export function semanticItems(semanticYaml: string): SemanticItems {
  const lines = new LineCounter();
  const doc = editableDoc(semanticYaml, lines);
  const out = emptySemanticItems();
  for (const list of SEMANTIC_LISTS) {
    const seq = doc.get(list, true);
    if (!isSeq(seq)) continue;
    out.lengths[list] = seq.items.length;
    seq.items.forEach((node, i) => {
      if (!isMap(node)) return;
      // With the doc, so an alias reads as its anchor's value rather than as nothing.
      const item = (node as YAMLMap).toJS(doc) as Json;
      const fields = fieldsOf(list, item);
      (out[list] as SemanticItem[]).push({
        index: i,
        title: str(item[TITLE_KEY[list]]),
        description: describeItem(item),
        fields,
        yaml: itemYaml(node as Node, doc),
        line: lines.linePos((node as YAMLMap).range?.[0] ?? 0).line,
      });
    });
  }
  return out;
}

export function emptySemanticItems(): SemanticItems {
  const lists = Object.fromEntries(SEMANTIC_LISTS.map((list) => [list, []]));
  return { ...lists, lengths: Object.fromEntries(SEMANTIC_LISTS.map((list) => [list, 0])) } as unknown as SemanticItems;
}

/** The top-level pair for `key`, if semantic.yaml has one. */
function pairOf(doc: Document, key: string): Pair | undefined {
  if (!isMap(doc.contents)) return undefined;
  return (doc.contents.items as Pair[]).find((pair) => (isScalar(pair.key) ? pair.key.value : pair.key) === key);
}

/** A node's value as semanticItems reads it: an alias as its anchor's value. */
const jsOf = (node: unknown, doc: Document): unknown => (node && typeof node === 'object' && 'toJS' in node ? (node as Node).toJS(doc) : node);

/** Each section as stored, read leniently: a value of the wrong shape reads as empty fields, its YAML as written. */
export function semanticSections(semanticYaml: string): SemanticSections {
  const lines = new LineCounter();
  const doc = editableDoc(semanticYaml, lines);
  const out = {} as Record<SemanticSectionName, SemanticSection>;
  for (const section of SEMANTIC_SECTIONS) {
    const pair = pairOf(doc, section);
    const node = pair?.value as Node | null | undefined;
    const value = jsOf(node, doc);
    const set = node !== null && node !== undefined && value !== null && value !== undefined;
    const keyStart = pair && isScalar(pair.key) ? pair.key.range?.[0] : undefined;
    out[section] = {
      set,
      fields: sectionFields(section, value),
      yaml: set ? itemYaml(node, doc) : '',
      line: set && keyStart !== undefined ? lines.linePos(keyStart).line : null,
    };
  }
  return out as SemanticSections;
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

const pathText = (path: (string | number)[]) => path.map((seg, i) => (typeof seg === 'number' ? `[${seg}]` : i === 0 ? seg : `.${seg}`)).join('');

/** The first alias at or under `node`, by its anchor's name. */
function aliasIn(node: unknown): string | null {
  if (isAlias(node)) return node.source;
  let found: string | null = null;
  if (isMap(node) || isSeq(node)) {
    visit(node, {
      Alias: (_key, alias) => {
        found = alias.source;
        return visit.BREAK;
      },
    });
  }
  return found;
}

/**
 * Refuses removing `node`, or replacing it with `by`, when an alias outside it
 * resolves to an anchor in it that `by` doesn't define again: the alias would
 * be left without its anchor, or silently pick up another anchor of the same
 * name. An alias that reads another anchor of the name doesn't count.
 */
function keepAnchorsUsed(doc: Document, node: unknown, by: Node | null = null): void {
  if (!isNode(node)) return;
  const kept = new Set<string>();
  if (by) {
    visit(by, {
      Node(_key, n) {
        if (n.anchor) kept.add(n.anchor);
      },
    });
  }
  const lost = new Set<Node>();
  visit(node, {
    Node(_key, n) {
      if (n.anchor && !kept.has(n.anchor)) lost.add(n);
    },
  });
  if (lost.size === 0) return;
  let used: string | undefined;
  visit(doc, {
    Node(_key, n) {
      if (n === node) return visit.SKIP;
    },
    Alias(_key, alias) {
      const target = alias.resolve(doc);
      if (!target || !lost.has(target as Node)) return;
      used = alias.source;
      return visit.BREAK;
    },
  });
  if (used !== undefined) {
    throw new OrgYamlEditError(`This edit would leave *${used} without its anchor &${used}, which another item uses. Change the items using *${used} first.`);
  }
}

/** Refuses removing `node` (a section, an entry) when that would drop an alias in it or an anchor an alias elsewhere uses. */
function keepLinks(doc: Document, node: unknown, path: (string | number)[], by: Node | null = null): void {
  keepAliases(node, path);
  keepAnchorsUsed(doc, node, by);
}

/** Refuses to overwrite or remove `node` when that would drop an alias in it. */
function keepAliases(node: unknown, path: (string | number)[]): void {
  const alias = aliasIn(node);
  if (alias !== null) {
    throw new OrgYamlEditError(`${pathText(path)} uses the YAML alias *${alias}, which the form can't change without replacing it. Edit the item as YAML instead.`);
  }
}

/**
 * Writes `value` at `path` only when it differs, so an unchanged field keeps
 * its formatting and comment. An empty value removes the field; `unset` (a
 * schema default, e.g. kind: unknown) is written only over another value.
 */
function setLeaf(doc: Document, path: (string | number)[], value: unknown, unset?: unknown): boolean {
  const before = doc.getIn(path, true) as Node | undefined;
  // Resolved, as semanticItems reads it: an alias equals the value the form was given for it.
  const json = before && typeof before === 'object' && 'toJS' in before ? before.toJS(doc) : before;
  if (isEmpty(value)) {
    if (before === undefined) return false;
    keepLinks(doc, before, path);
    return doc.deleteIn(path);
  }
  if (value === unset && before === undefined) return false;
  if (JSON.stringify(json) === JSON.stringify(value)) return false;
  keepAliases(before, path);
  if (isScalar(before) && typeof value !== 'object') {
    // In place: the scalar's comment and style (a folded >- block) stay.
    before.value = value;
    return true;
  }
  keepAnchorsUsed(doc, before);
  try {
    doc.setIn(path, doc.createNode(value));
  } catch (err) {
    // A parent that isn't a mapping, e.g. composite: yes.
    throw new OrgYamlEditError(`${pathText(path)} can't be set from the form (${err instanceof Error ? err.message : String(err)}). Edit the item as YAML instead.`);
  }
  return true;
}

/** A new item's mapping from the form, unset fields left out. */
function newItem(list: SemanticList | 'compositeGuidance', fields: SemanticFields[SemanticList] | CompositeGuidanceFields): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(fields)) {
    if (isEmpty(value) || (list === 'metrics' && key === 'kind' && value === 'unknown')) continue;
    out[key] = value;
  }
  return out;
}

/** Whether anything changed. */
function writeFields(doc: Document, at: (string | number)[], list: SemanticList, fields: SemanticFields[SemanticList]): boolean {
  let changed = false;
  const leaves: [string[], unknown, unknown?][] = [];
  if (list === 'metrics') {
    const { composite, kind, ...rest } = fields as MetricFields;
    leaves.push(...Object.entries(rest).map(([key, value]): [string[], unknown] => [[key], value]), [['kind'], kind, 'unknown']);
    if (composite === null) {
      // As setLeaf's empty branch: an anchor in it that an alias elsewhere uses keeps it.
      keepLinks(doc, doc.getIn([...at, 'composite'], true), [...at, 'composite']);
      changed = doc.deleteIn([...at, 'composite']);
    } else if (isAlias(doc.getIn([...at, 'composite'], true))) {
      // Its leaves can't be written through the alias: kept when the form leaves it as it reads, else refused.
      const node = doc.getIn([...at, 'composite'], true) as Node;
      const now = node.toJS(doc) as Json | null;
      const same = now !== null && typeof now === 'object' && JSON.stringify({ of: strs(now.of), rule: str(now.rule) }) === JSON.stringify(composite);
      if (!same) keepAliases(node, [...at, 'composite']);
    } else {
      // Leaves, so a widgetCheck under the composite stays.
      leaves.push([['composite', 'of'], composite.of], [['composite', 'rule'], composite.rule]);
    }
  } else {
    // A field left out (connection) keeps what is stored.
    leaves.push(...Object.entries(fields).flatMap(([key, value]): [string[], unknown][] => (value === undefined ? [] : [[[key], value]])));
  }
  for (const [path, value, unset] of leaves) changed = setLeaf(doc, [...at, ...path], value, unset) || changed;
  return changed;
}

/** `doc` printed; an edit that removed an anchor something still refers to is refused rather than thrown. */
function print(doc: Document): string {
  try {
    return doc.toString(TO_STRING);
  } catch (err) {
    const alias = err instanceof Error ? /^Unresolved alias\b[^:]*: (.+)$/.exec(err.message)?.[1] : undefined;
    if (alias === undefined) throw err;
    throw new OrgYamlEditError(`This edit would leave *${alias} without its anchor &${alias}, which another item uses. Change the items using *${alias} first.`);
  }
}

/**
 * Whether `node` has an alias to an anchor not before it inside `node`, e.g.
 * one elsewhere in semantic.yaml. The item's YAML as read expands those, so
 * such a fragment is a change, and only the stored doc can resolve it.
 */
function aliasesOutside(node: Node): boolean {
  const own = new Set<string>();
  let outside = false;
  visit(node, {
    Alias(_key, alias) {
      if (own.has(alias.source)) return;
      outside = true;
      return visit.BREAK;
    },
    Node(_key, n) {
      if (n.anchor) own.add(n.anchor);
    },
  });
  return outside;
}

/** Whether the item's YAML `value` reads as the stored `item`; a YAML error comparing them is refused rather than thrown. */
function sameItem(value: Node, fragment: Document, item: Node, doc: Document): boolean {
  try {
    return itemYaml(value, fragment) === itemYaml(item, doc);
  } catch (err) {
    throw new OrgYamlEditError(`The item's YAML can't be read (${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * Refuses YAML that defines an anchor the file defines outside `replaced` (the
 * node it replaces; null for a new one): later aliases would resolve to the
 * new value, silently changing other items.
 */
function keepAnchorsApart(doc: Document, value: Node, replaced: Node | null): void {
  const mine = new Set<string>();
  visit(value, {
    Node(_key, n) {
      if (n.anchor) mine.add(n.anchor);
    },
  });
  if (mine.size === 0) return;
  let clash: string | undefined;
  visit(doc, {
    Node(_key, n) {
      if (n === replaced) return visit.SKIP;
      if (n.anchor && mine.has(n.anchor)) {
        clash = n.anchor;
        return visit.BREAK;
      }
    },
  });
  if (clash !== undefined) {
    throw new OrgYamlEditError(`The YAML defines the anchor &${clash}, which semantic.yaml already defines elsewhere; aliases after it would change. Rename it (e.g. &${clash}_2).`);
  }
}

/** The YAML of an item or a section as a node, the document's own comments moved onto it. */
function fragmentNode(yaml: string): { value: Node; fragment: Document } {
  const fragment = parseDocument(yaml);
  if (fragment.errors.length > 0) throw new OrgYamlEditError(`Not valid YAML: ${fragment.errors[0].message.split('\n')[0]}`);
  const value = fragment.contents as Node;
  if (value === null) return { value, fragment };
  // A comment above the first key (after a blank line) or after the last one is the document's, not the mapping's.
  if (fragment.commentBefore) value.commentBefore = value.commentBefore ? `${fragment.commentBefore}\n${value.commentBefore}` : fragment.commentBefore;
  if (fragment.comment) value.comment = value.comment ? `${value.comment}\n${fragment.comment}` : fragment.comment;
  return { value, fragment };
}

/**
 * Sets a string-list section to `values`. An entry that stays keeps its node
 * (comment, quoting, folding) wherever it moves; an entry typed over is changed
 * in place. Refuses dropping an alias, as the item form does.
 */
function writeStrings(doc: Document, section: StringSectionName, values: string[]): boolean {
  const node = doc.get(section, true) as Node | undefined;
  // First, so an untouched section (an empty `[] # on purpose` too) stays as written.
  if (JSON.stringify(jsOf(node, doc)) === JSON.stringify(values)) return false;
  if (values.length === 0) {
    if (isEmpty(jsOf(node, doc))) return false;
    keepLinks(doc, node, [section]);
    return doc.delete(section);
  }
  if (!isSeq(node)) {
    keepLinks(doc, node, [section]);
    doc.set(section, doc.createNode(values));
    return true;
  }
  const old = node.items as Node[];
  const used = new Set<number>();
  const next: (Node | undefined)[] = values.map((value) => {
    const j = old.findIndex((n, k) => !used.has(k) && jsOf(n, doc) === value);
    if (j < 0) return undefined;
    used.add(j);
    return old[j];
  });
  values.forEach((value, i) => {
    if (next[i]) return;
    const there = old[i];
    // Not an anchored one: what aliases it would change with it.
    if (there && !used.has(i) && isScalar(there) && !there.anchor) {
      used.add(i);
      there.value = value;
      next[i] = there;
    } else {
      next[i] = doc.createNode(value);
    }
  });
  old.forEach((n, k) => {
    if (!used.has(k)) keepLinks(doc, n, [section, k]);
  });
  node.items = next as Node[];
  return true;
}

function applySectionEdit(semanticYaml: string, doc: Document, edit: SectionEdit): string {
  const { section } = edit;
  const pair = pairOf(doc, section);
  const node = pair?.value as Node | null | undefined;
  const unset = node === undefined || node === null || (isScalar(node) && node.value === null);

  if ('delete' in edit || ('yaml' in edit && !edit.yaml.trim())) {
    if (!pair) return semanticYaml;
    // As an item's delete: an alias in it may go, an anchor an alias elsewhere uses may not.
    keepAnchorsUsed(doc, node);
    doc.delete(section);
    return print(doc);
  }

  if ('yaml' in edit) {
    const { value, fragment } = fragmentNode(edit.yaml);
    if (section === 'compositeGuidance' ? !isMap(value) : !isSeq(value)) {
      throw new OrgYamlEditError(section === 'compositeGuidance' ? `${section} must be a YAML mapping ("key: value" lines)` : `${section} must be a YAML list ("- entry" lines)`);
    }
    keepAnchorsApart(doc, value, unset ? null : node);
    // Not reprinted: a section saved as it reads saves nothing.
    if (!unset && !aliasesOutside(value) && sameItem(value, fragment, node, doc)) return semanticYaml;
    if (!unset) keepAnchorsUsed(doc, node, value);
    doc.set(section, value);
    return print(doc);
  }

  if (edit.section === 'compositeGuidance') {
    const fields = edit.fields;
    if (isEmpty(fields.heading) && isEmpty(fields.body)) {
      // An absent or empty (`compositeGuidance:`) section is left as written.
      if (!pair || unset) return semanticYaml;
      keepLinks(doc, node, [section]);
      doc.delete(section);
      return print(doc);
    }
    if (unset) {
      doc.set(section, doc.createNode(newItem('compositeGuidance', fields)));
      return print(doc);
    }
    if (isAlias(node)) {
      const now = sectionFields(section, jsOf(node, doc));
      if (JSON.stringify(now) === JSON.stringify(fields)) return semanticYaml;
      keepAliases(node, [section]);
    }
    let changed = false;
    for (const key of ['heading', 'body'] as const) changed = setLeaf(doc, [section, key], fields[key]) || changed;
    return changed ? print(doc) : semanticYaml;
  }

  return writeStrings(doc, edit.section, edit.fields) ? print(doc) : semanticYaml;
}

/** `semanticYaml` with `edit` made and nothing else changed. Throws OrgYamlEditError for an edit it can't make. */
export function applySemanticEdit(semanticYaml: string, edit: SemanticEdit): string {
  const doc = editableDoc(semanticYaml);
  if ('section' in edit) return applySectionEdit(semanticYaml, doc, edit);
  return applyItemEdit(semanticYaml, doc, edit);
}

function applyItemEdit(semanticYaml: string, doc: Document, edit: ItemEdit): string {
  const node = doc.get(edit.list, true);
  if (node !== undefined && !isSeq(node) && !(isScalar(node) && node.value === null)) {
    throw new OrgYamlEditError(`${edit.list} in the stored semantic.yaml isn't a list; fix it through the org config import first`);
  }
  const seq = isSeq(node) ? node : null;
  if (edit.index !== null && !(seq && edit.index < seq.items.length && isMap(seq.items[edit.index]))) {
    throw new OrgYamlEditError(`${edit.list}[${edit.index}] is not in the config any more; reload`);
  }

  if ('delete' in edit) {
    keepAnchorsUsed(doc, seq!.items[edit.index]);
    seq!.delete(edit.index);
    return print(doc);
  }

  let value: Node | null = null;
  if ('yaml' in edit) {
    const parsed = fragmentNode(edit.yaml);
    if (!isMap(parsed.value)) throw new OrgYamlEditError('The item must be a YAML mapping ("key: value" lines)');
    value = parsed.value;
    const fragment = parsed.fragment;
    keepAnchorsApart(doc, value, edit.index === null ? null : (seq!.items[edit.index] as Node));
    // Not reprinted: an item saved as it reads saves nothing, as with the form.
    if (edit.index !== null && !aliasesOutside(value) && sameItem(value, fragment, seq!.items[edit.index] as Node, doc)) return semanticYaml;
  }

  if (edit.index === null) {
    const item = value ?? doc.createNode(newItem(edit.list, (edit as { fields: SemanticFields[SemanticList] }).fields));
    if (!seq) {
      doc.set(edit.list, doc.createNode([]));
    }
    const list = doc.get(edit.list, true) as NonNullable<typeof seq>;
    // A block item in a flow list ([]) would print as one long line.
    list.flow = false;
    list.add(item);
  } else if (value) {
    keepAnchorsUsed(doc, seq!.items[edit.index], value);
    seq!.items[edit.index] = value;
  } else if (!writeFields(doc, [edit.list, edit.index], edit.list, (edit as { fields: SemanticFields[SemanticList] }).fields)) {
    // Not reprinted: an unchanged item saves nothing.
    return semanticYaml;
  }
  return print(doc);
}
