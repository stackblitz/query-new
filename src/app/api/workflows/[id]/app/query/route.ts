import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { queryLogUser } from '@/lib/warehouse/query-log';
import { queryErrorCode } from '@/lib/warehouse/query-errors';
import { db } from '@/lib/db';
import { workflows } from '@/lib/db/schema';
import { getWorkflowRole, runBoundAppQuery } from '@/lib/agent/tools/workflow-app';
import { resolveConnectionId, resolveWarehouse, WarehouseConnectionError, type ChosenConnection } from '@/lib/warehouse/adapters/snowflake/resolve';
import { isSnowflakeInputError, pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { APP_QUERY_ROW_LIMIT, bindAppQuery } from '@/lib/workflow-app/queries';
import type { AppQueries } from '@/lib/workflow-app/types';
import { startQueryDeadline } from '@/lib/warehouse/deadlines';
import { connectOtherEngine, savedSqlDialect, type OtherEngineClient } from '@/lib/warehouse/saved-sql';
import { connectionDialect } from '@/lib/warehouse/dialect-hints';
import type { QueryParams, SqlDialect } from '@/lib/warehouse/types';
import { queryFailure } from '@/lib/warehouse/query-failure';

export const maxDuration = 120;

/**
 * Runs one of a workflow app's saved queries. This is the only data path from
 * the sandboxed app to the warehouse: the host page relays `useQuery(name,
 * params)` here, and only SQL the builder saved (and test-ran) can execute —
 * the app can pick a query and its declared params, nothing more. It runs on
 * the connection the query was saved with (W.8), which must still be an
 * enabled connection of the workflow's org; none saved: the org's default.
 * A connection of another engine than Snowflake runs it through its adapter,
 * bound in its dialect, as run_sql.
 * The query is cancelled on the warehouse at its deadline (startQueryDeadline, the login included) or
 * when the request is dropped. A failure answers as a download's does
 * (queryFailure), except that the SQL's own error reaches only the app's
 * editors: viewers aren't meant to see its SQL, which that error can quote.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  const { id } = await params;

  const role = await getWorkflowRole(id, user.id, orgId);
  if (!role) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const body = (await request.json().catch(() => null)) as { name?: unknown; params?: unknown } | null;
  if (!body || typeof body.name !== 'string') {
    return NextResponse.json({ error: 'Expected { name, params }' }, { status: 400 });
  }
  const queryParams = body.params && typeof body.params === 'object' && !Array.isArray(body.params)
    ? (body.params as Record<string, unknown>)
    : {};

  const [row] = await db.select({ appQueries: workflows.appQueries, userId: workflows.userId }).from(workflows).where(and(eq(workflows.id, id), eq(workflows.orgId, orgId)));
  const appQueries = (row?.appQueries ?? {}) as AppQueries;
  // Own keys only: names like "constructor" would otherwise resolve to
  // Object.prototype members and reach bindAppQuery as a bogus query.
  const query = Object.hasOwn(appQueries, body.name) ? appQueries[body.name] : undefined;
  if (!query) {
    return NextResponse.json({ error: `No saved query named "${body.name}"` }, { status: 404 });
  }

  // Bind and run the read-only guard before opening a warehouse session, so
  // rejected SQL or params never reach the warehouse: in the dialect of the
  // connection it runs on, read from the config, as Snowflake's
  // would refuse valid Postgres. Bound again below for the engine it resolves to.
  const preDialect = await savedSqlDialect(orgId, query.connectionId);
  const bind = (dialect: SqlDialect): { sql: string; binds: QueryParams } | NextResponse => {
    // Throws when an array param's values would be named like a declared param (named-placeholder dialects): the params' fault, like the bind errors returned.
    try {
      const result = dialect === 'snowflake' ? bindAppQuery(query, queryParams) : bindAppQuery(query, queryParams, dialect);
      return 'error' in result ? NextResponse.json({ error: result.error }, { status: 400 }) : result;
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : 'The params could not be bound' }, { status: 400 });
    }
  };
  let bound = bind(preDialect);
  if (bound instanceof NextResponse) return bound;

  // The workflow was read in the caller's org, so its connections are orgId's.
  let { connectionId } = query;
  if (connectionId !== undefined) {
    try {
      await resolveConnectionId(orgId, connectionId);
    } catch (error) {
      if (!(error instanceof WarehouseConnectionError)) throw error;
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
  }

  const warehouseCtx = { purpose: 'workflow-app', orgId, requesterId: user.id, ownerId: row!.userId } as const;
  // Started before the connect, so a slow login counts against it.
  const deadline = startQueryDeadline('workflow-app', request.signal);
  let chosen: ChosenConnection = {};
  let warehouse = await resolveWarehouse(warehouseCtx, connectionId, chosen, { deadline: deadline.left() });
  if (connectionId === undefined) {
    // A save that moved the default after the workflow was read pinned this query to the outgoing one in the
    // same transaction (pinUnsetSavedSql), so the default just resolved may be the new one: read it again.
    const [now] = await db.select({ appQueries: workflows.appQueries }).from(workflows).where(and(eq(workflows.id, id), eq(workflows.orgId, orgId)));
    const nowQueries = (now?.appQueries ?? {}) as AppQueries;
    const pinned = Object.hasOwn(nowQueries, body.name) ? nowQueries[body.name]?.connectionId : undefined;
    if (pinned) {
      connectionId = pinned;
      chosen = {};
      warehouse = await resolveWarehouse(warehouseCtx, connectionId, chosen, { deadline: deadline.left() });
    }
  }
  const snowflakeConn = pooledSnowflakeClient(warehouse);
  // The default moved to Snowflake since the config read above: Snowflake's binds and guard.
  if (snowflakeConn && preDialect !== 'snowflake') {
    bound = bind('snowflake');
    if (bound instanceof NextResponse) return bound;
  }
  let other: OtherEngineClient | null = null;
  if (!snowflakeConn && chosen.type && chosen.type !== 'snowflake' && chosen.id) {
    // Bound again in the engine's dialect (MySQL's flavor reads the same placeholders and guard), still before any session opens.
    bound = bind(connectionDialect(chosen.type));
    if (bound instanceof NextResponse) return bound;
    try {
      other = await connectOtherEngine(orgId, chosen.id);
    } catch (error) {
      console.error(`[workflows/app/query] Could not connect to "${chosen.id}": ${queryErrorCode(error)}`);
    }
  }
  const conn = snowflakeConn ?? other;
  if (!conn) {
    const failed = connectionId ?? (chosen.type !== 'snowflake' ? chosen.id : undefined);
    // No type: no default was picked, or it was refused (as before the one-time pin), so it may not be Snowflake.
    const error = failed !== undefined
      ? `The connection "${failed}" this query runs on is not available`
      : chosen.type ? 'Snowflake is not configured' : "The org's default connection this query runs on is not available";
    return NextResponse.json({ error }, { status: 503 });
  }

  try {
    const log = { orgId, ...queryLogUser(user), purpose: 'workflow-app', workflowId: id, connectionId: chosen.id ?? null } as const;
    const result = await runBoundAppQuery(conn, bound, APP_QUERY_ROW_LIMIT, log, deadline.left());
    return NextResponse.json(result);
  } catch (err) {
    // The error code, never the message: it can quote the SQL's literals.
    console.error(`[workflows/app/query] Query failed (user ${user.id}, workflow ${id}, query ${JSON.stringify(body.name)}): ${queryErrorCode(err)}`);
    const { status, error } = queryFailure(err, { isInputError: other ? other.isInputError : isSnowflakeInputError, showInputError: role === 'owner' || role === 'editor' });
    return NextResponse.json({ error }, { status });
  } finally {
    await other?.client.close().catch(() => {});
  }
}
