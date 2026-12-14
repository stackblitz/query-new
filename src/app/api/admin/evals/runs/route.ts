import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/require-admin';
import { startEvalRun } from '@/lib/evals/runner';
import { listEvalRuns } from '@/lib/evals/run-store';
import { EVALS_MAX_CASES } from '@/lib/evals/case-schema';
import { parseListParams } from '@/lib/keyset';

// Settings → Admin → Evals: run the cases of the org's evals.yaml,
// and list its eval runs. Admin-only, checked on the real session email.

const BodySchema = z.strictObject({
  /** The cases to run, by id; omitted, every case (up to the per-run cap). */
  caseIds: z.array(z.string().trim().min(1).max(64)).min(1).max(EVALS_MAX_CASES).optional(),
});

/** Starts an eval run; 202 with the run, which goes on in the background. */
export async function POST(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  let raw: unknown = {};
  const text = await request.text();
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
    }
  }
  const body = BodySchema.safeParse(raw);
  if (!body.success) {
    return NextResponse.json(
      { error: 'Invalid request body', issues: body.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      { status: 400 },
    );
  }

  const started = await startEvalRun({ orgId: admin.orgId, startedBy: admin.profileId, caseIds: body.data.caseIds });
  if (!started.ok) {
    return NextResponse.json({ error: started.error, ...(started.issues && { issues: started.issues }) }, { status: started.status });
  }
  const { run } = started;
  await recordAuditEventBestEffort({
    orgId: admin.orgId,
    actorEmail: admin.email,
    action: 'eval_run.start',
    target: run.id,
    metadata: { configVersion: run.configVersion, caseCount: run.caseCount, judgeModel: run.judgeModel, ...(started.cappedFrom !== undefined && { cappedFrom: started.cappedFrom }) },
  });
  return NextResponse.json({ run, ...(started.cappedFrom !== undefined && { cappedFrom: started.cappedFrom }) }, { status: 202 });
}

/** The org's eval runs, newest first. Query: limit, cursor (the previous page's nextCursor). */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const page = parseListParams(request.nextUrl.searchParams);
  if ('error' in page) return NextResponse.json({ error: page.error }, { status: 400 });
  return NextResponse.json(await listEvalRuns(admin.orgId, page));
}
