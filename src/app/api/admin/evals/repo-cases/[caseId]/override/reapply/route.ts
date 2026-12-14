import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { reapplyEvalOverride } from '@/lib/evals/override-store';
import { overrideView } from '@/lib/evals/repo-cases';
import { caseIdParam, caseNotFound, repoCatalogOr404 } from '../../../shared';

/**
 * Re-applies a stale override: ties it to the case's current
 * catalog hash, so it applies again as it is. Refused (400) when its patch no
 * longer fits the case, e.g. a field it edits is now written as code. A case
 * gone from the repo is a 404: discard its override instead.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const catalog = repoCatalogOr404(admin.orgId);
  if (catalog instanceof NextResponse) return catalog;
  const caseId = await caseIdParam(params);

  const entry = catalog.cases.find((c) => c.id === caseId);
  if (!entry) return caseNotFound(catalog.pack, caseId);
  const result = await reapplyEvalOverride({ orgId: admin.orgId, pack: catalog.pack, entry, actorId: admin.profileId });
  if (!result.ok) {
    if (result.reason === 'not_found') return NextResponse.json({ error: `No override of ${caseId}` }, { status: 404 });
    if (result.reason === 'conflict') return NextResponse.json({ error: 'The override changed meanwhile; reload.' }, { status: 409 });
    return NextResponse.json({ error: result.error, ...(result.issues && { issues: result.issues }) }, { status: 400 });
  }
  await recordAuditEventBestEffort({
    orgId: admin.orgId,
    actorEmail: admin.email,
    action: 'eval_override.reapply',
    target: caseId,
    metadata: { pack: catalog.pack, fromHash: result.previousHash, toHash: entry.hash },
  });
  return NextResponse.json({ override: overrideView({ ...result.row, updatedByEmail: admin.email }, entry) });
}
