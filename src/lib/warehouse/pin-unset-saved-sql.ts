import { sql } from 'drizzle-orm';
import type { OrgConfigTx } from '@/lib/org-config/store';

/**
 * Sets the org's saved SQL that records no connection to `connectionId`, the
 * default it ran on until now. Called in the save that moves the default:
 * unset SQL follows the default, and the new one may be another
 * engine, where Snowflake SQL fails or, worse, reads a same-named table.
 * The rows are those 0097 and 0098 backfill: artifacts with a query, widgets
 * that run SQL (widgetHasSql), scheduled queries and their runs, and workflow
 * app query entries with SQL. Row locks only. Returns how many rows of each it set.
 */
export async function pinUnsetSavedSql(tx: OrgConfigTx, orgId: string, connectionId: string): Promise<PinnedCounts> {
  const n = (result: { rowCount?: number | null }) => result.rowCount ?? 0;
  const artifacts = n(await tx.execute(sql`
    UPDATE app.artifacts AS a SET connection_id = ${connectionId}
    FROM app.sessions AS s
    WHERE a.session_id = s.id AND s.org_id = ${orgId} AND a.connection_id IS NULL AND a.query IS NOT NULL`));
  const widgets = n(await tx.execute(sql`
    UPDATE app.dashboard_widgets AS w SET connection_id = ${connectionId}
    FROM app.dashboards AS d
    WHERE w.dashboard_id = d.id AND d.org_id = ${orgId} AND w.connection_id IS NULL
      AND (
        (w.query IS NOT NULL AND w.data_source IS NULL)
        OR (w.data_source IS NOT NULL AND w.data_source->>'kind' <> 'tool')
        OR jsonb_path_exists(w.config, '$.granularity.options[*].query')
        OR w.config->'aggregate'->>'query' IS NOT NULL
      )`));
  const scheduledQueries = n(await tx.execute(sql`
    UPDATE app.scheduled_queries SET connection_id = ${connectionId}
    WHERE org_id = ${orgId} AND connection_id IS NULL`));
  const scheduledQueryRuns = n(await tx.execute(sql`
    UPDATE app.scheduled_query_runs AS r SET connection_id = ${connectionId}
    FROM app.scheduled_queries AS q
    WHERE r.scheduled_query_id = q.id AND q.org_id = ${orgId} AND r.connection_id IS NULL`));
  const workflowApps = n(await tx.execute(sql`
    UPDATE app.workflows AS w
    SET app_queries = (
      SELECT jsonb_object_agg(
        q.key,
        CASE
          WHEN jsonb_typeof(q.value) = 'object' AND NOT q.value ? 'connectionId' AND btrim(COALESCE(q.value->>'sql', '')) <> ''
          THEN q.value || jsonb_build_object('connectionId', ${connectionId}::text)
          ELSE q.value
        END
      )
      FROM jsonb_each(w.app_queries) AS q
    )
    WHERE w.org_id = ${orgId}
      AND jsonb_typeof(w.app_queries) = 'object'
      AND EXISTS (
        SELECT 1 FROM jsonb_each(w.app_queries) AS q
        WHERE jsonb_typeof(q.value) = 'object' AND NOT q.value ? 'connectionId' AND btrim(COALESCE(q.value->>'sql', '')) <> ''
      )`));
  return { artifacts, widgets, scheduledQueries, scheduledQueryRuns, workflowApps };
}

/** Rows pinUnsetSavedSql set, per kind (workflowApps: workflows, each with one or more app queries). */
export interface PinnedCounts {
  artifacts: number;
  widgets: number;
  scheduledQueries: number;
  scheduledQueryRuns: number;
  workflowApps: number;
}
