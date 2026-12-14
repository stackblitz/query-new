import {
  snowflakeTools,
  executeListTables,
  executeDescribeTable,
  executeQuerySnowflake,
  executeListTablesOn,
  executeDescribeTableOn,
  listTablesForModel,
  retiredMark,
  describeTableForModel,
  listTablesSchema,
  describeTableSchema,
  querySnowflakeSchema,
} from '../tools/snowflake';
import { agentQueryLog } from '@/lib/warehouse/query-log';
import { queryDeadline, type QueryDeadline } from '@/lib/warehouse/deadlines';
import { RUN_SQL_TOOL } from '../tool-names';
import { defaultWarehouseSection } from '@/lib/org-config/warehouse';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { QueryRefusedError, WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { ListingTooLargeError, ObjectNameError, QueryTimeoutError } from '@/lib/warehouse/errors';
import { lookupFailure } from '@/lib/warehouse/query-failure';
import { tableAccessPolicy, type TableAccessPolicy } from '@/lib/warehouse/table-access';
import { ConnectionToolError, type ConnectedClient, type RunConnection, type RunConnections } from '@/lib/warehouse/run-connections';
import { unsetEnv } from './health';
import { unknownTool, type Connector, type ConnectorContext, type ToolResult } from './types';

/** The client a call runs on: the run's connections (W.9), else the run's Snowflake client. */
async function connect(ctx: ConnectorContext, connection: string | undefined): Promise<ConnectedClient | null> {
  if (ctx.connections) return ctx.connections.client(connection);
  return ctx.snowflakeConnection ? { client: ctx.snowflakeConnection } : null;
}

/** A listing's rows, each retired one marked with its replacement, on the connection `on` only. */
type ListedRow = Awaited<ReturnType<typeof executeListTables | typeof executeListTablesOn>>['tables'][number];
function markRetired(ctx: ConnectorContext, on: string | undefined, tables: ListedRow[]) {
  return tables.map((t) => ({ ...t, ...retiredMark(ctx.retiredTables, on, [t.table_catalog, t.table_schema, t.table_name]) }));
}

/** The tableAccess policy list_tables and describe_table apply on connection `id`, for the user run_sql checks: none without an org, as withQueryLog. */
async function metadataAccess(ctx: ConnectorContext, id: string | undefined): Promise<TableAccessPolicy | null> {
  return ctx.orgId ? tableAccessPolicy({ orgId: ctx.orgId, userId: ctx.userId ?? null, connectionId: id ?? null }) : null;
}

/** With two or more connections, a result says which one it came from. */
function tagged<T extends object>(connections: RunConnections | undefined, id: string | undefined, value: T): T | (T & { connection: string }) {
  return connections?.multi && id !== undefined ? { connection: id, ...value } : value;
}

// The Snowflake path keeps the Snowflake queries (SHOW, DESCRIBE, semantic
// views, row counts): connection.type, not the client's class, decides, so a
// stand-in client works the same way.
const isSnowflake = ({ connection }: ConnectedClient) => connection === undefined || connection.type === 'snowflake';

// A ConnectionToolError is in plain words already, and a listing too large is our own advice. A listing's
// own error can name the host or the account, and the result reaches the run's events: its engine's rule words it,
// and its code is logged.
async function unavailableEntry(connection: RunConnection, reason: unknown): Promise<{ connection: string; error: string }> {
  if (reason instanceof ConnectionToolError || reason instanceof QueryRefusedError) return { connection: connection.id, error: reason.message };
  const failure = reason instanceof ListingTooLargeError ? reason.message : await lookupFailure(reason, connection.type, `[list_tables] listing connection "${connection.id}" failed`);
  return { connection: connection.id, error: `Connection "${connection.id}" (${connection.label}) could not be listed: ${failure}` };
}

// A call that connected and then failed. Ours are in words the agent acts on: the read-only guard's
// refusal, a warehouse limit, a deadline, a table name it got wrong, a listing too large to return. A driver's can name the host, the account or
// the user, and the result reaches the run's events: its engine's rule words it, and its code is logged.
async function callFailure(error: unknown, name: string, { connection }: ConnectedClient): Promise<ToolResult> {
  if (error instanceof QueryRefusedError || error instanceof WarehouseLimitError || error instanceof QueryTimeoutError || error instanceof ObjectNameError || error instanceof ListingTooLargeError) {
    return { type: 'error', error: error.message };
  }
  const on = connection ? `connection "${connection.id}"` : "the run's Snowflake connection";
  return { type: 'error', error: await lookupFailure(error, connection?.type ?? 'snowflake', `[${name}] ${on} failed`) };
}

/** list_tables without `connection` and with two or more: every connection, each row tagged; one that fails is reported, not fatal. */
async function listEveryConnection(ctx: ConnectorContext, connections: RunConnections, args: ReturnType<typeof listTablesSchema.parse>, deadline: QueryDeadline): Promise<ToolResult> {
  const settled = await Promise.allSettled(
    connections.list.map(async (c) => {
      const target = await connections.client(c.id);
      const access = await metadataAccess(ctx, c.id);
      const result = isSnowflake(target) ? await executeListTables(target.client as SnowflakeClient, args, deadline, access) : await executeListTablesOn(target.client, args, deadline, access);
      const reason = 'truncated_reason' in result ? result.truncated_reason : undefined;
      return { tables: markRetired(ctx, c.id, result.tables).map((t) => ({ connection: c.id, ...t })), cut: reason === undefined ? undefined : `Connection "${c.id}": ${reason}` };
    }),
  );
  const tables = settled.flatMap((s) => (s.status === 'fulfilled' ? s.value.tables : []));
  const cut = settled.flatMap((s) => (s.status === 'fulfilled' && s.value.cut !== undefined ? [s.value.cut] : []));
  const unavailable = await Promise.all(settled.flatMap((s, i) => (s.status === 'rejected' ? [unavailableEntry(connections.list[i], s.reason)] : [])));
  if (tables.length === 0 && unavailable.length === connections.list.length) {
    return { type: 'error', error: unavailable.map((u) => u.error).join(' ') };
  }
  const data = {
    tables,
    count: tables.length,
    ...(cut.length > 0 && { truncated: true, truncated_reason: cut.join(' ') }),
    ...(unavailable.length > 0 && { unavailable }),
  };
  return { type: 'data', data };
}

export const snowflakeConnector: Connector = {
  type: 'snowflake',
  tools: snowflakeTools,
  concurrencySafe: ['list_tables', 'describe_table', RUN_SQL_TOOL],
  promptSection: () => undefined,
  async execute(name, toolInput, ctx) {
    const { connections } = ctx;
    // Catalog lookups get a short deadline of their own, and stop with the run.
    const metadata = queryDeadline('metadata', ctx.signal);
    if (name === 'list_tables' && connections?.multi) {
      const args = listTablesSchema.parse(toolInput);
      if (args.connection === undefined) return listEveryConnection(ctx, connections, args, metadata);
    }
    let target: ConnectedClient | null;
    try {
      // With one connection `connection` isn't in the schema: the call runs on it whatever it says,
      // unless the conversation is limited to picked connections: naming another is refused.
      const named = typeof toolInput.connection === 'string' ? toolInput.connection : undefined;
      target = await connect(ctx, connections?.multi || connections?.limited ? named : undefined);
    } catch (error) {
      if (error instanceof ConnectionToolError) return { type: 'error', error: error.message };
      throw error;
    }
    if (!target) {
      return { type: 'error', error: 'No Snowflake connection available' };
    }
    const id = target.connection?.id;
    // The connection a retired table is checked on: the run's default when it has no connections (W.8).
    const on = id ?? ctx.connectionId;
    switch (name) {
      case 'list_tables': {
        const args = listTablesSchema.parse(toolInput);
        try {
          const access = await metadataAccess(ctx, on);
          const listed = isSnowflake(target) ? await executeListTables(target.client as SnowflakeClient, args, metadata, access) : await executeListTablesOn(target.client, args, metadata, access);
          const result = { ...listed, tables: markRetired(ctx, on, listed.tables) };
          return { type: 'data', data: tagged(connections, id, result), modelData: tagged(connections, id, listTablesForModel<{ table_catalog?: string }>(result)) };
        } catch (error) {
          return callFailure(error, name, target);
        }
      }
      case 'describe_table': {
        const args = describeTableSchema.parse(toolInput);
        try {
          const retired = { retiredTables: ctx.retiredTables, connectionId: on };
          const access = await metadataAccess(ctx, on);
          const result = isSnowflake(target)
            ? await executeDescribeTable(target.client as SnowflakeClient, args, metadata, retired, access)
            : await executeDescribeTableOn(target.client, args, metadata, retired, access);
          return { type: 'data', data: tagged(connections, id, result), modelData: tagged(connections, id, describeTableForModel(result)) };
        } catch (error) {
          return callFailure(error, name, target);
        }
      }
      case RUN_SQL_TOOL: {
        const args = querySnowflakeSchema.parse(toolInput);
        // The history names the connection the query ran on; with one, that is the run's.
        const log = agentQueryLog(connections?.multi && id !== undefined ? { ...ctx, connectionId: id } : ctx);
        // Every engine gets the run's deadline and signal, Snowflake included.
        try {
          const { raw, model } = await executeQuerySnowflake(target.client, args, log, queryDeadline('agent-run', ctx.signal));
          return { type: 'data', data: tagged(connections, id, raw), modelData: tagged(connections, id, model) };
        } catch (error) {
          return callFailure(error, name, target);
        }
      }
      default:
        return unknownTool(name);
    }
  },
  // Mirrors resolveWarehouseCredentials (src/lib/warehouse/adapters/snowflake/resolve.ts): the
  // warehouse section or default Snowflake connection when there is one, else
  // the SNOWFLAKE_* env, even once a config is stored (the migration window),
  // unlike the other connectors. Not with stored connections, though.
  health: async (stored, deploymentEnv) => {
    if (stored && defaultWarehouseSection(stored)) return { status: 'ok', source: 'org-config' };
    if (!deploymentEnv || stored?.connections) return { status: 'unconfigured', source: 'org-config' };
    const missing = unsetEnv('SNOWFLAKE_ACCOUNT', 'SNOWFLAKE_USERNAME');
    if (!process.env.SNOWFLAKE_TOKEN && !process.env.SNOWFLAKE_PASSWORD) missing.push('SNOWFLAKE_TOKEN or SNOWFLAKE_PASSWORD');
    return missing.length > 0 ? { status: 'unconfigured', source: 'env', missing } : { status: 'ok', source: 'env' };
  },
};
