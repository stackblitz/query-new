import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * POST /api/dashboards/[id]/widgets/[widgetId]/chat for a widget on a
 * connection of another engine than Snowflake: the seed artifact's
 * SQL, which the artifact route re-runs on that connection, inlines the
 * dashboard's values as that engine's literals, with date-cast range bounds.
 * The DB, auth and the org's connections are mocked; the seed builders and the
 * connection check (resolveConnectionId) are real.
 */

// A function runs when its select does: what happens in between, then its rows.
const selects: (unknown[] | (() => unknown[]))[] = [];
const inserts: Record<string, unknown>[] = [];
// What happens when the seed artifact is inserted (the one-time pin committing then).
let onInsert = () => {};
// The org's org.yaml versions, newest first, as orgConfigHistory reads them in the pin's transaction.
const history: string[] = [];
const tx = {
  executed: [] as unknown[],
  updates: [] as Record<string, unknown>[],
};
vi.mock('@/lib/db', () => ({
  db: {
    transaction: async (body: (t: unknown) => Promise<unknown>) =>
      body({
        execute: async (query: unknown) => {
          tx.executed.push(query);
          return { rows: history.map((org_yaml) => ({ org_yaml, schema_version: ORG_CONFIG_SCHEMA_VERSION })) };
        },
        update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => void tx.updates.push(values) }) }),
      }),
    select: () => {
      const next = () => {
        const rows = selects.shift() ?? [];
        return typeof rows === 'function' ? rows() : rows;
      };
      const c: Record<string, unknown> = { from: () => c, where: () => c, then: (resolve: (v: unknown) => unknown) => Promise.resolve().then(next).then(resolve) };
      return c;
    },
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserts.push(values);
        if ('type' in values && 'data' in values) onInsert();
        return { returning: async () => [{ id: `row${inserts.length}` }], then: (resolve: (v: unknown) => unknown) => Promise.resolve(undefined).then(resolve) };
      },
    }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: 'u', email: 'u@example.com' })) }));
// The default is 'finance' until a save moves it to 'app_db'.
let moved = false;
vi.mock('@/lib/warehouse/run-connections', () => ({
  listRunConnections: async () => [
    { id: 'finance', label: 'Finance', type: 'snowflake', dialect: 'snowflake', default: !moved, scope: [] },
    { id: 'app_db', label: 'App', type: 'postgres', dialect: 'postgres', default: moved, scope: [] },
  ],
}));

// Whether the one-time pin of unset saved SQL has committed.
let stepDone = true;
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault: async () => stepDone }));

const ORG_YAML = `connections:
  finance:
    type: snowflake
    label: Finance
    description: Marts.
    default: true
    account: acct
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: 'secret:fin' }
  app_db:
    type: postgres
    label: App
    description: App tables.
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: 'secret:app' }
  old_db:
    type: postgres
    label: Old
    description: Retired app tables.
    enabled: false
    host: old.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: 'secret:old' }
`;
const { parseOrgConfigFiles } = await import('@/lib/org-config/loader');
const storedOrg = parseOrgConfigFiles({ orgYaml: ORG_YAML }).org;
const MOVED_YAML = ORG_YAML.replace('    default: true\n', '').replace('    label: App\n', '    label: App\n    default: true\n');
const movedOrg = parseOrgConfigFiles({ orgYaml: MOVED_YAML }).org;
const { OrgConfigError } = await import('@/lib/org-config/loader');
const { ORG_CONFIG_SCHEMA_VERSION } = await import('@/lib/org-config/schema');
// Thrown for the org's sections when set: a config this build can't read.
let sectionsError: Error | null = null;
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (_orgId: string, name: keyof typeof storedOrg) => {
    if (sectionsError) throw sectionsError;
    return (moved ? movedOrg : storedOrg)[name];
  },
}));

const { POST } = await import('./route');

const DASHBOARD = {
  id: 'd1',
  title: 'Signups',
  userId: 'u',
  viewAccess: 'private',
  editAccess: 'private',
  filterValues: { range_preset: 'custom', range_start: '2026-08-01', range_end: '2026-10-31', owner: "O'Brien\\" },
  filterDefinitions: [],
};
const SQL = 'SELECT day, n FROM signups WHERE day BETWEEN :range_start AND :range_end AND owner = :owner';
const SNOWFLAKE_SQL = "SELECT day, n FROM signups WHERE day BETWEEN '2026-08-01' AND '2026-10-31' AND owner = 'O''Brien\\\\'";
const PG_SQL = "SELECT day, n FROM signups WHERE day BETWEEN CAST('2026-08-01' AS DATE) AND CAST('2026-10-31' AS DATE) AND owner = E'O\\'Brien\\\\'";
const widget = (connectionId: string | null, dataSource: Record<string, unknown> | null = null) => ({
  id: 'w1',
  dashboardId: 'd1',
  type: 'table',
  title: 'Signups',
  query: dataSource ? null : SQL,
  queryParams: dataSource ? null : { owner: 'owner' },
  dataSource,
  connectionId,
  config: { columns: ['day', 'n'], rows: [{ day: '2026-08-01', n: 1 }] },
});

const open = () => POST(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1/chat', { method: 'POST' }), { params: Promise.resolve({ id: 'd1', widgetId: 'w1' }) });
const seedArtifact = () => inserts.find((v) => 'type' in v && 'data' in v);

beforeEach(() => {
  moved = false;
  stepDone = true;
  sectionsError = null;
  onInsert = () => {};
  selects.length = 0;
  inserts.length = 0;
  history.length = 0;
  tx.executed.length = 0;
  tx.updates.length = 0;
});

describe('the drill-down of a widget on another engine', () => {
  it("inlines Postgres literals and date casts into the artifact SQL, on the widget's connection", async () => {
    selects.push([DASHBOARD], [widget('app_db')]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: PG_SQL, connectionId: 'app_db' });
  });

  it("keeps Snowflake's literals for a widget on a Snowflake connection", async () => {
    selects.push([DASHBOARD], [widget('finance')]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: "SELECT day, n FROM signups WHERE day BETWEEN '2026-08-01' AND '2026-10-31' AND owner = 'O''Brien\\\\'" });
  });

  // The SQL, params and connection come from where refresh reads them.
  it("inlines Postgres literals for a 'sql' source on Postgres, though the column names a Snowflake connection", async () => {
    selects.push([DASHBOARD], [widget('finance', { kind: 'sql', connectionId: 'app_db', query: SQL, queryParams: { owner: 'owner' } })]);
    const res = await open();
    expect(res.status).toBe(303);
    expect(seedArtifact()).toMatchObject({ query: PG_SQL, connectionId: 'app_db' });
  });

  it("inlines Postgres literals for a 'sql' source that names none, on the column's Postgres connection", async () => {
    selects.push([DASHBOARD], [widget('app_db', { kind: 'sql', query: SQL, queryParams: { owner: 'owner' } })]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: PG_SQL, connectionId: 'app_db' });
  });

  it("inlines Snowflake literals for a 'sql' source on Snowflake, though the column names a Postgres connection", async () => {
    selects.push([DASHBOARD], [widget('app_db', { kind: 'sql', connectionId: 'finance', query: SQL, queryParams: { owner: 'owner' } })]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: "SELECT day, n FROM signups WHERE day BETWEEN '2026-08-01' AND '2026-10-31' AND owner = 'O''Brien\\\\'", connectionId: 'finance' });
  });

  // A save that moves the default pins unset saved SQL, which a seed artifact not yet inserted isn't.
  it('keeps the connection a save pinned the widget to after it was read, in its dialect, not the new default', async () => {
    selects.push(
      [DASHBOARD],
      () => {
        moved = true;
        return [widget(null)];
      },
      [widget('finance')],
    );
    await open();
    expect(seedArtifact()).toMatchObject({ query: SNOWFLAKE_SQL, connectionId: 'finance' });
  });

  it('records the default it resolved for a widget that names no connection, in its dialect', async () => {
    moved = true;
    selects.push([DASHBOARD], [widget(null)], [widget(null)]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: PG_SQL, connectionId: 'app_db' });
  });

  // Until the step has run, that widget's SQL is Snowflake's and is refused on the Postgres default; the step pins
  // what is still unset then. Recorded on the default, the artifact would skip both and run it on Postgres.
  it('leaves the connection unset, in Snowflake literals, on a Postgres default before the one-time pin has run', async () => {
    moved = true;
    stepDone = false;
    selects.push([DASHBOARD], [widget(null)], [widget(null)]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: SNOWFLAKE_SQL, connectionId: null });
    expect(tx.updates).toEqual([]);
  });

  // The step committing between the check and the insert passed the artifact by: it is pinned as the step would.
  it('pins the unset artifact to the last Snowflake default when the one-time pin commits before it is inserted', async () => {
    moved = true;
    stepDone = false;
    onInsert = () => {
      stepDone = true;
    };
    history.push(MOVED_YAML, ORG_YAML);
    selects.push([DASHBOARD], [widget(null)], [widget(null)]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: SNOWFLAKE_SQL, connectionId: null });
    expect(JSON.stringify(tx.executed[0])).toContain('pg_advisory_xact_lock');
    expect(tx.updates).toEqual([{ connectionId: 'finance' }]);
  });

  // The step pins the widget and records its marker in one transaction: the marker is read first, so a step that commits
  // after the widget's second read leaves the pin pending, and the post-insert pin covers it.
  it('leaves the artifact unset and pins it when the one-time pin commits after the widget is read again', async () => {
    moved = true;
    stepDone = false;
    history.push(MOVED_YAML, ORG_YAML);
    selects.push([DASHBOARD], [widget(null)], () => {
      stepDone = true;
      return [widget(null)];
    });
    await open();
    expect(seedArtifact()).toMatchObject({ query: SNOWFLAKE_SQL, connectionId: null });
    expect(tx.updates).toEqual([{ connectionId: 'finance' }]);
  });

  // Not committed under the lock: the step has yet to start, and pins the artifact itself.
  it('leaves the unset artifact to the one-time pin when it has not committed under the lock', async () => {
    moved = true;
    stepDone = false;
    history.push(MOVED_YAML, ORG_YAML);
    selects.push([DASHBOARD], [widget(null)], [widget(null)]);
    await open();
    expect(seedArtifact()).toMatchObject({ connectionId: null });
    expect(JSON.stringify(tx.executed[0])).toContain('pg_advisory_xact_lock');
    expect(tx.updates).toEqual([]);
  });

  // As before the default was recorded: the chat opens, and only the artifact's re-run fails.
  it("opens the chat with the artifact unset when the org's connections can't be read", async () => {
    sectionsError = new OrgConfigError([]);
    selects.push([DASHBOARD], [widget(null)], [widget(null)]);
    const res = await open();
    expect(res.status).toBe(303);
    expect(seedArtifact()).toMatchObject({ query: SNOWFLAKE_SQL, connectionId: null });
  });

  it('records a Snowflake default before the one-time pin has run, as the gate lets it run', async () => {
    stepDone = false;
    selects.push([DASHBOARD], [widget(null)], [widget(null)]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: SNOWFLAKE_SQL, connectionId: 'finance' });
  });

  it('refuses a disabled Postgres connection, writing nothing', async () => {
    selects.push([DASHBOARD], [widget(null, { kind: 'sql', connectionId: 'old_db', query: SQL })]);
    const res = await open();
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('"old_db" is disabled');
    expect(inserts).toEqual([]);
  });
});
