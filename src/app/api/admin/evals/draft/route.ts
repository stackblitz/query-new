import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/require-admin';
import { loadChatEvalDraft } from '@/lib/evals/chat-draft';
import { getOrgSection } from '@/lib/org-config/current';
import { evalConnectionDialects, OrgConfigError } from '@/lib/org-config/loader';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import type { SqlDialect } from '@/lib/warehouse/types';

// GET /api/admin/evals/draft?messageId=…: an answer in chat as the makings of
// an evals.yaml case: the question that started its run, the chat
// before it, and the figures it shows matched to the run's query results. It
// saves nothing; the dialog appends the case through PUT
// ../../org-config/files/evals.yaml. Admin-only, and only for an answer in a
// session of the admin's org that they may view.

const QuerySchema = z.object({ messageId: z.guid() });

/**
 * The dialect of each connection in the org's stored org.yaml, which the
 * evals.yaml save checks a KPI's referenceSql in: the dialog checks the case
 * the same way before it is saved.
 */
async function connectionDialects(orgId: string): Promise<Record<string, SqlDialect>> {
  try {
    const [connections, warehouse] = await Promise.all([getOrgSection(orgId, 'connections'), getOrgSection(orgId, 'warehouse')]);
    return evalConnectionDialects({ connections, warehouse }, usesDeploymentSettings(orgId));
  } catch (err) {
    // A stored section this build refuses: the save refuses org.yaml whatever the case holds.
    if (err instanceof OrgConfigError) return {};
    throw err;
  }
}

export async function GET(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const query = QuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!query.success) return NextResponse.json({ error: 'messageId must be a message id' }, { status: 400 });

  const result = await loadChatEvalDraft(admin.orgId, admin.profileId, query.data.messageId);
  switch (result.kind) {
    case 'ok':
      return NextResponse.json({ ...result.draft, connectionDialects: await connectionDialects(admin.orgId) });
    case 'not-found':
      return NextResponse.json({ error: 'Answer not found' }, { status: 404 });
    case 'no-run':
      return NextResponse.json({ error: 'This answer has no run to build a case from' }, { status: 404 });
  }
}
