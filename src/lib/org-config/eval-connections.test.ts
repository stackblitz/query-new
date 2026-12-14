import { describe, expect, it } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { evalCaseConnectionIssues, keptEvalCaseDialectIssues } from './eval-connections';
import { parseOrgConfigFiles } from './loader';
import { ORG_CONFIG_SCHEMA_VERSION } from './schema';

/** evals.yaml saves and the connections its cases' reference SQL names, without a database. */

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
const APP_DB = `  app_db:
    type: postgres
    label: App
    description: App tables.
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: 'secret:app' }
`;
const LEGACY_WAREHOUSE = 'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: ANALYTICS\n  schema: CORE\n  auth:\n    mode: pat\n    secretRef: secret:SNOWFLAKE_TOKEN\n';

const org = (orgYaml: string) => parseOrgConfigFiles({ orgYaml }).org;
const BOTH = org(`connections:\n${FINANCE}${APP_DB}`);
const APP_DB_DISABLED = org(`connections:\n${FINANCE}${APP_DB}    enabled: false\n`);

const kpi = (connection?: string) => `      - { name: ARR, column: ARR, referenceSql: "SELECT 1 AS arr"${connection ? `, connection: ${connection}` : ''} }\n`;
/** Cases, each with one KPI per connection listed (undefined: a KPI on the default). */
const evals = (...cases: [string, ...(string | undefined)[]][]) =>
  `cases:\n${cases.map(([id, ...connections]) => `  - id: ${id}\n    question: What is our ${id}?\n    expect:\n      kpis:\n${connections.map(kpi).join('')}`).join('')}`;

const unknown = (caseId: string, id: string, has = '"finance", "app_db"') =>
  `Case "${caseId}" runs its reference SQL on connection "${id}", which org.yaml doesn't have. Name one it has (${has}), or add "${id}" in Settings → Databases first.`;
const disabled = (caseId: string, id: string) =>
  `Case "${caseId}" runs its reference SQL on connection "${id}", which is disabled in org.yaml. Enable it in Settings → Databases first, or name another connection.`;

describe('evalCaseConnectionIssues', () => {
  it('passes KPIs on enabled connections, on the default, and with a fixed value', () => {
    const file = `${evals(['arr', 'finance', undefined], ['seats', 'app_db'])}  - id: nps\n    question: NPS?\n    expect:\n      kpis: [{ name: NPS, column: NPS, value: 40 }]\n`;
    expect(evalCaseConnectionIssues(TENANT, BOTH, file, '')).toEqual([]);
  });

  it('refuses a case on a connection org.yaml lacks, naming the case and the connection at its line', () => {
    expect(evalCaseConnectionIssues(TENANT, BOTH, evals(['arr', 'finance'], ['seats', undefined, 'sales']), '')).toEqual([
      { file: 'evals.yaml', path: 'cases[1].expect.kpis[1].connection', line: 12, message: unknown('seats', 'sales') },
    ]);
  });

  it('refuses a case on a disabled connection', () => {
    expect(evalCaseConnectionIssues(TENANT, APP_DB_DISABLED, evals(['arr', 'app_db']), '')).toEqual([
      { file: 'evals.yaml', path: 'cases[0].expect.kpis[0].connection', line: 6, message: disabled('arr', 'app_db') },
    ]);
  });

  it('reports each KPI on its own line', () => {
    expect(evalCaseConnectionIssues(TENANT, BOTH, evals(['arr', 'sales', 'sales']), '').map((i) => [i.path, i.line])).toEqual([
      ['cases[0].expect.kpis[0].connection', 6],
      ['cases[0].expect.kpis[1].connection', 7],
    ]);
  });

  it("doesn't refuse a case that named the connection in the stored version, only a case newly naming it", () => {
    const stored = evals(['arr', 'app_db']);
    // arr already ran on app_db before it was disabled: an edit adding seats isn't blocked on its account.
    expect(evalCaseConnectionIssues(TENANT, APP_DB_DISABLED, evals(['arr', 'app_db'], ['seats', 'finance']), stored)).toEqual([]);
    expect(evalCaseConnectionIssues(TENANT, APP_DB_DISABLED, evals(['arr', 'app_db'], ['seats', 'app_db']), stored)).toEqual([
      expect.objectContaining({ path: 'cases[1].expect.kpis[0].connection', message: disabled('seats', 'app_db') }),
    ]);
    // A stored case moved onto it is checked too.
    expect(evalCaseConnectionIssues(TENANT, APP_DB_DISABLED, evals(['arr', 'app_db'], ['seats', 'app_db']), evals(['arr', 'app_db'], ['seats', 'finance']))).toHaveLength(1);
  });

  it('checks every case when the stored version does not parse', () => {
    expect(evalCaseConnectionIssues(TENANT, APP_DB_DISABLED, evals(['arr', 'app_db']), 'cases: [')).toEqual([expect.objectContaining({ message: disabled('arr', 'app_db') })]);
  });

  it('leaves a file that does not validate to validation', () => {
    expect(evalCaseConnectionIssues(TENANT, BOTH, `${evals(['arr', 'sales'])}    rubrik: typo\n`, '')).toEqual([]);
  });

  it('reads the warehouse section as the connection "warehouse"', () => {
    const legacy = org(LEGACY_WAREHOUSE);
    expect(evalCaseConnectionIssues(TENANT, legacy, evals(['arr', 'warehouse']), '')).toEqual([]);
    expect(evalCaseConnectionIssues(TENANT, legacy, evals(['arr', 'finance']), '')).toEqual([
      expect.objectContaining({ message: unknown('arr', 'finance', '"warehouse"') }),
    ]);
  });

  it('with no connections stored, lets only the deployment org name its env fallback, "warehouse"', () => {
    const none = org('');
    expect(evalCaseConnectionIssues(SINGLE_ORG_ID, none, evals(['arr', 'warehouse']), '')).toEqual([]);
    expect(evalCaseConnectionIssues(TENANT, none, evals(['arr', 'warehouse']), '')).toEqual([
      expect.objectContaining({
        message: 'Case "arr" runs its reference SQL on connection "warehouse", which org.yaml doesn\'t have. Add "warehouse" in Settings → Databases first.',
      }),
    ]);
  });
});

describe('keptEvalCaseDialectIssues', () => {
  // One SELECT where a backslash escapes a quote (Snowflake); in PostgreSQL the string ends at it, and a DELETE follows.
  const SNOWFLAKE_ONLY = "SELECT 'x\\'; DELETE FROM t; --' AS n";
  const sqlKpi = (sql: string, connection?: string) => `      - { name: ARR, column: ARR, referenceSql: ${JSON.stringify(sql)}${connection ? `, connection: ${connection}` : ''} }\n`;
  const file = (...cases: [string, ...string[]][]) =>
    `cases:\n${cases.map(([id, ...kpis]) => `  - id: ${id}\n    question: What is our ${id}?\n    expect:\n      kpis:\n${kpis.join('')}`).join('')}`;
  const stored = (orgYaml: string) => ({ orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
  const FINANCE_ONLY = stored(`connections:\n${FINANCE}`);
  const added = (caseId: string) =>
    `Case "${caseId}" in evals.yaml runs its reference SQL on connection "app_db", which this org.yaml makes PostgreSQL: it isn't a single read-only PostgreSQL query (SELECT or WITH). Rewrite it for PostgreSQL, or change its connection in evals.yaml, first.`;

  it('names each case whose reference SQL the connection a save adds reads as something else, once', () => {
    const evalsYaml = file(['arr', sqlKpi(SNOWFLAKE_ONLY, 'app_db'), sqlKpi(SNOWFLAKE_ONLY, 'app_db')], ['seats', sqlKpi('SELECT 1 AS n', 'app_db')], ['churn', sqlKpi(SNOWFLAKE_ONLY, 'app_db')]);
    expect(keptEvalCaseDialectIssues(TENANT, BOTH, FINANCE_ONLY, evalsYaml)).toEqual([
      { file: 'org.yaml', path: 'connections.app_db', message: added('arr') },
      { file: 'org.yaml', path: 'connections.app_db', message: added('churn') },
    ]);
  });

  it('reports only cases that passed before: unchanged dialects, KPIs on the default and unread files are not checked', () => {
    // Already PostgreSQL before: the stored file failed already, and refusing would only block this save.
    expect(keptEvalCaseDialectIssues(TENANT, BOTH, stored(`connections:\n${FINANCE}${APP_DB}`), file(['arr', sqlKpi(SNOWFLAKE_ONLY, 'app_db')]))).toEqual([]);
    // Without connection: Snowflake SQL either way.
    expect(keptEvalCaseDialectIssues(TENANT, BOTH, FINANCE_ONLY, file(['arr', sqlKpi(SNOWFLAKE_ONLY)]))).toEqual([]);
    expect(keptEvalCaseDialectIssues(TENANT, BOTH, FINANCE_ONLY, `${file(['arr', sqlKpi(SNOWFLAKE_ONLY, 'app_db')])}    rubrik: typo\n`)).toEqual([]);
    expect(keptEvalCaseDialectIssues(TENANT, BOTH, stored('connections: ['), file(['arr', sqlKpi(SNOWFLAKE_ONLY, 'app_db')]))).toEqual([]);
  });

  it('leaves a connection retyped under its id to the saved SQL guard, which names its cases whatever their SQL', () => {
    const asSnowflake = stored(`connections:\n${FINANCE}${APP_DB.replace('type: postgres', 'type: snowflake').replace(/    host:[\s\S]*$/, '    account: a\n    username: u\n    warehouse: w\n    database: D\n    schema: S\n    auth: { mode: pat, secretRef: \'secret:app\' }\n')}`);
    expect(keptEvalCaseDialectIssues(TENANT, BOTH, asSnowflake, file(['arr', sqlKpi(SNOWFLAKE_ONLY, 'app_db')]))).toEqual([]);
  });
});
