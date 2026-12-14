import type Anthropic from '@anthropic-ai/sdk';
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { profiles, workflowMembers, workflows } from '@/lib/db/schema';
import { isAllowedEmailDomain } from '@/lib/auth/validation';
import { getAllowedEmailDomains } from '@/lib/auth/config';
import { applyAppFileChanges } from '@/lib/workflow-app/files';
import { decideWorkflowRole, type WorkflowRole } from '@/lib/workflow-app/visibility';
import {
  MAX_APP_QUERIES,
  bindAppQuery,
  publicQueryView,
  validateAppQueryDefinition,
} from '@/lib/workflow-app/queries';
import type { AppFiles, AppQueries, AppQuery } from '@/lib/workflow-app/types';
import { withQueryLog, type QueryLogContext } from '@/lib/warehouse/query-log';
import { resolveConnectionId } from '@/lib/warehouse/adapters/snowflake/resolve';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { queryDeadline, type QueryDeadline } from '@/lib/warehouse/deadlines';
import { runSnowflakeIsAnother, type RunConnection, type RunConnections } from '@/lib/warehouse/run-connections';
import { runOnOtherEngine, type OtherEngineClient } from '@/lib/warehouse/saved-sql';
import type { QueryParams } from '@/lib/warehouse/types';

// ─────────────────────────────────────────────────────────────────────────────
// Tool schemas — the builder's "workbench" tools for authoring a workflow app.
// ─────────────────────────────────────────────────────────────────────────────

const workflowIdProp = { type: 'string', description: 'UUID of the workflow that owns the app' } as const;

export const workflowAppTools: Anthropic.Tool[] = [
  {
    name: 'write_app_files',
    description:
      "Create or overwrite files in the workflow's live app (Vite + React + Tailwind, running in a WebContainer in the user's browser). " +
      'The preview hot-reloads as soon as this returns. Paths are relative to the project root and must be under src/ ' +
      '(e.g. src/App.tsx, src/components/RevenueChart.tsx). Template files (package.json, configs, src/main.tsx, src/qn/*) are locked. ' +
      'Always send complete file contents — there is no patching. Write ONE file per call, one call per turn (lib.ts, then App.tsx, then components in on-screen order): each file renders in the preview as soon as it lands, and imports of files not yet written show "Building…" placeholders.',
    input_schema: {
      type: 'object' as const,
      properties: {
        workflow_id: workflowIdProp,
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              contents: { type: 'string', description: 'Full file contents' },
            },
            required: ['path', 'contents'],
          },
        },
        delete: { type: 'array', items: { type: 'string' }, description: 'Paths to remove' },
      },
      required: ['workflow_id', 'files'],
    },
  },
  {
    name: 'read_app_files',
    description:
      "Read the workflow app's current files and saved queries. Call this before editing an existing app — the user may have edited files by hand since your last turn.",
    input_schema: {
      type: 'object' as const,
      properties: {
        workflow_id: workflowIdProp,
        paths: { type: 'array', items: { type: 'string' }, description: 'Only these paths (default: all files)' },
      },
      required: ['workflow_id'],
    },
  },
  {
    name: 'save_app_query',
    description:
      'Save (or replace) a named, read-only Snowflake query the app can run with `useQuery(name, params)`. The app can ONLY run saved queries — never raw SQL. ' +
      'The query is test-run with param defaults before saving; it is only saved if it succeeds, and you get back the columns and sample rows so the UI can use the exact column names. ' +
      'Use `:param_name` placeholders for params. Aggregate in SQL: apps get at most 5000 rows.',
    input_schema: {
      type: 'object' as const,
      properties: {
        workflow_id: workflowIdProp,
        name: { type: 'string', description: 'camelCase identifier, e.g. monthlyRevenue' },
        description: { type: 'string' },
        sql: { type: 'string', description: 'SELECT or WITH query, `:param` placeholders for params' },
        params: {
          type: 'object',
          description:
            'Declared params: { name: { type: "string"|"number"|"boolean"|"date"|"string[]", default, description } }. Every param needs a sensible default.',
          additionalProperties: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['string', 'number', 'boolean', 'date', 'string[]'] },
              default: {},
              description: { type: 'string' },
            },
            required: ['type'],
          },
        },
      },
      required: ['workflow_id', 'name', 'sql'],
    },
  },
  {
    name: 'delete_app_query',
    description: 'Remove a saved app query.',
    input_schema: {
      type: 'object' as const,
      properties: { workflow_id: workflowIdProp, name: { type: 'string' } },
      required: ['workflow_id', 'name'],
    },
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Access
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The one access rule for workflow apps (decideWorkflowRole). Its owner and
 * invited editors can change it (builder, Code tab, agent settings, saved
 * queries, thumbnail); anyone else signed in with an org email can open and
 * use it — view it, run its saved queries, ask its agent, chat with it — when
 * its visibility is 'link' or 'org'. Returns null when the workflow doesn't
 * exist (or is in another org), it is private to its members, or the user has no org email.
 *
 * Sign-in is already limited to the org's domains (src/auth.ts); checking
 * the email here too keeps that true if another sign-in path is ever added.
 */
export async function getWorkflowRole(workflowId: string, userId: string, orgId: string): Promise<WorkflowRole | null> {
  const [row] = await db
    .select({ id: workflows.id, visibility: workflows.visibility, role: workflowMembers.role, email: profiles.email })
    .from(workflows)
    .leftJoin(workflowMembers, and(eq(workflowMembers.workflowId, workflows.id), eq(workflowMembers.userId, userId)))
    .leftJoin(profiles, eq(profiles.id, userId))
    .where(and(eq(workflows.id, workflowId), eq(workflows.orgId, orgId)));
  if (!row) return null;
  const inOrg = !!row.email && isAllowedEmailDomain(row.email, await getAllowedEmailDomains(orgId));
  return decideWorkflowRole({ memberRole: row.role, visibility: row.visibility }, inOrg);
}

async function assertCanEdit(workflowId: string, userId: string, orgId: string): Promise<void> {
  const role = await getWorkflowRole(workflowId, userId, orgId);
  if (role !== 'owner' && role !== 'editor') throw new Error('Not authorized to edit this workflow app');
}

// ─────────────────────────────────────────────────────────────────────────────
// File writes (shared by the builder tool and the Code tab's save)
// ─────────────────────────────────────────────────────────────────────────────

/** A write's `base` no longer matches the stored file: someone else changed it. */
export class AppFileConflictError extends Error {
  constructor(public readonly paths: string[]) {
    super(`Changed since you started editing: ${paths.join(', ')}`);
    this.name = 'AppFileConflictError';
  }
}

/**
 * `base` on a write is the stored contents the edit started from (null: the
 * file didn't exist). When given, the write only lands if the file is still
 * exactly that — so a Code-tab save can't silently overwrite a builder rewrite.
 * The builder's own writes omit it and always land.
 */
export async function updateAppFiles(
  workflowId: string,
  userId: string,
  orgId: string,
  writes: Array<{ path: string; contents: string; base?: string | null }>,
  deletes: string[] = [],
): Promise<{ written: string[]; deleted: string[]; files: string[] }> {
  await assertCanEdit(workflowId, userId, orgId);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ appFiles: workflows.appFiles })
      .from(workflows)
      .where(and(eq(workflows.id, workflowId), eq(workflows.orgId, orgId)))
      .for('update');
    if (!row) throw new Error('Workflow not found');
    const current = (row.appFiles ?? {}) as AppFiles;
    const conflicts = writes.filter((w) => w.base !== undefined && (current[w.path] ?? null) !== w.base).map((w) => w.path);
    if (conflicts.length) throw new AppFileConflictError(conflicts);
    const result = applyAppFileChanges(current, writes.map(({ path, contents }) => ({ path, contents })), deletes);
    if ('error' in result) throw new Error(result.error);
    await tx.update(workflows).set({ appFiles: result.files, updatedAt: new Date() }).where(and(eq(workflows.id, workflowId), eq(workflows.orgId, orgId)));
    return { written: result.written, deleted: result.deleted, files: Object.keys(result.files).sort() };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Query execution (shared by save_app_query's test run and the app bridge)
// ─────────────────────────────────────────────────────────────────────────────

/** A Snowflake client, or another engine's: its adapter's runQuery, with binds in its dialect. */
export type AppQueryClient = SnowflakeClient | Pick<OtherEngineClient, 'client' | 'dialect'>;

export async function runAppQuery(
  conn: AppQueryClient,
  query: AppQuery,
  params: Record<string, unknown> | undefined,
  limit: number,
  log: QueryLogContext | undefined,
  deadline: QueryDeadline,
): Promise<{ columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }> {
  const bound = 'dialect' in conn ? bindAppQuery(query, params ?? {}, conn.dialect) : bindAppQuery(query, params);
  if ('error' in bound) throw new Error(bound.error);
  return runBoundAppQuery(conn, bound, limit, log, deadline);
}

/**
 * Runs SQL already bound and checked by `bindAppQuery` (with the connection's
 * dialect for another engine). Lets a caller validate before it opens a
 * warehouse connection. Cancelled on the warehouse at `deadline` or when its
 * signal aborts.
 *
 * Snowflake runs it on the adapter's runQuery, as query_snowflake:
 * its read-only guard, a LIMIT appended after the query (never a subquery, so
 * its ORDER BY holds) or its own cap kept, and a fetch stopped at limit + 1
 * rows, which tells `truncated`. Rows are built by position under unique
 * names, NUMBER is exact and dates are the session's text.
 */
export async function runBoundAppQuery(
  conn: AppQueryClient,
  bound: { sql: string; binds: QueryParams },
  limit: number,
  log: QueryLogContext | undefined,
  deadline: QueryDeadline,
): Promise<{ columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }> {
  if ('dialect' in conn) {
    const { columns, rows, truncated } = await runOnOtherEngine(conn, bound.sql, { maxRows: limit, params: bound.binds, log, deadline });
    return { columns, rows, truncated };
  }
  const { timeoutMs, signal } = deadline;
  const { columns, rows, truncated } = await withQueryLog(
    log,
    bound.sql,
    () => conn.runQuery(bound.sql, { maxRows: limit, timeoutMs, params: bound.binds, ...(signal && { signal }) }),
    // The rows returned, as history counted the app's queries before: at most the limit.
    (r) => r.rows.length,
    (error) => conn.errorCode(error),
    (r) => r.usage.bytesProcessed,
  );
  return { columns, rows, truncated };
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers
// ─────────────────────────────────────────────────────────────────────────────

export async function executeWriteAppFiles(
  userId: string,
  orgId: string,
  args: { workflow_id: string; files?: Array<{ path: string; contents: string }>; delete?: string[] },
) {
  const result = await updateAppFiles(args.workflow_id, userId, orgId, args.files ?? [], args.delete ?? []);
  return { ...result, preview: 'The live preview reloads automatically.' };
}

export async function executeReadAppFiles(userId: string, orgId: string, args: { workflow_id: string; paths?: string[] }) {
  const role = await getWorkflowRole(args.workflow_id, userId, orgId);
  if (!role) throw new Error('Workflow not found');
  const [row] = await db
    .select({ appFiles: workflows.appFiles, appQueries: workflows.appQueries })
    .from(workflows)
    .where(and(eq(workflows.id, args.workflow_id), eq(workflows.orgId, orgId)));
  const files = (row?.appFiles ?? {}) as AppFiles;
  const selected = args.paths?.length
    ? Object.fromEntries(args.paths.filter((p) => p in files).map((p) => [p, files[p]]))
    : files;
  // As GET /api/workflows/[id]/app: a viewer's run may read the app, not its queries' SQL.
  // can_edit tells the model why the SQL is blank and that its writes will be refused.
  const queries = (row?.appQueries ?? {}) as AppQueries;
  const canEdit = role === 'owner' || role === 'editor';
  return { files: selected, all_paths: Object.keys(files).sort(), queries: canEdit ? queries : publicQueryView(queries), can_edit: canEdit };
}

/**
 * The connection save_app_query test-runs and saves on: with two or more connections,
 * the one the call names (its SQL's run_sql `connection`), which must be one of the run's; else
 * the run's.
 */
function appQueryConnection(named: unknown, runConnectionId: string | undefined, connections: readonly RunConnection[] | undefined): string | undefined {
  if (!connections || connections.length < 2) return runConnectionId;
  if (typeof named !== 'string' || !named) throw new Error('connection is required: the connection the SQL ran on (its run_sql `connection`).');
  if (!connections.some((c) => c.id === named)) throw new Error(`No connection "${named}". Use one of: ${connections.map((c) => c.id).join(', ')}.`);
  return named;
}

export async function executeSaveAppQuery(
  userId: string,
  orgId: string,
  conn: SnowflakeClient | undefined,
  /** `connection`: with two or more connections, the one the SQL ran on; ignored with one. */
  args: { workflow_id: string; name: string; description?: string; sql: string; params?: AppQuery['params']; connection?: unknown },
  runId?: string,
  /**
   * The connection `conn` is (ConnectorContext.connectionId). Unknown: the
   * org's default as of this save, which is `conn`'s unless the default
   * changed since the run selected its client.
   */
  runConnectionId?: string,
  /** The run's (ConnectorContext.signal): it cancels the test run. */
  signal?: AbortSignal,
  /**
   * The run's connections (W.9): with two or more, the query is test-run and saved on the one
   * `args.connection` names; one of another engine through its adapter.
   */
  connections?: Pick<RunConnections, 'list' | 'client'>,
) {
  await assertCanEdit(args.workflow_id, userId, orgId);
  const query: AppQuery = { description: args.description, sql: args.sql, params: args.params ?? {} };
  const ranOn = appQueryConnection(args.connection, runConnectionId, connections?.list);
  const otherEngine = connections?.list.find((c) => c.id === ranOn && c.type !== 'snowflake');
  // Checked in the dialect of the engine it test-runs on.
  const invalid = validateAppQueryDefinition(args.name, query, otherEngine?.dialect);
  if (invalid) throw new Error(invalid);
  // Another Snowflake connection than the run's client's: its own pooled login, through the run's connections. The
  // run's own too when its client is the org default's, in a run limited to picks without it.
  const otherSnowflake = !otherEngine && (ranOn !== runConnectionId || runSnowflakeIsAnother(connections?.list ?? [], ranOn, conn)) ? ranOn : undefined;
  if (!conn && !otherEngine && otherSnowflake === undefined) throw new Error('No Snowflake connection is available to test this query');
  // The app runs the query where it was test-run (W.8).
  query.connectionId = ranOn ?? await resolveConnectionId(orgId);

  // Test-run with defaults before saving: a query that fails here would fail
  // for every viewer of the app.
  const log = { orgId, userId, purpose: 'agent-run', workflowId: args.workflow_id, runId, connectionId: query.connectionId } as const;
  const client: AppQueryClient = otherEngine && connections
    ? { client: (await connections.client(otherEngine.id)).client, dialect: otherEngine.dialect }
    : otherSnowflake !== undefined && connections
      ? (await connections.client(otherSnowflake)).client as unknown as SnowflakeClient
      : conn!;
  const sample = await runAppQuery(client, query, {}, 5, log, queryDeadline('agent-run', signal));
  query.columns = sample.columns;

  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ appQueries: workflows.appQueries })
      .from(workflows)
      .where(and(eq(workflows.id, args.workflow_id), eq(workflows.orgId, orgId)))
      .for('update');
    const queries = { ...((row?.appQueries ?? {}) as AppQueries), [args.name]: query };
    if (Object.keys(queries).length > MAX_APP_QUERIES) throw new Error(`An app can have at most ${MAX_APP_QUERIES} queries`);
    await tx.update(workflows).set({ appQueries: queries, updatedAt: new Date() }).where(and(eq(workflows.id, args.workflow_id), eq(workflows.orgId, orgId)));
  });

  return {
    saved: args.name,
    columns: sample.columns,
    sample_rows: sample.rows,
    usage: `const { data, loading, error } = useQuery('${args.name}'${Object.keys(query.params ?? {}).length ? ', { ... }' : ''})`,
  };
}

export async function executeDeleteAppQuery(userId: string, orgId: string, args: { workflow_id: string; name: string }) {
  await assertCanEdit(args.workflow_id, userId, orgId);
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ appQueries: workflows.appQueries })
      .from(workflows)
      .where(and(eq(workflows.id, args.workflow_id), eq(workflows.orgId, orgId)))
      .for('update');
    const queries = { ...((row?.appQueries ?? {}) as AppQueries) };
    delete queries[args.name];
    await tx.update(workflows).set({ appQueries: queries, updatedAt: new Date() }).where(and(eq(workflows.id, args.workflow_id), eq(workflows.orgId, orgId)));
  });
  return { deleted: args.name };
}
