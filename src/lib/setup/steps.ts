import { STARTER_QUESTION_MAX_CHARS } from '@/lib/org-config/schema';

// The guided setup's steps: one admin-only flow at /get-started that walks
// the decision tree below, each step embedding the settings form that already
// does the work. Pure, so the flow, GET /api/landing's Finish setup list and
// GET /api/admin/setup share one order and one notion of "next".
//
// Nothing is stored about the flow itself: a step is done when what it saves
// is there (src/lib/setup/progress.ts), so a teammate joining a team that is
// already set up skips straight past it, and coming back resumes at the first
// step still open.

export const SETUP_STEP_IDS = ['company', 'llm', 'warehouse', 'schemas', 'dbt', 'business', 'extras', 'first-question'] as const;

export type SetupStepId = (typeof SETUP_STEP_IDS)[number];

export interface SetupStep {
  id: SetupStepId;
  done: boolean;
}

/** Steps worth showing but never holding setup open: nothing to check, so they're visited in order and never resumed at. */
export const OPTIONAL_SETUP_STEPS: ReadonlySet<SetupStepId> = new Set(['extras']);

export const GET_STARTED_PATH = '/get-started';

export function setupStepHref(id: SetupStepId): string {
  return `${GET_STARTED_PATH}?step=${id}`;
}

/** The Finish setup list's line and the flow's nav entry for each step. */
export const SETUP_STEP_LABELS: Record<SetupStepId, string> = {
  company: 'Name your company and choose who can sign in',
  llm: 'Choose the AI provider',
  warehouse: 'Connect your data',
  schemas: 'Pick your reporting schemas',
  dbt: 'Describe your tables',
  business: 'Add a few facts about your business',
  extras: 'Optional extras',
  'first-question': 'Ask your first question',
};

/** The first required step still open: where the flow resumes and the Finish setup list points. Null once all are done. */
export function nextOpenStep(steps: readonly SetupStep[]): SetupStepId | null {
  return steps.find((s) => !s.done && !OPTIONAL_SETUP_STEPS.has(s.id))?.id ?? null;
}

/** After `id` (done or skipped): the next step not done, optional ones included, since moving on visits them. Null at the end. */
export function stepAfter(steps: readonly SetupStep[], id: SetupStepId): SetupStepId | null {
  const index = steps.findIndex((s) => s.id === id);
  return steps.slice(index + 1).find((s) => !s.done)?.id ?? null;
}

/** Where /get-started opens: the step asked for (?step=) when this install has it, else the next open one. */
export function resumeAt(steps: readonly SetupStep[], requested?: string | null): SetupStepId | null {
  const asked = steps.find((s) => s.id === requested);
  return asked ? asked.id : nextOpenStep(steps);
}

// What a step can't do without: the schemas and drafted docs come from the
// connected database, and a question needs both an LLM and data.
const NEEDS: Partial<Record<SetupStepId, SetupStepId[]>> = {
  schemas: ['warehouse'],
  'first-question': ['llm', 'warehouse'],
};

/** The first open step `id` needs done first, or null. */
export function blockedBy(steps: readonly SetupStep[], id: SetupStepId): SetupStepId | null {
  return (NEEDS[id] ?? []).find((need) => steps.some((s) => s.id === need && !s.done)) ?? null;
}

// ---- Step 4: business facts, kept as one section of knowledge.md ----

export const BUSINESS_FACTS_HEADING = '## Business facts';

export interface BusinessFacts {
  /** What the company does, in a sentence or two. */
  description: string;
  /** The month the fiscal year starts, e.g. "January". */
  fiscalYearStart: string;
  /** An IANA time zone, e.g. "America/New_York". */
  timezone: string;
  /** The 3–5 metrics people ask about most. */
  metrics: string[];
}

const LINES: Record<keyof BusinessFacts, string> = {
  description: 'What we do',
  fiscalYearStart: 'Fiscal year starts in',
  timezone: 'Time zone',
  metrics: 'Metrics people ask about most',
};

/** The facts as knowledge.md's "Business facts" section, which every chat and dashboard prompt carries. */
export function businessFactsMarkdown(facts: BusinessFacts): string {
  const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
  const metrics = facts.metrics.map(oneLine).filter(Boolean);
  return [
    BUSINESS_FACTS_HEADING,
    '',
    `- ${LINES.description}: ${oneLine(facts.description)}`,
    `- ${LINES.fiscalYearStart}: ${oneLine(facts.fiscalYearStart)}. Fiscal quarters and years count from it.`,
    `- ${LINES.timezone}: ${oneLine(facts.timezone)}. "Today", days and months are in this time zone.`,
    ...(metrics.length > 0 ? [`- ${LINES.metrics}: ${metrics.join('; ')}`] : []),
  ].join('\n');
}

// The section: its heading up to the next heading of the same or a higher level, or the end.
const SECTION = /^## Business facts[ \t]*\n[\s\S]*?(?=^#{1,2} |(?![\s\S]))/m;

export function hasBusinessFacts(knowledge: string | undefined): boolean {
  return SECTION.test(knowledge ?? '');
}

/** `knowledge` with its Business facts section replaced by `section`, or `section` appended; the rest kept as written. */
export function withBusinessFacts(knowledge: string, section: string): string {
  // A replacer: a replacement string would expand $' $` $& $$ in the user's text.
  if (SECTION.test(knowledge)) return `${knowledge.replace(SECTION, () => `${section}\n\n`).trimEnd()}\n`;
  const before = knowledge.trimEnd();
  return `${before ? `${before}\n\n` : ''}${section}\n`;
}

/** The facts a saved section holds, to edit them again; blanks for what it lacks. */
export function parseBusinessFacts(knowledge: string | undefined): BusinessFacts {
  const section = (knowledge ?? '').match(SECTION)?.[0] ?? '';
  const line = (label: string) => section.match(new RegExp(`^- ${label}: (.*)$`, 'm'))?.[1]?.trim() ?? '';
  return {
    description: line(LINES.description),
    fiscalYearStart: line(LINES.fiscalYearStart).replace(/\. Fiscal quarters.*$/, ''),
    timezone: line(LINES.timezone).replace(/\. "Today".*$/, ''),
    metrics: line(LINES.metrics).split(';').map((m) => m.trim()).filter(Boolean),
  };
}

// ---- Step 6: three questions from the schemas picked in step 2 ----

// dbt and warehouse naming: what the table holds is the rest of the name.
const TABLE_PREFIX = /^(fct|fact|dim|mart|rpt|agg|obt|vw|v)_/i;
const FACT_TABLE = /^(fct|fact)_/i;

// A name goes into a question every member is offered, and one click sends to the model: only plain
// identifiers do. Anyone who can create a table can name it anything, quoted.
const PLAIN_NAME = /^[A-Za-z0-9_$]+$/;

const subject = (table: string) => table.replace(TABLE_PREFIX, '').replace(/_+/g, ' ').trim().toLowerCase();

/**
 * Three first questions from the picked schemas' tables: fact tables first,
 * since they hold what people count over time; then any table; then the
 * schemas themselves when they list no tables. Each fits org.starterQuestions.
 */
export function starterQuestionsFrom(schemas: readonly { name: string; tables: readonly string[] }[]): string[] {
  const named = schemas.filter((s) => PLAIN_NAME.test(s.name));
  const tables = named.flatMap((s) => s.tables.filter((table) => PLAIN_NAME.test(table)).map((table) => ({ schema: s.name, table })));
  const ordered = [...tables.filter((t) => FACT_TABLE.test(t.table)), ...tables.filter((t) => !FACT_TABLE.test(t.table))];
  const seen = new Set<string>();
  const distinct = ordered.filter((t) => {
    const key = subject(t.table);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const [a, b, c] = distinct;
  const questions = [
    a && `How have ${subject(a.table)} trended month by month over the last year?`,
    b && `What stands out in ${subject(b.table)} over the last 30 days?`,
    c && `What does ${c.schema}.${c.table} hold, and what can I ask about it?`,
    ...named.map((s) => `What tables are in ${s.name}, and what can I ask about them?`),
    'What data can you answer from, and what should I ask first?',
  ].filter((q): q is string => Boolean(q) && q!.length <= STARTER_QUESTION_MAX_CHARS);
  return [...new Set(questions)].slice(0, 3);
}
