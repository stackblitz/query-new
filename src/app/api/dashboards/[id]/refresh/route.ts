import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { dashboards } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import { DashboardFilterDefinition } from '@/types';
import { shouldPersistRefresh, widgetDefinitionKey } from '@/lib/dashboards/refresh-scope';
import {
  NoSnowflakeConnectionError,
  normalizeFilterValues,
  refreshDashboardWidgets,
} from '@/lib/dashboards/refresh';
import { queryErrorCode, WarehouseLimitError } from '@/lib/warehouse/query-errors';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id } = await params;
  const body = await request.json();
  const explicitFilterValues = body.filter_values as Record<string, unknown> | undefined;

  // Load dashboard
  const [dashboard] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  if (!dashboard) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }

  // Allow editors or public dashboard viewers to refresh
  const { canEdit, canView } = decideDashboardAccess(dashboard, user.id);
  if (!canView) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Use explicit filter values if provided, otherwise fall back to stored values
  const rawFilterValues = explicitFilterValues ?? (dashboard.filterValues as Record<string, unknown>) ?? {};

  const filterDefs = (dashboard.filterDefinitions as DashboardFilterDefinition[] | null) ?? [];
  const filterValues = normalizeFilterValues(filterDefs, rawFilterValues);

  // A public viewer's own filter selection is computed for them but never
  // written to the shared widget rows (see shouldPersistRefresh).
  const persist = shouldPersistRefresh({
    canEdit,
    explicitFilterValues,
    storedFilterValues: dashboard.filterValues as Record<string, unknown> | null,
  });

  let refreshed: Awaited<ReturnType<typeof refreshDashboardWidgets>>;
  try {
    // A widget's SQL error only to those who may edit its SQL.
    refreshed = await refreshDashboardWidgets({ dashboard, requesterId: user.id, actingUserId: user.realUserId ?? null, filterDefs, filterValues, persist, signal: request.signal, clientErrors: { showInputError: canEdit } });
  } catch (err) {
    if (err instanceof NoSnowflakeConnectionError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    // Nothing ran and nothing was written: the client keeps showing the stored rows, with this notice.
    if (err instanceof WarehouseLimitError) {
      return NextResponse.json({ error: err.message, warehouse_limit: true }, { status: 429 });
    }
    // Anything else is unvetted: its text can quote SQL or name a host, so only its code is logged.
    console.error(`[dashboard] refresh of dashboard ${dashboard.id} failed: ${queryErrorCode(err)}`);
    return NextResponse.json({ error: 'The dashboard could not be refreshed. Try again later.' }, { status: 500 });
  }

  // Persist the raw (un-normalized) filter values so the user's actual selection
  // round-trips — normalization is a query-time concern only. Only once the
  // refresh was admitted: a refused one leaves the filters with the stored rows.
  if (canEdit && explicitFilterValues) {
    await db
      .update(dashboards)
      .set({ filterValues: rawFilterValues, updatedAt: new Date() })
      .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));
  }
  const { results, widgets } = refreshed;
  // Tell the client which definition of each widget the results were computed
  // against: when the owner later edits or adds a widget, it knows to re-run a
  // private refresh rather than show stale data, and to drop a widget's
  // partial_error. Layout moves and data refreshes leave the
  // definition unchanged.
  const widget_versions = Object.fromEntries(
    widgets.map((w) => [
      w.id,
      widgetDefinitionKey({
        type: w.type,
        query: w.query,
        queryParams: w.queryParams,
        dataSource: w.dataSource,
        config: w.config,
      }),
    ]),
  );
  if (persist) {
    return NextResponse.json({ results, persisted: true, widget_versions });
  }
  // A private refresh lives only in the viewer's client.
  return NextResponse.json({ results, persisted: false, widget_versions });
}
