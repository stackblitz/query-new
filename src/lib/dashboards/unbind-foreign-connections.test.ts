import { describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import type { WidgetDataSource } from '@/types';
import { scopeWidgetConnection } from './portable';
import { orgConnectionsOf, parseUnbindArgs, restoredConnectionOf, revisitSkippedOrgOnSave, unbindRecordOf, UNBIND_FOREIGN_CONNECTIONS_ACTOR } from './unbind-foreign-connections';

const revokeCertificationIfChanged = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => false));
vi.mock('./certification', () => ({ revokeCertificationIfChanged }));

/**
 * What the one-time unbind judges a widget against, without
 * Postgres: the org's own connections, disabled ones and the app's own
 * `warehouse` included, are kept; an id the org has no connection for is
 * unbound. The real-Postgres run is unbind-foreign-connections.db.test.ts.
 */

const TENANT = '00000000-0000-0000-0000-0000000000aa';
const SNOWFLAKE = (id: string, extra = '') => `  ${id}:
    type: snowflake
    label: ${id}
    description: The ${id} marts.
${extra}    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: secret:SF_TOKEN }
`;
const CONNECTIONS = `connections:\n${SNOWFLAKE('a_main', '    default: true\n')}${SNOWFLAKE('a_off', '    enabled: false\n')}`;
const LEGACY = 'warehouse:\n  type: snowflake\n  account: acme-xy12345\n  username: SVC\n  warehouse: WH\n  database: D\n  schema: S\n  auth:\n    mode: pat\n    secretRef: secret:SF_TOKEN\n';

function judge(orgId: string, orgYaml: string | null, widget: { connectionId?: string | null; dataSource?: WidgetDataSource | null }) {
  const read = orgConnectionsOf(orgId, orgYaml === null ? null : { orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
  if (!read) throw new Error('unreadable');
  const { connectionId, dataSource } = scopeWidgetConnection(
    { type: 'kpi', title: 'w', connectionId: widget.connectionId ?? null, dataSource: widget.dataSource ?? null },
    read.connections,
  );
  return { connectionId, dataSource };
}

describe('orgConnectionsOf, as the unbind judges widgets', () => {
  it("keeps a widget on its org's disabled connection, and unbinds one on an id the org has no connection for", () => {
    expect(judge(TENANT, CONNECTIONS, { connectionId: 'a_off' })).toEqual({ connectionId: 'a_off', dataSource: null });
    expect(judge(TENANT, CONNECTIONS, { dataSource: { kind: 'sql', connectionId: 'a_off', query: 'SELECT 1' } as WidgetDataSource }))
      .toEqual({ connectionId: null, dataSource: { kind: 'sql', connectionId: 'a_off', query: 'SELECT 1' } });
    expect(judge(TENANT, CONNECTIONS, { connectionId: 'a_main' }).connectionId).toBe('a_main');
    expect(judge(TENANT, CONNECTIONS, { connectionId: 'b_only' }).connectionId).toBe('unbound:b_only');
  });

  it("keeps `warehouse` in an org with nothing stored, the deployment org's and a tenant's alike", () => {
    expect(judge(SINGLE_ORG_ID, null, { connectionId: 'warehouse' }).connectionId).toBe('warehouse');
    expect(judge(TENANT, null, { connectionId: 'warehouse' }).connectionId).toBe('warehouse');
    expect(judge(TENANT, null, { connectionId: 'b_only' }).connectionId).toBe('unbound:b_only');
  });

  it('keeps `warehouse` on the legacy section, and in a connections org with no connection of that id', () => {
    expect(judge(TENANT, LEGACY, { connectionId: 'warehouse' }).connectionId).toBe('warehouse');
    expect(judge(TENANT, CONNECTIONS, { connectionId: 'warehouse' }).connectionId).toBe('warehouse');
    // A backfilled `warehouse` column doesn't shield the foreign id its data source runs on.
    expect(judge(TENANT, CONNECTIONS, { connectionId: 'warehouse', dataSource: { kind: 'sql', connectionId: 'b_only', query: 'SELECT 1' } as WidgetDataSource }))
      .toEqual({ connectionId: 'unbound:b_only', dataSource: { kind: 'sql', query: 'SELECT 1' } });
  });

  it("is null when the org's connections can't be read", () => {
    expect(orgConnectionsOf(TENANT, { orgYaml: 'connections:\n  c_main:\n    type: snowflake\n', schemaVersion: ORG_CONFIG_SCHEMA_VERSION })).toBeNull();
  });
});

describe('the record of an unbound widget, and its restore', () => {
  const sql = (query: string, connectionId?: string) => ({ kind: 'sql', query, ...(connectionId === undefined ? {} : { connectionId }) }) as WidgetDataSource;
  const cases: [string, { connectionId: string | null; dataSource: WidgetDataSource | null }, string[]][] = [
    ['a foreign column', { connectionId: 'b_only', dataSource: null }, ['connection_id']],
    ['a foreign source', { connectionId: null, dataSource: sql('SELECT 1', 'b_only') }, ['connection_id', 'data_source.connectionId']],
    ['a foreign source over a backfilled warehouse column', { connectionId: 'warehouse', dataSource: sql('SELECT 2', 'b_only') }, ['connection_id', 'data_source.connectionId']],
    ['a foreign column a usable source shadows', { connectionId: 'b_only', dataSource: sql('SELECT 3', 'a_main') }, ['connection_id']],
  ];

  it.each(cases)('puts %s back exactly as it was, recording where its reference was stored', (_name, before, storedIn) => {
    const after = judge(TENANT, CONNECTIONS, before);
    expect(after).not.toEqual(before);
    const record = unbindRecordOf(before, after);
    expect(record.storedIn).toEqual(storedIn);
    expect(JSON.stringify(record)).not.toMatch(/SELECT/);
    expect(restoredConnectionOf(record, after)).toEqual(before);
  });

  it('leaves a widget whose connection changed since the unbind', () => {
    const before = { connectionId: null, dataSource: sql('SELECT 1', 'b_only') };
    const after = judge(TENANT, CONNECTIONS, before);
    const record = unbindRecordOf(before, after);
    expect(restoredConnectionOf(record, { ...after, connectionId: 'a_main' })).toBeNull();
    expect(restoredConnectionOf(record, { ...after, dataSource: sql('SELECT 1', 'a_main') })).toBeNull();
    expect(restoredConnectionOf(record, { ...after, dataSource: null })).toBeNull();
    // Its SQL edited since, connection as the step left it: the connection comes back, the edit stays.
    expect(restoredConnectionOf(record, { ...after, dataSource: sql('SELECT 99') })).toEqual({ connectionId: null, dataSource: sql('SELECT 99', 'b_only') });
  });
});

describe('parseUnbindArgs', () => {
  it('is a dry run unless --apply, of the unbind or with --restore its undo', () => {
    expect(parseUnbindArgs([])).toEqual({ restore: false, dryRun: true });
    expect(parseUnbindArgs(['--apply'])).toEqual({ restore: false, dryRun: false });
    expect(parseUnbindArgs(['--restore'])).toEqual({ restore: true, dryRun: true });
    expect(parseUnbindArgs(['--restore', '--apply'])).toEqual({ restore: true, dryRun: false });
  });

  it.each([['--dry-run'], ['--dryrun'], ['--dry_run'], ['-n'], ['--apply=true'], ['--apply', 'extra'], ['--undo'], ['--restore=true']])('refuses %s', (...argv) => {
    expect(() => parseUnbindArgs(argv)).toThrow(/Unknown argument/);
  });
});

// A widget's connection is certified content, so the unbind revokes in its own transaction.
describe('the unbind of a certified dashboard\'s widget', () => {
  const dialect = new PgDialect();
  const ORG = TENANT;
  const candidates = [
    { id: 'w1', dashboard_id: 'd1', org_id: ORG, type: 'kpi', title: 'Foreign column', connection_id: 'b_only', data_source: null },
    { id: 'w2', dashboard_id: 'd1', org_id: ORG, type: 'kpi', title: 'Foreign source', connection_id: null, data_source: { kind: 'sql', connectionId: 'b_only', query: 'SELECT 1' } },
    { id: 'w3', dashboard_id: 'd2', org_id: ORG, type: 'kpi', title: 'Foreign too', connection_id: 'b_only', data_source: null },
    { id: 'w4', dashboard_id: 'd3', org_id: ORG, type: 'kpi', title: 'Own', connection_id: 'a_main', data_source: null },
  ];

  // The save's transaction: the step's row lists the org, the widgets are the candidates, every conditional write lands.
  function saveTx() {
    const inserts: { table: string; values: unknown }[] = [];
    const tx = {
      execute: async (query: SQL) => {
        const text = dialect.sqlToQuery(query).sql;
        if (text.includes('restored_at IS NOT NULL')) return { rows: [{ restored: false }] };
        if (text.includes('FROM app.dashboard_widgets w JOIN')) return { rows: candidates };
        return { rows: [] };
      },
      select: () => ({ from: () => ({ where: async () => [{ result: { skippedOrgIds: [ORG] } }] }) }),
      update: () => ({
        set: () => ({
          where: () => Object.assign(Promise.resolve(), { returning: async () => [{ id: 'written' }] }),
        }),
      }),
      insert: (table: Table) => ({ values: async (values: unknown) => { inserts.push({ table: getTableName(table), values }); } }),
    };
    return { tx, inserts };
  }

  it('revokes each changed dashboard in the step\'s transaction, once, and lists those revoked in its audit event', async () => {
    revokeCertificationIfChanged.mockReset();
    revokeCertificationIfChanged.mockImplementation(async (dashboardId) => dashboardId === 'd1');
    const { tx, inserts } = saveTx();
    expect(await revisitSkippedOrgOnSave(tx as never, ORG, { orgYaml: CONNECTIONS, schemaVersion: ORG_CONFIG_SCHEMA_VERSION })).toBe(3);
    // d3's widget is the org's own: unchanged, not checked.
    expect(revokeCertificationIfChanged.mock.calls).toEqual([['d1', ORG, tx], ['d2', ORG, tx]]);
    const [audit] = inserts.filter((i) => i.table === 'audit_events');
    expect(audit.values).toEqual([expect.objectContaining({
      orgId: ORG,
      actorEmail: UNBIND_FOREIGN_CONNECTIONS_ACTOR,
      action: 'dashboard.widget_connection_unbind',
      metadata: expect.objectContaining({ foreign: 3, revisit: true, certificationRevoked: ['d1'] }),
    })]);
  });

  it('records no revocation when no changed dashboard was certified', async () => {
    revokeCertificationIfChanged.mockReset();
    revokeCertificationIfChanged.mockResolvedValue(false);
    const { tx, inserts } = saveTx();
    expect(await revisitSkippedOrgOnSave(tx as never, ORG, { orgYaml: CONNECTIONS, schemaVersion: ORG_CONFIG_SCHEMA_VERSION })).toBe(3);
    expect(revokeCertificationIfChanged).toHaveBeenCalledTimes(2);
    const [audit] = inserts.filter((i) => i.table === 'audit_events');
    expect((audit.values as { metadata: Record<string, unknown> }[])[0].metadata).not.toHaveProperty('certificationRevoked');
  });
});
