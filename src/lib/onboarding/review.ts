import { Document, isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, visit, type Alias, type Node } from 'yaml';
import { OrgConfigError, parseOrgConfigFiles, type OrgConfigFiles, type OrgConfigIssue } from '@/lib/org-config/loader';
import type { OrgConfig } from '@/lib/org-config/schema';
import type { DraftAnnotation, DraftAnnotations, DraftFileName, DraftFiles } from './types';

// Reviewing a draft: the draft split into sections an admin
// accepts, edits or rejects, and the merge of the kept ones into the current
// org config. Only the drafted sections are replaced: everything else in the
// current files, comments included, stays as written. Pure: no I/O.

/** One drafted section: org.yaml's `catalog` or `org.starterQuestions`, one top-level key of semantic.yaml, or knowledge.md. */
export interface DraftSection {
  /** 'catalog', 'org.starterQuestions', 'semantic.<key>' or 'knowledge'. */
  id: string;
  file: DraftFileName;
  /** The key the section replaces (top-level unless `parent` is set); null for knowledge.md (the whole file). */
  key: string | null;
  /** The top-level key holding `key` ('org' for starterQuestions); the section's text is then the value alone. */
  parent?: string;
  /** The drafted text as the editor shows it: `key:` and its value, the value alone under a `parent`, or the markdown. */
  draft: string;
  /** The same section in the current config, null when it has none. */
  current: string | null;
  /** Drafted values inferred rather than read, for the admin to confirm. */
  guesses: DraftAnnotation[];
}

export type SectionDecision = { action: 'accept' } | { action: 'reject' } | { action: 'edit'; text: string };

/** org.displayName, org.allowedEmailDomains and auth.providers, as the company details step edits them. */
export interface CompanyDetails {
  displayName: string;
  allowedEmailDomains: string[];
  /** auth.providers entries; validated by the org config schema on merge. */
  providers: Record<string, unknown>[];
}

/** An issue placed on the step that can fix it: a section id, 'details', or 'config' (the kept part of the current config). */
export interface ReviewIssue extends OrgConfigIssue {
  section: string;
}

/** The files onboarding drafts and merges; evals.yaml isn't one, so its save keeps the stored one. */
type OnboardingFiles = Required<Omit<OrgConfigFiles, 'evalsYaml'>>;

export type MergeResult =
  | { ok: true; files: OnboardingFiles; config: OrgConfig; changed: boolean }
  | { ok: false; issues: ReviewIssue[] };

export const DETAILS_SECTION = 'details';
export const CONFIG_SECTION = 'config';

// As warehouse-form.ts: untouched flow sequences stay [a, b], long lines stay as written.
export const TO_STRING = { flowCollectionPadding: false, lineWidth: 0 } as const;

const SEMANTIC_PREFIX = 'semantic.';
const STARTER_QUESTIONS_SECTION = 'org.starterQuestions';

interface TopLevelPair {
  key: string;
  value: Node;
  /** The document the value came from, for resolving its aliases. */
  source: Document;
}

function topLevelPairs(text: string): TopLevelPair[] {
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return [];
  return doc.contents.items.flatMap((pair) =>
    isScalar(pair.key) && pair.value ? [{ key: String(pair.key.value), value: pair.value as Node, source: doc }] : [],
  );
}

/**
 * `value` with every alias replaced by a copy of what it points to in
 * `source`, and no anchors left: an alias may point into another top-level
 * key, which a fragment of its own doesn't hold. Each alias is resolved on the
 * stored node, before cloning: a clone isn't in `source`, so its alias would
 * find the last anchor of that name in the file rather than the one before it.
 */
export function withAliasesExpanded(value: Node, source: Document): Node {
  if (isAlias(value)) return withAliasesExpanded(resolved(value, source), source);
  const targets: Node[] = [];
  visit(value, {
    Alias(_, alias) {
      targets.push(withAliasesExpanded(resolved(alias, source), source));
    },
  });
  // The clone is walked in the same order, so each alias meets its expansion in turn.
  const node = value.clone() as Node;
  let next = 0;
  visit(node, {
    Alias() {
      return targets[next++];
    },
    Node(_, n) {
      if (n.anchor) n.anchor = undefined;
    },
  });
  return node;
}

function resolved(alias: Alias, source: Document): Node {
  // None for an alias with no anchor of that name before it. A self-reference
  // (`&a [*a]`) resolves to its enclosing node, a cycle; the strict loader
  // refuses that shape before it reaches here.
  const target = alias.resolve(source);
  if (!target) throw new Error(`Unresolvable alias: ${alias.source}`);
  return target as Node;
}

/** The current config's version of a section, null when it can't be shown on its own (an unresolvable alias). */
function currentFragment(pair: TopLevelPair | undefined): string | null {
  if (!pair) return null;
  try {
    return fragment(pair);
  } catch {
    return null;
  }
}

/** `key:` and its value as a YAML document of its own, comments inside the value kept. */
function fragment({ key, value, source }: TopLevelPair, dropLeadingComment = false): string {
  const doc = new Document();
  const node = withAliasesExpanded(value, source);
  // The drafter's "Drafted from warehouse metadata ... Review before applying" stamp.
  if (dropLeadingComment) node.commentBefore = undefined;
  doc.set(key, node);
  return doc.toString(TO_STRING);
}

/** A value as a YAML document of its own (a section under a `parent`), its aliases expanded. */
export function valueText(value: Node, source: Document, dropLeadingComment = false): string {
  const node = withAliasesExpanded(value, source);
  if (dropLeadingComment) node.commentBefore = undefined;
  const doc = new Document();
  doc.contents = node;
  return doc.toString(TO_STRING);
}

/** org.starterQuestions as a list node, when the org.yaml has one. */
function starterQuestionsIn(orgYaml: string): { value: Node; source: Document } | undefined {
  const org = topLevelPairs(orgYaml).find((p) => p.key === 'org');
  const value = org && isMap(org.value) ? org.value.get('starterQuestions', true) : undefined;
  return org && isSeq(value) ? { value: value as Node, source: org.source } : undefined;
}

function isEmptyValue(value: Node): boolean {
  const json = value.toJSON();
  return json === null || (Array.isArray(json) ? json.length === 0 : typeof json === 'object' && Object.keys(json).length === 0);
}

function sectionOf(file: DraftFileName, path: readonly (string | number)[]): string | null {
  if (file === 'knowledge.md') return 'knowledge';
  if (file === 'org.yaml') {
    if (path[0] === 'catalog') return 'catalog';
    return path[0] === 'org' && path[1] === 'starterQuestions' ? STARTER_QUESTIONS_SECTION : null;
  }
  return typeof path[0] === 'string' ? `${SEMANTIC_PREFIX}${path[0]}` : null;
}

/**
 * The draft's sections, each with the current config's version of it (null
 * when the config has none, when its file isn't valid YAML, or when an alias
 * in it can't be resolved).
 */
export function draftSections(draft: DraftFiles, annotations: DraftAnnotations | null, current: OrgConfigFiles | null): DraftSection[] {
  const guesses = new Map<string, DraftAnnotation[]>();
  for (const item of annotations?.items ?? []) {
    const id = item.confidence === 'guess' ? sectionOf(item.file, item.path) : null;
    if (id) guesses.set(id, [...(guesses.get(id) ?? []), item]);
  }
  const currentOrg = new Map(topLevelPairs(current?.orgYaml ?? '').map((p) => [p.key, p]));
  const currentSemantic = new Map(topLevelPairs(current?.semanticYaml ?? '').map((p) => [p.key, p]));
  const sections: DraftSection[] = [];

  const catalog = topLevelPairs(draft.orgYaml).find((p) => p.key === 'catalog');
  if (catalog && !isEmptyValue(catalog.value)) {
    const now = currentOrg.get('catalog');
    sections.push({
      id: 'catalog',
      file: 'org.yaml',
      key: 'catalog',
      draft: fragment(catalog, true),
      current: currentFragment(now),
      guesses: guesses.get('catalog') ?? [],
    });
  }
  // The drafter writes its questions only into an org.yaml without any, so a
  // list equal to the current one is the admin's own carried over: nothing to review.
  const drafted = starterQuestionsIn(draft.orgYaml);
  if (drafted && !isEmptyValue(drafted.value)) {
    const draftText = valueText(drafted.value, drafted.source, true);
    const now = starterQuestionsIn(current?.orgYaml ?? '');
    let currentText: string | null = null;
    try {
      currentText = now && !isEmptyValue(now.value) ? valueText(now.value, now.source) : null;
    } catch {
      // An unresolvable alias: shown without a current version, as currentFragment does.
    }
    if (JSON.stringify(parseDocument(draftText).toJSON()) !== JSON.stringify(currentText === null ? null : parseDocument(currentText).toJSON())) {
      sections.push({
        id: STARTER_QUESTIONS_SECTION,
        file: 'org.yaml',
        key: 'starterQuestions',
        parent: 'org',
        draft: draftText,
        current: currentText,
        guesses: guesses.get(STARTER_QUESTIONS_SECTION) ?? [],
      });
    }
  }
  for (const pair of topLevelPairs(draft.semanticYaml)) {
    const { key, value } = pair;
    if (isEmptyValue(value)) continue;
    const id = `${SEMANTIC_PREFIX}${key}`;
    const now = currentSemantic.get(key);
    sections.push({
      id,
      file: 'semantic.yaml',
      key,
      draft: fragment(pair),
      current: currentFragment(now),
      guesses: guesses.get(id) ?? [],
    });
  }
  if (draft.knowledgeMd.trim()) {
    sections.push({
      id: 'knowledge',
      file: 'knowledge.md',
      key: null,
      draft: draft.knowledgeMd,
      current: current?.knowledgeMd?.trim() ? current.knowledgeMd : null,
      guesses: guesses.get('knowledge') ?? [],
    });
  }
  return sections;
}

/** The company details a config sets today, read leniently from its org.yaml (empty when unset or unreadable). */
export function companyDetailsFrom(orgYaml: string): CompanyDetails {
  const doc = parseDocument(orgYaml);
  const ok = doc.errors.length === 0 && isMap(doc.contents);
  const get = (path: string[]): unknown => (ok ? doc.getIn(path) : undefined);
  const plain = (value: unknown) => (value && typeof value === 'object' && 'toJSON' in value ? (value as Node).toJSON() : value);
  const displayName = get(['org', 'displayName']);
  const domains = plain(get(['org', 'allowedEmailDomains']));
  const providers = plain(get(['auth', 'providers']));
  return {
    displayName: typeof displayName === 'string' ? displayName : '',
    allowedEmailDomains: Array.isArray(domains) ? domains.filter((d): d is string => typeof d === 'string') : [],
    providers: Array.isArray(providers) ? providers.filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && !Array.isArray(p)) : [],
  };
}

/** An issue path ("cubes[0].name") as segments. */
export function parsePath(path: string): (string | number)[] {
  return [...path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map((m) => (m[2] !== undefined ? Number(m[2]) : m[1]));
}

/** Line of the deepest node along `path` that exists in `doc`. */
function lineIn(doc: Document, lines: LineCounter, path: (string | number)[]): number | undefined {
  for (let depth = path.length; depth >= 0; depth--) {
    const node = doc.getIn(path.slice(0, depth), true) as { range?: [number, number, number] } | undefined;
    if (node?.range) return lines.linePos(node.range[0]).line;
  }
  return undefined;
}

interface TakenSection {
  section: DraftSection;
  text: string;
  /** The parsed fragment, for YAML sections; line numbers in issues are relative to it. */
  doc?: Document;
  lines?: LineCounter;
}

/** Parses a YAML section's text; it must be a mapping holding just its own key, or a list under a `parent`. */
function parseSectionText(section: DraftSection, text: string, issues: ReviewIssue[]): TakenSection | null {
  if (section.key === null) return { section, text };
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const issue = (message: string, line?: number) =>
    issues.push({ section: section.id, file: section.file, path: section.key!, ...(line && { line }), message });
  if (doc.errors.length > 0) {
    const error = doc.errors[0];
    issue(`Not valid YAML: ${error.message.split('\n')[0]}`, error.linePos?.[0].line);
    return null;
  }
  if (section.parent !== undefined) {
    if (isSeq(doc.contents)) return { section, text, doc, lines };
    issue('Must be a YAML list, one "- " item per entry');
    return null;
  }
  const keys = isMap(doc.contents) ? doc.contents.items.map((p) => (isScalar(p.key) ? String(p.key.value) : '?')) : [];
  if (keys.length !== 1 || keys[0] !== section.key) {
    issue(`Must hold only the "${section.key}:" key${keys.length > 0 ? `; found ${keys.join(', ')}` : ''}`);
    return null;
  }
  return { section, text, doc, lines };
}

function editableDoc(text: string, file: DraftFileName, issues: ReviewIssue[]): Document | null {
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) {
    issues.push({ section: CONFIG_SECTION, file, path: '', message: `The current ${file} isn't a valid YAML mapping; fix it through the org config import first` });
    return null;
  }
  return doc;
}

/** Sets `path` to `value` only when it differs, so an unchanged value keeps its formatting and comments. */
function setIfChanged(doc: Document, path: string[], value: unknown): boolean {
  const before = doc.getIn(path, true) as Node | undefined;
  const beforeJson = before && typeof before === 'object' && 'toJSON' in before ? before.toJSON() : before;
  const empty = value === undefined || (Array.isArray(value) && value.length === 0);
  if (empty && before === undefined) return false;
  if (JSON.stringify(beforeJson) === JSON.stringify(value)) return false;
  if (value === undefined) doc.deleteIn(path);
  else doc.setIn(path, doc.createNode(value));
  return true;
}

function placeIssue(issue: OrgConfigIssue, taken: Map<string, TakenSection>): ReviewIssue {
  const segments = parsePath(issue.path);
  const id = issue.file === 'evals.yaml' ? null : sectionOf(issue.file, segments);
  const section = id ? taken.get(id) : undefined;
  if (!section) {
    const details = id === null && issue.file === 'org.yaml' && (segments[0] === 'org' || segments[0] === 'auth');
    return { ...issue, section: details ? DETAILS_SECTION : CONFIG_SECTION };
  }
  // The merged file's line means nothing to the admin; the section editor's does.
  const relative = section.section.parent !== undefined ? segments.slice(2) : segments;
  const line = section.doc && section.lines ? lineIn(section.doc, section.lines, relative) : undefined;
  return { file: issue.file, path: issue.path, message: issue.message, section: section.section.id, ...(line && { line }) };
}

/**
 * The current config with the accepted and edited sections in place of its
 * own and the company details set, validated strictly as saving does. Issues
 * are placed on the section (lines relative to its editor text) or the details
 * step that can fix them. `current` null = nothing stored yet: the result is a
 * first version holding the details and the kept sections only.
 */
export function mergeReviewedConfig(
  current: OnboardingFiles | null,
  sections: readonly DraftSection[],
  decisions: Readonly<Record<string, SectionDecision>>,
  details: CompanyDetails,
): MergeResult {
  const issues: ReviewIssue[] = [];
  const known = new Set(sections.map((s) => s.id));
  for (const id of Object.keys(decisions)) {
    if (!known.has(id)) issues.push({ section: id, file: 'org.yaml', path: '', message: 'Not a section of this draft' });
  }
  const taken = new Map<string, TakenSection>();
  for (const section of sections) {
    const decision = decisions[section.id];
    if (!decision) {
      issues.push({ section: section.id, file: section.file, path: section.key ?? '', message: 'Accept, edit or reject this section' });
      continue;
    }
    if (decision.action === 'reject') continue;
    const parsed = parseSectionText(section, decision.action === 'edit' ? decision.text : section.draft, issues);
    if (parsed) taken.set(section.id, parsed);
  }

  const base = current ?? { orgYaml: '', semanticYaml: '', knowledgeMd: '' };
  const orgDoc = editableDoc(base.orgYaml, 'org.yaml', issues);
  const semanticDoc = editableDoc(base.semanticYaml, 'semantic.yaml', issues);
  if (issues.length > 0 || !orgDoc || !semanticDoc) return { ok: false, issues };

  let orgChanged = false;
  let semanticChanged = false;
  let knowledgeMd = base.knowledgeMd;
  for (const { section, doc, text } of taken.values()) {
    if (section.key === null) {
      knowledgeMd = text;
    } else if (section.parent !== undefined) {
      const value = doc!.contents as Node;
      const before = orgDoc.getIn([section.parent, section.key], true) as Node | undefined;
      // Unchanged keeps the current list's comments and formatting.
      if (JSON.stringify(before?.toJSON?.() ?? null) !== JSON.stringify(value.toJSON())) {
        orgDoc.setIn([section.parent, section.key], value);
        orgChanged = true;
      }
    } else if (section.file === 'org.yaml') {
      orgDoc.set(section.key, doc!.get(section.key, true));
      orgChanged = true;
    } else {
      semanticDoc.set(section.key, doc!.get(section.key, true));
      semanticChanged = true;
    }
  }
  const displayName = details.displayName.trim();
  orgChanged = setIfChanged(orgDoc, ['org', 'displayName'], displayName || undefined) || orgChanged;
  orgChanged = setIfChanged(orgDoc, ['org', 'allowedEmailDomains'], details.allowedEmailDomains.map((d) => d.trim()).filter(Boolean)) || orgChanged;
  orgChanged = setIfChanged(orgDoc, ['auth', 'providers'], details.providers) || orgChanged;

  // An untouched file is kept byte for byte rather than reprinted.
  const files = {
    orgYaml: orgChanged ? orgDoc.toString(TO_STRING) : base.orgYaml,
    semanticYaml: semanticChanged ? semanticDoc.toString(TO_STRING) : base.semanticYaml,
    knowledgeMd,
  };
  try {
    const config = parseOrgConfigFiles(files);
    const changed = current === null || files.orgYaml !== base.orgYaml || files.semanticYaml !== base.semanticYaml || files.knowledgeMd !== base.knowledgeMd;
    return { ok: true, files, config, changed };
  } catch (err) {
    if (err instanceof OrgConfigError) return { ok: false, issues: err.issues.map((i) => placeIssue(i, taken)) };
    throw err;
  }
}

