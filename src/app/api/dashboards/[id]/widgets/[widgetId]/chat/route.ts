import { NextRequest, NextResponse } from 'next/server';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { artifacts, dashboardWidgets, dashboards, messages, sessions } from '@/lib/db/schema';
import {
  buildDrilldownMetadata,
  buildDrilldownSeedMessage,
  buildSeedArtifact,
  hasWidgetData,
  resolveDashboardSql,
} from '@/lib/dashboard/drilldown';
import { widgetTimeRange } from '@/lib/dashboards/time-range';
import { widgetSqlSource } from '@/lib/dashboards/data-sources';
import { resolveConnectionId, WarehouseConnectionError } from '@/lib/warehouse/adapters/snowflake/resolve';
import { OrgConfigError } from '@/lib/org-config/loader';
import { savedSqlDialect } from '@/lib/warehouse/saved-sql';

/**
 * A 303 to a path on this app, as a relative Location: the browser resolves it against the URL it
 * requested, so it stays on the host the user is on (local, a preview, prod) with no host read from the request.
 * X-Forwarded-Host and Host are client-supplied, and request.url's host is the container's listen address.
 * NextResponse.redirect takes only absolute URLs, hence the plain Response.
 */
function seeOther(path: string): Response {
  return new Response(null, { status: 303, headers: { Location: path } });
}

/** Whether the one-time pin of unset saved SQL is still to run. Once it has (cached), nothing more is read. */
async function oneTimePinPending(): Promise<boolean> {
  // Imported on use, as connectWarehouse does.
  const { unsetSavedSqlFollowsDefault } = await import('@/lib/warehouse/pin-off-snowflake-defaults');
  return !(await unsetSavedSqlFollowsDefault());
}

/** Whether the org's connection `id` is of another engine than Snowflake. */
async function isOtherEngine(orgId: string, id: string): Promise<boolean> {
  const { listRunConnections } = await import('@/lib/warehouse/run-connections');
  const type = (await listRunConnections(orgId)).find((c) => c.id === id)?.type;
  return type !== undefined && type !== 'snowflake';
}

/**
 * A seed artifact stored with no connection while the one-time pin was still to run: the step pins it, unless
 * it committed between that check and the insert. Then it is pinned here, as the step would. Under the step's
 * lock, so the step has either committed (its marker is read here) or not yet started, and will see the row.
 */
async function pinIfOneTimePinRan(orgId: string, sessionId: string, artifactId: string): Promise<void> {
  const [{ unsetSavedSqlFollowsDefault }, { SAVE_LOCK_KEY, legacyUnsetSqlPinTarget, orgConfigHistory }] = await Promise.all([
    import('@/lib/warehouse/pin-off-snowflake-defaults'),
    import('@/lib/org-config/store'),
  ]);
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
    if (!(await unsetSavedSqlFollowsDefault(tx))) return;
    const target = legacyUnsetSqlPinTarget(orgId, await orgConfigHistory(tx, orgId));
    if (target) {
      await tx.update(artifacts).set({ connectionId: target.id }).where(and(eq(artifacts.id, artifactId), eq(artifacts.sessionId, sessionId), isNull(artifacts.connectionId)));
    }
  });
}

/**
 * A GET writes nothing: a prefetch or a cross-site link would start a chat as the viewer. It lands on
 * the dashboard, where the widget's button POSTs; an old link or a sign-in's callbackUrl still gets somewhere.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; widgetId: string }> },
) {
  const { id } = await params;
  return seeOther(`/dashboard/${encodeURIComponent(id)}`);
}

/** Starts the drilldown chat. Cross-site POSTs are refused in src/proxy.ts. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; widgetId: string }> },
) {
  const { id, widgetId } = await params;
  const user = await getAuthenticatedUser();
  if (!user) {
    // Back to the dashboard, not here: a sign-in's callback is a GET.
    return seeOther(`/login?${new URLSearchParams({ callbackUrl: `/dashboard/${encodeURIComponent(id)}` })}`);
  }
  const orgId = await resolveOrgId(user);

  const [dashboard] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  if (!dashboard) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }

  if (!decideDashboardAccess(dashboard, user.id).canView) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const [widget] = await db
    .select()
    .from(dashboardWidgets)
    .where(and(eq(dashboardWidgets.id, widgetId), eq(dashboardWidgets.dashboardId, id)));

  if (!widget) {
    return NextResponse.json({ error: 'Widget not found' }, { status: 404 });
  }

  // The SQL and connection refresh runs: data_source first, then the query and connection_id columns.
  const source = widgetSqlSource(widget);
  if (!source?.query) {
    return NextResponse.json({ error: 'Widget has no stored SQL query' }, { status: 400 });
  }

  if (!hasWidgetData(widget)) {
    return NextResponse.json({ error: 'Widget has no data to discuss' }, { status: 400 });
  }

  // The seed artifact re-runs on this connection, so it must still be an
  // enabled connection of the org; never the default in its place.
  let connectionId: string | null = null;
  let pinPending = false;
  if (source.connectionId !== undefined) {
    try {
      connectionId = await resolveConnectionId(orgId, source.connectionId);
    } catch (error) {
      if (!(error instanceof WarehouseConnectionError)) throw error;
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
  } else {
    // A default this build can't resolve (a type it doesn't know, sections it can't read) leaves the artifact
    // unset, as before the default was recorded: the chat opens, and only its re-run fails.
    let resolved: string | null = null;
    try {
      resolved = await resolveConnectionId(orgId);
    } catch (error) {
      if (!(error instanceof WarehouseConnectionError) && !(error instanceof OrgConfigError)) throw error;
    }
    // Read before the widget is read again: the step pins the widget and records its marker in one
    // transaction, so once the marker reads set the read below sees its pin. Read after, a step committing
    // in between would leave the widget unset here and the pin no longer pending.
    pinPending = await oneTimePinPending();
    // A save that moved the default after the read above pinned this widget to the outgoing one in the
    // same transaction (pinUnsetSavedSql), so the default just resolved may be the new one: read it again.
    // The artifact records the id either way: a later save can't pin a row inserted after its own.
    const [fresh] = await db
      .select({
        query: dashboardWidgets.query,
        queryParams: dashboardWidgets.queryParams,
        dataSource: dashboardWidgets.dataSource,
        connectionId: dashboardWidgets.connectionId,
      })
      .from(dashboardWidgets)
      .where(and(eq(dashboardWidgets.id, widgetId), eq(dashboardWidgets.dashboardId, id)));
    const pinned = fresh ? widgetSqlSource(fresh)?.connectionId : undefined;
    if (pinned) {
      connectionId = pinned;
    } else {
      // Until the one-time pin has run, SQL with no connection on a default of another engine is
      // Snowflake SQL that the step pins, and its re-run is refused: stored with no connection, as before, the
      // step pins the seed artifact too. Recording the default would run it there for good.
      if (resolved !== null && !(pinPending && (await isOtherEngine(orgId, resolved)))) connectionId = resolved;
    }
  }

  const title = `Drilldown on ${widget.title ?? 'Untitled widget'}`;
  // One clock for the SQL and the seed's filter JSON, so a default preset can't differ between them.
  const now = new Date();
  // Literals in the dialect of the connection the seed artifact re-runs on:
  // the source's, which a `sql` source names over the column's.
  const dialect = connectionId === null ? 'snowflake' : await savedSqlDialect(orgId, connectionId);
  const resolvedSql = resolveDashboardSql(
    source.query,
    source.queryParams ?? null,
    dashboard,
    widgetTimeRange(widget),
    now,
    dialect,
  );

  const [session] = await db
    .insert(sessions)
    .values({
      userId: user.id,
      title,
      orgId,
    })
    .returning({ id: sessions.id });

  const [seedMessage] = await db
    .insert(messages)
    .values({
      sessionId: session.id,
      role: 'assistant',
      content: buildDrilldownSeedMessage(dashboard, widget, resolvedSql, now),
      metadata: buildDrilldownMetadata(dashboard, widget),
    })
    .returning({ id: messages.id });

  const seedArtifact = buildSeedArtifact(widget, session.id, seedMessage.id, resolvedSql, dialect, connectionId);
  if (seedArtifact) {
    const [inserted] = await db.insert(artifacts).values(seedArtifact).returning({ id: artifacts.id });
    if (connectionId === null && pinPending) await pinIfOneTimePinRan(orgId, session.id, inserted.id);
  }

  // 303: the new tab GETs the chat page; a 307 would repeat the POST there.
  return seeOther(`/chat/${session.id}`);
}

