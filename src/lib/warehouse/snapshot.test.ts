import { describe, expect, it, vi } from 'vitest';
import { draftFromMetadata, finishDraft, isReportingSchema, skipsColumns } from '@/lib/onboarding/draft';
import { ALL_CONNECTOR_TYPES } from '@/lib/agent/connectors/registry';
import { dataExplorationSection, dataModelSection } from '@/lib/agent/prompts/shared-knowledge';
import { classifyTable } from '@/lib/dashboards/certification-audit';
import { resolveCatalogScope } from '@/lib/org-config/catalog';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { QUERY_DEADLINES_MS } from './deadlines';
import { introspectionSnapshot } from './snapshot';
import type { IntrospectionDeadline, TableDescription, TableInfo, TableRef } from './types';

// The catalog snapshot of every engine but Snowflake, over a stand-in
// client's listTables and describeTable.

const TABLES: TableInfo[] = [
  { schema: 'marts', name: 'fct_orders', kind: 'TABLE', rowEstimate: 1200, description: 'One row per order' },
  { schema: 'analytics', name: 'dim_customers', kind: 'VIEW', rowEstimate: null, description: null },
  { schema: 'dbt_alice', name: 'scratch', kind: 'TABLE', rowEstimate: 3 },
  { schema: 'marts', name: 'mv_daily', kind: 'MATERIALIZED_VIEW', rowEstimate: 30, description: null },
];

function fakeClient(tables: TableInfo[] = TABLES, describe?: (table: TableRef) => Promise<TableDescription>) {
  return {
    listTables: vi.fn(async (_filter?: unknown, _deadline?: IntrospectionDeadline) => tables.map((t) => ({ ...t }))),
    describeTable: vi.fn(
      describe ??
        (async (table: TableRef, _deadline?: IntrospectionDeadline): Promise<TableDescription> => ({
          table,
          description: table.name === 'dim_customers' ? 'Customers, deduplicated' : null,
          columns: [
            { name: 'id', type: 'bigint', nullable: false },
            { name: 'status', type: 'text', nullable: true, comment: 'open or closed' },
          ],
        })),
    ),
  };
}

describe('introspectionSnapshot', () => {
  it("reads the client's tables and columns, sorted, in Snowflake's snapshot shape", async () => {
    const client = fakeClient();
    const progress: string[] = [];
    const snapshot = await introspectionSnapshot(client, { engine: 'postgres', database: 'appdb' }, { skipColumnsOf: skipsColumns, onProgress: (m) => progress.push(m) });

    expect(snapshot).toEqual({
      engine: 'postgres',
      database: 'appdb',
      defaultSchema: null,
      schemas: [
        { name: 'analytics', comment: null },
        { name: 'dbt_alice', comment: null },
        { name: 'marts', comment: null },
      ],
      tables: [
        {
          schema: 'analytics',
          name: 'dim_customers',
          type: 'VIEW',
          rowCount: null,
          // describeTable's, when listTables had none.
          comment: 'Customers, deduplicated',
          columns: [
            { name: 'id', dataType: 'bigint', comment: null },
            { name: 'status', dataType: 'text', comment: 'open or closed' },
          ],
        },
        // A personal dbt schema: listed, not described.
        { schema: 'dbt_alice', name: 'scratch', type: 'BASE TABLE', rowCount: 3, comment: null, columns: [] },
        {
          schema: 'marts',
          name: 'fct_orders',
          type: 'BASE TABLE',
          rowCount: 1200,
          comment: 'One row per order',
          columns: [
            { name: 'id', dataType: 'bigint', comment: null },
            { name: 'status', dataType: 'text', comment: 'open or closed' },
          ],
        },
        {
          schema: 'marts',
          name: 'mv_daily',
          type: 'MATERIALIZED VIEW',
          rowCount: 30,
          comment: null,
          columns: [
            { name: 'id', dataType: 'bigint', comment: null },
            { name: 'status', dataType: 'text', comment: 'open or closed' },
          ],
        },
      ],
      semanticViews: [],
      profiles: [],
      notes: [],
      queries: 4,
    });
    expect(client.describeTable.mock.calls.map(([t]) => `${t.schema}.${t.name}`)).toEqual(['analytics.dim_customers', 'marts.fct_orders', 'marts.mv_daily']);
    expect(progress).toEqual(['Listing tables', 'Reading columns: table 1 of 3']);
  });

  it('bounds each call by the metadata deadline, and the last ones by what is left of the budget', async () => {
    let clock = 0;
    const client = fakeClient(TABLES, async (table) => {
      clock += 100_000;
      return { table, columns: [{ name: 'id', type: 'int', nullable: false }] };
    });
    const snapshot = await introspectionSnapshot(client, { engine: 'postgres', database: 'appdb' }, { limits: { timeoutMs: 250_000 }, now: () => clock });

    expect(client.listTables).toHaveBeenCalledWith({}, { timeoutMs: QUERY_DEADLINES_MS.metadata });
    expect(client.describeTable.mock.calls.map(([, deadline]) => deadline)).toEqual([
      { timeoutMs: QUERY_DEADLINES_MS.metadata },
      { timeoutMs: QUERY_DEADLINES_MS.metadata },
      { timeoutMs: 50_000 },
    ]);
    expect(snapshot.notes).toEqual([
      'Collection stopped early: the time budget (250s) ran out after 3 of 4 tables were described, so marts.mv_daily have no columns listed. Configure fewer schemas on the connection to have every table described.',
    ]);
    expect(snapshot.tables.map((t) => t.columns.length)).toEqual([1, 1, 1, 0]);
    expect(snapshot.queries).toBe(4);
  });

  it('caps tables and columns, saying so', async () => {
    const tables = await introspectionSnapshot(fakeClient(), { engine: 'postgres', database: 'appdb' }, { limits: { maxTables: 2 } });
    expect(tables.tables.map((t) => t.name)).toEqual(['dim_customers', 'scratch']);
    expect(tables.notes).toEqual(['Only the first 2 tables (by schema and name) were read.']);

    const columns = await introspectionSnapshot(fakeClient(), { engine: 'postgres', database: 'appdb' }, { limits: { maxColumns: 3 } });
    expect(columns.tables.map((t) => t.columns.length)).toEqual([2, 1, 0, 0]);
    expect(columns.notes).toEqual(['Only the first 3 columns were read: dbt_alice.scratch has 1 of its 2 listed, and later tables none.']);

    // Exactly at the cap, the next table is not described at all.
    const exact = await introspectionSnapshot(fakeClient(), { engine: 'postgres', database: 'appdb' }, { limits: { maxColumns: 4 } });
    expect(exact.tables.map((t) => t.columns.length)).toEqual([2, 2, 0, 0]);
    expect(exact.notes).toEqual(['Only the first 4 columns were read; later tables have none listed.']);
  });

  it('notes the column cap when it cuts the last table described', async () => {
    const two = TABLES.filter((t) => t.schema === 'marts');
    const snapshot = await introspectionSnapshot(fakeClient(two), { engine: 'postgres', database: 'appdb' }, { limits: { maxColumns: 3 } });
    expect(snapshot.tables.map((t) => t.columns.length)).toEqual([2, 1]);
    expect(snapshot.notes).toEqual(['Only the first 3 columns were read: marts.mv_daily has 1 of its 2 listed.']);
  });

  it('never passes a timeout under 1ms: it stops once the budget is gone', async () => {
    // Every read of the clock moves it 1ms: what is left at the check is gone by a second read.
    let clock = 0;
    const client = fakeClient();
    const snapshot = await introspectionSnapshot(client, { engine: 'postgres', database: 'appdb' }, { limits: { timeoutMs: 3 }, now: () => clock++ });
    expect(client.describeTable.mock.calls.map(([, deadline]) => deadline)).toEqual([{ timeoutMs: 1 }]);
    expect(snapshot.tables.map((t) => t.columns.length)).toEqual([2, 0, 0, 0]);
    expect(snapshot.notes).toEqual([
      'Collection stopped early: the time budget (0s) ran out after 1 of 4 tables were described, so dbt_alice.scratch and 2 later table(s) have no columns listed. Configure fewer schemas on the connection to have every table described.',
    ]);
  });

  it('describes the schemas named like reporting data first, so a budget that runs out leaves the others without columns', async () => {
    const tables = ['app', 'billing', 'marts', 'reporting'].map((schema): TableInfo => ({ schema, name: 't', kind: 'TABLE' }));
    let clock = 0;
    const client = fakeClient(tables, async (table) => {
      clock += 100_000;
      return { table, columns: [{ name: 'id', type: 'int', nullable: false }] };
    });
    const snapshot = await introspectionSnapshot(
      client,
      { engine: 'postgres', database: 'appdb' },
      { describeFirst: isReportingSchema, limits: { timeoutMs: 200_000 }, now: () => clock },
    );
    expect(client.describeTable.mock.calls.map(([t]) => t.schema)).toEqual(['marts', 'reporting']);
    // Listed in order, whatever order they were described in.
    expect(snapshot.tables.map((t) => `${t.schema}:${t.columns.length}`)).toEqual(['app:0', 'billing:0', 'marts:1', 'reporting:1']);
    expect(snapshot.notes).toEqual([
      'Collection stopped early: the time budget (200s) ran out after 2 of 4 tables were described, so app.t and 1 later table(s) have no columns listed. Configure fewer schemas on the connection to have every table described.',
    ]);
  });

  it('fails when the session drops mid-snapshot, rather than listing the rest without columns', async () => {
    const many = Array.from({ length: 40 }, (_, i): TableInfo => ({ schema: 's', name: `t${String(i).padStart(2, '0')}`, kind: 'TABLE' }));
    let open = true;
    const client = {
      ...fakeClient(many, async (table) => {
        if (!open) throw new Error('This connection is closed; open a new one.');
        if (table.name === 't01') {
          open = false;
          throw new Error('Query timed out after 60s');
        }
        return { table, columns: [{ name: 'id', type: 'int', nullable: false }] };
      }),
      isOpen: () => open,
    };
    await expect(introspectionSnapshot(client, { engine: 'postgres', database: 'appdb' })).rejects.toThrow(
      'The connection closed while the catalog was read, after 1 of 40 tables were described: Query timed out after 60s',
    );
    expect(client.describeTable).toHaveBeenCalledTimes(2);
  });

  it('stops with the budget note, not a failure, when the budget runs out during a call whose session the timeout abandons', async () => {
    let clock = 0;
    let open = true;
    const many = Array.from({ length: 4 }, (_, i): TableInfo => ({ schema: 's', name: `t${i}`, kind: 'TABLE' }));
    const client = {
      ...fakeClient(many, async (table) => {
        if (table.name === 't1') {
          // Overruns what was left by more than the client guard's 2s, then abandons the session (postgres.ts, redshift.ts, mysql.ts).
          clock += 100_000;
          open = false;
          throw new Error('Query timed out');
        }
        clock += 1_000;
        return { table, columns: [{ name: 'id', type: 'int', nullable: false }] };
      }),
      isOpen: () => open,
    };
    const snapshot = await introspectionSnapshot(client, { engine: 'redshift', database: 'appdb' }, { limits: { timeoutMs: 90_000 }, now: () => clock });
    expect(snapshot.tables.map((t) => t.columns.length)).toEqual([1, 0, 0, 0]);
    expect(snapshot.notes).toEqual([
      'Collection stopped early: the time budget (90s) ran out after 1 of 4 tables were described, so s.t1 and 2 later table(s) have no columns listed. Configure fewer schemas on the connection to have every table described.',
    ]);
    expect(client.describeTable).toHaveBeenCalledTimes(2);
  });

  it('keeps the database of a table listed in another one (a BigQuery dataset of another project)', async () => {
    const client = fakeClient([
      { catalog: 'billing-proj', schema: 'marts', name: 'fct_orders', kind: 'TABLE' },
      { catalog: 'other-proj', schema: 'marts', name: 'dim_date', kind: 'TABLE' },
    ]);
    const snapshot = await introspectionSnapshot(client, { engine: 'bigquery', database: 'billing-proj' });
    expect(snapshot.schemas).toEqual([
      { database: 'other-proj', name: 'marts', comment: null },
      { name: 'marts', comment: null },
    ]);
    expect(snapshot.tables.map((t) => [t.database, t.schema, t.name])).toEqual([
      ['other-proj', 'marts', 'dim_date'],
      [undefined, 'marts', 'fct_orders'],
    ]);
    expect(client.describeTable.mock.calls.map(([t]) => t)).toEqual([
      { catalog: 'other-proj', schema: 'marts', name: 'dim_date' },
      { catalog: 'billing-proj', schema: 'marts', name: 'fct_orders' },
    ]);
  });

  it('lists a table that fails to describe without its columns, naming the first few in a note', async () => {
    const many = Array.from({ length: 13 }, (_, i): TableInfo => ({ schema: 's', name: `t${String(i).padStart(2, '0')}`, kind: 'TABLE' }));
    const client = fakeClient(many, async (table) => {
      if (table.name !== 't00') throw new Error(`permission denied for ${table.name}`);
      return { table, columns: [{ name: 'id', type: 'int', nullable: false }] };
    });
    const snapshot = await introspectionSnapshot(client, { engine: 'postgres', database: 'appdb' });
    expect(snapshot.tables).toHaveLength(13);
    expect(snapshot.tables[0].columns).toHaveLength(1);
    expect(snapshot.notes).toEqual([
      `12 table(s) could not be described, so their columns are not listed: ${Array.from({ length: 10 }, (_, i) => `s.t${String(i + 1).padStart(2, '0')} (permission denied for t${String(i + 1).padStart(2, '0')})`).join('; ')}; and 2 more.`,
    ]);
  });

  it('describes a table by its catalog when listTables names one', async () => {
    const client = fakeClient([{ catalog: 'proj-2', schema: 'sales', name: 'orders', kind: 'TABLE' }]);
    await introspectionSnapshot(client, { engine: 'bigquery', database: 'proj-1' });
    expect(client.describeTable).toHaveBeenCalledWith({ catalog: 'proj-2', schema: 'sales', name: 'orders' }, { timeoutMs: QUERY_DEADLINES_MS.metadata });
  });

  it("fails with listTables' error", async () => {
    const client = fakeClient();
    client.listTables.mockRejectedValueOnce(new Error('connection refused'));
    await expect(introspectionSnapshot(client, { engine: 'postgres', database: 'appdb' })).rejects.toThrow('connection refused');
    expect(client.describeTable).not.toHaveBeenCalled();
  });

  it('drafts an org config that validates', async () => {
    const snapshot = await introspectionSnapshot(fakeClient(), { engine: 'postgres', database: 'appdb', defaultSchema: 'marts' }, { skipColumnsOf: skipsColumns });
    const draft = draftFromMetadata(snapshot, null);
    const { files } = finishDraft(draft, '', new Date('2026-11-25T00:00:00Z'));
    const parsed = parseOrgConfigFiles(files);
    expect(parsed.org.catalog.answerSurface).toEqual({ database: 'appdb', defaultSchema: 'marts', schemas: ['analytics', 'marts'] });
  });

  const twoPartConnection = {
    mysql: '    type: mysql\n    host: db.example.com\n    databases: [shop, marts, reporting]\n    user: reader\n    auth: { mode: password, secretRef: secret:DB }\n',
    clickhouse: '    type: clickhouse\n    url: "https://ch.example.com:8443"\n    databases: [shop, marts, reporting]\n    username: reader\n    auth: { mode: password, secretRef: secret:DB }\n',
  };
  it.each(['mysql', 'clickhouse'] as const)(
    "prompts a %s default whose marts span databases with database.table names and the connection's first database as the default",
    async (engine) => {
      const orders = (schema: string): TableInfo => ({ schema, name: 'orders', kind: 'TABLE' });
      const snapshot = await introspectionSnapshot(fakeClient([orders('shop'), orders('marts'), orders('reporting')]), { engine, database: 'shop', defaultSchema: 'shop' }, { skipColumnsOf: skipsColumns });
      const baseOrgYaml = `connections:\n  app:\n    label: App\n    default: true\n${twoPartConnection[engine]}`;
      const cfg = parseOrgConfigFiles(finishDraft(draftFromMetadata(snapshot, null), baseOrgYaml, new Date('2026-11-27T00:00:00Z')).files);
      expect(cfg.org.catalog.answerSurface).toEqual({ database: 'shop', schemas: ['marts', 'reporting'] });

      const prompt = dataExplorationSection(cfg, ALL_CONNECTOR_TYPES);
      expect(prompt).toContain('- **Primary database**: Always start by looking in `marts.*` tables');
      expect(prompt).toContain(
        "- **THE MARTS SPAN 2 DATABASES — qualify every table name.** The marts layer is spread across `marts` (core dims/facts) and `reporting`. The connection's default database is `shop`, so a bare name only ever resolves there. Write every table as `database.table` in both tools, including those in `marts`.",
      );
      expect(prompt).toContain('which spans every database of the connection');
      for (const wrong of ['IS MULTI-SCHEMA', 'shop.<schema>', 'shop.marts', 'default schema is', 'Default schema', 'Default database']) expect(prompt).not.toContain(wrong);
      expect(dataModelSection(cfg)).toContain('### Table Descriptions (marts.*, reporting.*)');
    },
  );

  it("prompts a postgres default whose marts span schemas to qualify every name: a bare one follows the role's search_path, to public.orders", async () => {
    const orders = (schema: string): TableInfo => ({ schema, name: 'orders', kind: 'TABLE' });
    const snapshot = await introspectionSnapshot(fakeClient([orders('public'), orders('marts'), orders('reporting')]), { engine: 'postgres', database: 'appdb' }, { skipColumnsOf: skipsColumns });
    const baseOrgYaml =
      'connections:\n  app:\n    label: App\n    default: true\n    type: postgres\n    host: db.example.com\n    database: appdb\n    user: reader\n    schemas: [public, marts, reporting]\n    auth: { mode: password, secretRef: secret:PG }\n';
    const cfg = parseOrgConfigFiles(finishDraft(draftFromMetadata(snapshot, null), baseOrgYaml, new Date('2026-11-27T00:00:00Z')).files);
    expect(cfg.org.catalog.answerSurface).toEqual({ database: 'appdb', schemas: ['marts', 'reporting'] });

    const prompt = dataExplorationSection(cfg, ALL_CONNECTOR_TYPES);
    expect(prompt).toContain('- **Primary schema**: Always start by looking in `appdb.marts.*` tables');
    expect(prompt).toContain(
      '- **`appdb` IS MULTI-SCHEMA — qualify every table name.** The marts layer is spread across `marts` (core dims/facts) and `reporting`. The schema a bare name resolves to is not known here, so a bare name can read a same-named table outside the marts. Write every table fully qualified in both tools, including those in `marts`.',
    );
    for (const wrong of ['qualify anything outside', 'default schema is', 'resolves there', 'Default schema']) expect(prompt).not.toContain(wrong);

    // Certification can't take a bare name for marts.orders either.
    const scope = resolveCatalogScope(cfg, false);
    expect(classifyTable(['orders'], scope).isMart).toBe(false);
    expect(classifyTable(['marts', 'orders'], scope)).toMatchObject({ resolved: 'APPDB.marts.orders', isMart: true });
  });

  it("prompts a postgres default with a one-schema surface to qualify every name: a bare one follows the role's search_path", async () => {
    const orders = (schema: string): TableInfo => ({ schema, name: 'orders', kind: 'TABLE' });
    const snapshot = await introspectionSnapshot(fakeClient([orders('public'), orders('marts')]), { engine: 'postgres', database: 'appdb' }, { skipColumnsOf: skipsColumns });
    const baseOrgYaml =
      'connections:\n  app:\n    label: App\n    default: true\n    type: postgres\n    host: db.example.com\n    database: appdb\n    user: reader\n    schemas: [public, marts]\n    auth: { mode: password, secretRef: secret:PG }\n';
    const cfg = parseOrgConfigFiles(finishDraft(draftFromMetadata(snapshot, null), baseOrgYaml, new Date('2026-11-27T00:00:00Z')).files);
    expect(cfg.org.catalog.answerSurface).toEqual({ database: 'appdb', schemas: ['marts'] });

    const prompt = dataExplorationSection(cfg, ALL_CONNECTOR_TYPES);
    expect(prompt).toContain(
      '- **Primary schema**: Always start by looking in `appdb.marts.*` tables - this is where the primary data models live. The schema a bare name resolves to is not known here, so a bare name can read a same-named table outside the marts. Write every table fully qualified in both tools, including those in `marts`.',
    );
    for (const wrong of ['Default schema', 'IS MULTI-SCHEMA']) expect(prompt).not.toContain(wrong);
  });

  it("prompts a mysql default whose one marts database isn't the connection's first to write every table as database.table", async () => {
    const orders = (schema: string): TableInfo => ({ schema, name: 'orders', kind: 'TABLE' });
    const snapshot = await introspectionSnapshot(fakeClient([orders('shop'), orders('analytics')]), { engine: 'mysql', database: 'shop', defaultSchema: 'shop' }, { skipColumnsOf: skipsColumns });
    const baseOrgYaml =
      'connections:\n  app:\n    label: App\n    default: true\n    type: mysql\n    host: db.example.com\n    databases: [shop, analytics]\n    user: reader\n    auth: { mode: password, secretRef: secret:DB }\n';
    const cfg = parseOrgConfigFiles(finishDraft(draftFromMetadata(snapshot, null), baseOrgYaml, new Date('2026-11-27T00:00:00Z')).files);
    expect(cfg.org.catalog.answerSurface).toEqual({ database: 'shop', schemas: ['analytics'] });

    const prompt = dataExplorationSection(cfg, ALL_CONNECTOR_TYPES);
    expect(prompt).toContain(
      "- **Primary database**: Always start by looking in `analytics.*` tables - this is where the primary data models live. The connection's default database is `shop`, so a bare name only ever resolves there. Write every table as `database.table` in both tools, including those in `analytics`.",
    );
    for (const wrong of ['Default database', 'THE MARTS SPAN']) expect(prompt).not.toContain(wrong);
  });
});
