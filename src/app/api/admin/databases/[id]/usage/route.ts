import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { connectionUsageSince } from '@/lib/warehouse/connection-usage';
import { refused, storedConnections } from '../../shared';

// GET: a connection's Usage tab (W.10, W.12 usage): its queries,
// failed queries and query time over the last 7 and 30 days, from query
// history and the purged daily totals (connectionUsageSince), with their bytes
// where the engine reports them (this tab doesn't show them yet).
// Per-connection caps don't exist yet (W.12). Admin-only, in the admin's own org.

const DAY_MS = 24 * 60 * 60 * 1000;

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = admin;
  const { id } = await params;

  const row = await getLatestOrgConfigVersion(orgId);
  const stored = row ? storedConnections(row) : null;
  if (stored?.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  if (!stored?.connections.some((c) => c.id === id)) return NextResponse.json({ error: `No connection "${id}"` }, { status: 404 });

  const now = Date.now();
  const [week, month] = await Promise.all([connectionUsageSince(orgId, new Date(now - 7 * DAY_MS)), connectionUsageSince(orgId, new Date(now - 30 * DAY_MS))]);
  const none = { queries: 0, failed: 0, durationMs: 0 };
  return NextResponse.json({ last7d: week.get(id) ?? none, last30d: month.get(id) ?? none });
}
