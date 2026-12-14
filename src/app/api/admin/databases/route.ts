import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/require-admin';
import { unbindAwaitsOrg } from '@/lib/dashboards/unbind-foreign-connections';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { addConnectionToOrgYaml, setConnectionDescriptionInOrgYaml } from '@/lib/org-config/connection-yaml';
import { LEGACY_WAREHOUSE_CONNECTION_ID, LEGACY_WAREHOUSE_CONNECTION_TYPE, LEGACY_WAREHOUSE_TYPE_MESSAGE } from '@/lib/org-config/connections-schema';
import { resolveWarehouseSettings } from '@/lib/org-config/warehouse';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { getConnectionStates, type ConnectionState } from '@/lib/warehouse/connection-state';
import { connectionUsageSince, type ConnectionUsage } from '@/lib/warehouse/connection-usage';
import { CONNECTION_FORMS } from '@/lib/warehouse/forms';
import {
  ConnectionTypeSchema,
  connectionIdIssue,
  edited,
  ExpectedVersionSchema,
  FormValuesSchema,
  latestForEdit,
  namesUsedElsewhere,
  readJson,
  refused,
  saveWithSecrets,
  type Issue,
  secretNamer,
  settingsFromForm,
  storedConnections,
  TypedSecretsSchema,
  validateEdit,
  zodIssues,
} from './shared';

// Settings → Databases (W.10). GET: the org's connections with their
// state (connection_state: last test, last refresh and its table count,
// health) and their queries in the last 7 days, never their
// settings, and whether the one-time widget unbind still waits on the org's
// connections. POST: add a connection. Admin-only, on the real
// session email.

const USAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = admin;

  const row = await getLatestOrgConfigVersion(orgId);
  const { connections, error } = row ? storedConnections(row) : { connections: [], error: null };
  let states: ConnectionState[] = [];
  let usage: Map<string, ConnectionUsage> | null = null;
  if (connections.length > 0) {
    const [readStates, readUsage] = await Promise.allSettled([getConnectionStates(orgId), connectionUsageSince(orgId, new Date(Date.now() - USAGE_WINDOW_MS))]);
    if (readStates.status === 'fulfilled') states = readStates.value;
    // The list still shows; each connection's status says it isn't known.
    else console.error(`[databases] connection states not read: ${readStates.reason instanceof Error ? readStates.reason.name : 'error'}`);
    if (readUsage.status === 'fulfilled') usage = readUsage.value;
    // The list still shows, without query counts.
    else console.error(`[databases] connection usage not read: ${readUsage.reason instanceof Error ? readUsage.reason.name : 'error'}`);
  }
  const stateOf = new Map(states.map((s) => [s.connectionId, s]));
  let unbindPending = false;
  try {
    unbindPending = await unbindAwaitsOrg(orgId);
  } catch (err) {
    // The list still shows, without the notice.
    console.error(`[databases] widget unbind list not read: ${err instanceof Error ? err.name : 'error'}`);
  }
  return NextResponse.json({
    version: row?.version ?? null,
    packOwned: row?.createdBy === PACK_ACTOR,
    error,
    envFallback: !error && onEnvFallback(orgId, connections),
    unbindPending,
    connections: connections.map(({ settings: _settings, ...summary }) => ({
      ...summary,
      state: stateOf.get(summary.id) ?? null,
      /** Queries in the last 7 days; null when they couldn't be read. */
      usage7d: usage ? (usage.get(summary.id) ?? { queries: 0, failed: 0, durationMs: 0 }) : null,
    })),
  });
}

/** With nothing stored, the deployment's own org may still query through the SNOWFLAKE_* env. */
function onEnvFallback(orgId: string, connections: unknown[]): boolean {
  if (connections.length > 0 || !usesDeploymentSettings(orgId)) return false;
  const env = resolveWarehouseSettings(undefined, true);
  return env.source === 'env' && Boolean(env.account);
}

const CreateBodySchema = z.strictObject({
  /** The version the page was loaded from; the save is refused if anyone saved since. */
  expectedVersion: ExpectedVersionSchema,
  id: z.string(),
  type: ConnectionTypeSchema,
  label: z.string(),
  description: z.string().optional(),
  /** false: /api/health skips it. */
  healthCheck: z.boolean().optional(),
  values: FormValuesSchema,
  secrets: TypedSecretsSchema,
  /**
   * Descriptions for the org's connections that have none, by id: once this one
   * makes two, each needs one, so the add form asks for them.
   */
  descriptions: z.record(z.string(), z.string()).optional(),
});

/**
 * Adds connection `id`: secrets typed into the form are stored as org secrets
 * named after it (DB_<ID>_<WHAT>), and org.yaml gets the entry, referring to
 * them. The org's first connection is its default: Snowflake until the SQL
 * tools run on other engines (W.9), and `warehouse` on the env fallback.
 * `descriptions` describes existing connections that have none, in the same save.
 */
export async function POST(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = admin;

  const json = await readJson(request);
  if (!json.ok) return json.response;
  const body = CreateBodySchema.safeParse(json.body);
  if (!body.success) return refused('Invalid connection', zodIssues(body.error));
  const { expectedVersion, id, type, values, secrets } = body.data;
  const idIssue = connectionIdIssue(id);
  if (idIssue) return refused('Invalid connection', [idIssue]);

  const form = CONNECTION_FORMS[type];
  const built = settingsFromForm(form, values, secrets, secretNamer(id, values));
  if ('issues' in built) return refused('Invalid connection', built.issues);

  const row = await latestForEdit(orgId, expectedVersion);
  if (row instanceof NextResponse) return row;
  const stored = storedConnections(row);
  if (stored.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  if (stored.connections.some((c) => c.id === id)) return refused('Invalid connection', [{ path: 'id', message: `A connection "${id}" already exists. Choose another id.` }]);

  const isDefault = stored.connections.length === 0;
  // Saved SQL in such an org names the env connection "warehouse" (0098's backfill, resolveConnectionId);
  // once anything is stored, that id resolves only to a stored connection of that id.
  const envFallback = isDefault && onEnvFallback(orgId, stored.connections);
  if (envFallback && type !== LEGACY_WAREHOUSE_CONNECTION_TYPE) return refused('Invalid connection', [{ path: 'type', message: LEGACY_WAREHOUSE_TYPE_MESSAGE }]);
  if (envFallback && id !== LEGACY_WAREHOUSE_CONNECTION_ID) {
    return refused('Invalid connection', [
      { path: 'id', message: `Queries run on the SNOWFLAKE_* environment today, and saved dashboards and scheduled queries name it "${LEGACY_WAREHOUSE_CONNECTION_ID}". The first database keeps that id.` },
    ]);
  }

  const usedElsewhere = namesUsedElsewhere(row.orgYaml, id, built.typed);
  if (usedElsewhere.length > 0) return refused('Invalid connection', usedElsewhere);

  const descriptions = Object.entries(body.data.descriptions ?? {})
    .map(([other, text]) => [other, text.trim()] as const)
    .filter(([, text]) => text !== '');
  const describeIssues = descriptions.flatMap(([other]): Issue[] => {
    const existing = stored.connections.find((c) => c.id === other);
    if (!existing) return [{ path: `connections.${other}.description`, message: `No connection "${other}". Reload the page.` }];
    return existing.description ? [{ path: `connections.${other}.description`, message: `"${existing.label}" already has a description. Change it on its own page.` }] : [];
  });
  if (describeIssues.length > 0) return refused('Invalid connection', describeIssues);
  // Called inside edited(): a refused YAML edit is a 400.
  const described = () => descriptions.reduce((yaml, [other, text]) => setConnectionDescriptionInOrgYaml(yaml, other, text), row.orgYaml);

  const entry = (settings: Record<string, unknown>) => ({
    type,
    label: body.data.label.trim(),
    description: body.data.description?.trim() || undefined,
    healthCheck: body.data.healthCheck,
    settings,
  });
  const orgYaml = edited(() => addConnectionToOrgYaml(described(), id, entry(built.settings), isDefault));
  if (orgYaml instanceof NextResponse) return orgYaml;
  const invalid = validateEdit(orgId, row, orgYaml);
  if (invalid) return invalid;

  const saved = await saveWithSecrets(
    admin,
    row,
    id,
    built.typed,
    (nameOf) => {
      const named = settingsFromForm(form, values, secrets, nameOf);
      return 'issues' in named ? refused('Invalid connection', named.issues) : edited(() => addConnectionToOrgYaml(described(), id, entry(named.settings), isDefault));
    },
    { action: 'connection.create', target: id, metadata: { type, default: isDefault, ...(descriptions.length > 0 && { described: descriptions.map(([other]) => other) }) } },
  );
  if (saved instanceof NextResponse) return saved;
  return NextResponse.json({ version: saved.version, id }, { status: 201 });
}
