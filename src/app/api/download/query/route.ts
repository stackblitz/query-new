import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { queryLogUser } from '@/lib/warehouse/query-log';
import { canDownloadQueries, getSessionAccess } from '@/lib/sessions/access';
import { resolveConnectionId, resolveWarehouse, WarehouseConnectionError, type ChosenConnection, type WarehouseRunAs } from '@/lib/warehouse/adapters/snowflake/resolve';
import { isSnowflakeInputError, pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { queryErrorCode } from '@/lib/warehouse/query-errors';
import { csvStream, DOWNLOAD_ROW_LIMIT } from '@/lib/download/csv';
import { startQueryDeadline } from '@/lib/warehouse/deadlines';
import { LARGE_RESULT_MAX_BYTES } from '@/lib/warehouse/result-size';
import { queryFailure } from '@/lib/warehouse/query-failure';
import { connectOtherEngine, runOnOtherEngine, type OtherEngineClient } from '@/lib/warehouse/saved-sql';
import { legacyUnsetSqlTargetNow } from '@/lib/org-config/store';
import { listPortableConnections } from '@/lib/warehouse/connections';
import type { QueryResult } from '@/lib/warehouse/types';

export const maxDuration = 120;

// Far above any hand-written query; keeps a pasted dump out of the warehouse.
const MAX_SQL_LENGTH = 100_000;

// Viewers and public visitors may run their own SQL here only because every
// query runs as the service user. A per-user runAs would run it as
// the session owner: this stops compiling until the route gates on edit rights.
const _serviceRunAsOnly: WarehouseRunAs extends 'service' ? true : never = true;

/**
 * GET /api/download/query?sessionId= — the connections the session's SQL editor
 * offers: the org's enabled ones, the default first, any of which a
 * POST's `connectionId` takes. For whoever may download on the session, as POST.
 */
export async function GET(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const sessionId = request.nextUrl.searchParams.get('sessionId');
  if (!sessionId) {
    return NextResponse.json({ error: 'Missing sessionId' }, { status: 400 });
  }
  const access = await getSessionAccess(sessionId, user.id, orgId);
  if (!access) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }
  if (!canDownloadQueries(access)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const connections = await listPortableConnections(orgId).catch((error) => {
    console.warn('[download/query] connections unreadable:', error instanceof Error ? error.message : error);
    return null;
  });
  if (!connections) {
    return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
  }
  return NextResponse.json({
    connections: connections
      .filter((c) => c.enabled)
      .sort((a, b) => Number(!!b.default) - Number(!!a.default))
      .map((c) => ({ id: c.id, label: c.label, type: c.type, default: !!c.default })),
  });
}

/**
 * POST /api/download/query — run read-only SQL and download the result as CSV.
 *
 * Takes `{ sql, sessionId, connectionId?, useDefault? }`: the Download CSV
 * button of a chat answer and the session's SQL editor. `connectionId` (the
 * answer's or its statement's, #657, or the one picked in the
 * editor) must be an enabled connection of the caller's org.
 * `useDefault` (the editor with no answer to follow, or an answer whose SQL ran
 * on several connections) runs it on the org's default. With neither
 * it is a chat answer from before answers recorded their connection, so it runs where the one-time pin sends such saved SQL:
 * on the default while that is Snowflake, else on the Snowflake default it last
 * ran on, or it is refused with a 400 when that is gone or another engine now.
 * A connection of another engine than Snowflake runs it through its adapter, as
 * run_sql; Snowflake runs it on SnowflakeClient.runQuery, as
 * run_sql does. Anyone with a role on the session, or any user of a
 * public one, may download. The adapter's runQuery refuses SQL that is not one
 * read-only statement and fetches at most DOWNLOAD_ROW_LIMIT + 1 rows however
 * large the SQL's own LIMIT; the extra row only tells a cut result
 * (`X-Truncated: true`) from a complete one. It reads at most
 * LARGE_RESULT_MAX_BYTES of them, and fails past that (ResultTooLargeError).
 * A failure is answered by queryFailure: one caused by the
 * SQL (refused, doesn't compile, bad data, too large) is a 400 with the warehouse's message,
 * without the accounts, hosts and paths it names; one refused by the org's
 * warehouse limits a 429 with the limit's; one past its deadline (startQueryDeadline, the login included)
 * a 504, cancelled on the warehouse as it is when the request is dropped; a
 * warehouse or network failure is a 502 with a generic one.
 */
export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const body = (await request.json().catch(() => null)) as { sql?: unknown; sessionId?: unknown; connectionId?: unknown; useDefault?: unknown } | null;
  const sql = typeof body?.sql === 'string' ? body.sql.trim() : '';
  const sessionId = body?.sessionId;
  const posted = body?.connectionId;
  const useDefault = body?.useDefault;

  if (!sql) {
    return NextResponse.json({ error: 'Missing sql' }, { status: 400 });
  }
  if (sql.length > MAX_SQL_LENGTH) {
    return NextResponse.json({ error: 'The query is too long' }, { status: 400 });
  }
  if (!sessionId || typeof sessionId !== 'string') {
    return NextResponse.json({ error: 'Missing sessionId' }, { status: 400 });
  }
  if (posted !== undefined && (typeof posted !== 'string' || !posted)) {
    return NextResponse.json({ error: 'Invalid connectionId' }, { status: 400 });
  }
  let connectionId = posted;
  if (useDefault !== undefined && typeof useDefault !== 'boolean') {
    return NextResponse.json({ error: 'Invalid useDefault' }, { status: 400 });
  }

  const access = await getSessionAccess(sessionId, user.id, orgId);
  if (!access) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }
  if (!canDownloadQueries(access)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Not the default when that is another engine: the answer's Snowflake SQL would run there.
  if (connectionId === undefined && useDefault !== true) {
    const legacy = await legacyUnsetSqlTargetNow(orgId);
    if (legacy && legacy.id !== legacy.ranOn) {
      const gone = legacy.ranOn ? `"${legacy.ranOn}", the Snowflake connection it last ran on, is not one now` : 'no Snowflake connection it ran on is known';
      return NextResponse.json({ error: `This answer records no connection, and ${gone}. Ask the question again to run it on a connection.` }, { status: 400 });
    }
    connectionId = legacy?.id;
  }

  // A posted connection (the answer's, #657) must be an enabled connection of
  // the caller's org: the id comes from the client.
  if (connectionId !== undefined) {
    try {
      await resolveConnectionId(orgId, connectionId);
    } catch (error) {
      if (!(error instanceof WarehouseConnectionError)) throw error;
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
  }

  const warehouseCtx = { purpose: 'download', orgId, requesterId: user.id, ownerId: access.ownerId } as const;
  // Started before the connect, so a slow login counts against it.
  const deadline = startQueryDeadline('download', request.signal);
  const chosen: ChosenConnection = {};
  const snowflakeConn = pooledSnowflakeClient(await resolveWarehouse(warehouseCtx, connectionId, chosen, { deadline: deadline.left() }));
  let other: OtherEngineClient | null = null;
  if (!snowflakeConn && chosen.type && chosen.type !== 'snowflake' && chosen.id) {
    try {
      other = await connectOtherEngine(orgId, chosen.id);
    } catch (error) {
      console.error(`[download/query] Could not connect to "${chosen.id}": ${queryErrorCode(error)}`);
      return NextResponse.json({ error: `The connection "${chosen.id}" is not available` }, { status: 503 });
    }
  }

  if (!snowflakeConn && !other) {
    return NextResponse.json({ error: 'No Snowflake connection available' }, { status: 503 });
  }

  // Queries run as the service user, so the warehouse can't say who ran this;
  // the log line does. A digest, not the SQL: its literals can be customer data.
  const who = `user ${user.id}, session ${sessionId}, sql ${createHash('sha256').update(sql).digest('hex').slice(0, 12)}`;
  const log = { orgId, ...queryLogUser(user), purpose: 'download', sessionId, connectionId: chosen.id ?? null } as const;
  let result: QueryResult;
  try {
    // Snowflake through its adapter too: rows by position under unique names, NUMBER exact, dates as the session's text.
    result = await runOnOtherEngine(other ?? { client: snowflakeConn! }, sql, { maxRows: DOWNLOAD_ROW_LIMIT, maxBytes: LARGE_RESULT_MAX_BYTES, log, deadline: deadline.left() });
  } catch (error) {
    console.error(`[download/query] Query failed (${who}): ${queryErrorCode(error)}`);
    // The caller wrote this SQL, viewers too, so its own error is theirs to read.
    const { status, error: message } = queryFailure(error, { isInputError: other ? other.isInputError : isSnowflakeInputError });
    return NextResponse.json({ error: message }, { status });
  } finally {
    await other?.client.close().catch(() => {});
  }

  const { truncated } = result;
  const rows = truncated ? result.rows.slice(0, DOWNLOAD_ROW_LIMIT) : result.rows;
  console.info(`[download/query] Ran (${who}): ${rows.length} rows${truncated ? ', truncated' : ''}`);

  return new Response(csvStream(result.columns, rows), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="query-results.csv"',
      'X-Row-Count': String(rows.length),
      ...(truncated && { 'X-Truncated': 'true' }),
    },
  });
}
