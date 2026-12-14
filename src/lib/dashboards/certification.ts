/**
 * Server side of dashboard certification: the content hash a certification is
 * pinned to, revocation when the dashboard changes, the pre-audit that briefs
 * the reviewer, and loading reviews for the API.
 *
 * Flow: the owner clicks Certify → POST /api/dashboards/[id]/certify starts a
 * review run in the dashboard's session (src/lib/agent/certification-prompt.ts)
 * → the reviewer ends with `submit_certification_review`, which enforces the
 * blocking rules (./certification-audit.ts) and stores the result → the review
 * card in the chat sidebar shows it, and on a pass asks the owner whether to
 * certify → POST /api/dashboards/[id]/certify/confirm certifies AND publishes.
 */
import { and, desc, eq, inArray, isNotNull, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { dashboardCertificationReviews, dashboards, dashboardVersions, dashboardWidgets, runs } from '@/lib/db/schema';
import { ensureVersionForLiveState, snapshotHasUnsetSql, snapshotWidgetConnectionId, unsetSqlRanOnAt } from '@/lib/dashboard/version-manager';
import { coerceWidgetDataSource, widgetSqlSource } from '@/lib/dashboards/data-sources';
import { executeValidateDashboardWidgets } from '@/lib/agent/tools/dashboard';
import type { CertificationLapse, CertificationStaleness, ChartConfig, DashboardFilterDefinition, DashboardSnapshot } from '@/types';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { RunConnections } from '@/lib/warehouse/run-connections';
import { savedSqlDialects } from '@/lib/warehouse/saved-sql';
import {
  certificationContentHash,
  certificationContentHashBeforeConnections,
  certificationDiff,
  certifyBlocker,
  complexitySignals,
  coveredConnection,
  extractTableRefs,
  priorStanding,
  widgetCertificationHash,
  widgetCertificationHashBeforeConnections,
  type CertifiableWidget,
  type PriorReview,
} from './certification-audit';
import { unboundRangeStatements, widgetSqlStatements, type WidgetSqlStatement } from './widget-lint';
import { granularityQueries } from './granularity';
import { titleTimeframe } from './time-range';
import type {
  CertificationLoopDTO,
  CertificationLoopStopReason,
  CertificationPreAuditWidget,
  CertificationReviewDTO,
  CertificationReviewStatus,
} from './certification-types';
import { MAX_FIX_ROUNDS } from './certification-types';
import { getCatalogScope } from '@/lib/org-config/catalog';
import { getRecertifyAfterDays, isRecertificationDue, recertificationDueAt } from './recertification';

/**
 * What certification reads and revokes with: db, or the transaction of a
 * caller that changed widgets in it (the unbind), which sees its own
 * writes and commits the revocation with them.
 */
type CertificationDb = Pick<Parameters<Parameters<typeof db.transaction>[0]>[0], 'select' | 'update' | 'execute'>;

/** What a certification hash is computed from, as the dashboard stands. */
interface CertifiableContent {
  title: string;
  filterDefinitions: DashboardFilterDefinition[];
  widgets: CertifiableWidget[];
}

async function loadCertifiableContent(dashboardId: string, orgId: string, q: CertificationDb = db): Promise<CertifiableContent | null> {
  const [dashboard] = await q
    .select({ title: dashboards.title, filterDefinitions: dashboards.filterDefinitions })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  if (!dashboard) return null;
  const widgets = await q.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, dashboardId));
  return { title: dashboard.title, filterDefinitions: (dashboard.filterDefinitions ?? []) as DashboardFilterDefinition[], widgets };
}

export async function computeCertificationContentHash(dashboardId: string, orgId: string): Promise<string | null> {
  const content = await loadCertifiableContent(dashboardId, orgId);
  return content && certificationContentHash(content.widgets, content.filterDefinitions, content.title);
}

/**
 * Whether the dashboard as it stands is what `storedHash` certified, pinned to
 * `certified`'s version. A hash stored before the hash covered bound
 * connections left them out: it still holds when every widget's SQL
 * runs on the connection it ran on in that version, so moving a widget to
 * another connection drops it, but no certification of an unmoved widget is
 * lost. A widget the version stores no connection for, since bound to the one
 * it ran on (widgetsRanOn), is hashed as the version holds it.
 */
async function holdsCertifiedContent(certified: CertifiedVersionRef, storedHash: string, q: CertificationDb = db): Promise<boolean> {
  const content = await loadCertifiableContent(certified.id, certified.orgId, q);
  if (!content) return false;
  const hashes = (widgets: CertifiableWidget[]) => ({
    now: certificationContentHash(widgets, content.filterDefinitions, content.title),
    before: certificationContentHashBeforeConnections(widgets, content.filterDefinitions, content.title),
  });
  // Matched with a bound connection in it, the stored hash names every one.
  const live = hashes(content.widgets);
  if (live.now === storedHash && live.now !== live.before) return true;

  const version = await loadCertifiedContent(certified, q);
  const widgets = content.widgets.map((w) => (
    version?.widgetsRanOn[w.id]?.connection === coveredConnection(w) ? { ...w, connectionId: null } : w
  ));
  const { now, before } = hashes(widgets);
  if (now !== storedHash && before !== storedHash) return false;
  if (now === storedHash && now !== before) return true;
  // Otherwise it may be one stored before that left out connections its widgets
  // have since moved off, to 'warehouse' or none included: the version tells.
  return widgets.every((w) => holdsConnection(version, w, now === storedHash));
}

/**
 * Whether widget `w` runs where `version` ran it, for a hash that left bound
 * connections out. `matchesAsHashedNow`: the stored hash is the one computed
 * now, which counts when nothing tells (no version, or a widget it lacks).
 */
function holdsConnection(version: CertifiedContent | null, w: CertifiableWidget, matchesAsHashedNow: boolean): boolean {
  if (!version || !Object.hasOwn(version.widgetConnections, w.id)) return matchesAsHashedNow;
  const live = coveredConnection(w);
  return version.widgetConnections[w.id] === live || version.widgetsRanOn[w.id]?.connection === live;
}

export async function currentDashboardTitle(dashboardId: string, orgId: string): Promise<string | null> {
  const [row] = await db.select({ title: dashboards.title }).from(dashboards).where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  return row?.title ?? null;
}

/**
 * Drop a review-backed certification once the dashboard no longer matches what
 * was reviewed. Call after anything that can change widgets or filters.
 * Certifications that predate reviews (no stored hash) are left alone.
 * `q`: the transaction that changed the widgets, if any, read and revoked in.
 * Returns true when it revoked.
 */
export async function revokeCertificationIfChanged(dashboardId: string, orgId: string, q: CertificationDb = db): Promise<boolean> {
  const [row] = await q
    .select({
      certifiedBy: dashboards.certifiedBy,
      certifiedContentHash: dashboards.certifiedContentHash,
      certifiedAt: dashboards.certifiedAt,
      certifiedVersionId: dashboards.certifiedVersionId,
    })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  if (!row?.certifiedBy || !row.certifiedContentHash) return false;

  const certified = { id: dashboardId, orgId, certifiedAt: row.certifiedAt, certifiedVersionId: row.certifiedVersionId };
  if (await holdsCertifiedContent(certified, row.certifiedContentHash, q)) return false;

  await q
    .update(dashboards)
    .set(CERTIFICATION_CLEARED)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  return true;
}

/** Dashboard columns that make it certified, cleared. Publishing is left as is. */
export const CERTIFICATION_CLEARED = {
  certifiedBy: null,
  certifiedAt: null,
  certifiedReviewId: null,
  certifiedContentHash: null,
  certifiedVersionId: null,
} as const;

/**
 * For an uncertified dashboard that has a certified version: what changed
 * since it. Null when the dashboard is certified, was never certified, or the
 * certifying review predates per-widget hashes.
 */
export async function loadCertificationLapse(dashboardId: string, orgId: string): Promise<CertificationLapse | null> {
  const [dashboard] = await db
    .select({ certifiedBy: dashboards.certifiedBy, title: dashboards.title, filterDefinitions: dashboards.filterDefinitions })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  if (!dashboard || dashboard.certifiedBy) return null;

  const [version] = await db
    .select({ id: dashboardVersions.id, versionNumber: dashboardVersions.versionNumber, certifiedReviewId: dashboardVersions.certifiedReviewId })
    .from(dashboardVersions)
    .where(and(eq(dashboardVersions.dashboardId, dashboardId), isNotNull(dashboardVersions.certifiedReviewId)))
    .orderBy(desc(dashboardVersions.versionNumber))
    .limit(1);
  if (!version?.certifiedReviewId) return null;

  const [review] = await db
    .select({ preAudit: dashboardCertificationReviews.preAudit, dashboardTitle: dashboardCertificationReviews.dashboardTitle })
    .from(dashboardCertificationReviews)
    .where(eq(dashboardCertificationReviews.id, version.certifiedReviewId));
  const certifiedHashes = Object.fromEntries((review?.preAudit ?? []).map((f) => [f.widget_id, f.widget_hash]));
  if (!review || Object.values(certifiedHashes).some((h) => !h)) return null;

  const filterDefs = (dashboard.filterDefinitions ?? []) as DashboardFilterDefinition[];
  const widgets = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, dashboardId));
  // A review stored before the hash covered bound connections holds
  // each widget's hash without them: whether a widget it matches is unchanged
  // is told by the certified version, as in holdsCertifiedContent.
  const liveHashes: Record<string, string> = Object.fromEntries(widgets.map((w) => [w.id, widgetCertificationHash(w, filterDefs)]));
  const matched = widgets.filter((w) => {
    const stored = certifiedHashes[w.id];
    const before = widgetCertificationHashBeforeConnections(w, filterDefs);
    return stored !== undefined && (liveHashes[w.id] === stored ? liveHashes[w.id] === before : before === stored);
  });
  const certified = matched.length > 0
    ? await loadCertifiedContent({ id: dashboardId, orgId, certifiedAt: null, certifiedVersionId: version.id })
    : null;
  for (const w of matched) {
    const stored = certifiedHashes[w.id] as string;
    // Any value but the stored hash counts the widget as changed.
    liveHashes[w.id] = holdsConnection(certified, w, liveHashes[w.id] === stored) ? stored : `moved:${liveHashes[w.id]}`;
  }
  const diff = certificationDiff(
    { title: review.dashboardTitle, widgetHashes: certifiedHashes as Record<string, string> },
    { title: dashboard.title, widgetHashes: liveHashes },
  );
  return { version_number: version.versionNumber, ...diff };
}

type StalenessDashboard = Pick<
  typeof dashboards.$inferSelect,
  'id' | 'orgId' | 'certifiedBy' | 'certifiedAt' | 'certifiedVersionId' | 'title' | 'filterDefinitions'
>;

type StalenessWidget = typeof dashboardWidgets.$inferSelect;

/**
 * For a certified dashboard: what changed in its certified content since the
 * certified version, and whether the certification has come due. Null when
 * the dashboard isn't certified. Takes the dashboard and widget rows the
 * caller already loaded, and keeps what the certified version vouches for in
 * memory: the dashboard page polls GET every few seconds.
 */
export async function loadCertificationStaleness(
  dashboard: StalenessDashboard,
  widgets: StalenessWidget[],
  now: Date = new Date(),
): Promise<CertificationStaleness | null> {
  if (!dashboard.certifiedBy) return null;

  const [afterDays, edited] = await Promise.all([
    getRecertifyAfterDays(dashboard.orgId),
    loadEditsSinceCertification(dashboard, widgets),
  ]);
  const dueAt = dashboard.certifiedAt && recertificationDueAt(dashboard.certifiedAt, afterDays);
  return {
    edited,
    recertify_due_at: dueAt ? dueAt.toISOString() : null,
    recertify_due: isRecertificationDue(dashboard.certifiedAt, afterDays, now),
  };
}

/**
 * What a certified version vouches for: its title, each widget's certification
 * hash, and the connection each widget's hash names (coveredConnection).
 * widgetsRanOn: for a widget with SQL the version stores no connection for,
 * the connection it ran on (coveredConnection's form) and its hash bound
 * there. A save that moves the default, the one-time pin and a restore of the
 * version bind the live row to it (pinUnsetSavedSql), which is no move.
 */
interface CertifiedContent {
  versionNumber: number;
  title: string;
  widgetHashes: Record<string, string>;
  widgetConnections: Record<string, string | null>;
  widgetsRanOn: Record<string, { connection: string; hash: string }>;
}

/** The dashboard fields that find its certified version. */
type CertifiedVersionRef = Pick<StalenessDashboard, 'id' | 'orgId' | 'certifiedAt' | 'certifiedVersionId'>;

// Versions are never edited or deleted (only their certified mark changes), so
// an entry never goes stale. Keyed by org, dashboard and version id; bounded,
// oldest first out.
const CERTIFIED_CONTENT_CACHE_MAX = 500;
const certifiedContentCache = new Map<string, CertifiedContent>();

/** Test-only seam over the module's in-memory state. */
export const certificationForTests = {
  /** Forgets every cached certified version. */
  reset(): void {
    certifiedContentCache.clear();
  },
};

/**
 * The certified version is the one the certification is pinned to; a
 * certification from before pinning falls back to the newest version saved by
 * the time it was made.
 */
async function loadCertifiedContent(dashboard: CertifiedVersionRef, q: CertificationDb = db): Promise<CertifiedContent | null> {
  const dashboardId = dashboard.id;
  let versionId = dashboard.certifiedVersionId;
  if (!versionId && dashboard.certifiedAt) {
    const [newest] = await q
      .select({ id: dashboardVersions.id })
      .from(dashboardVersions)
      .where(and(eq(dashboardVersions.dashboardId, dashboardId), lte(dashboardVersions.createdAt, dashboard.certifiedAt)))
      .orderBy(desc(dashboardVersions.versionNumber))
      .limit(1);
    versionId = newest?.id ?? null;
  }
  if (!versionId) return null;

  const key = `${dashboard.orgId}:${dashboardId}:${versionId}`;
  const cached = certifiedContentCache.get(key);
  if (cached) return cached;

  const [version] = await q
    .select({ versionNumber: dashboardVersions.versionNumber, snapshot: dashboardVersions.snapshot })
    .from(dashboardVersions)
    .where(and(eq(dashboardVersions.id, versionId), eq(dashboardVersions.dashboardId, dashboardId)));
  if (!version) return null;

  const certified = version.snapshot as DashboardSnapshot;
  const certifiedFilters = certified.dashboard.filter_definitions ?? [];
  const widgets: CertifiableWidget[] = certified.widgets.map((w) => (
    { id: w.id, type: w.type, title: w.title, config: w.config, query: w.query, queryParams: w.query_params, dataSource: w.data_source ?? null, connectionId: snapshotWidgetConnectionId(w) }
  ));
  const unset = new Set(certified.widgets.filter(snapshotHasUnsetSql).map((w) => w.id));
  // Never changes for a version: the org config versions and the one-time pin it is read from are history.
  const ranOn = unset.size > 0 ? (await unsetSqlRanOnAt(q, dashboard.orgId, versionId))?.id : undefined;
  const widgetsRanOn = Object.fromEntries(widgets.flatMap((w) => {
    if (!unset.has(w.id) || ranOn === undefined) return [];
    const bound = { ...w, connectionId: ranOn };
    const connection = coveredConnection(bound);
    return connection === null ? [] : [[w.id, { connection, hash: widgetCertificationHash(bound, certifiedFilters) }]];
  }));
  const content: CertifiedContent = {
    versionNumber: version.versionNumber,
    title: certified.dashboard.title,
    widgetHashes: Object.fromEntries(widgets.map((w) => [w.id, widgetCertificationHash(w, certifiedFilters)])),
    widgetConnections: Object.fromEntries(widgets.map((w) => [w.id, coveredConnection(w)])),
    widgetsRanOn,
  };
  // Read in a caller's transaction, it may rest on a config version that transaction wrote and may roll back.
  if (q !== db) return content;
  const oldest = certifiedContentCache.size >= CERTIFIED_CONTENT_CACHE_MAX ? certifiedContentCache.keys().next().value : undefined;
  if (oldest !== undefined) certifiedContentCache.delete(oldest);
  certifiedContentCache.set(key, content);
  return content;
}

async function loadEditsSinceCertification(
  dashboard: StalenessDashboard,
  widgets: StalenessWidget[],
): Promise<CertificationLapse | null> {
  const certified = await loadCertifiedContent(dashboard);
  if (!certified) return null;

  const filterDefs = dashboard.filterDefinitions ?? [];
  const certifiedHashes = { ...certified.widgetHashes };
  for (const w of widgets) {
    const ran = certified.widgetsRanOn[w.id];
    if (ran && ran.connection === coveredConnection(w)) certifiedHashes[w.id] = ran.hash;
  }
  const diff = certificationDiff(
    { title: certified.title, widgetHashes: certifiedHashes },
    { title: dashboard.title, widgetHashes: Object.fromEntries(widgets.map((w) => [w.id, widgetCertificationHash(w, filterDefs)])) },
  );
  const changed = diff.changed_widgets + diff.added_widgets + diff.removed_widgets > 0 || diff.title_changed;
  return changed ? { version_number: certified.versionNumber, ...diff } : null;
}

/**
 * Why a standing certification of the current content stops `review` from
 * certifying again, as certifyBlocker's inputs. `alreadyCertified`: it hasn't
 * come due, so certifying again would add nothing. `renewalNeedsNewReview`:
 * it has come due and the review ran before that. A due certification is
 * renewed only by a review run once it is due: neither the review it was made
 * from nor one run during its period has checked anything since. `orgId` is
 * the dashboard's: its period is that org's.
 */
export async function certificationStanding(
  dashboard: { certifiedBy: string | null; certifiedAt: Date | null; certifiedContentHash: string | null },
  currentHash: string | null,
  review: { createdAt: Date },
  orgId: string,
  now: Date = new Date(),
): Promise<{ alreadyCertified: boolean; renewalNeedsNewReview: boolean }> {
  if (!dashboard.certifiedBy || dashboard.certifiedContentHash !== currentHash) {
    return { alreadyCertified: false, renewalNeedsNewReview: false };
  }
  const dueAt = dashboard.certifiedAt && recertificationDueAt(dashboard.certifiedAt, await getRecertifyAfterDays(orgId));
  if (!dueAt || dueAt.getTime() > now.getTime()) return { alreadyCertified: true, renewalNeedsNewReview: false };
  return { alreadyCertified: false, renewalNeedsNewReview: review.createdAt.getTime() < dueAt.getTime() };
}

/**
 * Certify the dashboard on a passing review, pinned to the version that holds
 * the reviewed state (created if hand edits left it out of the history).
 * Certifying also publishes. The caller has checked the review passed and
 * still matches the dashboard.
 */
export async function certifyDashboard(
  dashboardId: string,
  review: { id: string; contentHash: string },
  userId: string,
  orgId: string,
): Promise<{ certifiedAt: Date; versionId: string | null }> {
  const versionId = await ensureVersionForLiveState(dashboardId, userId, orgId);
  if (versionId) {
    await db
      .update(dashboardVersions)
      .set({ certifiedReviewId: review.id })
      .where(and(eq(dashboardVersions.id, versionId), eq(dashboardVersions.dashboardId, dashboardId)));
  }
  const now = new Date();
  await db
    .update(dashboards)
    .set({
      certifiedBy: userId,
      certifiedAt: now,
      certifiedReviewId: review.id,
      certifiedContentHash: review.contentHash,
      certifiedVersionId: versionId,
      viewAccess: 'public',
      updatedAt: now,
    })
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  return { certifiedAt: now, versionId };
}

/**
 * Remove a certification by hand (Uncertify). Unlike a revocation by edit, the
 * owner or an admin is saying the certified content is no longer trusted, so
 * the version loses its certified mark too and restoring it won't re-certify.
 */
export async function uncertifyDashboard(dashboardId: string, orgId: string): Promise<void> {
  const [row] = await db
    .select({ certifiedVersionId: dashboards.certifiedVersionId })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  if (row?.certifiedVersionId) {
    await db
      .update(dashboardVersions)
      .set({ certifiedReviewId: null })
      .where(and(eq(dashboardVersions.id, row.certifiedVersionId), eq(dashboardVersions.dashboardId, dashboardId)));
  }
  await db.update(dashboards).set(CERTIFICATION_CLEARED).where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
}

/**
 * After a restore: if the restored version was certified and the dashboard
 * now matches what that review vouched for, the certification comes back. An
 * edit only revoked it because the content moved away from that version.
 * Its re-certification period runs from that review, not from the restore:
 * nothing was checked again, so a restore must not renew a due certification.
 * Returns true when it re-certified.
 */
export async function recertifyRestoredVersion(dashboardId: string, versionId: string, orgId: string): Promise<boolean> {
  const [version] = await db
    .select({ certifiedReviewId: dashboardVersions.certifiedReviewId })
    .from(dashboardVersions)
    .where(and(eq(dashboardVersions.id, versionId), eq(dashboardVersions.dashboardId, dashboardId)));
  if (!version?.certifiedReviewId) return false;

  const [review] = await db
    .select({
      id: dashboardCertificationReviews.id,
      status: dashboardCertificationReviews.status,
      contentHash: dashboardCertificationReviews.contentHash,
      requestedBy: dashboardCertificationReviews.requestedBy,
      createdAt: dashboardCertificationReviews.createdAt,
      completedAt: dashboardCertificationReviews.completedAt,
    })
    .from(dashboardCertificationReviews)
    .where(eq(dashboardCertificationReviews.id, version.certifiedReviewId));
  if (review?.status !== 'passed') return false;
  if (!(await holdsCertifiedContent({ id: dashboardId, orgId, certifiedAt: null, certifiedVersionId: versionId }, review.contentHash))) return false;

  const now = new Date();
  await db
    .update(dashboards)
    .set({
      // Only the owner can request a review and certify, so the requester is
      // the certifier.
      certifiedBy: review.requestedBy,
      // The original certifiedAt was cleared on revocation. The review ended
      // no later than it, so the period never outlasts the original one.
      certifiedAt: review.completedAt ?? review.createdAt,
      certifiedReviewId: review.id,
      certifiedContentHash: review.contentHash,
      certifiedVersionId: versionId,
      viewAccess: 'public',
      updatedAt: now,
    })
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  return true;
}

/** Best-effort wrapper for mutation paths: a failed check must not fail the edit. */
export async function revokeCertificationIfChangedSafe(dashboardId: string, orgId: string): Promise<void> {
  try {
    await revokeCertificationIfChanged(dashboardId, orgId);
  } catch (err) {
    console.error(`[certification] Revocation check failed for dashboard ${dashboardId}:`, err);
  }
}

/**
 * Run every widget and gather the deterministic facts the reviewer is briefed
 * with and the submit tool enforces. Stored on the review row.
 */
export async function buildCertificationPreAudit(
  dashboardId: string,
  snowflakeConn: SnowflakeClient | null,
  orgId: string,
  /** connectionId: the connection snowflakeConn is (the run's default, W.8). */
  log?: { userId: string; runId: string; connectionId?: string },
  /** The run's connections (W.9): widgets on another engine run on their own (executeValidateDashboardWidgets). */
  connections?: RunConnections,
): Promise<CertificationPreAuditWidget[]> {
  const [dashboard] = await db
    .select({ filterDefinitions: dashboards.filterDefinitions })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  const filterDefs = (dashboard?.filterDefinitions ?? []) as DashboardFilterDefinition[];
  const widgets = await db
    .select()
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, dashboardId))
    .orderBy(dashboardWidgets.sortOrder);
  // Every widget's checks re-run, settled or not: data can break a query
  // nobody edited. Only the reviewer's judgement carries between reviews.
  const validateLog = log && { orgId, userId: log.userId, purpose: 'certification' as const, dashboardId, runId: log.runId, connectionId: snowflakeConn?.connectionId ?? log.connectionId ?? null };
  const validation = connections
    ? await executeValidateDashboardWidgets({ dashboard_id: dashboardId }, snowflakeConn, orgId, validateLog, log?.connectionId, undefined, connections)
    : log?.connectionId === undefined
      ? await executeValidateDashboardWidgets({ dashboard_id: dashboardId }, snowflakeConn, orgId, validateLog)
      : await executeValidateDashboardWidgets({ dashboard_id: dashboardId }, snowflakeConn, orgId, validateLog, log.connectionId);
  const resultById = new Map(validation.results.map((r) => [r.widget_id, r]));
  const priorReviews = await loadPriorReviews(dashboardId);
  // As a refresh picks it: the query's connection, else (a chart whose SQL is only its grains) the widget's. Without
  // the run's connections every widget runs on the Snowflake client: the default's.
  const connectionOf = (w: (typeof widgets)[number]) => (connections ? (widgetSqlSource({ ...w, connectionId: w.connectionId ?? null })?.connectionId ?? w.connectionId) : null);
  // Each widget's tables are checked against the answer surface of the connection it runs on.
  const scopes = new Map(await Promise.all([...new Set(widgets.map(connectionOf))].map(async (id) => [id, await getCatalogScope(orgId, id)] as const)));
  // Each widget's SQL is read in the dialect of the connection it runs on. Without the run's
  // connections it is Snowflake SQL, as before.
  const dialectOf = connections ? await savedSqlDialects(orgId, connections.list) : () => 'snowflake' as const;

  return widgets.map((w) => {
    const source = coerceWidgetDataSource({ query: w.query, queryParams: w.queryParams, dataSource: w.dataSource });
    // Stored 'sql' sources (W.8) are SQL as legacy 'snowflake' ones are; the review reads both as 'snowflake'.
    const ds = source?.kind === 'sql' ? { ...source, kind: 'snowflake' as const } : source;
    const dialect = dialectOf(connectionOf(w));
    const scope = scopes.get(connectionOf(w))!;
    const result = resultById.get(w.id);
    // The query when there is one, plus each grain and the aggregate, as validation runs them: a chart
    // whose SQL is only its grains has tables and a range binding too. An inline chart's aggregate
    // isn't refreshed, so it isn't read.
    const chart = w.type === 'chart' && w.config ? (w.config as ChartConfig) : null;
    const grains = chart ? granularityQueries(chart) : [];
    const statements: WidgetSqlStatement[] = ds?.kind === 'snowflake'
      ? widgetSqlStatements(ds.query, w.type, w.config)
      : [
          ...grains.map((g) => ({ label: `granularity:${g.key}`, sql: g.query })),
          ...(chart?.aggregate?.query && (ds || grains.length > 0) ? [{ label: 'aggregate', sql: chart.aggregate.query }] : []),
        ];
    // Tables across every statement the widget re-runs, de-duplicated.
    const tables = [
      ...new Map(statements.flatMap((s) => extractTableRefs(s.sql, scope, dialect)).map((t) => [t.resolved, t])).values(),
    ];
    const widgetHash = widgetCertificationHash(w, filterDefs);
    return {
      widget_id: w.id,
      title: w.title ?? 'Untitled',
      type: w.type,
      widget_hash: widgetHash,
      prior: priorStanding(
        { id: w.id, hash: widgetHash, type: w.type, query: ds?.kind === 'snowflake' ? ds.query : null, config: w.config },
        priorReviews,
      ),
      source: !ds ? 'inline' : ds.kind,
      execution: {
        status: result?.status ?? 'skipped',
        ...(result?.row_count !== undefined ? { row_count: result.row_count } : {}),
        ...(result?.error ? { error: result.error } : {}),
      },
      lint: result?.warnings ?? [],
      tables,
      non_mart_tables: tables.filter((t) => !t.isMart).map((t) => t.resolved),
      complexity: ds?.kind === 'snowflake' ? complexitySignals(ds.query, dialect) : null,
      time_range: {
        title_timeframe: titleTimeframe(w.title),
        unbound_statements: unboundRangeStatements(statements, w.title, dialect),
      },
    };
  });
}

// ── Earlier reviews ─────────────────────────────────────────

const PRIOR_REVIEW_LOOKBACK = 20;

/** The dashboard's recent completed reviews, newest first. */
export async function loadPriorReviews(dashboardId: string): Promise<PriorReview[]> {
  return db
    .select({
      id: dashboardCertificationReviews.id,
      createdAt: dashboardCertificationReviews.createdAt,
      preAudit: dashboardCertificationReviews.preAudit,
      widgets: dashboardCertificationReviews.widgets,
      dashboardTitle: dashboardCertificationReviews.dashboardTitle,
      dashboardFindings: dashboardCertificationReviews.dashboardFindings,
    })
    .from(dashboardCertificationReviews)
    .where(and(
      eq(dashboardCertificationReviews.dashboardId, dashboardId),
      inArray(dashboardCertificationReviews.status, ['passed', 'changes_requested']),
    ))
    .orderBy(desc(dashboardCertificationReviews.createdAt))
    .limit(PRIOR_REVIEW_LOOKBACK);
}

/**
 * The dashboard's in-flight review, if any. A review left 'running' after its
 * run already ended — the pod died mid-run, or a cancel landed with no process
 * left to see it — would 409 every re-certify, so it is closed out here and
 * treated as absent.
 */
export async function getRunningReviewForDashboard(dashboardId: string) {
  const [row] = await db
    .select({
      id: dashboardCertificationReviews.id,
      runId: dashboardCertificationReviews.runId,
      runStatus: runs.status,
    })
    .from(dashboardCertificationReviews)
    .leftJoin(runs, eq(runs.id, dashboardCertificationReviews.runId))
    .where(and(
      eq(dashboardCertificationReviews.dashboardId, dashboardId),
      eq(dashboardCertificationReviews.status, 'running'),
    ))
    .orderBy(desc(dashboardCertificationReviews.createdAt))
    .limit(1);
  if (!row) return null;
  if (row.runStatus && ACTIVE_RUN_STATUSES.has(row.runStatus)) return { id: row.id, runId: row.runId };
  await db
    .update(dashboardCertificationReviews)
    .set({ status: 'incomplete', summary: 'The review run ended without a result.', completedAt: new Date() })
    .where(and(
      eq(dashboardCertificationReviews.id, row.id),
      eq(dashboardCertificationReviews.dashboardId, dashboardId),
      eq(dashboardCertificationReviews.status, 'running'),
    ));
  return null;
}

const ACTIVE_RUN_STATUSES = new Set(['pending', 'queued', 'running']);

/**
 * Close out a review whose run ended without a submitted result (the model
 * stopped early, the run failed or was cancelled). No-op once submitted.
 */
export async function markReviewIncompleteIfRunning(runId: string, reason: string): Promise<void> {
  await db
    .update(dashboardCertificationReviews)
    .set({ status: 'incomplete', summary: reason, completedAt: new Date() })
    .where(and(eq(dashboardCertificationReviews.runId, runId), eq(dashboardCertificationReviews.status, 'running')));
}

/** The dashboard's newest review of any status: only it may offer Certify. */
export async function latestCertificationReviewId(dashboardId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: dashboardCertificationReviews.id })
    .from(dashboardCertificationReviews)
    .where(eq(dashboardCertificationReviews.dashboardId, dashboardId))
    .orderBy(desc(dashboardCertificationReviews.createdAt))
    .limit(1);
  return row?.id ?? null;
}

export async function loadCertificationReview(
  dashboardId: string,
  reviewId: string,
  orgId: string,
): Promise<CertificationReviewDTO | null> {
  const [review] = await db
    .select()
    .from(dashboardCertificationReviews)
    .where(and(eq(dashboardCertificationReviews.id, reviewId), eq(dashboardCertificationReviews.dashboardId, dashboardId)));
  if (!review) return null;

  const [dashboard] = await db
    .select({
      certifiedReviewId: dashboards.certifiedReviewId,
      certifiedBy: dashboards.certifiedBy,
      certifiedAt: dashboards.certifiedAt,
      certifiedContentHash: dashboards.certifiedContentHash,
      orgId: dashboards.orgId,
    })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
  const [currentHash, latestId] = await Promise.all([
    computeCertificationContentHash(dashboardId, orgId),
    latestCertificationReviewId(dashboardId),
  ]);
  const isCurrent = currentHash === review.contentHash;

  return {
    id: review.id,
    dashboard_id: review.dashboardId,
    status: review.status as CertificationReviewStatus,
    summary: review.summary,
    dashboard_findings: review.dashboardFindings ?? [],
    widgets: review.widgets ?? [],
    fix_plan: review.fixPlan ?? null,
    created_at: review.createdAt.toISOString(),
    completed_at: review.completedAt?.toISOString() ?? null,
    is_current: isCurrent,
    certified: Boolean(dashboard?.certifiedBy) && dashboard?.certifiedReviewId === review.id,
    certify_blocker: certifyBlocker({
      status: review.status,
      isCurrent,
      isLatest: latestId === review.id,
      ...(dashboard
        ? await certificationStanding(dashboard, currentHash, review, dashboard.orgId)
        : { alreadyCertified: false, renewalNeedsNewReview: false }),
    }),
    loop: review.loopId ? await loadLoopState(review, dashboard?.orgId) : null,
  };
}

// `orgId` is the dashboard's: its fix runs run in the dashboard's session.
async function loadLoopState(
  review: typeof dashboardCertificationReviews.$inferSelect,
  orgId: string | undefined,
): Promise<CertificationLoopDTO> {
  const loopReviews = await db
    .select({
      id: dashboardCertificationReviews.id,
      round: dashboardCertificationReviews.round,
      widgets: dashboardCertificationReviews.widgets,
    })
    .from(dashboardCertificationReviews)
    .where(eq(dashboardCertificationReviews.loopId, review.loopId!));

  let fixing = false;
  if (review.fixRunId && !review.loopStopReason && orgId) {
    const [fixRun] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, review.fixRunId), eq(runs.orgId, orgId), inArray(runs.status, [...ACTIVE_RUN_STATUSES])));
    fixing = Boolean(fixRun);
  }

  return {
    round: review.round,
    max_rounds: MAX_FIX_ROUNDS,
    stop_reason: (review.loopStopReason as CertificationLoopStopReason | null) ?? null,
    superseded: loopReviews.some((r) => r.round > review.round),
    fixing,
    earlier_rounds: loopReviews
      .filter((r) => r.round < review.round)
      .sort((a, b) => a.round - b.round)
      .map((r) => ({
        round: r.round + 1,
        fixed: (r.widgets ?? [])
          .filter((w) => w.verdict === 'fail')
          .map((w) => ({ widget_id: w.widget_id, title: w.title, changes_numbers: Boolean(w.proposal && !w.proposal.optional && w.proposal.changes_numbers) })),
      })),
  };
}
