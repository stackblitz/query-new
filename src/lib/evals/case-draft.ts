import { isMap, isSeq, LineCounter, parseDocument, stringify } from 'yaml';
import { RUN_SQL_TOOL } from '../agent/tool-names';
import type { SqlDialect } from '../warehouse/types';
import type { KpiCandidate } from './answer-kpis';
import { DEFAULT_KPI_TOLERANCE, parseEvalsYaml, type EvalHistoryTurn, type EvalsYamlIssue } from './case-schema';

// "Save as eval": an answer in chat as a new evals.yaml case. The
// admin's choices build the case, the case is shown (and editable) as YAML,
// and saving appends it to the file through the Config files save path.

/** What the server found for the answer (GET /api/admin/evals/draft). */
export interface ChatEvalDraft {
  messageId: string;
  /** The user message that started the run, followed by the messages sent into it while it ran (steers). */
  question: string;
  /** How many steers the question ends with. */
  steers: number;
  /** The chat before that message, oldest first; used only when the admin opts in. */
  history: EvalHistoryTurn[];
  kpis: KpiCandidate[];
  /** Whether the run queried the warehouse. */
  sqlRan: boolean;
  /** False when the run's tool results are no longer kept, so no figures could be matched. */
  resultsKept: boolean;
}

export interface KpiChoice {
  include: boolean;
  name: string;
  /** What the KPI is checked against: the value today, or its SQL re-run at grade time. */
  source: 'value' | 'referenceSql';
  tolerance: number;
}

export interface DraftChoices {
  id: string;
  includeHistory: boolean;
  /** By KpiCandidate.key. */
  kpis: Record<string, KpiChoice>;
  mustCallQuery: boolean;
  rubric: string;
}

/**
 * The starting choices: by value, every figure the grader would read back from
 * its own result in a replay: a one-row result (the only kind it reads) that
 * no later one-row result shares the column with.
 */
export function defaultChoices(draft: ChatEvalDraft, existingIds: Iterable<string>): DraftChoices {
  return {
    id: suggestCaseId(draft.question, existingIds),
    includeHistory: false,
    kpis: Object.fromEntries(
      draft.kpis.map((k, i) => [k.key, { include: k.gradedFrom === k.queryIndex && i < 10, name: k.name, source: 'value' as const, tolerance: DEFAULT_KPI_TOLERANCE }]),
    ),
    mustCallQuery: draft.sqlRan,
    rubric: '',
  };
}

const SLUG_MAX = 48;

/** A slug from the question that no case uses yet. */
export function suggestCaseId(question: string, existingIds: Iterable<string>): string {
  const taken = new Set(existingIds);
  const slug = question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // Cut at a word, so a long question doesn't end its id mid-word.
  const atWord = slug.lastIndexOf('-', SLUG_MAX);
  const base = (slug.length <= SLUG_MAX ? slug : atWord > 0 ? slug.slice(0, atWord) : slug.slice(0, SLUG_MAX)) || 'case';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** The case as plain data, keys in the order docs/EVALS_YAML.md writes them. */
export function buildDraftCase(draft: ChatEvalDraft, choices: DraftChoices): Record<string, unknown> {
  const kpis = draft.kpis.flatMap((k) => {
    const c = choices.kpis[k.key];
    if (!c?.include) return [];
    const byRef = c.source === 'referenceSql' && k.referenceSql !== null;
    // The reference SQL re-runs where its query ran, even if the org's default changes.
    const source = byRef ? { referenceSql: k.referenceSql, ...(k.connection !== undefined && { connection: k.connection }) } : { value: k.value };
    return [{ name: c.name, column: k.column, ...source, tolerance: c.tolerance }];
  });
  const expect = {
    ...(kpis.length > 0 && { kpis }),
    ...(choices.mustCallQuery && { tools: { mustCall: [RUN_SQL_TOOL] } }),
  };
  const rubric = choices.rubric.trim();
  return {
    id: choices.id,
    question: draft.question,
    ...(choices.includeHistory && draft.history.length > 0 && { history: draft.history }),
    ...(Object.keys(expect).length > 0 && { expect }),
    ...(rubric && { rubric }),
  };
}

export function caseToYaml(value: Record<string, unknown>): string {
  // lineWidth 0: never fold a long question or SQL line, so the text reads as written.
  return stringify(value, { lineWidth: 0 });
}

export type AppendResult = { ok: true; text: string; index: number } | { ok: false; message: string };

function indentBlock(text: string, first: string, rest: string): string {
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((line, i) => (i === 0 ? first + line : line === '' ? line : rest + line))
    .join('\n');
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * `evals.yaml` with the case in `caseText` (one YAML mapping) added as the
 * last of its cases. The file's text is kept as written, comments included:
 * the case is inserted after the last case's text. Where that can't be done
 * (a flow-style `cases: [...]`, an empty `cases:`) the file is re-rendered
 * from its parse, which keeps comments but may restyle it; the review diff
 * shows either way.
 */
export function appendCaseToEvalsYaml(current: string, caseText: string): AppendResult {
  const caseDoc = parseDocument(caseText);
  if (caseDoc.errors.length > 0) {
    const err = caseDoc.errors[0];
    return { ok: false, message: `Case YAML, line ${err.linePos?.[0].line ?? 1}: ${err.message.split('\n')[0].replace(/ at line \d+, column \d+:?$/, '')}` };
  }
  let caseValue: unknown;
  try {
    caseValue = caseDoc.toJS();
  } catch (err) {
    // Unresolved aliases and the alias-count guard throw here instead of landing in doc.errors.
    return { ok: false, message: `Case YAML: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}` };
  }
  if (!caseValue || typeof caseValue !== 'object' || Array.isArray(caseValue)) {
    return { ok: false, message: 'The case must be one YAML mapping (id, question, expect, …), not a list item or a plain value' };
  }

  const lines = new LineCounter();
  const doc = parseDocument(current, { lineCounter: lines });
  if (doc.errors.length > 0) return { ok: false, message: 'evals.yaml has YAML errors: fix them in Settings → Config files first' };
  if (doc.contents !== null && !isMap(doc.contents)) return { ok: false, message: 'evals.yaml must be a mapping at the top level: fix it in Settings → Config files first' };
  const before = (doc.toJS() ?? {}) as { cases?: unknown };
  const priorCases = Array.isArray(before.cases) ? before.cases : [];
  if (before.cases != null && !Array.isArray(before.cases)) return { ok: false, message: 'evals.yaml has a cases key that is not a list: fix it in Settings → Config files first' };

  const rendered = caseToYaml(caseValue as Record<string, unknown>);
  const candidates: string[] = [];
  const cases = doc.get('cases', true);
  if (isSeq(cases) && !cases.flow && cases.items.length > 0 && cases.range) {
    // After the last case, before any trailing comments.
    const at = cases.range[1];
    const indent = ' '.repeat(Math.max(0, lines.linePos(cases.range[0]).col - 1));
    const lead = current.slice(0, at).endsWith('\n') ? '' : '\n';
    candidates.push(`${current.slice(0, at)}${lead}${indentBlock(rendered, `${indent}- `, `${indent}  `)}\n${current.slice(at)}`);
  } else if (cases === undefined) {
    const lead = current === '' || current.endsWith('\n') ? '' : '\n';
    candidates.push(`${current}${lead}cases:\n${indentBlock(rendered, '  - ', '    ')}\n`);
  }
  // Fallback: re-render the parsed file with the case added.
  // A non-empty list keeps its style; an empty one (`cases: []`) becomes a block list.
  if (isSeq(cases) && cases.items.length > 0) cases.items.push(doc.createNode(caseValue));
  else doc.set('cases', doc.createNode([caseValue]));
  candidates.push(doc.toString({ lineWidth: 0 }));

  // Each way is checked: the file must read back as its old cases plus this one.
  for (const text of candidates) {
    const after = parseDocument(text);
    if (after.errors.length > 0) continue;
    const value = (after.toJS() ?? {}) as Record<string, unknown>;
    const { cases: afterCases, ...rest } = value;
    const { cases: _beforeCases, ...restBefore } = before as Record<string, unknown>;
    if (
      Array.isArray(afterCases) &&
      afterCases.length === priorCases.length + 1 &&
      sameJson(afterCases.slice(0, -1), priorCases) &&
      sameJson(afterCases.at(-1), caseValue) &&
      sameJson(rest, restBefore)
    ) {
      return { ok: true, text, index: priorCases.length };
    }
  }
  return { ok: false, message: 'Could not add the case to evals.yaml: edit the file in Settings → Config files' };
}

export interface NewCaseCheck {
  /** evals.yaml with the case appended; null when it couldn't be added. */
  text: string | null;
  /** Problems to fix before saving; paths inside the new case are relative to it. */
  issues: { where: string; message: string }[];
}

/**
 * The live check of the dialog: the case appended to the current file, validated as saving will.
 * `connectionDialects`: the dialect of each org connection, by id (evalConnectionDialects), so a
 * KPI's referenceSql is checked in its connection's dialect as the save checks it;
 * without it, in some dialect, which passes SQL the save then refuses.
 */
export function checkNewCase(current: string, caseText: string, maxChars: number, connectionDialects?: Readonly<Record<string, SqlDialect>>): NewCaseCheck {
  const appended = appendCaseToEvalsYaml(current, caseText);
  if (!appended.ok) return { text: null, issues: [{ where: '', message: appended.message }] };
  const issues: NewCaseCheck['issues'] = [];
  if (appended.text.length > maxChars) {
    issues.push({ where: '', message: `evals.yaml would be ${appended.text.length.toLocaleString('en-US')} characters; the limit is ${maxChars.toLocaleString('en-US')}` });
  }
  const dialectOf = connectionDialects && ((id: string) => (Object.hasOwn(connectionDialects, id) ? connectionDialects[id] : undefined));
  const parsed = parseEvalsYaml(appended.text, { dialectOf });
  if (!parsed.ok) issues.push(...parsed.issues.map((issue) => locate(issue, appended.index)));
  return { text: appended.text, issues };
}

function locate(issue: EvalsYamlIssue, index: number): { where: string; message: string } {
  const own = `cases[${index}]`;
  if (issue.path === own) return { where: 'this case', message: issue.message };
  if (issue.path.startsWith(`${own}.`)) return { where: issue.path.slice(own.length + 1), message: issue.message };
  // Not the new case: the stored file itself (or, for the size cap, the whole list).
  return { where: `evals.yaml${issue.line ? `:${issue.line}` : ''}${issue.path ? ` ${issue.path}` : ''}`, message: issue.message };
}

/** Case ids in the stored file, for a suggestion that doesn't collide; none when it doesn't parse. */
export function existingCaseIds(current: string): string[] {
  try {
    const value = parseDocument(current).toJS() as { cases?: unknown } | null;
    return Array.isArray(value?.cases) ? value.cases.flatMap((c) => (c && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string' ? [(c as { id: string }).id] : [])) : [];
  } catch {
    return [];
  }
}
