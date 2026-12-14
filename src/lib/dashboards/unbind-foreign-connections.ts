import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { dashboardWidgets, dataSteps, widgetConnectionUnbinds } from '@/lib/db/schema';
import { insertAuditEvents, type AuditEvent } from '@/lib/audit';
import { LEGACY_WAREHOUSE_CONNECTION_LABEL, orgConnections } from '@/lib/org-config/connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import { OrgConfigError, readStoredOrgConfig } from '@/lib/org-config/loader';
import type { OrgYaml } from '@/lib/org-config/schema';
import { SAVE_LOCK_KEY } from '@/lib/org-config/store';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import type { WidgetDataSource } from '@/types';
import { scopeWidgetConnection, type PortableConnection } from './portable';
import { UNBOUND_CONNECTION_PREFIX } from './unbound-connection';

// Server-only: import used to store a manifest's
// data_source.connectionId as-is, and duplicate and version restore re-stored
// whatever a widget named. So a widget can still name another org's
// connection (it runs there silently once its own org adds that id). Every
// writer now stores only the org's enabled connections (scopeWidgetConnection);
// this unbinds the rows stored before that name an id the org has no connection
// for, the same way a copy would: `unbound:<id>`, which never resolves. A
// widget on a disabled connection of its own org is left: it is the org's own,
// refresh fails naming it, and enabling the connection brings it back.
//
// Once per database, not at every start: from then on no writer stores such an
// id. Each widget it changes is recorded with the connection reference it held
// (app.widget_connection_unbinds, same transaction), and
// restoreUnboundWidgetConnections puts those back: the step can be undone
// (and the orgs it skipped are then never revisited).
//
// A widget's connection is certified content, so both revoke the
// certification of each dashboard whose widgets they changed, in the same
// transaction, and its audit event lists those dashboards.

/** The data_steps row of this step. */
export const UNBIND_FOREIGN_CONNECTIONS_STEP = 'dat-1711-unbind-widgets-off-org-enabled-connections';

/** Who the step's audit events name as the actor. */
export const UNBIND_FOREIGN_CONNECTIONS_ACTOR = 'system:dat-1711-unbind-widget-connections';

export interface OrgUnbound {
  orgId: string;
  /** Widgets unbound: on an id the org has no connection for. */
  foreign: number;
}

export type UnbindForeignConnectionsResult =
  | { status: 'already-done' }
  | {
    status: 'unbound' | 'dry-run';
    orgs: OrgUnbound[];
    widgets: number;
    /** Orgs whose widgets were left as stored: their connections can't be read. A later start revisits them. */
    skippedOrgs: string[];
    /** Only on a start after the first run: the skipped orgs whose connections read now, each revisited this once. */
    revisitedOrgs?: string[];
  };

/** The step's data_steps result. Counts, plus the ids of the orgs still to revisit. */
interface StepRecord {
  orgs?: number;
  widgets?: number;
  /** Orgs the first run skipped. */
  skippedOrgs?: number;
  /** Orgs still skipped: their connections couldn't be read yet. Missing from a row written before. */
  skippedOrgIds?: string[];
  /** Skipped orgs revisited since, and the widgets that unbound. */
  revisitedOrgs?: number;
  revisitedWidgets?: number;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface CandidateRow extends Record<string, unknown> {
  id: string;
  dashboard_id: string;
  org_id: string;
  type: string;
  title: string | null;
  connection_id: string | null;
  data_source: WidgetDataSource | null;
}

/** The connection fields of a widget the step reads and writes. */
interface WidgetConnectionFields {
  connectionId: string | null;
  dataSource: WidgetDataSource | null;
}

/** A 'sql' data source's own connectionId; null when it has none. */
const sourceConnectionId = (dataSource: WidgetDataSource | null): string | null => {
  const own = dataSource?.kind === 'sql' ? (dataSource as { connectionId?: unknown }).connectionId : undefined;
  return typeof own === 'string' ? own : null;
};

/**
 * What the record of one unbound widget holds: the connection reference of
 * each field before and after, and which fields changed. Connection ids only,
 * never the widget's SQL.
 */
export function unbindRecordOf(before: WidgetConnectionFields, after: WidgetConnectionFields) {
  const storedIn: string[] = [];
  if (before.connectionId !== after.connectionId) storedIn.push('connection_id');
  if (sourceConnectionId(before.dataSource) !== sourceConnectionId(after.dataSource)) storedIn.push('data_source.connectionId');
  return {
    storedIn,
    previousConnectionId: before.connectionId,
    previousSourceConnectionId: sourceConnectionId(before.dataSource),
    unboundConnectionId: after.connectionId,
    unboundSourceConnectionId: sourceConnectionId(after.dataSource),
  };
}

/**
 * The widget's connection fields with the record's previous reference put
 * back, or null when the widget no longer holds what the step wrote (someone
 * changed its connection since): the restore leaves it as is. The step only
 * ever changes connection_id and drops a 'sql' data source's connectionId, so
 * the rest of the widget, its SQL included, stays as it is now.
 */
export function restoredConnectionOf(
  record: ReturnType<typeof unbindRecordOf>,
  current: WidgetConnectionFields,
): WidgetConnectionFields | null {
  if (current.connectionId !== record.unboundConnectionId) return null;
  if (sourceConnectionId(current.dataSource) !== record.unboundSourceConnectionId) return null;
  let dataSource = current.dataSource;
  if (record.previousSourceConnectionId !== null) {
    if (dataSource?.kind !== 'sql') return null;
    dataSource = { ...dataSource, connectionId: record.previousSourceConnectionId } as WidgetDataSource;
  }
  return { connectionId: record.previousConnectionId, dataSource };
}

/**
 * The connections an org's widgets may name, as listPortableConnections reads
 * them, from its latest stored version (`orgYaml` null: none saved), each
 * usable: a disabled one is the org's own. LEGACY_WAREHOUSE_CONNECTION_ID is
 * always among them: the app itself stores it for an org with no connection of
 * that id (0098's backfill, and resolveConnectionId and
 * defaultConnectionIdForSave with nothing stored), so it can't be told from the
 * org's own. Plus the ids this build left out for a type it doesn't know, which
 * are the org's own. Null when its connections can't be read: what they hold
 * isn't known.
 */
export function orgConnectionsOf(
  orgId: string,
  stored: { orgYaml: string; schemaVersion: number } | null,
): { connections: PortableConnection[]; leftOut: Set<string> } | null {
  const leftOut = new Set<string>();
  let sections: { connections?: unknown; warehouse?: unknown } = {};
  if (stored) {
    ({ sections } = readStoredOrgConfig(
      { orgYaml: stored.orgYaml, semanticYaml: '', schemaVersion: stored.schemaVersion },
      { onTurnedOff: (file, path) => { if (file === 'org.yaml' && /^connections\.[^.]+$/.test(path)) leftOut.add(path.slice('connections.'.length)); } },
    ));
  }
  const { connections, warehouse } = sections;
  if (connections instanceof OrgConfigError || warehouse instanceof OrgConfigError) return null;
  // With nothing stored only the deployment org has a connection (the env's), but see LEGACY_WAREHOUSE_CONNECTION_ID below.
  const all: PortableConnection[] = !connections && !warehouse
    ? usesDeploymentSettings(orgId)
      ? [{ id: LEGACY_WAREHOUSE_CONNECTION_ID, type: 'snowflake', label: LEGACY_WAREHOUSE_CONNECTION_LABEL, enabled: true }]
      : []
    : orgConnections({ connections: connections as OrgYaml['connections'], warehouse: warehouse as OrgYaml['warehouse'] })
      .map(({ id, type, label }) => ({ id, type, label, enabled: true }));
  if (!all.some((c) => c.id === LEGACY_WAREHOUSE_CONNECTION_ID)) {
    all.push({ id: LEGACY_WAREHOUSE_CONNECTION_ID, type: 'snowflake', label: LEGACY_WAREHOUSE_CONNECTION_LABEL, enabled: true });
  }
  return { connections: all, leftOut };
}

/**
 * The script's arguments (scripts/unbind-foreign-widget-connections.ts): the
 * unbind, or with `--restore` its undo, each a dry run unless `--apply`.
 * Throws on any other argument, so a mistyped dry run flag never writes.
 */
export function parseUnbindArgs(argv: string[]): { restore: boolean; dryRun: boolean } {
  const unknown = argv.filter((a) => a !== '--apply' && a !== '--restore');
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}. Usage: npx tsx scripts/unbind-foreign-widget-connections.ts [--restore] [--apply]`);
  return { restore: argv.includes('--restore'), dryRun: !argv.includes('--apply') };
}

/**
 * Whether orgId's widgets still wait on the unbind: the step skipped
 * the org, its stored connections unreadable, and no start has revisited it
 * since. Its data_steps row lists such orgs in `skippedOrgIds`; a
 * revisit or a restore takes them off. False when the step hasn't run or its
 * row lists none. Throws when the read fails.
 */
export async function unbindAwaitsOrg(orgId: string): Promise<boolean> {
  const [ran] = await runCrossOrg('data_steps is deployment-level', () =>
    db.select({ result: dataSteps.result }).from(dataSteps).where(eq(dataSteps.name, UNBIND_FOREIGN_CONNECTIONS_STEP)),
  );
  const listed = ran?.result.skippedOrgIds;
  return Array.isArray(listed) && listed.includes(orgId);
}

/**
 * Unbinds, in every org, the dashboard widgets whose connection_id or 'sql'
 * data_source.connectionId isn't a connection of the widget's own org, enabled
 * or not (read from its latest org config version), with scopeWidgetConnection.
 * Ids already unbound, the org's connections and LEGACY_WAREHOUSE_CONNECTION_ID
 * are left alone; so is every widget of an org whose stored connections can't
 * be read, and one naming a connection of a type this build doesn't know.
 * Records an audit event per org it changed, and each widget's previous
 * connection reference in widget_connection_unbinds, written with the change
 * (restoreUnboundWidgetConnections undoes it).
 *
 * The orgs it skipped for unreadable connections are listed in its data_steps
 * row. Once it has run, a start revisits only those: each one whose
 * connections read now is unbound the same way, once, and taken off the list;
 * one still unreadable stays on it for a later start (`already-done` while
 * none reads). A save of a listed org's config revisits it too, without
 * waiting for a start (revisitSkippedOrgOnSave). A row written
 * before skipped ids were recorded has only their count: the orgs
 * are then found again as the ones whose latest version when the step ran
 * can't be read, and none it unbound. restoreUnboundWidgetConnections empties
 * the list: once the step is rolled back, no start revisits an org. So does a
 * restore by an older build, seen in its records: a count-only row with a
 * restored record looks for none, and gets the empty list, and a listed one
 * (the restore came after this build listed them) drops its list.
 *
 * One transaction under the org config save lock: serialized with every save
 * (a connection can't be enabled between the read and the write) and with
 * other replicas, and the data_steps row commits with the writes or not at all.
 * Widgets aren't locked while it reads (refresh writes them all the time): each
 * write is conditional on the connection it read, so a row a writer changed
 * meanwhile, which now can only name an enabled one, is left.
 * A rerun after that is a no-op. `dryRun` reports the same counts and writes
 * nothing, the data_steps row included; it also runs on a database without
 * data_steps yet (before 0106), to preview one before the deploy that runs it.
 * Throws on failure: nothing is unbound.
 */
export async function unbindForeignWidgetConnections(options: { dryRun?: boolean } = {}): Promise<UnbindForeignConnectionsResult> {
  let foundAgain: { recorded: number; found: number; restored: boolean } | null = null;
  // The listed orgs dropped: an older build restored the step after this one listed them.
  let rolledBack: string[] = [];
  const result = await runCrossOrg('the one-time unbind of widgets off their org\'s connections spans every org', () =>
    db.transaction(async (tx): Promise<UnbindForeignConnectionsResult> => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      // A dry run may preview a database before 0106: no data_steps there, so not run.
      const steps = options.dryRun
        ? (await tx.execute<{ t: string | null }>(sql`SELECT to_regclass('app.data_steps')::text AS t`)).rows[0]?.t != null
        : true;
      const [ran] = steps
        ? await tx.select({ result: dataSteps.result }).from(dataSteps).where(eq(dataSteps.name, UNBIND_FOREIGN_CONNECTIONS_STEP))
        : [];
      // Null: the first run, over every org. Else the orgs it skipped, revisited.
      let revisit: string[] | null = null;
      const record = (ran?.result ?? {}) as StepRecord;
      if (ran) {
        if (Array.isArray(record.skippedOrgIds)) {
          revisit = record.skippedOrgIds.filter((id): id is string => typeof id === 'string');
          // This build's restore empties the list in its transaction; a restored record beside a list left: an older build restored.
          if (revisit.length > 0 && await restoredSince(tx)) [rolledBack, revisit] = [revisit, []];
        } else if (typeof record.skippedOrgs === 'number' && record.skippedOrgs > 0) {
          // Restored by an older build, which left the count: the step was rolled back, so none are looked for.
          const restored = await restoredSince(tx);
          revisit = restored ? [] : await skippedWhenRan(tx);
          foundAgain = { recorded: record.skippedOrgs, found: revisit.length, restored };
        }
        if (!revisit || (revisit.length === 0 && !foundAgain && rolledBack.length === 0)) return { status: 'already-done' };
      }

      const inOrgs = revisit ? sql`AND d.org_id IN (${sql.join(revisit.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``;
      // org-scope: every org's widgets that name a connection (or only the skipped orgs'), with the org they belong to.
      const { rows: candidates } = revisit?.length === 0 ? { rows: [] as CandidateRow[] } : await tx.execute<CandidateRow>(sql`
        SELECT w.id, w.dashboard_id, d.org_id, w.type, w.title, w.connection_id, w.data_source
          FROM app.dashboard_widgets w JOIN app.dashboards d ON d.id = w.dashboard_id
         WHERE ${NAMES_A_CONNECTION} ${inOrgs}
         ORDER BY d.org_id, w.id`);
      const byOrg = new Map<string, CandidateRow[]>();
      for (const row of candidates) byOrg.set(row.org_id, [...(byOrg.get(row.org_id) ?? []), row]);

      const orgs: OrgUnbound[] = [];
      const skippedOrgs: string[] = [];
      const revisitedOrgs: string[] = [];
      const audit: AuditEvent[] = [];
      // A revisited org with no such widget left is read too: it comes off the list once its connections read.
      for (const orgId of revisit ?? byOrg.keys()) {
        const widgets = byOrg.get(orgId) ?? [];
        // org-scope: the org's latest version, read under the save lock.
        const { rows: [latest] } = await tx.execute<{ org_yaml: string; schema_version: number }>(sql`
          SELECT org_yaml, schema_version FROM app.org_config_versions WHERE org_id = ${orgId} ORDER BY version DESC LIMIT 1`);
        const read = orgConnectionsOf(orgId, latest ? { orgYaml: latest.org_yaml, schemaVersion: latest.schema_version } : null);
        if (!read) {
          skippedOrgs.push(orgId);
          continue;
        }
        if (revisit) revisitedOrgs.push(orgId);
        const unbound = await unbindOrgWidgets(tx, orgId, widgets, read, { dryRun: options.dryRun, revisit: revisit !== null });
        if (!unbound) continue;
        orgs.push(unbound.counts);
        audit.push(unbound.event);
      }
      // Every skipped org still unreadable: nothing to do until one reads.
      if (revisit && revisitedOrgs.length === 0 && !foundAgain && rolledBack.length === 0) return { status: 'already-done' };
      const widgets = orgs.reduce((n, o) => n + o.foreign, 0);
      const done = revisit
        ? { status: 'unbound' as const, orgs, widgets, skippedOrgs, revisitedOrgs }
        : { status: 'unbound' as const, orgs, widgets, skippedOrgs };
      if (options.dryRun) return { ...done, status: 'dry-run' };
      await insertAuditEvents(tx, audit);
      if (!revisit) {
        await tx.insert(dataSteps).values({
          name: UNBIND_FOREIGN_CONNECTIONS_STEP,
          result: { orgs: orgs.length, widgets, skippedOrgs: skippedOrgs.length, skippedOrgIds: skippedOrgs } satisfies StepRecord,
        });
      } else {
        // The orgs revisited come off the list, so no later start comes back to them.
        await tx
          .update(dataSteps)
          .set({
            result: {
              ...record,
              skippedOrgIds: skippedOrgs,
              revisitedOrgs: (record.revisitedOrgs ?? 0) + revisitedOrgs.length,
              revisitedWidgets: (record.revisitedWidgets ?? 0) + widgets,
            } satisfies StepRecord,
          })
          .where(eq(dataSteps.name, UNBIND_FOREIGN_CONNECTIONS_STEP));
      }
      return done;
    }),
  );
  // Logged once the transaction commits (or the dry run read): a rolled-back step unbound nothing.
  if (result.status !== 'already-done') {
    const dry = result.status === 'dry-run';
    const verb = dry ? 'would unbind' : 'unbound';
    if (foundAgain) {
      const { recorded, found, restored } = foundAgain as { recorded: number; found: number; restored: boolean };
      console.log(restored
        ? `[dashboards] The one-time unbind recorded ${recorded} skipped org(s) but not which, and was restored since: none looked for`
        : `[dashboards] The one-time unbind recorded ${recorded} skipped org(s) but not which: ${found} found again, by the connections they had stored when it ran`);
    }
    for (const orgId of rolledBack) {
      console.log(`[dashboards] Org ${orgId}: skipped by the unbind, ${dry ? 'would no longer be' : 'no longer'} revisited: an older build restored the step`);
    }
    for (const { orgId, foreign } of result.orgs) {
      console.log(`[dashboards] Org ${orgId}: ${verb} ${foreign} widget(s) on an id it has no connection for`);
    }
    for (const orgId of result.skippedOrgs) {
      console.warn(`[dashboards] Org ${orgId}: widgets left as stored, its stored connections can't be read; a later start revisits it`);
    }
    if (result.revisitedOrgs) {
      console.log(
        `[dashboards] Revisit of the orgs the one-time unbind skipped${dry ? ', dry run' : ''}: ${result.revisitedOrgs.length} org(s) read now, ${result.widgets} widget(s) in ${result.orgs.length} org(s), ${result.skippedOrgs.length} org(s) still skipped`,
      );
    } else {
      console.log(
        `[dashboards] One-time unbind of widgets off their org's connections${dry ? ', dry run' : ''}: ${result.widgets} widget(s) in ${result.orgs.length} org(s), ${result.skippedOrgs.length} org(s) skipped`,
      );
    }
    if (result.status === 'unbound' && result.widgets > 0) {
      console.log(
        "[dashboards] Each unbound widget's previous connection is recorded in app.widget_connection_unbinds; npx tsx scripts/unbind-foreign-widget-connections.ts --restore --apply puts them back",
      );
    }
  }
  return result;
}

/**
 * Unbinds the org's `widgets` (candidates, read by the caller) that name an id
 * `read` (orgConnectionsOf) has no connection for, each write conditional on
 * what was read, each recorded in widget_connection_unbinds. The org's audit
 * event, for the caller to insert with the rest; null when none changed.
 */
async function unbindOrgWidgets(
  tx: Tx,
  orgId: string,
  widgets: CandidateRow[],
  read: NonNullable<ReturnType<typeof orgConnectionsOf>>,
  options: { dryRun?: boolean; revisit: boolean },
): Promise<{ counts: OrgUnbound; event: AuditEvent } | null> {
  const { connections, leftOut } = read;
  const counts: OrgUnbound = { orgId, foreign: 0 };
  const changed: { id: string; dashboardId: string; connection: string }[] = [];
  for (const w of widgets) {
    const own = w.data_source?.kind === 'sql' ? (w.data_source as { connectionId?: unknown }).connectionId : undefined;
    // Not a string: not an id scopeWidgetConnection can read, nor one refresh resolves.
    if (own !== undefined && typeof own !== 'string') continue;
    if ((own !== undefined && leftOut.has(own)) || (w.connection_id !== null && leftOut.has(w.connection_id))) continue;
    const next = scopeWidgetConnection(
      { type: w.type, title: w.title, connectionId: w.connection_id, dataSource: w.data_source },
      connections,
    );
    if (next.connectionId === w.connection_id && next.dataSource === w.data_source) continue;
    // The id refused: the one the SQL runs on, else the column it shadows.
    const refused = next.warning ? (own ?? w.connection_id)! : w.connection_id!;
    if (!options.dryRun) {
      const written = await tx
        .update(dashboardWidgets)
        .set({ connectionId: next.connectionId, dataSource: next.dataSource, updatedAt: new Date() })
        .where(and(
          eq(dashboardWidgets.id, w.id),
          eq(dashboardWidgets.dashboardId, w.dashboard_id),
          sql`${dashboardWidgets.connectionId} IS NOT DISTINCT FROM ${w.connection_id}`,
          w.data_source === null ? isNull(dashboardWidgets.dataSource) : sql`${dashboardWidgets.dataSource} = ${JSON.stringify(w.data_source)}::jsonb`,
        ))
        .returning({ id: dashboardWidgets.id });
      if (written.length === 0) continue;
      // The reference it held, committed with the unbind or not at all: what the restore puts back.
      await tx.insert(widgetConnectionUnbinds).values({
        step: UNBIND_FOREIGN_CONNECTIONS_STEP,
        orgId,
        widgetId: w.id,
        dashboardId: w.dashboard_id,
        refusedConnectionId: refused,
        ...unbindRecordOf({ connectionId: w.connection_id, dataSource: w.data_source }, next),
      });
    }
    counts.foreign++;
    changed.push({ id: w.id, dashboardId: w.dashboard_id, connection: refused });
  }
  if (changed.length === 0) return null;
  const revoked = options.dryRun ? [] : await revokeChangedCertifications(tx, orgId, changed);
  return {
    counts,
    event: {
      orgId,
      actorEmail: UNBIND_FOREIGN_CONNECTIONS_ACTOR,
      action: 'dashboard.widget_connection_unbind',
      metadata: {
        step: UNBIND_FOREIGN_CONNECTIONS_STEP,
        foreign: counts.foreign,
        widgets: changed,
        ...(options.revisit ? { revisit: true } : {}),
        ...(revoked.length > 0 ? { certificationRevoked: revoked } : {}),
      },
    },
  };
}

/**
 * Revokes, in `tx`, the certification of each of the org's dashboards whose
 * `widgets` the step just wrote, when it no longer holds what was certified
 * (revokeCertificationIfChanged). The ids of those revoked.
 */
async function revokeChangedCertifications(tx: Tx, orgId: string, widgets: { dashboardId: string }[]): Promise<string[]> {
  // Imported on use: the admin databases route imports this module for unbindAwaitsOrg alone.
  const { revokeCertificationIfChanged } = await import('./certification');
  const revoked: string[] = [];
  for (const dashboardId of new Set(widgets.map((w) => w.dashboardId))) {
    if (await revokeCertificationIfChanged(dashboardId, orgId, tx)) revoked.push(dashboardId);
  }
  return revoked;
}

/**
 * The start-time revisit of one org, run by a save of its config in
 * the save's transaction, under the save lock it holds: before, a
 * listed org was revisited only at the next start, which an admin of a hosted
 * deployment can't trigger, so Settings → Databases kept telling them their
 * widgets weren't checked after they had fixed the connections. `stored` is
 * the version the save writes. When the step's row lists the org and those
 * connections read, its widgets are unbound as a start would, once, and the
 * org comes off the list with the row's revisit counts. Returns the widgets
 * unbound, null when the org wasn't revisited: not listed, still unreadable,
 * or a restore by an older build rolled the step back since, whose
 * list the next start drops. Throws on failure, failing the save.
 */
export async function revisitSkippedOrgOnSave(
  tx: Tx,
  orgId: string,
  stored: { orgYaml: string; schemaVersion: number },
): Promise<number | null> {
  return runCrossOrg('data_steps is deployment-level, and a restore is seen in any org\'s records', async () => {
    const [ran] = await tx.select({ result: dataSteps.result }).from(dataSteps).where(eq(dataSteps.name, UNBIND_FOREIGN_CONNECTIONS_STEP));
    const record = (ran?.result ?? {}) as StepRecord;
    if (!Array.isArray(record.skippedOrgIds) || !record.skippedOrgIds.includes(orgId)) return null;
    const read = orgConnectionsOf(orgId, stored);
    if (!read || await restoredSince(tx)) return null;
    const { rows: widgets } = await tx.execute<CandidateRow>(sql`
      SELECT w.id, w.dashboard_id, d.org_id, w.type, w.title, w.connection_id, w.data_source
        FROM app.dashboard_widgets w JOIN app.dashboards d ON d.id = w.dashboard_id
       WHERE ${NAMES_A_CONNECTION} AND d.org_id = ${orgId}
       ORDER BY w.id`);
    const unbound = await unbindOrgWidgets(tx, orgId, widgets, read, { revisit: true });
    if (unbound) await insertAuditEvents(tx, [unbound.event]);
    const foreign = unbound?.counts.foreign ?? 0;
    await tx
      .update(dataSteps)
      .set({
        result: {
          ...record,
          skippedOrgIds: record.skippedOrgIds.filter((id) => id !== orgId),
          revisitedOrgs: (record.revisitedOrgs ?? 0) + 1,
          revisitedWidgets: (record.revisitedWidgets ?? 0) + foreign,
        } satisfies StepRecord,
      })
      .where(eq(dataSteps.name, UNBIND_FOREIGN_CONNECTIONS_STEP));
    return foreign;
  });
}

/** Which widgets the step reads: those naming a connection, not yet unbound. */
const NAMES_A_CONNECTION = sql`((w.connection_id IS NOT NULL AND left(w.connection_id, ${UNBOUND_CONNECTION_PREFIX.length}) <> ${UNBOUND_CONNECTION_PREFIX})
            OR (jsonb_typeof(w.data_source) = 'object' AND w.data_source->>'kind' = 'sql' AND w.data_source ? 'connectionId'))`;

/** Whether a restore has put back any widget the step unbound. */
async function restoredSince(tx: Tx): Promise<boolean> {
  // org-scope: the step's records in every org, for whether any was restored.
  const { rows: [row] } = await tx.execute<{ restored: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM app.widget_connection_unbinds WHERE step = ${UNBIND_FOREIGN_CONNECTIONS_STEP} AND restored_at IS NOT NULL) AS restored`);
  return row?.restored === true;
}

/**
 * The orgs a run of the step by an older build skipped, which its data_steps row
 * only counts: those with a widget it would read whose latest version when it
 * ran (the row's completed_at) can't be read, and none of whose widgets it
 * unbound.
 */
async function skippedWhenRan(tx: Tx): Promise<string[]> {
  // org-scope: every org with a widget naming a connection, none of them unbound by the step.
  const { rows } = await tx.execute<{ org_id: string }>(sql`
    SELECT DISTINCT d.org_id
      FROM app.dashboard_widgets w JOIN app.dashboards d ON d.id = w.dashboard_id
     WHERE ${NAMES_A_CONNECTION}
       AND NOT EXISTS (SELECT 1 FROM app.widget_connection_unbinds r WHERE r.org_id = d.org_id AND r.step = ${UNBIND_FOREIGN_CONNECTIONS_STEP})
     ORDER BY d.org_id`);
  const skipped: string[] = [];
  for (const { org_id: orgId } of rows) {
    // org-scope: the org's latest version when the step ran. Compared in Postgres: a JS Date drops completed_at's microseconds.
    const { rows: [then] } = await tx.execute<{ org_yaml: string; schema_version: number }>(sql`
      SELECT org_yaml, schema_version FROM app.org_config_versions
       WHERE org_id = ${orgId}
         AND created_at <= (SELECT completed_at FROM app.data_steps WHERE name = ${UNBIND_FOREIGN_CONNECTIONS_STEP})
       ORDER BY version DESC LIMIT 1`);
    if (then && !orgConnectionsOf(orgId, { orgYaml: then.org_yaml, schemaVersion: then.schema_version })) skipped.push(orgId);
  }
  return skipped;
}

export interface OrgRestored {
  orgId: string;
  /** Widgets put back on the connection reference they held before the unbind. */
  restored: number;
  /** Recorded widgets left as they are: deleted, or their connection changed since. */
  left: number;
}

export interface RestoreUnboundResult {
  status: 'restored' | 'dry-run';
  orgs: OrgRestored[];
  widgets: number;
}

interface RecordRow extends Record<string, unknown> {
  org_id: string;
  widget_id: string;
  dashboard_id: string;
  stored_in: string[];
  previous_connection_id: string | null;
  previous_source_connection_id: string | null;
  unbound_connection_id: string | null;
  unbound_source_connection_id: string | null;
  /** The widget now; null when it's gone or no longer in the org. */
  connection_id: string | null;
  data_source: WidgetDataSource | null;
  present: boolean;
}

/**
 * Undoes unbindForeignWidgetConnections: puts every recorded widget not yet
 * restored back on the connection reference it held before (its connection_id
 * and 'sql' data_source.connectionId), and marks the record restored. A widget
 * deleted since, or whose connection someone changed since, is left and counted
 * per org. Leaves the data_steps row, so a later start doesn't unbind them again.
 * A restore rolls the step back, so it also empties the row's list of orgs the
 * step skipped (`skippedOrgIds: []`), in the same transaction: no
 * later start unbinds those orgs once their connections read. A row written
 * before skipped ids were recorded (a count, no ids) gets the empty list too, so they aren't
 * looked for again. Records an audit event per org it changed.
 *
 * One transaction under the org config save lock, each write conditional on
 * what it read, as the unbind. `dryRun` reports the same counts and writes
 * nothing. Throws on failure: nothing is restored.
 */
export async function restoreUnboundWidgetConnections(options: { dryRun?: boolean } = {}): Promise<RestoreUnboundResult> {
  // The orgs dropped from the revisit list: their ids, or only their count from a row written before skipped ids were recorded.
  let dropped: string[] | number = [];
  const result = await runCrossOrg('the undo of the one-time unbind of widgets off their org\'s connections spans every org', () =>
    db.transaction(async (tx): Promise<RestoreUnboundResult> => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      // org-scope: every org's records, each with its widget as it is now, if still in that org.
      const { rows: records } = await tx.execute<RecordRow>(sql`
        SELECT r.org_id, r.widget_id, r.dashboard_id, r.stored_in, r.previous_connection_id, r.previous_source_connection_id,
               r.unbound_connection_id, r.unbound_source_connection_id, w.connection_id, w.data_source, w.id IS NOT NULL AS present
          FROM app.widget_connection_unbinds r
          LEFT JOIN app.dashboards d ON d.id = r.dashboard_id AND d.org_id = r.org_id
          LEFT JOIN app.dashboard_widgets w ON w.id = r.widget_id AND w.dashboard_id = d.id
         WHERE r.step = ${UNBIND_FOREIGN_CONNECTIONS_STEP} AND r.restored_at IS NULL
         ORDER BY r.org_id, r.widget_id`);

      const byOrg = new Map<string, OrgRestored>();
      const changed = new Map<string, { id: string; dashboardId: string; connection: string | null }[]>();
      for (const r of records) {
        const counts = byOrg.get(r.org_id) ?? { orgId: r.org_id, restored: 0, left: 0 };
        byOrg.set(r.org_id, counts);
        const current = { connectionId: r.connection_id, dataSource: r.data_source };
        const next = r.present
          ? restoredConnectionOf(
            {
              storedIn: r.stored_in,
              previousConnectionId: r.previous_connection_id,
              previousSourceConnectionId: r.previous_source_connection_id,
              unboundConnectionId: r.unbound_connection_id,
              unboundSourceConnectionId: r.unbound_source_connection_id,
            },
            current,
          )
          : null;
        if (!next) {
          counts.left++;
          continue;
        }
        if (!options.dryRun) {
          const written = await tx
            .update(dashboardWidgets)
            .set({ connectionId: next.connectionId, dataSource: next.dataSource, updatedAt: new Date() })
            .where(and(
              eq(dashboardWidgets.id, r.widget_id),
              eq(dashboardWidgets.dashboardId, r.dashboard_id),
              sql`${dashboardWidgets.connectionId} IS NOT DISTINCT FROM ${r.connection_id}`,
              r.data_source === null ? isNull(dashboardWidgets.dataSource) : sql`${dashboardWidgets.dataSource} = ${JSON.stringify(r.data_source)}::jsonb`,
            ))
            .returning({ id: dashboardWidgets.id });
          if (written.length === 0) {
            counts.left++;
            continue;
          }
          await tx
            .update(widgetConnectionUnbinds)
            .set({ restoredAt: new Date() })
            .where(and(
              eq(widgetConnectionUnbinds.orgId, r.org_id),
              eq(widgetConnectionUnbinds.step, UNBIND_FOREIGN_CONNECTIONS_STEP),
              eq(widgetConnectionUnbinds.widgetId, r.widget_id),
            ));
        }
        counts.restored++;
        changed.set(r.org_id, [
          ...(changed.get(r.org_id) ?? []),
          { id: r.widget_id, dashboardId: r.dashboard_id, connection: r.previous_source_connection_id ?? r.previous_connection_id },
        ]);
      }
      // The step's own row, not an org's: the orgs it skipped come off its revisit list.
      const [ran] = await tx.select({ result: dataSteps.result }).from(dataSteps).where(eq(dataSteps.name, UNBIND_FOREIGN_CONNECTIONS_STEP));
      const step = (ran?.result ?? {}) as StepRecord;
      if (ran && !(Array.isArray(step.skippedOrgIds) && step.skippedOrgIds.length === 0)) {
        dropped = Array.isArray(step.skippedOrgIds) ? step.skippedOrgIds : (step.skippedOrgs ?? 0);
        if (!options.dryRun) {
          await tx
            .update(dataSteps)
            .set({ result: { ...step, skippedOrgIds: [] } satisfies StepRecord })
            .where(eq(dataSteps.name, UNBIND_FOREIGN_CONNECTIONS_STEP));
        }
      }
      const orgs = [...byOrg.values()];
      const widgets = orgs.reduce((n, o) => n + o.restored, 0);
      if (options.dryRun) return { status: 'dry-run', orgs, widgets };
      const events: AuditEvent[] = [];
      for (const [orgId, list] of changed) {
        const revoked = await revokeChangedCertifications(tx, orgId, list);
        events.push({
          orgId,
          actorEmail: UNBIND_FOREIGN_CONNECTIONS_ACTOR,
          action: 'dashboard.widget_connection_restore',
          metadata: { step: UNBIND_FOREIGN_CONNECTIONS_STEP, restored: list.length, widgets: list, ...(revoked.length > 0 ? { certificationRevoked: revoked } : {}) },
        });
      }
      await insertAuditEvents(tx, events);
      return { status: 'restored', orgs, widgets };
    }),
  );
  const dry = result.status === 'dry-run';
  const verb = dry ? 'would restore' : 'restored';
  for (const { orgId, restored, left } of result.orgs) {
    console.log(`[dashboards] Org ${orgId}: ${verb} ${restored} widget(s) to the connection they had before the unbind, ${left} left (deleted, or their connection changed since)`);
  }
  // Assigned in the transaction's callback, which TypeScript doesn't follow.
  const off = dropped as string[] | number;
  if (typeof off === 'number') {
    if (off > 0) console.log(`[dashboards] The ${off} org(s) the unbind skipped ${dry ? 'would no longer be' : 'are no longer'} looked for again and revisited`);
  } else {
    for (const orgId of off) console.log(`[dashboards] Org ${orgId}: skipped by the unbind, ${dry ? 'would no longer be' : 'no longer'} revisited`);
  }
  console.log(
    `[dashboards] Undo of the one-time unbind of widgets off their org's connections${result.status === 'dry-run' ? ', dry run' : ''}: ${result.widgets} widget(s) in ${result.orgs.length} org(s)`,
  );
  return result;
}
