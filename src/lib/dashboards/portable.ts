/**
 * Portable dashboard manifests — moving a dashboard between query.new
 * instances (a local dev database and the deployed app, say).
 *
 * A dashboard is rows in Postgres, so it cannot travel through git with the
 * code that renders it. This serialises one to self-contained JSON and back.
 *
 * What deliberately does NOT travel:
 *   - ids (dashboard, widget, session, user) — regenerated on import, so a
 *     manifest can be imported repeatedly and into any account
 *   - view and edit access, bookmarks, versions, thumbnail — local social/audit state
 *
 * Widget data DOES travel. Snowflake- and tool-backed widgets re-run on the
 * target and refresh themselves; inline-data widgets arrive as a frozen
 * snapshot, which is usually what you want but is worth knowing.
 *
 * A widget's connection travels as its id, label and type (W.8). Import binds
 * it to one of the target org's enabled connections (bindImportedConnection),
 * never to one it doesn't have or has disabled.
 */

import { z } from 'zod';
import type { DashboardFilterDefinition, DashboardLayoutConfig, WidgetDataSource, WidgetPosition } from '@/types';
import { UNBOUND_CONNECTION_PREFIX, UNBOUND_TYPE_PATTERN, UNKNOWN_SNOWFLAKE_DEFAULT, unboundRef } from './unbound-connection';

export const DASHBOARD_EXPORT_FORMAT = 1;

/** Guards the import endpoint against absurd payloads. */
export const MAX_MANIFEST_BYTES = 25 * 1024 * 1024;

/**
 * Grid cells, as PATCH on a widget requires. Shared by the manifest and widget POST: a widget stored
 * with a fraction had every resize refused by PATCH.
 */
export const widgetPositionSchema = z.object({
  x: z.int(), y: z.int(), w: z.int(), h: z.int(),
});

/** A stored position rounded to grid cells, so a widget stored off the grid resizes and round-trips through export. */
export function onGrid(pos: WidgetPosition): WidgetPosition {
  return { x: Math.round(pos.x), y: Math.round(pos.y), w: Math.round(pos.w), h: Math.round(pos.h) };
}

const connectionRefSchema = z.object({
  id: z.string().min(1).max(100),
  label: z.string().max(200).optional(),
  type: z.string().max(40).optional(),
});

const widgetSchema = z.object({
  type: z.enum(['chart', 'kpi', 'table']),
  title: z.string().nullable().default(null),
  config: z.record(z.string(), z.unknown()),
  position: widgetPositionSchema,
  query: z.string().nullable().default(null),
  queryParams: z.record(z.string(), z.string()).nullable().default(null),
  dataSource: z.record(z.string(), z.unknown()).nullable().default(null),
  /** The connection the widget's SQL ran on; absent in exports made before W.8 and for the org's default. */
  connection: connectionRefSchema.nullable().optional(),
  /**
   * int4, as `dashboard_widgets.sort_order` is: a larger value fails the parse (a 400) rather than the insert
   * (a 500). No default: a widget without one takes its manifest position on import.
   */
  sortOrder: z.int32().optional(),
});

export const manifestSchema = z.object({
  formatVersion: z.number().int(),
  exportedAt: z.string().optional(),
  source: z.object({ host: z.string().optional() }).optional(),
  dashboard: z.object({
    title: z.string().min(1),
    description: z.string().nullable().default(null),
    layoutConfig: z.record(z.string(), z.unknown()).optional(),
    filterDefinitions: z.array(z.record(z.string(), z.unknown())).default([]),
    filterValues: z.record(z.string(), z.unknown()).default({}),
  }),
  widgets: z.array(widgetSchema),
});

export type DashboardManifest = z.infer<typeof manifestSchema>;

export interface PortabilityWarning {
  widget: string;
  kind: 'inline-snapshot' | 'external-endpoint' | 'tool-source' | 'oversized' | 'connection-unbound';
  detail: string;
}

export type ManifestConnectionRef = z.infer<typeof connectionRefSchema>;

/** A connection of the org, as export describes and import matches it. */
export interface PortableConnection {
  id: string;
  label: string;
  type: string;
  enabled: boolean;
  /** The org's default connection, which runs saved SQL that records none. */
  default?: boolean;
}

function unboundConnectionId(ref: ManifestConnectionRef): string {
  return `${UNBOUND_CONNECTION_PREFIX}${ref.type !== undefined && UNBOUND_TYPE_PATTERN.test(ref.type) ? `${ref.type}:` : ''}${ref.id}`;
}

interface WidgetRow {
  type: string;
  title: string | null;
  config: unknown;
  position: WidgetPosition;
  query: string | null;
  queryParams: Record<string, string> | null;
  dataSource: WidgetDataSource | null;
  connectionId: string | null;
  sortOrder: number;
}

interface DashboardRow {
  title: string;
  description: string | null;
  layoutConfig: DashboardLayoutConfig;
  filterDefinitions: DashboardFilterDefinition[];
  filterValues: Record<string, unknown>;
}

/**
 * How a widget's connection travels: the id the SQL names (its data source's,
 * else the widget's column, as widgetSqlSource reads them) with the label and
 * type `connections` has for it. Null for the org's default; an id only when
 * the org no longer has that connection. An unbound widget travels as the ref
 * it was imported with, never with this org's connection of that id.
 */
export function connectionRef(
  widget: Pick<WidgetRow, 'dataSource' | 'connectionId'>,
  connections: PortableConnection[],
): ManifestConnectionRef | null {
  const stored = (widget.dataSource?.kind === 'sql' ? widget.dataSource.connectionId : undefined) ?? widget.connectionId;
  if (!stored) return null;
  const unbound = unboundRef(stored);
  if (unbound) return unbound;
  const c = connections.find((x) => x.id === stored);
  return c ? { id: stored, label: c.label, type: c.type } : { id: stored };
}

export function buildManifest(
  dashboard: DashboardRow,
  widgets: WidgetRow[],
  source?: { host?: string },
  connections: PortableConnection[] = [],
): DashboardManifest {
  return {
    formatVersion: DASHBOARD_EXPORT_FORMAT,
    exportedAt: new Date().toISOString(),
    ...(source ? { source } : {}),
    dashboard: {
      title: dashboard.title,
      description: dashboard.description ?? null,
      layoutConfig: (dashboard.layoutConfig ?? {}) as unknown as Record<string, unknown>,
      filterDefinitions: (dashboard.filterDefinitions ?? []) as unknown as Record<string, unknown>[],
      filterValues: dashboard.filterValues ?? {},
    },
    widgets: widgets
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((w) => ({
        type: w.type as 'chart' | 'kpi' | 'table',
        title: w.title ?? null,
        config: (w.config ?? {}) as Record<string, unknown>,
        position: onGrid(w.position),
        query: w.query ?? null,
        queryParams: w.queryParams ?? null,
        dataSource: (w.dataSource ?? null) as Record<string, unknown> | null,
        connection: connectionRef(w, connections),
        sortOrder: w.sortOrder,
      })),
  };
}

const sameLabel = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The target org's connection for an imported widget: the enabled connection
 * with the exported id (and type, when the manifest has one, so Snowflake SQL
 * never lands on a BigQuery connection of the same id), else the one enabled
 * connection of that type and label. Unmatched, the widget is stored on an
 * UNBOUND_CONNECTION_PREFIX id with a warning, never on the org's default.
 *
 * A data source's own connectionId is untrusted input naming a connection of
 * the exporting org: it is dropped, and read as the exported id when the
 * manifest has no `connection` (made between W.8 and this).
 *
 * A widget with neither ran on its org's default, which before W.8 was always
 * Snowflake. It binds to the target's default only while that is
 * Snowflake, and by id, not as no connection: a save that moves the
 * default between the caller's read of `connections` and its insert pins only
 * the rows already stored (pinUnsetSavedSql), so one stored unset would run on
 * the new default, of another engine maybe. On any other default,
 * or none, a widget that `runsSql` is stored on UNKNOWN_SNOWFLAKE_DEFAULT with a
 * warning, and its re-export imports by the same rule. Not on the one-time pin's
 * `unbound:snowflake:warehouse` (legacyUnsetSqlPinTarget, org-config/store.ts):
 * that re-exports as the id `warehouse`, which an import binds to any enabled
 * Snowflake `warehouse`, default or not.
 *
 * Each warning says to delete the imported dashboard before importing again:
 * an import makes another dashboard rather than fixing this one, whose unbound
 * id never resolves.
 */
export function bindImportedConnection(
  widget: Pick<DashboardManifest['widgets'][number], 'title' | 'type' | 'dataSource' | 'connection'>,
  connections: PortableConnection[],
  runsSql = true,
): { connectionId: string | null; dataSource: Record<string, unknown> | null; warning?: PortabilityWarning } {
  let dataSource = widget.dataSource;
  let ref = widget.connection ?? null;
  if (dataSource?.kind === 'sql' && 'connectionId' in dataSource) {
    const { connectionId, ...rest } = dataSource;
    dataSource = rest;
    if (!ref && typeof connectionId === 'string' && connectionId) ref = { id: connectionId };
  }
  const unbound = ref && unboundRef(ref.id);
  if (ref && unbound) ref = { ...ref, id: unbound.id, type: ref.type ?? unbound.type };
  if (ref?.id === UNKNOWN_SNOWFLAKE_DEFAULT && ref.type === 'snowflake') ref = null;
  if (!ref) {
    const target = connections.find((c) => c.default);
    if (!runsSql) return { connectionId: null, dataSource };
    if (target?.type === 'snowflake') return { connectionId: target.id, dataSource };
    const now = target ? `is "${target.label}" (${target.type}, id "${target.id}")` : "is not set, or can't be read";
    return {
      connectionId: unboundConnectionId({ id: UNKNOWN_SNOWFLAKE_DEFAULT, type: 'snowflake' }),
      dataSource,
      warning: {
        widget: widget.title ?? `${widget.type} widget`,
        kind: 'connection-unbound',
        detail: `names no connection, so it ran on its org's Snowflake default, but this org's default connection ${now}: left unbound, so it won't refresh. Make a Snowflake connection the default, then delete this dashboard and import the manifest again, or recreate the widget on one of this org's connections`,
      },
    };
  }

  const enabled = connections.filter((c) => c.enabled);
  const byId = enabled.find((c) => c.id === ref.id && (ref.type === undefined || c.type === ref.type));
  const byLabel = ref.type !== undefined && ref.label !== undefined
    ? enabled.filter((c) => c.type === ref.type && sameLabel(c.label, ref.label!))
    : [];
  const match = byId ?? (byLabel.length === 1 ? byLabel[0] : undefined);
  if (match) return { connectionId: match.id, dataSource };

  const named = ref.label ? `"${ref.label}" (${ref.type ?? 'unknown type'}, id "${ref.id}")` : `"${ref.id}"`;
  const why = byLabel.length > 1
    ? `this org has ${byLabel.length} enabled ${ref.type} connections labelled "${ref.label}"`
    : 'this org has no enabled connection with that id, or that type and label';
  return {
    connectionId: unboundConnectionId(ref),
    dataSource,
    warning: {
      widget: widget.title ?? `${widget.type} widget`,
      kind: 'connection-unbound',
      detail: `ran on the connection ${named}, but ${why}: left unbound, so it won't refresh. Add or enable a matching connection, then delete this dashboard and import the manifest again, or recreate the widget on one of this org's connections`,
    },
  };
}

/**
 * The connection ids a widget API request names: its `connection_id` and its
 * 'sql' `data_source`'s own `connectionId`. The APIs store neither,
 * but one that isn't an enabled connection of the caller's org is refused, so
 * a client never reads a 2xx as having bound it.
 */
export function requestedConnectionIds(body: unknown): unknown[] {
  if (!body || typeof body !== 'object') return [];
  const { connection_id: column, data_source: ds } = body as { connection_id?: unknown; data_source?: unknown };
  const own = ds && typeof ds === 'object' ? (ds as { connectionId?: unknown }).connectionId : undefined;
  return [column, own].filter((id) => id !== undefined && id !== null);
}

/** The first of `ids` that isn't an enabled connection of the org, as a message for a 400; null when all are. */
export function refusedConnection(ids: unknown[], connections: PortableConnection[]): string | null {
  const refused = ids.find((id) => typeof id !== 'string' || !connections.some((c) => c.enabled && c.id === id));
  return refused === undefined ? null : `${JSON.stringify(refused)} is not an enabled connection of this org.`;
}

/**
 * A stored widget's connection as a copy (duplicate, version restore) writes it
 * again: kept while it is an enabled connection of the org, or
 * already unbound. Otherwise it is stored unbound with a warning, as an import
 * leaves it, and its data source's own connectionId is dropped. A row imported
 * before W.8's checks may name another org's connection; one the org has since
 * disabled is refused the same.
 *
 * The warning says how to redo `copy` once the connection is enabled: an
 * unbound id never resolves, and duplicating again makes another copy rather
 * than fixing this one. A restored version is the active one, which
 * version history offers no Restore for, so a restore is redone through another
 * version. An id the org has no connection for at all is added, not enabled.
 * Without `copy` it names recreating only.
 */
export function scopeWidgetConnection(
  widget: Pick<WidgetRow, 'title' | 'type' | 'dataSource' | 'connectionId'>,
  connections: PortableConnection[],
  copy?: 'duplicate' | 'restore',
): { connectionId: string | null; dataSource: WidgetDataSource | null; warning?: PortabilityWarning } {
  const usable = (id: string) => id.startsWith(UNBOUND_CONNECTION_PREFIX) || connections.some((c) => c.enabled && c.id === id);
  const own = widget.dataSource?.kind === 'sql' ? widget.dataSource.connectionId : undefined;
  const effective = own ?? widget.connectionId;
  if (effective === null) return { connectionId: widget.connectionId, dataSource: widget.dataSource };
  if (usable(effective)) {
    // The column a data source's own id shadows is never run, but it's stored: it must not name an unusable one.
    const connectionId = widget.connectionId === null || usable(widget.connectionId) ? widget.connectionId : effective;
    return { connectionId, dataSource: widget.dataSource };
  }

  let dataSource = widget.dataSource;
  if (dataSource?.kind === 'sql' && own !== undefined) {
    const { connectionId: _refused, ...rest } = dataSource;
    dataSource = rest;
  }
  const known = connections.find((c) => c.id === effective);
  const ref: ManifestConnectionRef = known ? { id: effective, label: known.label, type: known.type } : { id: effective };
  const named = known ? `"${known.label}" (${known.type}, id "${effective}")` : `"${effective}"`;
  const fix = known ? 'Enable' : 'Add';
  const redo = copy === 'duplicate'
    ? `${fix} the connection, then delete this copy and duplicate the dashboard again, or `
    : copy === 'restore'
      ? `${fix} the connection, then restore another version and then this one again, or `
      : '';
  return {
    connectionId: unboundConnectionId(ref),
    dataSource,
    warning: {
      widget: widget.title ?? `${widget.type} widget`,
      kind: 'connection-unbound',
      detail: `ran on the connection ${named}, but this org has no enabled connection with that id: left unbound, so it won't refresh. ${redo ? `${redo}recreate` : 'Recreate'} the widget on one of this org's connections`,
    },
  };
}

/**
 * Flags widgets that will behave differently on the target instance. These are
 * warnings, never errors — the caller decides whether to proceed. Silence here
 * would be worse than noise: a widget that quietly stops resolving looks like a
 * data problem, not a transfer problem.
 */
export function checkPortability(manifest: DashboardManifest): PortabilityWarning[] {
  const out: PortabilityWarning[] = [];
  for (const w of manifest.widgets) {
    const name = w.title ?? `${w.type} widget`;
    const config = w.config as Record<string, unknown>;

    const expandable = config.expandable as { endpoint?: string } | undefined;
    if (expandable?.endpoint) {
      out.push({
        widget: name,
        kind: 'external-endpoint',
        detail: `expands rows via ${expandable.endpoint}, which must also exist on the target`,
      });
    }

    if (w.dataSource && (w.dataSource as { kind?: string }).kind === 'tool') {
      const tool = (w.dataSource as { tool?: string }).tool ?? 'a tool';
      out.push({
        widget: name,
        kind: 'tool-source',
        detail: `refreshes via ${tool}; the target needs that integration configured`,
      });
    }

    if (!w.query && !w.dataSource) {
      const size = JSON.stringify(config).length;
      out.push({
        widget: name,
        kind: 'inline-snapshot',
        detail: `carries ${(size / 1024).toFixed(0)}KB of inline data and will not refresh — it arrives frozen`,
      });
      if (size > 512 * 1024) {
        out.push({
          widget: name,
          kind: 'oversized',
          detail: `${(size / 1024 / 1024).toFixed(1)}MB of embedded data — consider trimming before transfer`,
        });
      }
    }
  }
  return out;
}

/** Parses and validates untrusted JSON into a manifest. Throws on bad input. */
export function parseManifest(input: unknown): DashboardManifest {
  const parsed = manifestSchema.parse(input);
  if (parsed.formatVersion > DASHBOARD_EXPORT_FORMAT) {
    throw new Error(
      `Manifest format v${parsed.formatVersion} is newer than this instance supports (v${DASHBOARD_EXPORT_FORMAT}).`,
    );
  }
  return parsed;
}

/** Filename for a downloaded manifest. */
export function manifestFilename(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'dashboard';
  return `${slug}.dashboard.json`;
}
