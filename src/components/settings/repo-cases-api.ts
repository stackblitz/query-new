import type { RepoCaseOverrideView, RepoCasesResponse, RepoCaseView } from '@/lib/evals/repo-cases';
import type { OverrideState } from '@/lib/evals/override-state';

// The Evals page's view of /api/admin/evals/repo-cases,
// as JSON carries it: timestamps are ISO strings.

export type RepoCaseOverrideJson = Omit<RepoCaseOverrideView, 'createdAt' | 'updatedAt'> & { createdAt: string; updatedAt: string };

export type RepoCaseJson = Omit<RepoCaseView, 'override'> & { override: RepoCaseOverrideJson | null };

export type RepoCasesJson = Omit<RepoCasesResponse, 'cases' | 'orphaned'> & {
  cases: RepoCaseJson[];
  orphaned: { caseId: string; override: RepoCaseOverrideJson }[];
};

export const REPO_CASES_URL = '/api/admin/evals/repo-cases';

export const overrideUrl = (caseId: string) => `${REPO_CASES_URL}/${encodeURIComponent(caseId)}/override`;

/** A case's override state; 'none' without an override. */
export type RepoCaseState = OverrideState | 'none';

export const caseState = (c: { override: RepoCaseOverrideJson | null }): RepoCaseState => c.override?.state ?? 'none';

export const REPO_STATE_LABEL: Record<RepoCaseState, string> = {
  none: 'No override',
  active: 'Active',
  stale: 'Stale',
  in_repo: 'In repo',
  off: 'Off',
  orphaned: 'Orphaned',
};

/** What each check of a catalog case is, for the list: "2 facts", "tools", … */
export function repoCheckLabels(c: RepoCaseJson): string[] {
  const facts = c.expectedFacts?.length ?? 0;
  const kpis = c.expectKpis?.length ?? 0;
  const t = c.expectTools;
  return [
    facts > 0 && `${facts} ${facts === 1 ? 'fact' : 'facts'}`,
    kpis > 0 && `${kpis} ${kpis === 1 ? 'KPI' : 'KPIs'}`,
    Boolean(t?.mustCall?.length || t?.mustNotCall?.length || t?.before?.length || t?.sqlMustMatch?.length) && 'tools',
    c.expectWidgets !== undefined && 'widgets',
    c.expectWorkflow !== undefined && 'workflow',
    c.referenceSql !== undefined && 'reference SQL',
    c.judgeRubric !== undefined && 'rubric',
  ].filter((label): label is string => Boolean(label));
}
