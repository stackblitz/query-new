import { sql } from 'drizzle-orm';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { parseEvalsYaml } from '../evals/case-schema';
import { CONNECTION_SPECS, type ConnectionType } from '../warehouse/settings';
import { orgConnections } from './connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from './connections-schema';
import { OrgConfigError, readStoredOrgConfig, type OrgConfigIssue } from './loader';
import type { OrgYaml } from './schema';
import type { OrgConfigTx } from './store';

// Server-only: a save of org.yaml must not take away a connection that saved
// SQL still runs on. Saved SQL (chat artifacts, dashboard widgets,
// scheduled queries, workflow app queries) records its connection's id (W.8);
// SQL from before connections, and from an org on the SNOWFLAKE_* env, records
// LEGACY_WAREHOUSE_CONNECTION_ID. Once a stored `connections` section lacks an
// id, every refresh and run of that SQL fails with `no connection "<id>"`; once
// the id names another engine, the SQL is sent there in its old dialect.
// Refused rather than mapped to another connection: which database the SQL
// ran on is the admin's to decide, and a refusal can say what depends on it.
// An evals.yaml case whose KPI names a connection (expect.kpis[].connection)
// runs its reference SQL there, in that engine's dialect,
// so it counts too. Disabling one takes it away as well: its saved
// SQL and cases fail ("is disabled", warehouse/connections.ts) until it is
// re-enabled, so a save that disables it is refused the same way.

type ConnectionSections = Partial<Pick<OrgYaml, 'connections' | 'warehouse'>>;

/**
 * The connections saved SQL resolves to under `org`, id to engine: its connections, or with
 * none stored the env fallback (Snowflake), which only the deployment's own org has (resolveWarehouseSettings).
 */
export function savedSqlConnectionIds(orgId: string, org: ConnectionSections): Map<string, ConnectionType> {
  if (!org.connections && !org.warehouse) {
    return usesDeploymentSettings(orgId) ? new Map([[LEGACY_WAREHOUSE_CONNECTION_ID, 'snowflake']]) : new Map();
  }
  return new Map(orgConnections(org).map((c) => [c.id, c.type]));
}

/** The stored version's connection sections (none stored: none); null when they can't be read, so what they held isn't known. */
function storedSections(stored: { orgYaml: string; schemaVersion: number } | null): ConnectionSections | null {
  if (!stored) return {};
  const { sections } = readStoredOrgConfig({ orgYaml: stored.orgYaml, semanticYaml: '', schemaVersion: stored.schemaVersion });
  const { connections, warehouse } = sections;
  if (connections instanceof OrgConfigError || warehouse instanceof OrgConfigError) return null;
  return { connections: connections as OrgYaml['connections'], warehouse: warehouse as OrgYaml['warehouse'] };
}

/**
 * The connections saved SQL resolves to under the stored version (none stored: the env
 * fallback); null when its connections can't be read, so what they held isn't known.
 */
function storedConnectionIds(orgId: string, stored: { orgYaml: string; schemaVersion: number } | null): Map<string, ConnectionType> | null {
  const sections = storedSections(stored);
  return sections && savedSqlConnectionIds(orgId, sections);
}

/** The ids of `org`'s connections set `enabled: false`. */
function disabledConnectionIds(org: ConnectionSections): Set<string> {
  return new Set(orgConnections(org).flatMap((c) => (c.enabled ? [] : [c.id])));
}

/** What a save does to a connection saved SQL runs on: retypes it (the engine it was and the one it becomes), disables it, or (absent) drops it. */
type ConnectionChange = { from: ConnectionType; to: ConnectionType } | 'disabled';

const KINDS = [
  ['artifacts', 'chat artifact'],
  ['widgets', 'dashboard widget'],
  ['scheduledQueries', 'scheduled query'],
  ['workflowApps', 'workflow app'],
] as const;

type SavedSqlKind = (typeof KINDS)[number][0];

export type SavedSqlCounts = Record<SavedSqlKind, number>;

/**
 * How much of `orgId`'s saved SQL names each of `ids`; ids nothing names are left out.
 * A widget counts on the connection its refresh runs SQL on (dashboards/refresh.ts):
 * a 'sql' data_source's connectionId, else connection_id, and only when it has SQL to
 * run (widgetHasSql): a tool source keeps connection_id but runs none, its grains and aggregate aside.
 */
export async function savedSqlCounts(tx: Pick<OrgConfigTx, 'execute'>, orgId: string, ids: string[]): Promise<Map<string, SavedSqlCounts>> {
  const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const { rows } = await tx.execute<{ connection_id: string; kind: SavedSqlKind; n: number }>(sql`
    SELECT a.connection_id, 'artifacts' AS kind, count(*)::int AS n
      FROM app.artifacts a JOIN app.sessions s ON s.id = a.session_id
     WHERE s.org_id = ${orgId} AND a.connection_id IN (${list}) GROUP BY a.connection_id
    UNION ALL
    SELECT w.on_id, 'widgets', count(*)::int
      FROM (
        SELECT CASE WHEN jsonb_typeof(w.data_source) = 'object' AND w.data_source->>'kind' = 'sql'
                    THEN coalesce(w.data_source->>'connectionId', w.connection_id)
                    ELSE w.connection_id END AS on_id
          FROM app.dashboard_widgets w JOIN app.dashboards d ON d.id = w.dashboard_id
         WHERE d.org_id = ${orgId}
           AND (
             CASE WHEN jsonb_typeof(w.data_source) = 'object' THEN w.data_source->>'kind' <> 'tool' ELSE coalesce(w.query, '') <> '' END
             OR jsonb_path_exists(w.config, '$.granularity.options[*].query ? (@.type() == "string" && @ != "")')
             OR coalesce(w.config->'aggregate'->>'query', '') <> ''
           )
      ) w
     WHERE w.on_id IN (${list}) GROUP BY w.on_id
    UNION ALL
    SELECT connection_id, 'scheduledQueries', count(*)::int
      FROM app.scheduled_queries
     WHERE org_id = ${orgId} AND connection_id IN (${list}) GROUP BY connection_id
    UNION ALL
    SELECT q.value->>'connectionId', 'workflowApps', count(DISTINCT f.id)::int
      FROM app.workflows f CROSS JOIN LATERAL jsonb_each(f.app_queries) q
     WHERE f.org_id = ${orgId} AND jsonb_typeof(f.app_queries) = 'object' AND q.value->>'connectionId' IN (${list})
     GROUP BY q.value->>'connectionId'`);
  const counts = new Map<string, SavedSqlCounts>();
  for (const { connection_id: id, kind, n } of rows) {
    const entry = counts.get(id) ?? { artifacts: 0, widgets: 0, scheduledQueries: 0, workflowApps: 0 };
    entry[kind] = n;
    counts.set(id, entry);
  }
  return counts;
}

/** How many eval case ids a refusal names before "and N more". */
const EVAL_CASES_NAMED = 5;

/**
 * The ids of the cases in `evalsYaml` with a KPI whose reference SQL names
 * each of `ids`; ids no case names are left out. None when the file doesn't
 * parse here (already invalid, or saved by a newer build): which cases name
 * what isn't known, and refusing would only block edits that don't touch them.
 */
export function evalCasesOnConnections(evalsYaml: string | undefined, ids: string[]): Map<string, string[]> {
  const cases = new Map<string, string[]>();
  const parsed = parseEvalsYaml(evalsYaml ?? '');
  if (!parsed.ok) return cases;
  const wanted = new Set(ids);
  for (const c of parsed.value.cases) {
    const named = new Set((c.expect?.kpis ?? []).flatMap((k) => (k.referenceSql !== undefined && k.connection !== undefined && wanted.has(k.connection) ? [k.connection] : [])));
    for (const id of named) cases.set(id, [...(cases.get(id) ?? []), c.id]);
  }
  return cases;
}

const NO_SAVED_SQL: SavedSqlCounts = { artifacts: 0, widgets: 0, scheduledQueries: 0, workflowApps: 0 };

function plural(n: number, noun: string): string {
  if (n === 1) return `1 ${noun}`;
  return `${n} ${noun.endsWith('y') ? `${noun.slice(0, -1)}ies` : `${noun}s`}`;
}

/**
 * "Saved SQL runs on connection …": what depends on `id`, and how to keep it
 * working. `change`: the engine it was and the one this save makes it, or 'disabled'; absent, the save drops it.
 * `evalCases`: the ids of the evals.yaml cases whose reference SQL names it, in a sentence of their own.
 */
export function savedSqlRefusal(id: string, counts: SavedSqlCounts, change?: ConnectionChange, evalCases: string[] = []): string {
  const sentences: string[] = [];
  const parts = KINDS.filter(([kind]) => counts[kind] > 0).map(([kind, noun]) => plural(counts[kind], noun));
  if (parts.length > 0) {
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
    const legacy = id === LEGACY_WAREHOUSE_CONNECTION_ID ? ' (SQL saved on the SNOWFLAKE_* environment, or on the warehouse section, names it so)' : '';
    if (change === 'disabled') {
      sentences.push(`Saved SQL runs on connection "${id}"${legacy}, which this org.yaml disables: ${list}. Keep "${id}" enabled, or delete what uses it first.`);
    } else if (change) {
      const [from, to] = [CONNECTION_SPECS[change.from].label, CONNECTION_SPECS[change.to].label];
      sentences.push(`Saved SQL written for ${from} runs on connection "${id}"${legacy}, which this org.yaml makes ${to}: ${list}. Keep "${id}" a ${from} connection and add the ${to} database under another id, or delete what uses it first.`);
    } else {
      sentences.push(`Saved SQL runs on connection "${id}"${legacy}, which this org.yaml no longer has: ${list}. Keep a connection with the id "${id}" (connections.${id}), or delete what uses it first.`);
    }
  }
  if (evalCases.length > 0) sentences.push(evalCasesRefusal(id, evalCases, change));
  return sentences.join(' ');
}

/** The eval cases' part of a refusal. `change`: the engine `id` was and the one this save makes it, or 'disabled'; absent, the save drops it. */
function evalCasesRefusal(id: string, evalCases: string[], change?: ConnectionChange): string {
  const shown = evalCases.slice(0, EVAL_CASES_NAMED).map((c) => `"${c}"`).join(', ');
  const more = evalCases.length > EVAL_CASES_NAMED ? ` and ${evalCases.length - EVAL_CASES_NAMED} more` : '';
  const one = evalCases.length === 1;
  const cases = `${plural(evalCases.length, 'eval case')} in evals.yaml (${shown}${more}) ${one ? 'runs its' : 'run their'} reference SQL on connection "${id}"`;
  const move = `or change ${one ? 'its' : 'their'} connection in evals.yaml first`;
  if (change === 'disabled') return `${cases}, which this org.yaml disables. Keep "${id}" enabled, ${move}.`;
  if (change) {
    const [from, to] = [CONNECTION_SPECS[change.from].label, CONNECTION_SPECS[change.to].label];
    return `${cases}, which this org.yaml makes ${to}: it is written for ${from}. Keep "${id}" a ${from} connection and add the ${to} database under another id, ${move}.`;
  }
  return `${cases}, which this org.yaml no longer has. Keep a connection with the id "${id}" (connections.${id}), ${move}.`;
}

/**
 * The connections saved SQL resolves to under `stored` (null: before the first
 * version) that `org` drops, moves to another engine or disables, with the type each was.
 */
export function changedSavedSqlConnections(
  orgId: string,
  org: ConnectionSections,
  stored: { orgYaml: string; schemaVersion: number } | null,
): [string, ConnectionType][] {
  const sections = storedSections(stored);
  if (!sections) return [];
  const before = savedSqlConnectionIds(orgId, sections);
  const after = savedSqlConnectionIds(orgId, org);
  // One the stored version disables already is broken already: keeping it disabled changes nothing.
  const [wasDisabled, disabled] = [disabledConnectionIds(sections), disabledConnectionIds(org)];
  const changed = [...before].filter(([id, type]) => after.get(id) !== type || (disabled.has(id) && !wasDisabled.has(id)));
  // SQL can name LEGACY_WAREHOUSE_CONNECTION_ID with no such connection stored: the one-time pin
  // leaves it so in an org with none. It is Snowflake SQL, so adding the id as another
  // engine retypes it.
  const legacy = after.get(LEGACY_WAREHOUSE_CONNECTION_ID);
  if (!before.has(LEGACY_WAREHOUSE_CONNECTION_ID) && legacy !== undefined && legacy !== 'snowflake') {
    changed.push([LEGACY_WAREHOUSE_CONNECTION_ID, 'snowflake']);
  }
  return changed;
}

/**
 * Issues for each connection saved SQL resolves to under `stored` (null: before
 * the first version) that `org` drops, moves to another engine or disables, with what
 * still names it: saved SQL, and the cases of `evalsYaml` (the evals.yaml the
 * save stores) whose reference SQL names it. Ids the stored
 * version doesn't resolve either (already broken, or a type this build leaves
 * out) are not checked: refusing would only block edits that don't touch them.
 */
export async function savedSqlConnectionIssues(
  tx: Pick<OrgConfigTx, 'execute'>,
  orgId: string,
  org: ConnectionSections,
  stored: { orgYaml: string; schemaVersion: number } | null,
  evalsYaml: string | undefined,
): Promise<OrgConfigIssue[]> {
  const changed = changedSavedSqlConnections(orgId, org, stored);
  if (changed.length === 0) return [];
  const after = savedSqlConnectionIds(orgId, org);
  const ids = changed.map(([id]) => id);
  const counts = await savedSqlCounts(tx, orgId, ids);
  // Any engine: reference SQL runs on its connection's, so a retype sends it to another dialect.
  // Only ids the stored version has: a case naming the legacy id added above, with no such connection, errors already.
  const before = storedConnectionIds(orgId, stored);
  const evalCases = evalCasesOnConnections(evalsYaml, ids.filter((id) => before?.has(id)));
  return changed.flatMap(([id, from]) => {
    const c = counts.get(id);
    const cases = evalCases.get(id) ?? [];
    if (!c && cases.length === 0) return [];
    const to = after.get(id);
    // Still there as the same engine: changedSavedSqlConnections lists it because this save disables it.
    const change: ConnectionChange | undefined = to === undefined ? undefined : to === from ? 'disabled' : { from, to };
    const message = savedSqlRefusal(id, c ?? NO_SAVED_SQL, change, cases);
    const path = change === undefined ? 'connections' : change === 'disabled' ? `connections.${id}.enabled` : `connections.${id}.type`;
    return [{ file: 'org.yaml' as const, path, message }];
  });
}
