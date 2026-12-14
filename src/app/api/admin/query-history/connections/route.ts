import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { CONNECTION_ID_PATTERN } from '@/lib/org-config/connections-schema';
import { listPortableConnections } from '@/lib/warehouse/connections';
import { listQueryLogConnectionIds } from '@/lib/warehouse/query-log';
import { CONNECTION_SPECS } from '@/lib/warehouse/settings';

export type QueryHistoryConnectionStatus = 'enabled' | 'disabled' | 'removed';

export interface QueryHistoryConnection {
  id: string;
  /** The configured label; the id for a removed connection, whose label is gone. */
  label: string;
  /** The engine's display name; none for a removed connection. */
  engine?: string;
  /** The engine's type, e.g. `snowflake`; none for a removed connection. */
  type?: string;
  status: QueryHistoryConnectionStatus;
}

/**
 * GET /api/admin/query-history/connections — the options of query history's
 * connection filter: every connection the admin's org has, enabled
 * or disabled, in config order, then the ids its history still names that the
 * config no longer has (removed), sorted. Admin-only, as the history: a
 * removed id is only known from it. Ids the filter would refuse are left out.
 */
export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const read = await Promise.all([listPortableConnections(admin.orgId), listQueryLogConnectionIds(admin.orgId)]).catch((error) => {
    console.warn('[query-history] connections unreadable:', error instanceof Error ? error.message : error);
    return null;
  });
  if (!read) {
    return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
  }
  const [configured, logged] = read;
  const known = new Set(configured.map((c) => c.id));
  const connections: QueryHistoryConnection[] = [
    ...configured.map((c) => ({
      id: c.id,
      label: c.label,
      engine: CONNECTION_SPECS[c.type]?.label ?? c.type,
      type: c.type,
      status: c.enabled ? ('enabled' as const) : ('disabled' as const),
    })),
    ...logged.filter((id) => !known.has(id) && CONNECTION_ID_PATTERN.test(id)).map((id) => ({ id, label: id, status: 'removed' as const })),
  ];
  return NextResponse.json({ connections });
}
