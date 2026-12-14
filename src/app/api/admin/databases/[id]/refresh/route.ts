import { NextResponse } from 'next/server';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/require-admin';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import { redactSecrets } from '@/lib/warehouse/checks';
import { connectionFingerprint, recordSchemaRefresh } from '@/lib/warehouse/connection-state';
import { ADAPTERS, ConnectionUnavailableError, resolveConnectionSecret } from '@/lib/warehouse/connections';
import { connectionHost, connectionSecretRefs, type ConnectionSettings } from '@/lib/warehouse/settings';
import { admitConnectionTest, endConnectionTest } from '@/lib/warehouse/test-limits';
import type { TableInfo } from '@/lib/warehouse/types';
import { refused, storedConnections } from '../../shared';

// POST: Settings → Databases → a connection's Data tab, "Refresh" (W.10):
// lists the tables the saved connection may answer from (its
// adapter's listTables, inside its configured schemas or datasets), records
// the refresh in connection_state with how many tables it found (the list's
// table count), and returns them by schema for the schema browser. Signs in to
// the customer's database, so it takes the same per-admin limits as a test.
// Names and comments only: no rows are read. Admin-only, in the admin's own org.
// Every refresh that signs in is audited as connection.refresh, as a test is.

export const maxDuration = 90;

const LIST_TIMEOUT_MS = 60_000;

type Params = { params: Promise<{ id: string }> };

interface RefreshedSchema {
  name: string;
  /** For engines with three-part names: the database, project or catalog. */
  catalog?: string;
  tables: { name: string; kind: TableInfo['kind']; description: string | null }[];
}

/** `tables` by schema, schemas and tables in name order. */
function bySchema(tables: TableInfo[]): RefreshedSchema[] {
  const schemas = new Map<string, RefreshedSchema>();
  for (const t of tables) {
    const key = `${t.catalog ?? ''}.${t.schema}`;
    const schema = schemas.get(key) ?? schemas.set(key, { name: t.schema, ...(t.catalog && { catalog: t.catalog }), tables: [] }).get(key)!;
    schema.tables.push({ name: t.name, kind: t.kind, description: t.description ?? null });
  }
  const order = (a: string, b: string) => a.localeCompare(b, 'en');
  return [...schemas.values()].sort((a, b) => order(a.catalog ?? '', b.catalog ?? '') || order(a.name, b.name)).map((s) => ({ ...s, tables: s.tables.sort((a, b) => order(a.name, b.name)) }));
}

export async function POST(_request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId, email } = admin;
  const { id } = await params;

  const row = await getLatestOrgConfigVersion(orgId);
  const stored = row ? storedConnections(row) : null;
  if (stored?.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored?.connections.find((c) => c.id === id);
  if (!connection) return NextResponse.json({ error: `No connection "${id}"` }, { status: 404 });
  const { type } = connection;
  const settings = connection.settings as ConnectionSettings;

  const busy = admitConnectionTest(email);
  if (busy) return NextResponse.json({ error: busy }, { status: 429 });
  try {
    // Before the secrets resolve, as the test route does: a secret set meanwhile leaves the old version.
    const fingerprint = await connectionFingerprint(orgId, { type, settings });
    const resolved: Record<string, string> = {};
    try {
      for (const [role, ref] of Object.entries(connectionSecretRefs(type, settings))) resolved[role] = await resolveConnectionSecret(orgId, id, ref);
    } catch (error) {
      // Names the connection and the reference, never a value.
      if (error instanceof ConnectionUnavailableError) return refused(error.message);
      throw error;
    }
    const redactions = [...Object.values(resolved), connectionHost(type, settings).host ?? undefined];
    const startedAt = new Date();
    // Recorded only with a fingerprint, as the test route records a test: a refresh it can't tie to these settings would read as theirs.
    const record = async (outcome: { ok: boolean; error?: string; tableCount?: number }) => {
      if (fingerprint) await recordSchemaRefresh(orgId, id, fingerprint, outcome, async () => redactions, startedAt);
      await recordAuditEventBestEffort({ orgId, actorEmail: email, action: 'connection.refresh', target: id, metadata: { type, ok: outcome.ok, recorded: fingerprint !== null, ...(outcome.tableCount !== undefined && { tableCount: outcome.tableCount }) } });
    };

    let tables: TableInfo[];
    try {
      const adapter = await ADAPTERS[type]();
      const client = await adapter.connect(settings as never, resolved, { hostPolicy: hostPolicyForOrg(orgId) });
      try {
        tables = await client.listTables(undefined, { timeoutMs: LIST_TIMEOUT_MS });
      } finally {
        await client.close().catch(() => {});
      }
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error), redactions);
      await record({ ok: false, error: message });
      return NextResponse.json({ error: `Could not list the tables: ${message}` }, { status: 502 });
    }
    await record({ ok: true, tableCount: tables.length });
    return NextResponse.json({ at: startedAt.toISOString(), tableCount: tables.length, schemas: bySchema(tables) });
  } finally {
    endConnectionTest(email);
  }
}
