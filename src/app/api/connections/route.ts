import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { listPortableConnections } from '@/lib/warehouse/connections';
import { connectionDialect } from '@/lib/warehouse/dialect-hints';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { listRunConnections } from '@/lib/warehouse/run-connections';
import { CONNECTION_SPECS } from '@/lib/warehouse/settings';

/**
 * GET /api/connections — the caller's org's enabled connections, for the badge
 * that names the database behind a query (W.11) and the SQL panels
 * that format it in its dialect: id, label, engine, whether it is the
 * default, sql-formatter's name for its dialect, and the admin's description for
 * the composer's Sources picker. No settings, so no host,
 * database or secret reference; any member may read it, as the agent's step
 * labels already name the ids.
 */
export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  // The run list has each dialect as its settings read it (a MySQL connection may be MariaDB); the portable list
  // also has the deployment org's env fallback, which is Snowflake.
  const read = await Promise.all([listPortableConnections(orgId), listRunConnections(orgId)]).catch((error) => {
    console.warn('[connections] connections unreadable:', error instanceof Error ? error.message : error);
    return null;
  });
  if (!read) {
    return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
  }
  const [connections, run] = read;
  const dialects = new Map(run.map((c) => [c.id, c.dialect]));
  return NextResponse.json({
    connections: connections
      .filter((c) => c.enabled)
      .map((c) => ({
        id: c.id,
        label: c.label,
        type: c.type,
        engine: CONNECTION_SPECS[c.type]?.label ?? c.type,
        default: c.default,
        description: c.description,
        // A type this build doesn't know gets none, as it gets no engine name: the panels then format as Snowflake.
        formatter: DIALECTS[dialects.get(c.id) ?? connectionDialect(c.type)]?.formatter,
      })),
  });
}
