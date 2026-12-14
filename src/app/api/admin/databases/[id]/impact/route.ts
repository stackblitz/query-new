import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { db } from '@/lib/db';
import { removeConnectionFromOrgYaml } from '@/lib/org-config/connection-yaml';
import { evalCasesOnConnections, savedSqlCounts } from '@/lib/org-config/saved-sql-connections';
import { listOrgSecretNames } from '@/lib/org-config/secrets';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { edited, refused, secretsSavedFor, storedConnections } from '../../shared';

// GET: what deleting connection `id` touches (W.10 Danger zone, W.8),
// before the admin confirms: the saved SQL that runs on it (chat artifacts,
// dashboard widgets, scheduled queries, workflow apps) and the eval cases whose
// KPIs name it, which the delete's save refuses to orphan, and the
// org secrets saved for it that the delete can take along. Names and counts
// only, never a secret's value. Admin-only, in the admin's own org.

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = admin;
  const { id } = await params;

  const row = await getLatestOrgConfigVersion(orgId);
  const stored = row ? storedConnections(row) : null;
  if (stored?.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored?.connections.find((c) => c.id === id);
  if (!row || !connection) return NextResponse.json({ error: `No connection "${id}"` }, { status: 404 });

  const without = edited(() => removeConnectionFromOrgYaml(row.orgYaml, id));
  if (without instanceof NextResponse) return without;
  const [counts, secretNames] = await Promise.all([savedSqlCounts(db, orgId, [id]), listOrgSecretNames(orgId)]);
  const held = new Set(secretNames.map((s) => s.name));
  return NextResponse.json({
    savedSql: counts.get(id) ?? { artifacts: 0, widgets: 0, scheduledQueries: 0, workflowApps: 0 },
    evalCases: evalCasesOnConnections(row.evalsYaml, [id]).get(id) ?? [],
    secrets: secretsSavedFor(connection, without).filter((name) => held.has(name)),
  });
}
