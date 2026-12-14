import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { EVALS_MAX_CASES_PER_RUN, parseEvalsYaml } from '@/lib/evals/case-schema';
import { resolveJudgeModel } from '@/lib/evals/runner';
import type { EvalCaseSummary } from '@/lib/evals/run-types';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';

// Settings → Admin → Evals: the cases of the org's latest
// evals.yaml, as the page lists them to pick from: what each asks and which
// kinds of check it has, never what it expects. Admin-only.

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const latest = await getLatestOrgConfigVersion(admin.orgId);
  const parsed = parseEvalsYaml(latest?.evalsYaml ?? '');
  if (!parsed.ok) {
    return NextResponse.json({ version: latest?.version ?? null, cases: [], maxCasesPerRun: EVALS_MAX_CASES_PER_RUN, issues: parsed.issues });
  }
  const { cases, settings } = parsed.value;
  const tools = (c: (typeof cases)[number]) => Boolean(c.expect?.tools?.mustCall?.length || c.expect?.tools?.mustNotCall?.length || c.expect?.tools?.sqlMustMatch?.length);
  return NextResponse.json({
    version: latest?.version ?? null,
    cases: cases.map(
      (c): EvalCaseSummary => ({
        id: c.id,
        question: c.question,
        checks: { facts: c.expect?.facts?.length ?? 0, kpis: c.expect?.kpis?.length ?? 0, tools: tools(c), rubric: c.rubric !== undefined },
      }),
    ),
    // The runner's cap: settings.maxCasesPerRun may only lower it.
    maxCasesPerRun: Math.min(settings?.maxCasesPerRun ?? EVALS_MAX_CASES_PER_RUN, EVALS_MAX_CASES_PER_RUN),
    // What a run started now would judge with; null: rubrics go ungraded.
    judgeModel: cases.length > 0 ? await resolveJudgeModel(admin.orgId, settings) : null,
  });
}
