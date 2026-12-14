import { db } from '@/lib/db';
import { dashboards, dashboardWidgets, dashboardVersions, orgConfigVersions } from '@/lib/db/schema';
import { and, asc, desc, eq, inArray, max } from 'drizzle-orm';
import {
  DashboardFilterDefinition,
  DashboardLayoutConfig,
  DashboardSnapshot,
  DashboardVersionAuthorKind,
  DashboardWidget,
  WidgetPosition,
} from '@/types';
import { sql } from 'drizzle-orm';
import { authoredWidgetKey, tableColumnsChanged } from './version-diff';
import { widgetHasSql } from '@/lib/dashboards/data-sources';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import { scopeWidgetConnection, type PortableConnection, type PortabilityWarning } from '@/lib/dashboards/portable';
import { UNBOUND_CONNECTION_PREFIX } from '@/lib/dashboards/unbound-connection';
import { listPortableConnections } from '@/lib/warehouse/connections';
import { OrgConfigError } from '@/lib/org-config/loader';
// Imported on use: store.ts imports the secret store, which suites that mock it would otherwise load first.
import type { OrgConfigTx } from '@/lib/org-config/store';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { runCrossOrg } from '@/lib/db/org-context';

const MAX_VERSIONS_PER_DASHBOARD = 50;
const RESTORE_SAFETY_SUMMARY = 'Unsaved manual edits (captured before restore)';

/** The database, or a transaction to write in. */
type Executor = Pick<OrgConfigTx, 'select' | 'insert' | 'update' | 'execute'>;
/** The database, or a transaction to read in. */
type ConfigReader = Pick<OrgConfigTx, 'select' | 'execute'>;

function mapWidgetRow(row: typeof dashboardWidgets.$inferSelect): DashboardWidget {
  return {
    id: row.id,
    dashboard_id: row.dashboardId,
    type: row.type as DashboardWidget['type'],
    title: row.title,
    config: row.config,
    position: row.position as WidgetPosition,
    dataset_id: row.datasetId,
    query: row.query,
    query_params: row.queryParams as Record<string, string> | null,
    data_source: row.dataSource ?? null,
    connection_id: row.connectionId,
    sort_order: row.sortOrder,
    created_at: row.createdAt?.toISOString() ?? '',
    updated_at: row.updatedAt?.toISOString() ?? '',
  };
}

/**
 * Whether a snapshot's widget has SQL and stores no connection for it: saved
 * while it followed the default, it ran on the default of then.
 */
export function snapshotHasUnsetSql(w: DashboardWidget): boolean {
  return w.connection_id === null
    && !(w.data_source?.kind === 'sql' && w.data_source.connectionId)
    && widgetHasSql({ type: w.type, config: w.config, query: w.query, queryParams: w.query_params, dataSource: w.data_source ?? null });
}

/**
 * The connection a restored widget runs on: the snapshot's, else (a snapshot
 * taken before W.8) the connection the migration gave every widget with SQL.
 */
export function snapshotWidgetConnectionId(w: DashboardWidget): string | null {
  if (w.connection_id !== undefined) return w.connection_id;
  const hasSql = widgetHasSql({ type: w.type, config: w.config, query: w.query, queryParams: w.query_params, dataSource: w.data_source ?? null });
  return hasSql ? LEGACY_WAREHOUSE_CONNECTION_ID : null;
}

function mapDashboardForSnapshot(row: typeof dashboards.$inferSelect): DashboardSnapshot['dashboard'] {
  return {
    title: row.title,
    description: row.description,
    layout_config: row.layoutConfig as DashboardLayoutConfig,
    filter_definitions: (row.filterDefinitions ?? []) as DashboardFilterDefinition[],
    filter_values: row.filterValues as Record<string, unknown>,
    thumbnail: row.thumbnail,
  };
}

export async function buildDashboardSnapshot(dashboardId: string, orgId: string, q: Executor = db): Promise<DashboardSnapshot | null> {
  const [dashboardRow] = await q
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));

  if (!dashboardRow) return null;

  const widgetRows = await q
    .select()
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, dashboardId))
    .orderBy(asc(dashboardWidgets.sortOrder));

  return {
    schema_version: 1,
    dashboard: mapDashboardForSnapshot(dashboardRow),
    widgets: widgetRows.map(mapWidgetRow),
  };
}

// What a widget's version diff compares (authoredWidgetKey), plus its stored
// sources: a refresh changes neither, any authored edit changes one of them.
function authoredWidget(w: DashboardWidget) {
  return {
    authored: authoredWidgetKey(w),
    query: w.query,
    queryParams: w.query_params,
    dataSource: w.data_source ?? null,
    // As restored, so a snapshot from before W.8 equals the backfilled live widget.
    connectionId: snapshotWidgetConnectionId(w),
  };
}

// Content hash of a snapshot — stable across timestamps and refresh-driven
// widget data mutations, by the same rule as the version diff. A refreshed
// table's columns are left out: only a pairwise comparison can tell a refresh
// from an edit (snapshotsEqual).
export function snapshotContentHash(snapshot: DashboardSnapshot): string {
  const d = snapshot.dashboard;
  return JSON.stringify({
    title: d.title,
    description: d.description,
    layout: d.layout_config,
    filterDefs: d.filter_definitions,
    filterVals: d.filter_values,
    widgets: [...snapshot.widgets]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((w) => ({ id: w.id, ...authoredWidget(w), sortOrder: w.sort_order })),
  });
}

/** Whether two snapshots hold the same authored dashboard: no edit between them, at most a refresh. */
export function snapshotsEqual(a: DashboardSnapshot | null, b: DashboardSnapshot | null): boolean {
  if (!a || !b) return false;
  if (snapshotContentHash(a) !== snapshotContentHash(b)) return false;
  const before = new Map(a.widgets.map((w) => [w.id, w]));
  return !b.widgets.some((w) => {
    const old = before.get(w.id);
    return old !== undefined && tableColumnsChanged(old, w);
  });
}

// Back-compat alias — the run-manager imports these names. Kept so we don't
// touch the agent wiring: an "unchanged" check between pre and post run is now
// just a snapshotsEqual comparison.
export interface DashboardFingerprint {
  snapshot: DashboardSnapshot;
}
export async function computeDashboardFingerprint(dashboardId: string, orgId: string): Promise<DashboardFingerprint | null> {
  const snapshot = await buildDashboardSnapshot(dashboardId, orgId);
  if (!snapshot) return null;
  return { snapshot };
}
export function fingerprintsEqual(a: DashboardFingerprint | null, b: DashboardFingerprint | null): boolean {
  if (!a || !b) return false;
  return snapshotsEqual(a.snapshot, b.snapshot);
}

// Authored state only, as in snapshotsEqual: a refresh is not an update.
function summaryKey(w: DashboardWidget): string {
  return JSON.stringify(authoredWidget(w));
}

export function computeChangeSummary(
  before: DashboardSnapshot | null,
  after: DashboardSnapshot,
): string {
  if (!before) return 'Initial dashboard';

  const beforeWidgetIds = new Set(before.widgets.map((w) => w.id));
  const afterWidgetIds = new Set(after.widgets.map((w) => w.id));

  const added = [...afterWidgetIds].filter((id) => !beforeWidgetIds.has(id)).length;
  const removed = [...beforeWidgetIds].filter((id) => !afterWidgetIds.has(id)).length;

  let updated = 0;
  for (const a of after.widgets) {
    if (!beforeWidgetIds.has(a.id)) continue;
    const b = before.widgets.find((w) => w.id === a.id);
    if (!b) continue;
    if (summaryKey(a) !== summaryKey(b) || tableColumnsChanged(b, a)) updated++;
  }

  const filterDefsChanged = JSON.stringify(before.dashboard.filter_definitions) !== JSON.stringify(after.dashboard.filter_definitions);
  const filterValsChanged = JSON.stringify(before.dashboard.filter_values) !== JSON.stringify(after.dashboard.filter_values);
  const titleChanged = before.dashboard.title !== after.dashboard.title;
  const descriptionChanged = before.dashboard.description !== after.dashboard.description;

  const parts: string[] = [];
  if (added) parts.push(`${added} widget${added === 1 ? '' : 's'} added`);
  if (removed) parts.push(`${removed} widget${removed === 1 ? '' : 's'} removed`);
  if (updated) parts.push(`${updated} widget${updated === 1 ? '' : 's'} updated`);
  if (filterDefsChanged) parts.push('filters changed');
  else if (filterValsChanged) parts.push('filter values changed');
  if (titleChanged) parts.push('title changed');
  if (descriptionChanged) parts.push('description changed');

  return parts.length > 0 ? parts.join(', ') : 'No visible changes';
}

export async function pruneDashboardVersions(dashboardId: string, protectVersionId?: string | null, q: Executor = db): Promise<void> {
  // Keep version 1 (baseline) always. Prune oldest rows beyond cap otherwise.
  // Also avoid deleting the active version even if it would otherwise be oldest,
  // or protectVersionId (a restore's target, not active until the restore commits).
  // org-scope: prunes the versions of a dashboard its caller already loaded in its org; this only reads its active version.
  await q.execute(sql`
    DELETE FROM "app"."dashboard_versions"
    WHERE "id" IN (
      SELECT v."id" FROM "app"."dashboard_versions" v
      WHERE v."dashboard_id" = ${dashboardId}
        AND v."version_number" <> 1
        -- A certified version is the record of what was certified.
        AND v."certified_review_id" IS NULL
        AND v."id" IS DISTINCT FROM ${protectVersionId ?? null}
        AND v."id" NOT IN (
          SELECT "active_version_id" FROM "app"."dashboards"
          WHERE "id" = ${dashboardId} AND "active_version_id" IS NOT NULL
        )
      ORDER BY v."created_at" DESC
      OFFSET ${MAX_VERSIONS_PER_DASHBOARD - 1}
    )
  `);
}

interface CreateVersionArgs {
  dashboardId: string;
  orgId: string;
  authorKind: DashboardVersionAuthorKind;
  authorUserId?: string | null;
  runId?: string | null;
  triggerMessageId?: string | null;
  changeSummary?: string | null;
  restoredFromVersionId?: string | null;
  snapshot?: DashboardSnapshot;
  previousSnapshot?: DashboardSnapshot | null;
  setActive?: boolean; // default true — point dashboards.active_version_id at the new version
  protectVersionId?: string | null; // never pruned by this call
  tx?: OrgConfigTx; // written in this transaction, the live state read in it
}

export async function createDashboardVersion(args: CreateVersionArgs): Promise<string | null> {
  const q: Executor = args.tx ?? db;
  const snapshot = args.snapshot ?? (await buildDashboardSnapshot(args.dashboardId, args.orgId, q));
  if (!snapshot) return null;

  const [maxRow] = await q
    .select({ maxVersion: max(dashboardVersions.versionNumber) })
    .from(dashboardVersions)
    .where(eq(dashboardVersions.dashboardId, args.dashboardId));

  const nextVersion = (maxRow?.maxVersion ?? 0) + 1;

  const summary = args.changeSummary
    ?? computeChangeSummary(args.previousSnapshot ?? null, snapshot);

  const [inserted] = await q
    .insert(dashboardVersions)
    .values({
      dashboardId: args.dashboardId,
      versionNumber: nextVersion,
      snapshot,
      authorKind: args.authorKind,
      authorUserId: args.authorUserId ?? null,
      runId: args.runId ?? null,
      triggerMessageId: args.triggerMessageId ?? null,
      changeSummary: summary,
      restoredFromVersionId: args.restoredFromVersionId ?? null,
      thumbnail: snapshot.dashboard.thumbnail,
    })
    .returning({ id: dashboardVersions.id });

  const newVersionId = inserted?.id ?? null;

  if (newVersionId && args.setActive !== false) {
    await q
      .update(dashboards)
      .set({ activeVersionId: newVersionId })
      .where(and(eq(dashboards.id, args.dashboardId), eq(dashboards.orgId, args.orgId)));
  }

  await pruneDashboardVersions(args.dashboardId, args.protectVersionId, q);

  return newVersionId;
}

/** The org's connections couldn't be read for a reason other than an invalid config. */
export class ConnectionsUnreadableError extends Error {
  constructor(cause: unknown) {
    super(`connections unreadable: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'ConnectionsUnreadableError';
  }
}

/** Widgets of the version are now held by another dashboard under their snapshot ids. */
export class VersionWidgetsTakenError extends Error {
  constructor(versionNumber: number, widgetNames: string[]) {
    const names = widgetNames.map((n) => `"${n}"`).join(', ');
    const which = widgetNames.length === 1 ? `its widget ${names} is` : `its widgets ${names} are`;
    super(`Version ${versionNumber} can't be restored: ${which} now on another dashboard. Restore a different version.`);
    this.name = 'VersionWidgetsTakenError';
  }
}

// Drizzle wraps the pg error in `cause`.
function isWidgetKeyClash(err: unknown): boolean {
  const pgError = (e: unknown) => e as { code?: string; constraint?: string } | null;
  return [pgError(err), pgError((err as { cause?: unknown } | null)?.cause)].some(
    (e) => e?.code === '23505' && e.constraint === 'dashboard_widgets_pkey',
  );
}

/**
 * The org's version current when `versionId` was taken (the latest version without one), with the
 * connection saved SQL with no connection ran on under it (unsetSqlConnection), or before the org's
 * first version the env fallback, which only the deployment's own org has.
 */
async function unsetSqlConnectionAt(tx: ConfigReader, orgId: string, versionId?: string) {
  const { unsetSqlConnection } = await import('@/lib/org-config/store');
  // created_at is a save's now(), its transaction's start, before it waits for the lock: a snapshot
  // taken during a slow save, while widgets still ran on the outgoing default, reads as after it and
  // gets the incoming one. The window is one save transaction long.
  const [files] = await tx
    .select({ version: orgConfigVersions.version, orgYaml: orgConfigVersions.orgYaml, schemaVersion: orgConfigVersions.schemaVersion })
    .from(orgConfigVersions)
    .where(and(
      eq(orgConfigVersions.orgId, orgId),
      versionId === undefined
        ? undefined
        : sql`${orgConfigVersions.createdAt} <= (SELECT created_at FROM app.dashboard_versions WHERE id = ${versionId})`,
    ))
    .orderBy(desc(orgConfigVersions.version))
    .limit(1);
  if (!files) return { version: null, ranOn: usesDeploymentSettings(orgId) ? { id: LEGACY_WAREHOUSE_CONNECTION_ID, type: 'snowflake' as const } : undefined };
  return { version: files.version, ranOn: unsetSqlConnection(orgId, { orgYaml: files.orgYaml, semanticYaml: '', knowledgeMd: '', schemaVersion: files.schemaVersion }) };
}

/** Whether the version `versionId` was taken after the one-time pin of unset saved SQL completed. */
async function takenAfterOneTimePin(tx: ConfigReader, versionId: string): Promise<boolean> {
  // Imported on use, as connectWarehouse does.
  const { PIN_OFF_SNOWFLAKE_DEFAULTS_STEP } = await import('@/lib/warehouse/pin-off-snowflake-defaults');
  // completed_at is the step's now(), before it commits: a snapshot taken while it ran reads as after it.
  const { rows } = await runCrossOrg('data_steps is deployment-level', () =>
    // org-scope: the version's id was checked against the dashboard, of the caller's org, before this.
    tx.execute<{ after: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM app.data_steps
         WHERE name = ${PIN_OFF_SNOWFLAKE_DEFAULTS_STEP}
           AND completed_at <= (SELECT created_at FROM app.dashboard_versions WHERE id = ${versionId})
      ) AS after`),
  );
  return rows[0]?.after === true;
}

/**
 * Where saved SQL with no connection in the version `versionId` ran, id and engine; null when that is
 * a Snowflake default no record names; undefined when unknown (no default then, or a version this
 * build can't read). The default under the org's version of then, unless that was another engine and
 * the version predates the one-time pin: unset SQL was then always Snowflake
 * SQL, which main refused there, so it last ran on the org's newest Snowflake default before it, as
 * the step reads it (legacyUnsetSqlPinTarget).
 */
export async function unsetSqlRanOnAt(tx: ConfigReader, orgId: string, versionId: string) {
  const then = await unsetSqlConnectionAt(tx, orgId, versionId);
  if (then.ranOn === undefined || then.ranOn.type === 'snowflake' || then.version === null) return then.ranOn;
  if (await takenAfterOneTimePin(tx, versionId)) return then.ranOn;
  const { lastSnowflakeDefault, orgConfigHistory } = await import('@/lib/org-config/store');
  const id = lastSnowflakeDefault(orgId, await orgConfigHistory(tx, orgId, then.version + 1));
  return id === null ? null : { id, type: 'snowflake' as const };
}

/**
 * A restored widget with SQL and no connection, bound to `ranOn`, the default it ran on when its
 * snapshot was taken. Scoped as any snapshot connection, unless that id is now another engine or
 * gone: bound to one under that id, its SQL could run in the wrong dialect, so it is left unbound
 * as `unbound:<type>:<id>` with a warning. Null (a Snowflake default no record names): unbound
 * as `unbound:snowflake:warehouse`, as the one-time pin leaves it.
 */
function pinRestoredUnsetWidget(
  w: DashboardWidget,
  ranOn: { id: string; type: string } | null,
  connections: PortableConnection[],
): ReturnType<typeof scopeWidgetConnection> {
  if (ranOn === null) {
    return {
      connectionId: `${UNBOUND_CONNECTION_PREFIX}snowflake:${LEGACY_WAREHOUSE_CONNECTION_ID}`,
      dataSource: w.data_source ?? null,
      warning: {
        widget: w.title ?? `${w.type} widget`,
        kind: 'connection-unbound',
        detail: `names no connection, and no Snowflake connection it ran on is known: left unbound, so it won't refresh. Recreate the widget on one of this org's connections`,
      },
    };
  }
  const now = connections.find((c) => c.id === ranOn.id);
  if (!now) {
    const scoped = scopeWidgetConnection({ title: w.title, type: w.type, dataSource: w.data_source ?? null, connectionId: ranOn.id }, connections, 'restore');
    return { ...scoped, connectionId: `${UNBOUND_CONNECTION_PREFIX}${ranOn.type}:${ranOn.id}` };
  }
  if (now.type !== ranOn.type) {
    return {
      connectionId: `${UNBOUND_CONNECTION_PREFIX}${ranOn.type}:${ranOn.id}`,
      dataSource: w.data_source ?? null,
      warning: {
        widget: w.title ?? `${w.type} widget`,
        kind: 'connection-unbound',
        detail: `names no connection, so it ran on the default when this version was saved, "${ranOn.id}" (${ranOn.type}), which is now ${now.type}: left unbound, so it won't refresh. Recreate the widget on one of this org's connections`,
      },
    };
  }
  return scopeWidgetConnection({ title: w.title, type: w.type, dataSource: w.data_source ?? null, connectionId: ranOn.id }, connections, 'restore');
}

export interface RestoreResult {
  activeVersionId: string;
  safetyVersionId: string | null;
  /** Widgets whose snapshot connection isn't an enabled connection of the org: restored unbound. */
  warnings: PortabilityWarning[];
}

export async function restoreDashboardVersion(
  dashboardId: string,
  targetVersionId: string,
  actingUserId: string,
  orgId: string,
): Promise<RestoreResult | null> {
  const [target] = await db
    .select()
    .from(dashboardVersions)
    .where(and(
      eq(dashboardVersions.id, targetVersionId),
      eq(dashboardVersions.dashboardId, dashboardId),
    ));

  if (!target) return null;

  const targetSnapshot = target.snapshot as DashboardSnapshot;

  // The restore puts each widget back under its snapshot id, which snapshotsEqual and the
  // version diff key on. If another dashboard holds one of those ids, the insert fails on
  // dashboard_widgets_pkey on every try, so refuse before writing anything. A new id
  // would leave the live state unequal to the version marked active. The dashboard's own
  // widgets are replaced in the swap, so only another dashboard's count.
  const takenWidgetNames = async (): Promise<string[]> => {
    const snapshotIds = targetSnapshot.widgets.map((w) => w.id);
    const holders = snapshotIds.length > 0
      ? await db
          .select({ id: dashboardWidgets.id, dashboardId: dashboardWidgets.dashboardId })
          .from(dashboardWidgets)
          .where(inArray(dashboardWidgets.id, snapshotIds))
      : [];
    const taken = new Set(holders.filter((h) => h.dashboardId !== dashboardId).map((h) => h.id));
    return targetSnapshot.widgets.filter((w) => taken.has(w.id)).map((w) => w.title || `${w.type} widget`);
  };
  const takenBefore = await takenWidgetNames();
  if (takenBefore.length > 0) throw new VersionWidgetsTakenError(target.versionNumber, takenBefore);

  // A snapshot may name a connection the org has since disabled or removed, or another org's one
  // a pre-W.8 import stored: only an enabled one of this org stays bound. A config
  // that doesn't validate binds nothing, as an import; restoring again after it's fixed rebinds.
  // Any other failure (DB, secret store) refuses before anything is written: an unbound widget
  // stays unbound once the read recovers.
  const connections = targetSnapshot.widgets.length > 0
    ? await listPortableConnections(orgId).catch((error) => {
        if (!(error instanceof OrgConfigError)) throw new ConnectionsUnreadableError(error);
        console.warn('[dashboard-restore] connections config invalid:', error.message);
        return [];
      })
    : [];

  // If the live state differs from the currently-active version's snapshot, the
  // user has uncommitted manual edits — capture them as a "user" safety version
  // before we overwrite. Otherwise there is nothing to save, so we skip.
  const [dashboardRow] = await db
    .select({ activeVersionId: dashboards.activeVersionId })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));

  let safetyVersionId: string | null = null;
  if (dashboardRow?.activeVersionId) {
    const [activeRow] = await db
      .select({ snapshot: dashboardVersions.snapshot })
      .from(dashboardVersions)
      .where(eq(dashboardVersions.id, dashboardRow.activeVersionId));

    const liveSnapshot = await buildDashboardSnapshot(dashboardId, orgId);
    const activeSnapshot = activeRow?.snapshot as DashboardSnapshot | undefined;

    if (liveSnapshot && activeSnapshot && !snapshotsEqual(liveSnapshot, activeSnapshot)) {
      // A restore that failed after its capture leaves the live state as it was:
      // a retry finds it already saved rather than adding a copy each time.
      const [lastSafety] = await db
        .select({ id: dashboardVersions.id, snapshot: dashboardVersions.snapshot })
        .from(dashboardVersions)
        .where(and(eq(dashboardVersions.dashboardId, dashboardId), eq(dashboardVersions.changeSummary, RESTORE_SAFETY_SUMMARY)))
        .orderBy(desc(dashboardVersions.versionNumber))
        .limit(1);
      safetyVersionId = lastSafety && snapshotsEqual(liveSnapshot, lastSafety.snapshot as DashboardSnapshot)
        ? lastSafety.id
        : await createDashboardVersion({
            dashboardId,
            orgId,
            authorKind: 'user',
            authorUserId: actingUserId,
            changeSummary: RESTORE_SAFETY_SUMMARY,
            snapshot: liveSnapshot,
            setActive: false,
            protectVersionId: targetVersionId,
          });
    }
  }

  const scoped = targetSnapshot.widgets.map((w) => scopeWidgetConnection(
    { title: w.title, type: w.type, dataSource: w.data_source ?? null, connectionId: snapshotWidgetConnectionId(w) },
    connections,
    'restore',
  ));

  // A snapshot an older build took, or of widgets a manifest imported naming none, may store no
  // connection for a widget with SQL: it ran on the default of then. A save that moves the default
  // pins live rows to the outgoing one (pinUnsetSavedSql), not snapshots, so restored as null it
  // would run on the new default, maybe another engine.
  const unsetSql = targetSnapshot.widgets.map(snapshotHasUnsetSql);

  // Replace live widgets + dashboard fields with the target snapshot, in one
  // transaction: a write failing midway (a dropped connection, another replica
  // taking a widget id since the check above) must not leave the dashboard empty
  // with activeVersionId unchanged, which a later restore would read as nothing
  // to capture.
  let activeVersionId = targetVersionId;
  await db.transaction(async (tx) => {
    let pinned = false;
    if (unsetSql.some(Boolean)) {
      // Under the save lock, taken before any widget row: a save moving the default either committed
      // first, and is read here, or waits and pins the rows this inserts.
      const { SAVE_LOCK_KEY } = await import('@/lib/org-config/store');
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      const ranOn = await unsetSqlRanOnAt(tx, orgId, targetVersionId);
      const { ranOn: now } = await unsetSqlConnectionAt(tx, orgId);
      // Unknown (no default then, or a version this build can't read): left as it was, on the default.
      if (ranOn !== undefined && !(ranOn && now?.id === ranOn.id && now.type === ranOn.type)) {
        targetSnapshot.widgets.forEach((w, i) => {
          if (unsetSql[i]) scoped[i] = pinRestoredUnsetWidget(w, ranOn, connections);
        });
        pinned = true;
      }
    }

    await tx.delete(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, dashboardId));

    if (targetSnapshot.widgets.length > 0) {
      await tx.insert(dashboardWidgets).values(
        targetSnapshot.widgets.map((w, i) => ({
          id: w.id,
          dashboardId,
          type: w.type,
          title: w.title,
          config: w.config,
          position: w.position,
          datasetId: w.dataset_id,
          query: w.query,
          queryParams: w.query_params,
          dataSource: scoped[i].dataSource,
          connectionId: scoped[i].connectionId,
          sortOrder: w.sort_order,
        })),
      );
    }

    await tx
      .update(dashboards)
      .set({
        title: targetSnapshot.dashboard.title,
        description: targetSnapshot.dashboard.description,
        layoutConfig: targetSnapshot.dashboard.layout_config,
        filterDefinitions: targetSnapshot.dashboard.filter_definitions,
        filterValues: targetSnapshot.dashboard.filter_values,
        thumbnail: targetSnapshot.dashboard.thumbnail,
        activeVersionId: targetVersionId,
        updatedAt: new Date(),
      })
      .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));

    // Pinned, the live state is no longer the target's snapshot, which stores null: recorded as a
    // version of its own, so the next restore or certification finds it in the history.
    if (pinned) {
      activeVersionId = (await createDashboardVersion({
        tx,
        dashboardId,
        orgId,
        authorKind: 'user',
        authorUserId: actingUserId,
        changeSummary: `Restored version ${target.versionNumber}, its SQL with no connection pinned to the one it ran on`,
        restoredFromVersionId: targetVersionId,
        protectVersionId: targetVersionId,
      })) ?? targetVersionId;
    }
  }).catch(async (error: unknown) => {
    // Another replica took a snapshot widget id after the check above: answer as the check does,
    // naming the widgets (the transaction rolled back, so look them up again).
    if (!isWidgetKeyClash(error)) throw error;
    const taken = await takenWidgetNames();
    if (taken.length === 0) throw error;
    throw new VersionWidgetsTakenError(target.versionNumber, taken);
  });

  return { activeVersionId, safetyVersionId, warnings: scoped.flatMap((s) => (s.warning ? [s.warning] : [])) };
}

/**
 * The version that holds the dashboard's live state, creating one if needed.
 * Agent runs version every change, but hand edits through the widget and
 * dashboard routes don't, so the live state may not be in the history yet.
 * Used to pin a certification to a version.
 */
export async function ensureVersionForLiveState(dashboardId: string, actingUserId: string, orgId: string): Promise<string | null> {
  const live = await buildDashboardSnapshot(dashboardId, orgId);
  if (!live) return null;

  const [dashboardRow] = await db
    .select({ activeVersionId: dashboards.activeVersionId })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  let activeSnapshot: DashboardSnapshot | null = null;
  if (dashboardRow?.activeVersionId) {
    const [activeRow] = await db
      .select({ snapshot: dashboardVersions.snapshot })
      .from(dashboardVersions)
      .where(eq(dashboardVersions.id, dashboardRow.activeVersionId));
    activeSnapshot = (activeRow?.snapshot as DashboardSnapshot | undefined) ?? null;
    if (activeSnapshot && snapshotsEqual(live, activeSnapshot)) return dashboardRow.activeVersionId;
  }

  return createDashboardVersion({
    dashboardId,
    orgId,
    authorKind: 'user',
    authorUserId: actingUserId,
    snapshot: live,
    previousSnapshot: activeSnapshot,
  });
}
