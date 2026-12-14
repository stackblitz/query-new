import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { artifacts } from '@/lib/db/schema';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { queryLogUser } from '@/lib/warehouse/query-log';
import { resolveWarehouse, type ChosenConnection } from '@/lib/warehouse/adapters/snowflake/resolve';
import { isSnowflakeInputError, pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { queryErrorCode } from '@/lib/warehouse/query-errors';
import { executeQuerySnowflake, QUERY_DEFAULT_LIMIT } from '@/lib/agent/tools/snowflake';
import { ArtifactResultError, withQueryRows } from '@/lib/artifacts/sql';
import { startQueryDeadline } from '@/lib/warehouse/deadlines';
import { queryFailure } from '@/lib/warehouse/query-failure';
import { listRunConnections, type RunConnection } from '@/lib/warehouse/run-connections';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { checkReadOnlySql } from '@/lib/warehouse/read-only';
import type { WarehouseAdapter, WarehouseClient } from '@/lib/warehouse/types';
import { loadOwnOrgPaper } from '@/lib/paper/access';
import { refreshedPayload, TABLE_ROW_CAP } from '@/lib/paper/blocks';
import { isUuid } from '@/lib/paper/ids';
import { isDataBlockKind, isReadablePayload } from '@/lib/paper/payload';
import type { ChartConfig } from '@/types';
import type { DataBlockKind } from '@/lib/paper/types';

export const maxDuration = 120;

const MAX_SQL_LENGTH = 100_000;

const ARTIFACT_TYPE: Record<DataBlockKind, string> = { chart: 'chart', story: 'block', table: 'table' };

/**
 * The org's enabled connection `id` (else its default) when it isn't
 * Snowflake; undefined for Snowflake, the env fallback, or an id it doesn't
 * have, which resolveWarehouse answers for.
 */
async function otherEngine(orgId: string, id: string | undefined): Promise<RunConnection | undefined> {
  const list = await listRunConnections(orgId).catch(() => []);
  const connection = id === undefined ? list.find((c) => c.default) : list.find((c) => c.id === id);
  return connection && connection.type !== 'snowflake' ? connection : undefined;
}

/** A client for another engine's connection, through its adapter under the org's host policy, as the agent's run_sql opens it (run-connections.ts). */
async function connectOther(orgId: string, id: string): Promise<{ client: WarehouseClient; adapter: Pick<WarehouseAdapter<unknown>, 'errorCode' | 'isInputError'> }> {
  // Imported on use: the drivers load only for an engine that needs them.
  const [{ getConnection }, { hostPolicyForOrg }] = await Promise.all([import('@/lib/warehouse/connections'), import('@/lib/orgs/platform')]);
  const resolved = await getConnection(orgId, id);
  if (!resolved) throw new Error(`no connection "${id}" is stored`);
  const adapter = resolved.adapter as WarehouseAdapter<typeof resolved.settings>;
  return { client: await adapter.connect(resolved.settings, resolved.secrets, { hostPolicy: hostPolicyForOrg(orgId) }), adapter };
}

/**
 * POST { sql, kind, payload?, artifactId?, connectionId? }: run a data block's
 * SQL (a SQL block's first run, or Refresh) and return its new payload. The
 * client writes the payload into the block, so the refreshed snapshot reaches
 * everyone through the document. The block's artifact (in the paper's
 * session) is created or updated with it. Editors only; the query takes the
 * agent's path: the read-only check, the row cap, and the run-as policy for
 * the paper's owner, on the block's connection of whichever engine. A failure
 * answers as a download's does (queryFailure): the warehouse's text only for
 * an error the SQL caused.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  const loaded = await loadOwnOrgPaper(id, user, orgId);
  if (!loaded) return NextResponse.json({ error: 'Paper not found' }, { status: 404 });
  if (!loaded.access.canEdit) return NextResponse.json({ error: 'You need edit access to run this paper\'s SQL' }, { status: 403 });

  const body = (await request.json().catch(() => null)) as { sql?: unknown; kind?: unknown; payload?: unknown; artifactId?: unknown; connectionId?: unknown } | null;
  const sql = typeof body?.sql === 'string' ? body.sql.trim() : '';
  const kind = body?.kind;
  if (!sql || !isDataBlockKind(kind)) return NextResponse.json({ error: 'Expected { sql, kind }' }, { status: 400 });
  if (sql.length > MAX_SQL_LENGTH) return NextResponse.json({ error: 'The query is too long' }, { status: 400 });
  // A chart's or story block's new payload is built from its old one; a table's is the rows alone.
  if (kind !== 'table' && (body?.payload == null || !isReadablePayload(kind, body.payload))) {
    return NextResponse.json({ error: `Expected the ${kind === 'chart' ? 'chart' : 'block'} as payload` }, { status: 400 });
  }

  const artifactId = isUuid(body?.artifactId) ? body.artifactId : null;
  const [found] = artifactId
    ? await db.select().from(artifacts).where(and(eq(artifacts.id, artifactId), eq(artifacts.sessionId, loaded.paper.sessionId)))
    : [];
  // The id comes from the client: only a SQL artifact of the block's own type is overwritten, else a new one is saved.
  const artifact = found && found.type === ARTIFACT_TYPE[kind] && found.query !== null ? found : undefined;
  const connectionId = (artifact?.connectionId ?? (typeof body?.connectionId === 'string' ? body.connectionId : null)) || undefined;

  const unavailable = () => NextResponse.json({ error: connectionId ? `The connection "${connectionId}" is not available` : 'No warehouse is configured' }, { status: 503 });
  const who = `user ${user.id}, paper ${id}, sql ${createHash('sha256').update(sql).digest('hex').slice(0, 12)}`;
  // Snowflake runs on its pooled login under the run-as policy; any other engine (a block the agent built on it) through its adapter.
  const other = await otherEngine(orgId, connectionId);
  // Checked by the engine's own rules: Snowflake's would refuse valid Postgres (`payload->>'id'`).
  if (!checkReadOnlySql(sql, DIALECTS[other?.dialect ?? 'snowflake'], { quiet: true }).ok) {
    return NextResponse.json({ error: 'Only a single read-only SELECT statement can run' }, { status: 400 });
  }
  // Started before the connect, so a slow login counts against it.
  const deadline = startQueryDeadline('artifact-query', request.signal);
  let conn: Pick<WarehouseClient, 'runQuery' | 'errorCode'>;
  let ranOn: string | null;
  let close = async () => {};
  let isInputError = isSnowflakeInputError;
  let errorCode = queryErrorCode;
  if (other) {
    try {
      const { client, adapter } = await connectOther(orgId, other.id);
      conn = client;
      ranOn = other.id;
      close = () => client.close().catch(() => {});
      isInputError = adapter.isInputError;
      errorCode = adapter.errorCode;
    } catch (err) {
      console.error(`[papers/blocks/run] Could not connect to "${other.id}" (${who}):`, err instanceof Error ? err.message : err);
      return unavailable();
    }
  } else {
    const chosen: ChosenConnection = {};
    const snowflake = pooledSnowflakeClient(await resolveWarehouse({ purpose: 'artifact-query', orgId, requesterId: user.id, ownerId: loaded.paper.userId }, connectionId, chosen, { deadline: deadline.left() }));
    if (!snowflake) return unavailable();
    conn = snowflake;
    ranOn = chosen.id ?? null;
  }

  let result: Awaited<ReturnType<typeof executeQuerySnowflake>>['raw'];
  try {
    result = (
      await executeQuerySnowflake(
        conn,
        { sql, limit: QUERY_DEFAULT_LIMIT },
        { orgId, ...queryLogUser(user), purpose: 'artifact-query', sessionId: loaded.paper.sessionId, connectionId: ranOn },
        deadline.left(),
      )
    ).raw;
  } catch (err) {
    console.error(`[papers/blocks/run] Query failed (${who}): ${errorCode(err)}`);
    const { status, error } = queryFailure(err, { isInputError });
    return NextResponse.json({ error }, { status });
  } finally {
    await close();
  }

  let payload;
  try {
    payload = kind === 'chart'
      ? withQueryRows('chart', body?.payload as ChartConfig, result)
      : refreshedPayload(kind, body?.payload, result);
  } catch (err) {
    if (err instanceof ArtifactResultError) return NextResponse.json({ error: err.message }, { status: 400 });
    throw err;
  }

  const values = { data: payload as never, query: sql, connectionId: ranOn ?? connectionId ?? null };
  const [saved] = artifact
    ? await db.update(artifacts).set(values).where(and(eq(artifacts.id, artifact.id), eq(artifacts.sessionId, loaded.paper.sessionId))).returning({ id: artifacts.id })
    : await db
        .insert(artifacts)
        .values({ sessionId: loaded.paper.sessionId, type: ARTIFACT_TYPE[kind], ...values })
        .returning({ id: artifacts.id });
  return NextResponse.json({
    payload,
    artifactId: saved.id,
    connectionId: values.connectionId,
    refreshedAt: new Date().toISOString(),
    rowCount: result.row_count,
    truncated: result.truncated || result.rows.length > TABLE_ROW_CAP,
  });
}
