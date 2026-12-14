import { getCatalogScope, type CatalogScope } from '@/lib/org-config/catalog';
import { orgConnections } from '@/lib/org-config/connections';
import { defaultWarehouseSection } from '@/lib/org-config/warehouse';
import { agentQueryLog, withQueryLog } from '@/lib/warehouse/query-log';
import { ConnectionToolError, type RunConnection } from '@/lib/warehouse/run-connections';
import { scopingTools, executeCheckDataAvailability, checkDataAvailabilitySchema, runShowOn } from '../tools/scoping';
import { executeGetMetricsDocs, getDbtManifest } from '../tools/github';
import { metricsDocSynonyms } from '../tools/metrics-docs';
import { queryDeadline } from '@/lib/warehouse/deadlines';
import { unknownTool, type Connector } from './types';

// check_data_availability inserts a request draft, so it is not concurrency-safe.
// It needs a configured answer surface (org-config/catalog.ts), and is hidden
// without one rather than failing closed on every call. With the dbt tools on,
// concepts are also matched by the metrics doc's synonyms, and with a dbt
// manifest (dbt-lineage) missing items are looked up upstream of marts.
// It reads the run's default connection, where the answer surface is: on
// Snowflake through SHOW, on the client's runQuery, on any other
// engine through the adapter's listTables / describeTable. In a
// conversation limited to the connections picked in the composer,
// only when that one was picked, or else when the run's default, the first pick,
// has its own catalog: that is checked instead, as another connection is.
// On another engine, its freshness queries are in the org's query history and
// count against its warehouse limits, as run_sql's do.
// With two or more connections, `connection` names another of the run's to check
// instead: its answer surface is its own catalog (connections.<id>.answerCatalog),
// else what it answers from (connectionSurface).

/**
 * The answer surface of connection `c` without a catalog of its own, not the org's default: catalog.answerSurface
 * describes the default's database only, so another connection is checked across what it answers from, its configured schemas,
 * datasets or databases (RunConnection.scope, the prompt's "Answers from"), all its adapter's listTables lists.
 * Matched by their own name: a BigQuery `project.dataset` or Databricks `catalog.schema` lists as that schema.
 * Undefined when it names none: there is nothing to check, and every lookup would read as missing.
 */
function connectionSurface(c: RunConnection): CatalogScope | undefined {
  if (c.scope.length === 0) return undefined;
  // A Snowflake connection's is its database.schema, for the SHOW path's IN SCHEMA <db>.<schema>.
  const [database, schema] = c.type === 'snowflake' ? c.scope[0].split('.') : ['', ''];
  const schemas = c.type === 'snowflake' ? [schema] : [...new Set(c.scope.map((s) => s.split('.').at(-1)!))];
  return { source: 'org-config', database, schemas, defaultDatabase: database, defaultSchema: '', excludeSchemas: [], excludeSchemaPrefixes: [], dbtOnlyLayers: [] };
}

export const scopingConnector: Connector = {
  type: 'scoping',
  tools: scopingTools,
  promptSection: () => undefined,
  async execute(name, toolInput, { connectors, snowflakeConnection, connections, userId, runId, orgId, dashboardId, signal }) {
    if (name !== 'check_data_availability') return unknownTool(name);
    const fallback = connections?.defaultConnection;
    // A limited run that didn't pick the org's default has the first pick as its default: the answer
    // surface describes the org's default, of whatever engine, so neither path may run on another one.
    // Refused in the words a call naming it gets, so the user learns to add it in Sources,
    // unless that pick has its own catalog.
    const refusal = connections?.orgDefaultRefusal;
    if (refusal !== undefined) {
      return { type: 'error', error: `check_data_availability looks tables up on the org's default connection only. ${refusal}` };
    }
    // With one connection `connection` isn't in the schema: the call checks it whatever it says, unless the
    // conversation is limited to picked connections: naming another is refused, as the SQL tools do (snowflake.ts).
    const named = (connections?.multi || connections?.limited) && typeof toolInput.connection === 'string' ? toolInput.connection : undefined;
    // Not the org's default (past the refusal: a first pick with its own catalog): checked as another connection is.
    const pickedDefault = fallback?.default === false ? fallback.id : undefined;
    const checked = named ?? pickedDefault;
    const another = checked !== undefined && (checked !== fallback?.id || pickedDefault !== undefined);
    const other = !another && fallback !== undefined && fallback.type !== 'snowflake';
    if (!another && !other && !snowflakeConnection) {
      return { type: 'error', error: 'No Snowflake connection available' };
    }
    if (!orgId) return { type: 'error', error: 'check_data_availability needs the run\'s org' };
    const args = checkDataAvailabilitySchema.parse(toolInput);
    const synonyms = connectors.enabled.has('dbt') ? async () => metricsDocSynonyms(await executeGetMetricsDocs(orgId, { topics: undefined })) : undefined;
    if (another) {
      const own = await getCatalogScope(orgId, checked);
      const configured = own.source === 'org-config' ? own : undefined;
      // Before connecting: with nothing to check, a connect is wasted.
      const listed = connections!.list.find((c) => c.id === checked);
      if (listed && !configured && !connectionSurface(listed)) {
        return { type: 'error', error: `check_data_availability can't check "${listed.id}": it names no schemas, datasets or databases it answers from. An org admin can set them in Settings → Databases.` };
      }
      let target;
      try {
        // Refuses a connection that isn't one of the run's: unpicked, disabled or unknown.
        target = await connections!.client(checked);
      } catch (error) {
        if (error instanceof ConnectionToolError) return { type: 'error', error: error.message };
        throw error;
      }
      const connection = target.connection!;
      const catalogScope = configured ?? connectionSurface(connection)!;
      // Without an answerCatalog, a Snowflake connection's database and schema settings: only checked as non-empty on save.
      const namesFrom = configured ? `connections.${connection.id}.answerCatalog` : `connections.${connection.id}'s database and schema settings`;
      // No dbt manifest: its marts are the default's, so every model would read as upstream of this connection's.
      // Named in the verdict's reasons and draft: a data-team ticket must say which database to look in.
      const common = { userId, runId, catalogScope, namesFrom, synonyms, connection: { id: connection.id, label: connection.label } };
      if (connection.type === 'snowflake') {
        return await executeCheckDataAvailability(args, { ...common, runShow: runShowOn(target.client, signal) });
      }
      const log = agentQueryLog({ orgId, userId, runId, dashboardId, connectionId: connection.id });
      return await executeCheckDataAvailability(args, {
        ...common,
        adapter: { client: target.client, type: connection.type, dialect: connection.dialect, deadline: queryDeadline('metadata', signal), queryLog: (sql, run) => withQueryLog(log, sql, run, (r) => r.rows.length, (e) => target.client.errorCode(e), (r) => r.usage.bytesProcessed) },
      });
    }
    const catalogScope = await getCatalogScope(orgId);
    const common = {
      userId,
      runId,
      catalogScope,
      synonyms,
      manifest: connectors.enabled.has('dbt-lineage') ? async () => (await getDbtManifest(orgId)).manifest : undefined,
    };
    if (other) {
      // The ANSWER_SURFACE_* env and the built-in values name Snowflake objects: another engine needs catalog.answerSurface (health).
      if (catalogScope.source !== 'org-config') {
        return { type: 'error', error: 'check_data_availability is not configured: set catalog.answerSurface in org.yaml to the schemas it checks.' };
      }
      let client, connection;
      try {
        ({ client, connection } = await connections!.client());
      } catch (error) {
        if (error instanceof ConnectionToolError) return { type: 'error', error: error.message };
        throw error;
      }
      // Each lookup and freshness query: the metadata deadline, and cancelled when the run stops.
      const log = agentQueryLog({ orgId, userId, runId, dashboardId, connectionId: connection?.id });
      return await executeCheckDataAvailability(args, {
        ...common,
        adapter: { client, type: fallback.type, dialect: fallback.dialect, deadline: queryDeadline('metadata', signal), queryLog: (sql, run) => withQueryLog(log, sql, run, (r) => r.rows.length, (e) => client.errorCode(e), (r) => r.usage.bytesProcessed) },
      });
    }
    return await executeCheckDataAvailability(args, {
      ...common,
      // Each SHOW: a short deadline, and cancelled when the run stops.
      runShow: runShowOn(snowflakeConnection!, signal),
    });
  },
  // Mirrors resolveCatalogScope and executeCheckDataAvailability's fail-closed
  // check: catalog.answerSurface when set, else the ANSWER_SURFACE_* env, even once
  // a config is stored. A default of another engine takes catalog.answerSurface
  // only: the env names Snowflake objects.
  health: async (stored, deploymentEnv) => {
    const fallback = stored?.connections ? orgConnections(stored).find((c) => c.default) : undefined;
    if (fallback && fallback.type !== 'snowflake') {
      return stored?.catalog?.answerSurface ? { status: 'ok', source: 'org-config' } : { status: 'unconfigured', source: 'org-config', missing: ['catalog.answerSurface'] };
    }
    if (stored?.connections && !defaultWarehouseSection(stored)) return { status: 'unconfigured', source: 'org-config', missing: ['a default connection'] };
    if (stored?.catalog?.answerSurface) return { status: 'ok', source: 'org-config' };
    if (!deploymentEnv) return { status: 'unconfigured', source: 'org-config' };
    const missing: string[] = [];
    if (!process.env.ANSWER_SURFACE_DATABASE?.trim()) missing.push('ANSWER_SURFACE_DATABASE');
    if (!process.env.ANSWER_SURFACE_SCHEMAS?.split(',').some((s) => s.trim())) missing.push('ANSWER_SURFACE_SCHEMAS');
    return missing.length > 0 ? { status: 'unconfigured', source: 'env', missing } : { status: 'ok', source: 'env' };
  },
};
