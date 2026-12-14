import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, sql as rawSql } from 'drizzle-orm';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { queryLogUser } from '@/lib/warehouse/query-log';
import { db } from '@/lib/db';
import { artifacts } from '@/lib/db/schema';
import { getSessionAccess } from '@/lib/sessions/access';
import { canEditRole } from '@/lib/access/org-edit';
import { resolveWarehouse, type ChosenConnection } from '@/lib/warehouse/adapters/snowflake/resolve';
import { isSnowflakeInputError, pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { queryErrorCode } from '@/lib/warehouse/query-errors';
import { executeQuerySnowflake, QUERY_DEFAULT_LIMIT } from '@/lib/agent/tools/snowflake';
import { ArtifactResultError, isSqlArtifactType, withQueryRows } from '@/lib/artifacts/sql';
import { startQueryDeadline } from '@/lib/warehouse/deadlines';
import { connectOtherEngine, savedSqlDialect, type OtherEngineClient } from '@/lib/warehouse/saved-sql';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { checkReadOnlySql } from '@/lib/warehouse/read-only';
import { queryFailure } from '@/lib/warehouse/query-failure';
import { mapArtifact } from '@/lib/artifacts/map';
import type { ChartConfig, TableData } from '@/types';

export const maxDuration = 120;

// Far above any hand-edited query; keeps a pasted dump out of the warehouse.
const MAX_SQL_LENGTH = 100_000;

/**
 * POST /api/sessions/[id]/artifacts/[artifactId]/query — run edited SQL for a
 * chart or table artifact and save it with the fresh rows.
 *
 * Takes `{ sql }`. Editing needs edit rights on the session, like sending a
 * message; viewers only see the SQL. The SQL takes the agent's query path:
 * the read-only check in the connection's dialect (before any warehouse session opens), the auto-LIMIT at
 * the artifact's row cap, and the artifact's connection as the run-as policy
 * picks it for the session's owner; a connection of another engine than
 * Snowflake through its adapter, as run_sql. Nothing is saved when the query fails or its result lacks
 * a column the chart plots. The query is cancelled on the warehouse at its
 * deadline (startQueryDeadline, the login included) or when the request is dropped. A failure answers
 * as a download's does (queryFailure): the warehouse's text only for an error
 * the SQL caused.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; artifactId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const orgId = await resolveOrgId(user);

  const { id, artifactId } = await params;
  const access = await getSessionAccess(id, user.id, orgId);
  if (!access?.canView) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  if (!canEditRole(access.role)) {
    return NextResponse.json(
      { error: 'You need edit access to this conversation to run its SQL.' },
      { status: 403 },
    );
  }

  const body = (await request.json().catch(() => null)) as { sql?: unknown } | null;
  const sql = typeof body?.sql === 'string' ? body.sql.trim() : '';
  if (!sql) {
    return NextResponse.json({ error: 'Expected { sql }' }, { status: 400 });
  }
  if (sql.length > MAX_SQL_LENGTH) {
    return NextResponse.json({ error: 'The query is too long' }, { status: 400 });
  }

  const [artifact] = await db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.sessionId, id)));
  if (!artifact) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  if (!isSqlArtifactType(artifact.type) || artifact.query === null) {
    return NextResponse.json({ error: 'This artifact has no SQL to edit' }, { status: 400 });
  }

  // By the rules of the engine it runs on, read from the config: Snowflake's would refuse valid Postgres (`payload->>'id'`).
  // That engine's own guard runs again on the query, so a default that moves before it runs is still checked.
  if (!checkReadOnlySql(sql, DIALECTS[await savedSqlDialect(orgId, artifact.connectionId)]).ok) {
    return NextResponse.json({ error: 'Only a single read-only SELECT statement can run' }, { status: 400 });
  }

  // On the connection the artifact's SQL ran on (W.8); none recorded: the org's default.
  const warehouseCtx = { purpose: 'artifact-query', orgId, requesterId: user.id, ownerId: access.ownerId } as const;
  let { connectionId } = artifact;
  // Started before the connect, so a slow login counts against it.
  const deadline = startQueryDeadline('artifact-query', request.signal);
  let chosen: ChosenConnection = {};
  let warehouse = await resolveWarehouse(warehouseCtx, connectionId || undefined, chosen, { deadline: deadline.left() });
  if (!connectionId) {
    // A save that moved the default after the read above pinned this artifact to the outgoing one in the
    // same transaction (pinUnsetSavedSql), so the default just resolved may be the new one: read it again.
    const [now] = await db
      .select({ connectionId: artifacts.connectionId })
      .from(artifacts)
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.sessionId, id)));
    if (now?.connectionId) {
      connectionId = now.connectionId;
      chosen = {};
      warehouse = await resolveWarehouse(warehouseCtx, connectionId, chosen, { deadline: deadline.left() });
    }
  }
  const snowflakeConn = pooledSnowflakeClient(warehouse);
  let other: OtherEngineClient | null = null;
  if (!snowflakeConn && chosen.type && chosen.type !== 'snowflake' && chosen.id) {
    try {
      other = await connectOtherEngine(orgId, chosen.id);
    } catch (error) {
      console.error(`[artifacts/query] Could not connect to "${chosen.id}": ${queryErrorCode(error)}`);
    }
  }
  const conn = snowflakeConn ?? other?.client;
  if (!conn) {
    const failed = connectionId || (chosen.type !== 'snowflake' ? chosen.id : undefined);
    // No type: no default was picked, or it was refused (as before the one-time pin), so it may not be Snowflake.
    const error = failed
      ? `The connection "${failed}" this artifact's SQL runs on is not available`
      : chosen.type ? 'Snowflake is not configured' : "The org's default connection this artifact's SQL runs on is not available";
    return NextResponse.json({ error }, { status: 503 });
  }

  // Queries run as the service user, so the warehouse can't say who ran this;
  // the log line does. A digest, not the SQL, and the error code, not the
  // message: both can carry the SQL's literals, which can be customer data.
  const who = `user ${user.id}, session ${id}, artifact ${artifactId}, sql ${createHash('sha256').update(sql).digest('hex').slice(0, 12)}`;
  const queryParams = { limit: artifact.queryParams?.limit ?? QUERY_DEFAULT_LIMIT };
  let result: Awaited<ReturnType<typeof executeQuerySnowflake>>['raw'];
  try {
    result = (
      await executeQuerySnowflake(
        conn,
        { sql, limit: queryParams.limit },
        { orgId, ...queryLogUser(user), purpose: 'artifact-query', sessionId: id, connectionId: chosen.id ?? null },
        deadline.left(),
      )
    ).raw;
  } catch (err) {
    console.error(`[artifacts/query] Query failed (${who}): ${queryErrorCode(err)}`);
    const { status, error } = queryFailure(err, { isInputError: other ? other.isInputError : isSnowflakeInputError });
    return NextResponse.json({ error }, { status });
  } finally {
    await other?.client.close().catch(() => {});
  }
  console.info(`[artifacts/query] Ran (${who}): ${result.row_count} rows`);

  let data: ChartConfig | TableData;
  try {
    data = withQueryRows(artifact.type, artifact.data as ChartConfig | TableData, result);
  } catch (err) {
    if (err instanceof ArtifactResultError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }

  const [updated] = await db
    .update(artifacts)
    .set({
      data,
      query: sql,
      queryParams,
      // None recorded: record the default it ran on, so a later default change can't move
      // SQL the user just checked. coalesce: a connection recorded meanwhile wins.
      ...(!connectionId && chosen.id && { connectionId: rawSql`coalesce(${artifacts.connectionId}, ${chosen.id})` }),
    })
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.sessionId, id)))
    .returning();
  // Deleted (with its session) while the query ran.
  if (!updated) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  return NextResponse.json({
    artifact: mapArtifact(updated),
    row_count: result.row_count,
    ...(result.truncated && { truncated: true }),
  });
}
