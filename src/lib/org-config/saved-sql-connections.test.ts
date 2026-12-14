import { describe, expect, it } from 'vitest';
import { parseOrgConfigFiles } from './loader';
import { ORG_CONFIG_SCHEMA_VERSION } from './schema';
import { changedSavedSqlConnections, evalCasesOnConnections, savedSqlConnectionIssues, savedSqlRefusal } from './saved-sql-connections';

/**
 * changedSavedSqlConnections without a database. SQL can name `warehouse` with no such connection
 * stored (the one-time pin, leaves it so in a tenant with none): adding the id as another
 * engine retypes that Snowflake SQL, adding it as Snowflake doesn't.
 */

const TENANT = '77777777-7777-4777-8777-777777777777';
const FINANCE = `  finance:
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
`;
const WAREHOUSE_POSTGRES = `  warehouse:
    type: postgres
    label: App
    description: App tables.
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: 'secret:app' }
`;
const WAREHOUSE_SNOWFLAKE = FINANCE.replace('  finance:', '  warehouse:').replace('    default: true\n', '');
const stored = { orgYaml: `connections:\n${FINANCE}`, schemaVersion: ORG_CONFIG_SCHEMA_VERSION };
const org = (orgYaml: string) => parseOrgConfigFiles({ orgYaml }).org;

describe('changedSavedSqlConnections and an id saved SQL names with no connection stored', () => {
  it('counts adding "warehouse" as another engine as retyping Snowflake SQL', () => {
    expect(changedSavedSqlConnections(TENANT, org(`connections:\n${FINANCE}${WAREHOUSE_POSTGRES}`), stored)).toEqual([['warehouse', 'snowflake']]);
  });

  it('counts a connection saved as another engine under the same id as retyped', () => {
    expect(changedSavedSqlConnections(TENANT, org(`connections:\n${WAREHOUSE_POSTGRES.replace('  warehouse:', '  finance:').replace('    label: App\n', '    label: App\n    default: true\n')}`), stored)).toEqual([['finance', 'snowflake']]);
  });

  it('lets "warehouse" be added as Snowflake', () => {
    expect(changedSavedSqlConnections(TENANT, org(`connections:\n${FINANCE}${WAREHOUSE_SNOWFLAKE}`), stored)).toEqual([]);
  });
});

describe('eval cases whose reference SQL names a connection', () => {
  const kpi = (connection?: string) => `        - { name: N, column: N, referenceSql: "SELECT 1 AS n"${connection ? `, connection: ${connection}` : ''} }\n`;
  const evalCase = (id: string, ...kpis: string[]) => `  - id: ${id}\n    question: ${id}?\n    expect:\n      kpis:\n${kpis.join('')}`;
  const EVALS = `cases:\n${evalCase('arr', kpi('warehouse'), kpi('warehouse'))}${evalCase('churn', kpi(), kpi('warehouse'))}${evalCase('seats', kpi('finance'))}${evalCase('fixed', '        - { name: N, column: N, value: 3 }\n')}`;
  // Saved SQL with no rows on any connection: only evals.yaml names them.
  const noSavedSql = { execute: async () => ({ rows: [] }) } as never;
  const twoConnections = { orgYaml: `connections:\n${FINANCE}${WAREHOUSE_SNOWFLAKE}`, schemaVersion: ORG_CONFIG_SCHEMA_VERSION };

  it('lists each case once per connection its KPIs name, in file order', () => {
    expect(evalCasesOnConnections(EVALS, ['warehouse', 'finance', 'gone'])).toEqual(
      new Map([
        ['warehouse', ['arr', 'churn']],
        ['finance', ['seats']],
      ]),
    );
    expect(evalCasesOnConnections(EVALS, ['finance'])).toEqual(new Map([['finance', ['seats']]]));
    // Unknown here (invalid, or a newer build's key): nothing is counted.
    expect(evalCasesOnConnections(`${EVALS}  - id: x\n    newKey: 1\n`, ['warehouse'])).toEqual(new Map());
    expect(evalCasesOnConnections(undefined, ['warehouse'])).toEqual(new Map());
  });

  it('refuses dropping a connection an eval case names, saying which cases', async () => {
    expect(await savedSqlConnectionIssues(noSavedSql, TENANT, org(`connections:\n${FINANCE}`), twoConnections, EVALS)).toEqual([
      {
        file: 'org.yaml',
        path: 'connections',
        message:
          '2 eval cases in evals.yaml ("arr", "churn") run their reference SQL on connection "warehouse", which this org.yaml no longer has. Keep a connection with the id "warehouse" (connections.warehouse), or change their connection in evals.yaml first.',
      },
    ]);
    // Nothing names it once the cases move: the save goes through.
    expect(await savedSqlConnectionIssues(noSavedSql, TENANT, org(`connections:\n${FINANCE}`), twoConnections, EVALS.replaceAll('connection: warehouse', 'connection: finance'))).toEqual([]);
  });

  it('refuses retyping one, and lists the cases next to the saved SQL', async () => {
    const retyped = org(`connections:\n${FINANCE}${WAREHOUSE_POSTGRES}`);
    const rows = { execute: async () => ({ rows: [{ connection_id: 'warehouse', kind: 'scheduledQueries', n: 2 }] }) } as never;
    expect(await savedSqlConnectionIssues(rows, TENANT, retyped, twoConnections, EVALS)).toEqual([
      {
        file: 'org.yaml',
        path: 'connections.warehouse.type',
        message:
          'Saved SQL written for Snowflake runs on connection "warehouse" (SQL saved on the SNOWFLAKE_* environment, or on the warehouse section, names it so), which this org.yaml makes PostgreSQL: 2 scheduled queries. Keep "warehouse" a Snowflake connection and add the PostgreSQL database under another id, or delete what uses it first. ' +
          '2 eval cases in evals.yaml ("arr", "churn") run their reference SQL on connection "warehouse", which this org.yaml makes PostgreSQL: it is written for Snowflake. Keep "warehouse" a Snowflake connection and add the PostgreSQL database under another id, or change their connection in evals.yaml first.',
      },
    ]);
  });

  it('counts cases on a connection of any engine: reference SQL runs in its own engine', async () => {
    const onPostgres = { orgYaml: `connections:\n${FINANCE}${WAREHOUSE_POSTGRES}`, schemaVersion: ORG_CONFIG_SCHEMA_VERSION };
    // Retyped to Snowflake: the cases' PostgreSQL SQL would run as Snowflake SQL.
    const toSnowflake = org(`connections:\n${FINANCE}${WAREHOUSE_SNOWFLAKE}`);
    expect(await savedSqlConnectionIssues(noSavedSql, TENANT, toSnowflake, onPostgres, EVALS)).toEqual([
      {
        file: 'org.yaml',
        path: 'connections.warehouse.type',
        message:
          '2 eval cases in evals.yaml ("arr", "churn") run their reference SQL on connection "warehouse", which this org.yaml makes Snowflake: it is written for PostgreSQL. Keep "warehouse" a PostgreSQL connection and add the Snowflake database under another id, or change their connection in evals.yaml first.',
      },
    ]);
    // Dropped: counted too.
    expect(await savedSqlConnectionIssues(noSavedSql, TENANT, org(`connections:\n${FINANCE}`), onPostgres, EVALS)).toEqual([
      expect.objectContaining({ path: 'connections', message: expect.stringContaining('2 eval cases in evals.yaml ("arr", "churn") run their reference SQL on connection "warehouse", which this org.yaml no longer has.') }),
    ]);
  });

  it('counts no case on "warehouse" when the stored version has no such connection: the case errors already', async () => {
    const addedAsPostgres = org(`connections:\n${FINANCE}${WAREHOUSE_POSTGRES}`);
    expect(await savedSqlConnectionIssues(noSavedSql, TENANT, addedAsPostgres, stored, EVALS)).toEqual([]);
    // Saved SQL pinned to it still counts.
    const rows = { execute: async () => ({ rows: [{ connection_id: 'warehouse', kind: 'artifacts', n: 1 }] }) } as never;
    expect(await savedSqlConnectionIssues(rows, TENANT, addedAsPostgres, stored, EVALS)).toEqual([
      expect.objectContaining({ path: 'connections.warehouse.type', message: expect.not.stringContaining('eval case') }),
    ]);
  });

  it('refuses disabling a connection saved SQL or an eval case runs on, listing both', async () => {
    const disabled = org(`connections:\n${FINANCE}${WAREHOUSE_SNOWFLAKE}    enabled: false\n`);
    const rows = { execute: async () => ({ rows: [{ connection_id: 'warehouse', kind: 'widgets', n: 3 }] }) } as never;
    expect(changedSavedSqlConnections(TENANT, disabled, twoConnections)).toEqual([['warehouse', 'snowflake']]);
    expect(await savedSqlConnectionIssues(rows, TENANT, disabled, twoConnections, EVALS)).toEqual([
      {
        file: 'org.yaml',
        path: 'connections.warehouse.enabled',
        message:
          'Saved SQL runs on connection "warehouse" (SQL saved on the SNOWFLAKE_* environment, or on the warehouse section, names it so), which this org.yaml disables: 3 dashboard widgets. Keep "warehouse" enabled, or delete what uses it first. ' +
          '2 eval cases in evals.yaml ("arr", "churn") run their reference SQL on connection "warehouse", which this org.yaml disables. Keep "warehouse" enabled, or change their connection in evals.yaml first.',
      },
    ]);
    // Nothing on it: the save goes through.
    expect(await savedSqlConnectionIssues(noSavedSql, TENANT, disabled, twoConnections, EVALS.replaceAll('connection: warehouse', 'connection: finance'))).toEqual([]);
  });

  it("doesn't count a connection the stored version disables already, kept disabled or enabled again", () => {
    const disabledYaml = `connections:\n${FINANCE}${WAREHOUSE_SNOWFLAKE}    enabled: false\n`;
    const storedDisabled = { orgYaml: disabledYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION };
    // Broken already: refusing would only block edits that don't touch it.
    expect(changedSavedSqlConnections(TENANT, org(disabledYaml.replace('label: Finance', 'label: Fin')), storedDisabled)).toEqual([]);
    expect(changedSavedSqlConnections(TENANT, org(`connections:\n${FINANCE}${WAREHOUSE_SNOWFLAKE}`), storedDisabled)).toEqual([]);
    // Dropping it is still a drop.
    expect(changedSavedSqlConnections(TENANT, org(`connections:\n${FINANCE}`), storedDisabled)).toEqual([['warehouse', 'snowflake']]);
  });

  it('names the first five cases and counts the rest', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    expect(savedSqlRefusal('sales', { artifacts: 1, widgets: 0, scheduledQueries: 0, workflowApps: 0 }, undefined, ids)).toBe(
      'Saved SQL runs on connection "sales", which this org.yaml no longer has: 1 chat artifact. Keep a connection with the id "sales" (connections.sales), or delete what uses it first. ' +
        '7 eval cases in evals.yaml ("a", "b", "c", "d", "e" and 2 more) run their reference SQL on connection "sales", which this org.yaml no longer has. Keep a connection with the id "sales" (connections.sales), or change their connection in evals.yaml first.',
    );
    expect(savedSqlRefusal('sales', { artifacts: 0, widgets: 0, scheduledQueries: 0, workflowApps: 0 }, { from: 'snowflake', to: 'bigquery' }, ['a'])).toBe(
      '1 eval case in evals.yaml ("a") runs its reference SQL on connection "sales", which this org.yaml makes BigQuery: it is written for Snowflake. Keep "sales" a Snowflake connection and add the BigQuery database under another id, or change its connection in evals.yaml first.',
    );
    expect(savedSqlRefusal('sales', { artifacts: 0, widgets: 0, scheduledQueries: 1, workflowApps: 0 }, 'disabled', ['a'])).toBe(
      'Saved SQL runs on connection "sales", which this org.yaml disables: 1 scheduled query. Keep "sales" enabled, or delete what uses it first. ' +
        '1 eval case in evals.yaml ("a") runs its reference SQL on connection "sales", which this org.yaml disables. Keep "sales" enabled, or change its connection in evals.yaml first.',
    );
    expect(savedSqlRefusal('sales', { artifacts: 1, widgets: 0, scheduledQueries: 0, workflowApps: 0 })).toBe(
      'Saved SQL runs on connection "sales", which this org.yaml no longer has: 1 chat artifact. Keep a connection with the id "sales" (connections.sales), or delete what uses it first.',
    );
  });
});
