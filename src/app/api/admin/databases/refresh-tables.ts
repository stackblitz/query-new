import { NextResponse } from 'next/server';
import { recordAuditEventBestEffort } from '@/lib/audit';
import type { OrgConnection } from '@/lib/org-config/connections';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import { redactSecrets } from '@/lib/warehouse/checks';
import { connectionFingerprint, recordSchemaRefresh } from '@/lib/warehouse/connection-state';
import { ADAPTERS, ConnectionUnavailableError, resolveConnectionSecret } from '@/lib/warehouse/connections';
import { connectionHost, connectionSecretRefs, type ConnectionSettings } from '@/lib/warehouse/settings';
import { admitConnectionTest, endConnectionTest } from '@/lib/warehouse/test-limits';
import type { TableInfo } from '@/lib/warehouse/types';
import { refused } from './shared';

// A schema refresh of a saved connection (W.10): lists the tables it may
// answer from (its adapter's listTables, inside its configured schemas or
// datasets) and records the refresh in connection_state with how many it
// found. Signs in to the customer's database, so it takes the same per-admin
// limits as a test, and every refresh that signs in is audited as
// connection.refresh. Names and comments only: no rows are read. Shared by the
// Data tab's Refresh ([id]/refresh) and the guided setup's schema step
// (/api/admin/setup/schemas).

const LIST_TIMEOUT_MS = 60_000;

export interface RefreshedSchema {
  name: string;
  /** For engines with three-part names: the database, project or catalog. */
  catalog?: string;
  tables: { name: string; kind: TableInfo['kind']; description: string | null }[];
}

/** `tables` by schema, schemas and tables in name order. */
export function bySchema(tables: TableInfo[]): RefreshedSchema[] {
  const schemas = new Map<string, RefreshedSchema>();
  for (const t of tables) {
    const key = `${t.catalog ?? ''}.${t.schema}`;
    const schema = schemas.get(key) ?? schemas.set(key, { name: t.schema, ...(t.catalog && { catalog: t.catalog }), tables: [] }).get(key)!;
    schema.tables.push({ name: t.name, kind: t.kind, description: t.description ?? null });
  }
  const order = (a: string, b: string) => a.localeCompare(b, 'en');
  return [...schemas.values()].sort((a, b) => order(a.catalog ?? '', b.catalog ?? '') || order(a.name, b.name)).map((s) => ({ ...s, tables: s.tables.sort((a, b) => order(a.name, b.name)) }));
}

/** Refreshes saved connection `connection`: its tables and when the listing started, or the response to return instead. */
export async function refreshConnectionTables(
  admin: { orgId: string; email: string },
  connection: OrgConnection,
): Promise<{ at: Date; tables: TableInfo[] } | NextResponse> {
  const { orgId, email } = admin;
  const { id, type } = connection;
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
    return { at: startedAt, tables };
  } finally {
    endConnectionTest(email);
  }
}
