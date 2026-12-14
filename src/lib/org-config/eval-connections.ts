import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { isReferenceQuery, parseEvalsYaml, type EvalsYaml } from '../evals/case-schema';
import { connectionDialect } from '../warehouse/dialect-hints';
import { DIALECTS } from '../warehouse/dialects';
import type { ConnectionType } from '../warehouse/settings';
import type { SqlDialect } from '../warehouse/types';
import { orgConnections } from './connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from './connections-schema';
import { OrgConfigError, readStoredOrgConfig, withIssueLines, type OrgConfigIssue } from './loader';
import type { OrgYaml } from './schema';

// A save of evals.yaml must not add a case whose reference SQL names a
// connection org.yaml doesn't have, or has disabled: it saved fine
// and errored only when run ("can't be used", evals/runner.ts). Checked against
// the org.yaml the save stores, without the database.

type ConnectionSections = Partial<Pick<OrgYaml, 'connections' | 'warehouse'>>;

/**
 * The connections reference SQL can name under `org`, id to whether it is enabled: its
 * connections, or with none stored the env fallback, which only the deployment's own org has.
 */
function evalConnections(orgId: string, org: ConnectionSections): Map<string, boolean> {
  if (!org.connections && !org.warehouse) {
    return usesDeploymentSettings(orgId) ? new Map([[LEGACY_WAREHOUSE_CONNECTION_ID, true]]) : new Map();
  }
  return new Map(orgConnections(org).map((c) => [c.id, c.enabled]));
}

interface NamedConnection {
  caseId: string;
  connection: string;
  path: string;
}

/** Each KPI whose reference SQL names a connection, in file order. */
function namedConnections(evals: EvalsYaml): NamedConnection[] {
  return evals.cases.flatMap((c, i) =>
    (c.expect?.kpis ?? []).flatMap((k, j) =>
      k.referenceSql !== undefined && k.connection !== undefined
        ? [{ caseId: c.id, connection: k.connection, path: `cases[${i}].expect.kpis[${j}].connection` }]
        : [],
    ),
  );
}

const pairKey = (n: NamedConnection) => JSON.stringify([n.caseId, n.connection]);

/** Why case `caseId` can't run on `id`; `ids`: the connections org.yaml has. */
function evalConnectionRefusal(caseId: string, id: string, enabled: boolean | undefined, ids: string[]): string {
  if (enabled === false) {
    return `Case "${caseId}" runs its reference SQL on connection "${id}", which is disabled in org.yaml. Enable it in Settings → Databases first, or name another connection.`;
  }
  const fix = ids.length > 0 ? `Name one it has (${ids.map((i) => `"${i}"`).join(', ')}), or add "${id}"` : `Add "${id}"`;
  return `Case "${caseId}" runs its reference SQL on connection "${id}", which org.yaml doesn't have. ${fix} in Settings → Databases first.`;
}

/**
 * Issues for each KPI in `evalsYaml` whose reference SQL names a connection `org` doesn't
 * have or has disabled, each at its line. A case that named that connection in `storedEvalsYaml`
 * (the version the save replaces) isn't refused: a connection removed or disabled since is the
 * org.yaml save's to report, and refusing here would only block edits to other cases. An
 * `evalsYaml` that doesn't parse has no issues here: validation reports it.
 */
export function evalCaseConnectionIssues(
  orgId: string,
  org: ConnectionSections,
  evalsYaml: string,
  storedEvalsYaml: string,
): OrgConfigIssue[] {
  const parsed = parseEvalsYaml(evalsYaml);
  if (!parsed.ok) return [];
  const named = namedConnections(parsed.value);
  if (named.length === 0) return [];
  const stored = parseEvalsYaml(storedEvalsYaml);
  const kept = new Set(stored.ok ? namedConnections(stored.value).map(pairKey) : []);
  const available = evalConnections(orgId, org);
  const issues = named.flatMap((n): OrgConfigIssue[] => {
    const enabled = available.get(n.connection);
    if (enabled === true || kept.has(pairKey(n))) return [];
    return [{ file: 'evals.yaml', path: n.path, message: evalConnectionRefusal(n.caseId, n.connection, enabled, [...available.keys()]) }];
  });
  return withIssueLines(evalsYaml, issues);
}

/**
 * The engine and SQL dialect of each connection reference SQL can name under `org`, as saving
 * checks it (connectionDialects in loader.ts): with none stored, the env fallback's "warehouse"
 * (Snowflake), which only the deployment's own org has.
 */
function evalConnectionDialects(orgId: string, org: ConnectionSections): Map<string, { type: ConnectionType; dialect: SqlDialect }> {
  if (!org.connections && !org.warehouse) {
    return usesDeploymentSettings(orgId) ? new Map([[LEGACY_WAREHOUSE_CONNECTION_ID, { type: 'snowflake', dialect: 'snowflake' }]]) : new Map();
  }
  return new Map(orgConnections(org).map((c) => [c.id, { type: c.type, dialect: connectionDialect(c.type, c.type === 'mysql' ? c.settings : undefined) }]));
}

/**
 * Issues for each case of `evalsYaml`, the evals.yaml a save keeps from `stored` (the version it
 * replaces) without validating it, whose reference SQL passes the check saving makes under
 * `stored`'s org.yaml and fails it under `org`: a connection a KPI names is added, or
 * reads SQL another way (a MySQL connection made MariaDB). Left unreported, every later Config
 * files save, of any file, is refused over that KPI. A connection retyped under the same id is
 * the saved SQL guard's (savedSqlConnectionIssues names its cases, whatever their SQL); a KPI
 * without connection is Snowflake SQL either way. Nothing is reported when `stored`'s connections
 * or `evalsYaml` can't be read here: which cases passed isn't known.
 */
export function keptEvalCaseDialectIssues(
  orgId: string,
  org: ConnectionSections,
  stored: { orgYaml: string; schemaVersion: number },
  evalsYaml: string,
): OrgConfigIssue[] {
  const parsed = parseEvalsYaml(evalsYaml);
  if (!parsed.ok) return [];
  const { sections } = readStoredOrgConfig({ orgYaml: stored.orgYaml, semanticYaml: '', schemaVersion: stored.schemaVersion });
  const { connections, warehouse } = sections;
  if (connections instanceof OrgConfigError || warehouse instanceof OrgConfigError) return [];
  const before = evalConnectionDialects(orgId, { connections: connections as OrgYaml['connections'], warehouse: warehouse as OrgYaml['warehouse'] });
  const after = evalConnectionDialects(orgId, org);
  const reported = new Set<string>();
  return parsed.value.cases.flatMap((c) =>
    (c.expect?.kpis ?? []).flatMap((k): OrgConfigIssue[] => {
      if (k.referenceSql === undefined || k.connection === undefined) return [];
      const [was, now] = [before.get(k.connection), after.get(k.connection)];
      if (!now || now.dialect === was?.dialect || (was && was.type !== now.type)) return [];
      if ((was && !isReferenceQuery(k.referenceSql, was.dialect)) || isReferenceQuery(k.referenceSql, now.dialect)) return [];
      const key = JSON.stringify([c.id, k.connection]);
      if (reported.has(key)) return [];
      reported.add(key);
      const label = DIALECTS[now.dialect].label;
      return [
        {
          file: 'org.yaml',
          path: `connections.${k.connection}`,
          message: `Case "${c.id}" in evals.yaml runs its reference SQL on connection "${k.connection}", which this org.yaml makes ${label}: it isn't a single read-only ${label} query (SELECT or WITH). Rewrite it for ${label}, or change its connection in evals.yaml, first.`,
        },
      ];
    }),
  );
}
