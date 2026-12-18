import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { bySchema, refreshConnectionTables } from '../../refresh-tables';
import { refused, storedConnections } from '../../shared';

// POST: Settings → Databases → a connection's Data tab, "Refresh" (W.10):
// lists the tables the saved connection may answer from and returns them by
// schema for the schema browser (refresh-tables.ts). Admin-only, in the
// admin's own org.

export const maxDuration = 90;

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = admin;
  const { id } = await params;

  const row = await getLatestOrgConfigVersion(orgId);
  const stored = row ? storedConnections(row) : null;
  if (stored?.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored?.connections.find((c) => c.id === id);
  if (!connection) return NextResponse.json({ error: `No connection "${id}"` }, { status: 404 });

  const refreshed = await refreshConnectionTables(admin, connection);
  if (refreshed instanceof NextResponse) return refreshed;
  return NextResponse.json({ at: refreshed.at.toISOString(), tableCount: refreshed.tables.length, schemas: bySchema(refreshed.tables) });
}
