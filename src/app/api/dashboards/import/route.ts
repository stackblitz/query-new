import { NextRequest, NextResponse } from 'next/server';
import { readCapped } from '@/lib/read-capped';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { dashboards, dashboardWidgets, sessions } from '@/lib/db/schema';
import {
  MAX_MANIFEST_BYTES,
  bindImportedConnection,
  checkPortability,
  parseManifest,
} from '@/lib/dashboards/portable';
import { listPortableConnections } from '@/lib/warehouse/connections';
import { widgetHasSql } from '@/lib/dashboards/data-sources';
import { OrgConfigError } from '@/lib/org-config/loader';
import type { ChartConfig, DashboardFilterDefinition, DashboardLayoutConfig, WidgetDataSource, WidgetPosition } from '@/types';

/** Whether a manifest widget runs SQL. Its config is untrusted: a shape widgetHasSql can't read counts as SQL, so it binds as SQL would. */
function runsSql(widget: { type: string; config: unknown; query: string | null; queryParams: Record<string, string> | null; dataSource: unknown }): boolean {
  try {
    return widgetHasSql({ ...widget, dataSource: widget.dataSource as WidgetDataSource | null });
  } catch {
    return true;
  }
}

/**
 * Creates a dashboard on THIS instance from a manifest exported elsewhere.
 *
 * Every id in the manifest is discarded and regenerated: the new dashboard is
 * owned by the importing user and hangs off a session created for the import,
 * because `dashboards.session_id` is NOT NULL. Each widget's SQL runs on one
 * of the importing org's own enabled connections, or on none (W.8).
 */
export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const bytes = await readCapped(request, MAX_MANIFEST_BYTES);
  if (bytes === null) {
    return NextResponse.json(
      { error: `Manifest exceeds the limit of ${MAX_MANIFEST_BYTES / 1024 / 1024}MB.` },
      { status: 413 },
    );
  }

  let manifest;
  try {
    manifest = parseManifest(JSON.parse(new TextDecoder().decode(bytes)));
  } catch (err) {
    return NextResponse.json(
      { error: `Not a valid dashboard manifest: ${(err as Error).message}` },
      { status: 400 },
    );
  }

  const warnings = checkPortability(manifest);
  // A config that doesn't validate binds nothing: every widget naming a connection is left unbound, with its warning.
  // Any other failure refuses before anything is written: an unbound widget stays unbound once the read recovers.
  const connections = await listPortableConnections(orgId).catch((error) => {
    console.warn('[dashboard-import] connections unreadable:', error instanceof Error ? error.message : error);
    return error instanceof OrgConfigError ? [] : null;
  });
  if (!connections) return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
  const bound = manifest.widgets.map((w) => bindImportedConnection(w, connections, runsSql(w)));
  for (const b of bound) if (b.warning) warnings.push(b.warning);

  // One transaction: a failed widget insert must not leave an empty dashboard and its session behind.
  const created = await db.transaction(async (tx) => {
    const [session] = await tx
      .insert(sessions)
      .values({ userId: user.id, title: `Imported: ${manifest.dashboard.title}`, orgId })
      .returning();

    const [created] = await tx
      .insert(dashboards)
      .values({
        userId: user.id,
        sessionId: session.id,
        title: manifest.dashboard.title,
        description: manifest.dashboard.description,
        ...(manifest.dashboard.layoutConfig
          ? { layoutConfig: manifest.dashboard.layoutConfig as unknown as DashboardLayoutConfig }
          : {}),
        filterDefinitions: manifest.dashboard.filterDefinitions as unknown as DashboardFilterDefinition[],
        filterValues: manifest.dashboard.filterValues,
        orgId,
      })
      .returning();

    if (manifest.widgets.length > 0) {
      await tx.insert(dashboardWidgets).values(
        manifest.widgets.map((w, i) => ({
          dashboardId: created.id,
          type: w.type,
          title: w.title,
          config: w.config as unknown as ChartConfig,
          position: w.position as WidgetPosition,
          query: w.query,
          queryParams: w.queryParams,
          dataSource: bound[i].dataSource as unknown as WidgetDataSource | null,
          connectionId: bound[i].connectionId,
          // The exported value, else the widget's position in the manifest, so a
          // hand-written manifest without sortOrders imports in its order.
          sortOrder: w.sortOrder ?? i,
        })),
      );
    }
    return created;
  });

  return NextResponse.json({
    id: created.id,
    title: created.title,
    widgetCount: manifest.widgets.length,
    warnings,
  });
}
