import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { SINGLE_ORG_ID } from '../db/schema';
import { parseEvalsYaml } from '../evals/case-schema';
import { evalCaseConnectionIssues } from './eval-connections';
import { evalConnectionDialects, OrgConfigError, parseOrgConfigFiles, readStoredOrgConfig, type OrgConfigFiles, type StoredOrgConfigFiles } from './loader';
import type { OrgConfigDocuments } from './migrations';
import {
  KNOWLEDGE_MAX_CHARS,
  PROMPT_NOTES_MAX_CHARS,
  STARTER_QUESTION_MAX_CHARS,
  STARTER_QUESTIONS_MAX,
  type AuthSections,
  type OrgConfig,
  type OrgYaml,
  type StoredAuthSections,
} from './schema';

// exampleApi: a pack integration whose "secret:" URL needs a "secret:" key, turned off on read (PackIntegration.offOnRead).
vi.mock('#org-pack/connector-config', () => import('./__fixtures__/example-pack-config'));

const example = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../examples/org-config/minimal/${name}`, import.meta.url)), 'utf8');

function issuesOf(fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    if (err instanceof OrgConfigError) return err.issues;
    throw err;
  }
  throw new Error('expected an OrgConfigError');
}

describe('parseOrgConfigFiles', () => {
  it("checks evals.yaml's reference SQL in the dialect of the org.yaml connection it names", () => {
    const orgYaml = `connections:
  finance:
    type: snowflake
    label: Finance
    description: Revenue marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: secret:SF }
  app_db:
    type: postgres
    label: App
    description: App tables.
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;
    // One SELECT in Snowflake, where a backslash escapes the quote; a SELECT and a DELETE in PostgreSQL.
    const evalsYaml = (connection: string) =>
      `cases:\n  - id: c1\n    question: How many?\n    expect:\n      kpis:\n        - name: N\n          column: N\n          referenceSql: ${JSON.stringify("SELECT 'x\\'; DELETE FROM t; --' AS n")}\n          connection: ${connection}\n`;
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml, evalsYaml: evalsYaml('app_db') }))).toEqual([
      {
        file: 'evals.yaml',
        path: 'cases[0].expect.kpis[0].referenceSql',
        line: 8,
        message: 'Must be a single read-only query (SELECT or WITH) in PostgreSQL SQL, the dialect of connection "app_db"',
      },
    ]);
    expect(() => parseOrgConfigFiles({ orgYaml, evalsYaml: evalsYaml('finance') })).not.toThrow();
    // Without connection it is Snowflake SQL, as read back, even with a PostgreSQL default.
    const postgresDefault = orgYaml.replace('    default: true\n', '').replace('    type: postgres\n', '    type: postgres\n    default: true\n');
    expect(() => parseOrgConfigFiles({ orgYaml: postgresDefault, evalsYaml: evalsYaml('finance').replace('          connection: finance\n', '') })).not.toThrow();
  });

  it("checks reference SQL on the deployment org's env connection as Snowflake SQL while org.yaml has none", () => {
    // Not one read-only query in Snowflake, where # starts no comment; read-only in BigQuery and MySQL.
    const evalsYaml = `cases:\n  - id: c1\n    question: How many?\n    expect:\n      kpis:\n        - name: N\n          column: N\n          referenceSql: "SELECT 1 AS n # DELETE"\n          connection: warehouse\n`;
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml: '', evalsYaml }, { envFallbackConnection: true }))).toEqual([
      {
        file: 'evals.yaml',
        path: 'cases[0].expect.kpis[0].referenceSql',
        line: 8,
        message: 'Must be a single read-only query (SELECT or WITH) in Snowflake SQL, the dialect of connection "warehouse"',
      },
    ]);
    // Another org has no env connection: its "warehouse" is refused as missing (evalCaseConnectionIssues), not for its SQL.
    expect(() => parseOrgConfigFiles({ orgYaml: '', evalsYaml })).not.toThrow();
    // Once org.yaml has connections, "warehouse" is only what they say.
    const orgYaml = 'connections:\n  app_db:\n    type: postgres\n    label: App\n    description: App tables.\n    default: true\n    host: db.example.com\n    database: app\n    user: reader\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }\n';
    expect(() => parseOrgConfigFiles({ orgYaml, evalsYaml }, { envFallbackConnection: true })).not.toThrow();
  });

  it('gives "Save as eval" the dialects the save checks reference SQL in', () => {
    const orgYaml = 'connections:\n  app_db:\n    type: postgres\n    label: App\n    description: App tables.\n    default: true\n    host: db.example.com\n    database: app\n    user: reader\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }\n';
    expect(evalConnectionDialects(parseOrgConfigFiles({ orgYaml }).org, true)).toEqual({ app_db: 'postgres' });
    // With no connections stored, only the deployment org's env connection.
    expect(evalConnectionDialects({}, true)).toEqual({ warehouse: 'snowflake' });
    expect(evalConnectionDialects({}, false)).toEqual({});
  });

  it("refuses a cube on a connection org.yaml doesn't have, or one that isn't Snowflake, and reads a stored one as it is", () => {
    const orgYaml = `connections:
  finance:
    type: snowflake
    label: Finance
    description: Revenue marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: secret:SF }
  app_db:
    type: postgres
    label: App
    description: App tables.
    enabled: false
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;
    const semanticYaml = (connection: string) => `cubes:\n  - name: DB.S.CUBE_REVENUE\n    connection: ${connection}\n`;
    expect(parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml('finance') }).semantic.cubes[0].connection).toBe('finance');
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml('sales') }))).toEqual([
      { file: 'semantic.yaml', path: 'cubes[0].connection', line: 3, message: '"sales" is not a connection in org.yaml' },
    ]);
    // A disabled connection is still one: disabling it doesn't make the save refuse its cubes.
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml('app_db') }))).toEqual([
      {
        file: 'semantic.yaml',
        path: 'cubes[0].connection',
        line: 3,
        message: '"app_db" is not a Snowflake connection: a semantic view is queried through SEMANTIC_VIEW, which only Snowflake has',
      },
    ]);
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml('Finance') }))).toEqual([
      { file: 'semantic.yaml', path: 'cubes[0].connection', line: 3, message: 'Must be a connection id, e.g. warehouse' },
    ]);
    // The legacy warehouse section is the connection "warehouse". With nothing stored, not the deployment org's env
    // one either: the settings pages' saves check semantic.yaml without that fallback, so naming it would refuse them.
    const warehouse = 'warehouse:\n  type: snowflake\n  account: acme-xy12345\n  username: SVC\n  warehouse: WH\n  database: DB\n  schema: S\n  auth: { mode: pat, secretRef: secret:SF }\n';
    expect(() => parseOrgConfigFiles({ orgYaml: warehouse, semanticYaml: semanticYaml('warehouse') })).not.toThrow();
    for (const envFallbackConnection of [false, true]) {
      expect(issuesOf(() => parseOrgConfigFiles({ orgYaml: '', semanticYaml: semanticYaml('warehouse') }, { envFallbackConnection }))).toEqual([
        { file: 'semantic.yaml', path: 'cubes[0].connection', line: 3, message: '"warehouse" is not a connection in org.yaml' },
      ]);
    }
    // A read validates semantic.yaml on its own: a stored cube naming a connection this org.yaml lacks still loads.
    const read = readStoredOrgConfig({ schemaVersion: 1, orgYaml, semanticYaml: semanticYaml('sales') });
    expect(read.sections.semantic).toMatchObject({ cubes: [{ name: 'DB.S.CUBE_REVENUE', connection: 'sales' }] });
  });

  it("refuses a routing rule, reference query or retired table on a connection org.yaml doesn't have, of any engine, and reads a stored one as it is", () => {
    const orgYaml = `connections:
  finance:
    type: snowflake
    label: Finance
    description: Revenue marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: secret:SF }
  app_db:
    type: postgres
    label: App
    description: App tables.
    enabled: false
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;
    const semanticYaml = (connection: string) => `routingRules:
  - when: Signups
    prefer: public.users
    connection: ${connection}
referenceQueries:
  - question: Signups by day
    sql: SELECT 1
    connection: ${connection}
retiredTables:
  - name: public.old_users
    connection: ${connection}
`;
    // Any engine, a disabled connection included: disabling it doesn't make the save refuse them.
    for (const connection of ['finance', 'app_db']) {
      const { semantic } = parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml(connection) });
      expect([semantic.routingRules[0].connection, semantic.referenceQueries[0].connection, semantic.retiredTables[0].connection]).toEqual([connection, connection, connection]);
    }
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml('sales') }))).toEqual([
      { file: 'semantic.yaml', path: 'routingRules[0].connection', line: 4, message: '"sales" is not a connection in org.yaml' },
      { file: 'semantic.yaml', path: 'referenceQueries[0].connection', line: 8, message: '"sales" is not a connection in org.yaml' },
      { file: 'semantic.yaml', path: 'retiredTables[0].connection', line: 11, message: '"sales" is not a connection in org.yaml' },
    ]);
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml('Finance') })).map((i) => [i.path, i.message])).toEqual([
      ['routingRules[0].connection', 'Must be a connection id, e.g. warehouse'],
      ['retiredTables[0].connection', 'Must be a connection id, e.g. warehouse'],
      ['referenceQueries[0].connection', 'Must be a connection id, e.g. warehouse'],
    ]);
    // Not the deployment org's env connection, as for cubes: the settings pages' saves check semantic.yaml without it.
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml: '', semanticYaml: semanticYaml('warehouse') }, { envFallbackConnection: true }))).toHaveLength(3);
    // A read validates semantic.yaml on its own: a stored entry naming a connection this org.yaml lacks still loads.
    const read = readStoredOrgConfig({ schemaVersion: 1, orgYaml, semanticYaml: semanticYaml('sales') });
    expect(read.sections.semantic).toMatchObject({
      routingRules: [{ when: 'Signups', connection: 'sales' }],
      referenceQueries: [{ question: 'Signups by day', connection: 'sales' }],
      retiredTables: [{ name: 'public.old_users', connection: 'sales' }],
    });
  });

  it("refuses a routing rule naming a connection that isn't the cube's it prefers, an unset cube's being the default, and reads a stored one as it is", () => {
    const snowflake = (id: string, extra = '') => `  ${id}:
    type: snowflake
    label: ${id}
    description: Marts.
${extra}    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: secret:SF }
`;
    const appDb = (extra = '') => `  app_db:
    type: postgres
    label: App
    description: App tables.
${extra}    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;
    const orgYaml = `connections:\n${snowflake('finance', '    default: true\n')}${snowflake('sales')}${appDb()}`;
    const line = (key: string, id: string | undefined) => (id === undefined ? '' : `    ${key}: ${id}\n`);
    const semanticYaml = (rule: string | undefined, cube: string | undefined) =>
      `cubes:\n  - name: DB.S.CUBE_REVENUE\n${line('connection', cube)}routingRules:\n  - when: Revenue\n    prefer: cube_revenue\n${line('connection', rule)}`;
    const save = (rule: string | undefined, cube: string | undefined, org = orgYaml) => () => parseOrgConfigFiles({ orgYaml: org, semanticYaml: semanticYaml(rule, cube) });
    for (const [rule, cube] of [
      ['sales', 'sales'],
      ['finance', 'finance'],
      [undefined, undefined],
      ['finance', undefined],
      // Unset, a rule goes with its cube, as before rules named connections.
      [undefined, 'finance'],
      [undefined, 'sales'],
    ]) {
      expect(save(rule, cube)).not.toThrow();
    }
    expect(issuesOf(save('sales', 'finance'))).toEqual([
      {
        file: 'semantic.yaml',
        path: 'routingRules[0].connection',
        line: 7,
        message: '"sales" is not the connection of the cube it prefers, DB.S.CUBE_REVENUE, which is on "finance": name "finance" or leave it unset',
      },
    ]);
    expect(issuesOf(save('app_db', undefined)).map((i) => [i.path, i.message])).toEqual([
      ['routingRules[0].connection', '"app_db" is not the connection of the cube it prefers, DB.S.CUBE_REVENUE, which is on "finance" (unset): name "finance" or leave it unset'],
    ]);
    // A rule preferring a table, not a cube, names any connection.
    expect(() => parseOrgConfigFiles({ orgYaml, semanticYaml: semanticYaml('app_db', 'finance').replace('cube_revenue', 'public.users') })).not.toThrow();
    // A connection already refused is not refused twice.
    expect(issuesOf(save('nope', 'finance')).map((i) => i.message)).toEqual(['"nope" is not a connection in org.yaml']);
    // With a Postgres default, an unset cube is on the only Snowflake connection; with two, on either.
    const postgresDefault = `connections:\n${snowflake('finance')}${appDb('    default: true\n')}`;
    expect(save('finance', undefined, postgresDefault)).not.toThrow();
    expect(issuesOf(save('app_db', undefined, postgresDefault))).toHaveLength(1);
    const undetermined = `${postgresDefault}${snowflake('sales')}`;
    for (const rule of ['finance', 'sales']) expect(save(rule, undefined, undetermined)).not.toThrow();
    // A disabled Snowflake connection doesn't count, as in the prompts (runConnectionList): the unset cube is on finance.
    const withDisabled = `${postgresDefault}${snowflake('archived', '    enabled: false\n')}`;
    expect(save('finance', undefined, withDisabled)).not.toThrow();
    expect(issuesOf(save('app_db', undefined, withDisabled)).map((i) => [i.path, i.message])).toEqual([
      ['routingRules[0].connection', '"app_db" is not the connection of the cube it prefers, DB.S.CUBE_REVENUE, which is on "finance" (unset): name "finance" or leave it unset'],
    ]);
    // A cube refused for its connection that isn't Snowflake doesn't also give the rule an issue to name that one.
    expect(issuesOf(save('finance', 'app_db')).map((i) => i.path)).toEqual(['cubes[0].connection']);
    // A read validates semantic.yaml on its own: a stored mismatch still loads.
    const read = readStoredOrgConfig({ schemaVersion: 1, orgYaml, semanticYaml: semanticYaml('sales', 'finance') });
    expect(read.sections.semantic).toMatchObject({ cubes: [{ connection: 'finance' }], routingRules: [{ prefer: 'cube_revenue', connection: 'sales' }] });
  });

  it('parses the minimal example', () => {
    const config = parseOrgConfigFiles({
      orgYaml: example('org.yaml'),
      semanticYaml: example('semantic.yaml'),
      knowledgeMd: example('knowledge.md'),
      evalsYaml: example('evals.yaml'),
    });
    expect(config.org.org.displayName).toBe('Acme Freight');
    expect(Object.entries(config.org.connections ?? {}).map(([id, c]) => [id, c.type])).toEqual([
      ['analytics', 'snowflake'],
      ['dispatch_db', 'postgres'],
    ]);
    // Parsing skips a KPI on a connection org.yaml lacks, so a mistyped id in the example would pass it.
    expect(evalCaseConnectionIssues(SINGLE_ORG_ID, config.org, example('evals.yaml'), '')).toEqual([]);
    const evals = parseEvalsYaml(example('evals.yaml'));
    expect(evals.ok && evals.value.cases.map((c) => c.id)).toEqual(['current-mrr', 'loads-in-transit', 'fiscal-year-start']);
    expect(config.org.catalog.answerSurface?.schemas).toContain('FINANCE');
    expect(config.org.integrations.front?.enabled).toBe(false);
    expect(config.semantic.metrics.find((m) => m.composite)?.composite?.of).toEqual(['METRIC_ARR', 'METRIC_OVERAGE_ARR']);
    expect(config.knowledge).toContain('Fiscal year starts February 1');
  });

  it('refuses a file holding a NUL byte, which the database cannot store, naming each file', () => {
    const files = { orgYaml: 'org:\n  displayName: a\0b\n', semanticYaml: '# x\0\n', knowledgeMd: 'notes\0more', evalsYaml: '\0' };
    expect(issuesOf(() => parseOrgConfigFiles(files))).toEqual(
      ['org.yaml', 'semantic.yaml', 'knowledge.md', 'evals.yaml'].map((file) => ({ file, path: '', message: 'Contains a NUL byte: save it as UTF-8 text' })),
    );
  });

  it('treats missing and empty files as all defaults', () => {
    const config = parseOrgConfigFiles({ orgYaml: '', semanticYaml: '# nothing yet\n' });
    expect(config.org.branding.productName).toBe('query.new');
    expect(config.semantic.cubes).toEqual([]);
    expect(config.knowledge).toBe('');
  });

  it('reports file, path and line for schema errors', () => {
    const orgYaml = ['org:', '  id: acme', 'integrations:', '  linear:', '    apiKeyRef: lin_api_inline'].join('\n');
    const issues = issuesOf(() => parseOrgConfigFiles({ orgYaml }));
    expect(issues).toEqual([
      expect.objectContaining({ file: 'org.yaml', path: 'integrations.linear.apiKeyRef', line: 5 }),
    ]);
  });

  it('points a missing required field at its parent', () => {
    const semanticYaml = ['cubes:', '  - description: no name'].join('\n');
    const [issue] = issuesOf(() => parseOrgConfigFiles({ semanticYaml }));
    expect(issue).toMatchObject({ file: 'semantic.yaml', path: 'cubes[0].name', line: 2 });
  });

  it('collects issues from every file and formats them in the message', () => {
    try {
      parseOrgConfigFiles({
        orgYaml: 'org: [',
        semanticYaml: '- not a mapping',
        knowledgeMd: 'x'.repeat(KNOWLEDGE_MAX_CHARS + 1),
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(OrgConfigError);
      const { issues, message } = err as OrgConfigError;
      expect(issues.map((i) => i.file)).toEqual(['org.yaml', 'semantic.yaml', 'knowledge.md']);
      expect(issues[1].message).toBe('Top level must be a mapping');
      expect(message).toContain('semantic.yaml:1: Top level must be a mapping');
    }
  });
});

describe('catalog names', () => {
  const catalog = (lines: string) => `catalog:\n  answerSurface:\n${lines}`;

  const bigqueryDefault = 'connections:\n  public:\n    type: bigquery\n    label: Public data\n    default: true\n    projectId: my-billing\n    location: US\n    datasets: [marts]\n    auth: { mode: service-account-json, secretRef: secret:BQ }\n';

  it('refuses, on a Snowflake default, an answer-surface database or schema that is not a Snowflake name, at its path', () => {
    const orgYaml = catalog('    database: \'REPORT"ING\'\n    schemas: [marts, "marts; drop", sales-2]\n');
    // With neither connections nor warehouse, the deployment's SNOWFLAKE_* env connection; another org has none.
    expect(() => parseOrgConfigFiles({ orgYaml })).not.toThrow();
    const issues = issuesOf(() => parseOrgConfigFiles({ orgYaml }, { envFallbackConnection: true }));
    expect(issues.map((i) => i.path)).toEqual(['catalog.answerSurface.database', 'catalog.answerSurface.schemas[1]', 'catalog.answerSurface.schemas[2]']);
    expect(issues[1].message).toBe('A Snowflake name: a letter or _, then letters, digits, _ or $ (no quotes, dots, spaces, - or ;)');
    // The warehouse section is Snowflake too.
    const warehouse = 'warehouse:\n  type: snowflake\n  account: a-b1\n  username: U\n  warehouse: W\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:T }\n';
    expect(issuesOf(() => parseOrgConfigFiles({ orgYaml: warehouse + catalog('    database: DB\n    schemas: ["x.y"]\n') })).map((i) => i.path)).toEqual(['catalog.answerSurface.schemas[0]']);
  });

  // From review: Snowflake takes $ unquoted, and no name but the surface's reaches SQL.
  it('saves Snowflake names with $, and any defaultSchema or exclusion, which never reach SQL', () => {
    const orgYaml = `${catalog('    database: MY$DB\n    defaultSchema: "x.y"\n    schemas: [MARTS, MY$SCHEMA, _sales]\n')}  excludeSchemas: ["a b"]\n  excludeSchemaPrefixes: ["DBT_--"]\n`;
    expect(parseOrgConfigFiles({ orgYaml }).org.catalog.answerSurface).toEqual({ database: 'MY$DB', defaultSchema: 'x.y', schemas: ['MARTS', 'MY$SCHEMA', '_sales'] });
  });

  it("checks no name of another engine's default: its surface is matched against its listing, never sent as SQL", () => {
    const orgYaml = bigqueryDefault + catalog('    database: example.com:acme-analytics\n    schemas: [marts, "sales v2"]\n');
    expect(parseOrgConfigFiles({ orgYaml }).org.catalog.answerSurface).toEqual({ database: 'example.com:acme-analytics', schemas: ['marts', 'sales v2'] });
  });

  it('reads a stored name as it is', () => {
    const orgYaml = catalog('    database: REPORTING\n    schemas: ["marts; drop"]\n');
    const read = readStoredOrgConfig({ schemaVersion: 1, orgYaml });
    expect(read.sections.catalog).toMatchObject({ answerSurface: { schemas: ['marts; drop'] } });
    expect(read.config).not.toBeInstanceOf(OrgConfigError);
  });
});

describe('readStoredOrgConfig', () => {
  const stored = (files: Partial<StoredOrgConfigFiles>): StoredOrgConfigFiles => ({ schemaVersion: 1, ...files });

  it('validates each section on its own', () => {
    const orgYaml = 'doctrine:\n  defaultWindowDays: soon\nllm:\n  provider: bedrock\n  defaultModel: m\n';
    const read = readStoredOrgConfig(stored({ orgYaml }));
    expect(read.config).toBeInstanceOf(OrgConfigError);
    expect(read.sections.doctrine).toBeInstanceOf(OrgConfigError);
    expect(read.sections.llm).toMatchObject({ provider: 'bedrock', defaultModel: 'm' });
    expect(read.sections.catalog).toMatchObject({ excludeSchemas: [] });
    expect(read.sections.semantic).toMatchObject({ cubes: [] });
  });

  it('gives defaults for unset sections and undefined for unset optional ones', () => {
    const { config, sections } = readStoredOrgConfig(stored({}));
    expect(config).toEqual(parseOrgConfigFiles({}));
    expect(sections.llm).toBeUndefined();
    expect(sections.warehouse).toBeUndefined();
    expect(sections.branding).toMatchObject({ productName: 'query.new' });
    expect(sections.knowledge).toBe('');
  });

  it("reports an invalid section with its line, in that section's error only", () => {
    const { sections } = readStoredOrgConfig(stored({ orgYaml: 'org:\n  id: x\nllm:\n  provider: vertex\n  defaultModel: m\n' }));
    expect((sections.llm as OrgConfigError).message).toMatch(/org\.yaml:4 llm\.provider/);
    expect(sections.org).toMatchObject({ id: 'x' });
  });

  it('keeps the rule that a sign-in provider needs allowed domains', () => {
    const read = readStoredOrgConfig(stored({ orgYaml: 'auth:\n  providers: [{ type: dev }]\n' }));
    expect((read.auth as OrgConfigError).message).toMatch(/dev sign-in requires org\.allowedEmailDomains/);
    const ok = readStoredOrgConfig(stored({ orgYaml: 'org:\n  allowedEmailDomains: [acme.com]\nauth:\n  providers: [{ type: dev }]\ndoctrine:\n  defaultWindowDays: soon\n' }));
    expect(ok.auth).toMatchObject({ org: { allowedEmailDomains: ['acme.com'] }, auth: { providers: [{ type: 'dev' }] } });
  });

  it('drops keys this build does not know, at any depth, reporting each path but no value', () => {
    const orgYaml = [
      'org:',
      '  id: acme',
      '  allowedEmailDomains: [acme.com]',
      '  newSetting: hush-1',
      'auth:',
      '  providers:',
      '    - type: google',
      '      clientId: c',
      '      clientSecretRef: env:GOOGLE_SECRET',
      '      newOption: hush-2',
      'llm:',
      '  defaultModel: m',
      '  newKnob: hush-3',
      'integrations:',
      '  newConnector: { token: hush-4 }',
      'newSection:',
      '  anything: hush-5',
    ].join('\n');
    const semanticYaml = 'cubes:\n  - name: A.B\n    newField: hush-6\nnewList: [hush-7]\n';
    const dropped: string[] = [];
    const read = readStoredOrgConfig(stored({ orgYaml, semanticYaml }), {
      onUnknownKey: (file, path) => dropped.push(`${file} ${path}`),
    });
    expect(read.config).not.toBeInstanceOf(OrgConfigError);
    expect(read.sections.llm).toEqual(expect.not.objectContaining({ newKnob: expect.anything() }));
    expect(read.sections.auth).toEqual({ providers: [{ type: 'google', clientId: 'c', clientSecretRef: 'env:GOOGLE_SECRET' }] });
    expect(new Set(dropped)).toEqual(
      new Set([
        'org.yaml org.newSetting',
        'org.yaml auth.providers[0].newOption',
        'org.yaml llm.newKnob',
        'org.yaml integrations.newConnector',
        'org.yaml newSection',
        'semantic.yaml cubes[0].newField',
        'semantic.yaml newList',
      ]),
    );
    expect(dropped.join('\n')).not.toContain('hush');
  });

  it('is tolerant without an onUnknownKey handler too', () => {
    // The eval harness reads the llm section this way (evals/harness/global-setup.ts).
    const { config, sections } = readStoredOrgConfig(stored({ orgYaml: 'llm:\n  defaultModel: m\n  newKnob: 1\nnewSection: {}\n' }));
    expect(config).not.toBeInstanceOf(OrgConfigError);
    expect(sections.llm).toMatchObject({ defaultModel: 'm' });
    expect(sections.llm).not.toHaveProperty('newKnob');
  });

  it('still applies the rules an unknown key was hiding', () => {
    // zod skips the llm refinement (defaultModel must be a listed model) while the object has an unknown key.
    const orgYaml = 'llm:\n  defaultModel: other\n  models: [{ id: m }]\n  newKnob: 1\n';
    const { sections } = readStoredOrgConfig(stored({ orgYaml }), { onUnknownKey: () => {} });
    expect((sections.llm as OrgConfigError).message).toMatch(/llm\.defaultModel: Must be one of llm\.models\[\]\.id/);
  });

  it('does not change the strict parse used for saving', () => {
    expect(() => parseOrgConfigFiles({ orgYaml: 'llm:\n  defaultModel: m\n  newKnob: 1\n' })).toThrow(/Unknown key "newKnob"/);
  });

  describe('a stored entry breaking a later secret rule', () => {
    const OIDC = { type: 'oidc', issuer: 'https://idp.example.com', clientId: 'id', clientSecretRef: 'env:SLACK_SIGNING_SECRET' };
    const GOOGLE = { type: 'google', clientId: 'g', clientSecretRef: 'secret:GOOGLE_SECRET' };
    const signIn = (providers: unknown[]) => stringify({ org: { id: 'acme', allowedEmailDomains: ['acme.com'] }, auth: { providers }, llm: { defaultModel: 'm' } });
    const API = stringify({ integrations: { exampleApi: { urlRef: 'secret:API_URL', keyRef: 'env:ANTHROPIC_API_KEY', allowedTables: ['calls'] } } });

    it('leaves out an OIDC method naming another env secret, keeping the other methods', () => {
      const read = readStoredOrgConfig(stored({ orgYaml: signIn([OIDC, GOOGLE]) }));
      const providers = [
        (read.auth as AuthSections).auth.providers,
        (read.sections.auth as OrgYaml['auth']).providers,
        (read.config as OrgConfig).org.auth.providers,
      ];
      expect(providers).toEqual([[GOOGLE], [GOOGLE], [GOOGLE]]);
    });

    it('marks the sign-in sections when it leaves out every stored method, so an empty list is not read as none configured', () => {
      const auth = (orgYaml: string) => readStoredOrgConfig(stored({ orgYaml })).auth as StoredAuthSections;
      expect(auth(signIn([OIDC, OIDC]))).toMatchObject({ auth: { providers: [] }, allProvidersLeftOut: true });
      expect(auth(signIn([OIDC, GOOGLE])).allProvidersLeftOut).toBeUndefined();
      expect(auth(signIn([])).allProvidersLeftOut).toBeUndefined();
      expect(auth(stringify({ org: { allowedEmailDomains: ['acme.com'] } })).allProvidersLeftOut).toBeUndefined();
    });

    it('still refuses to save a config whose only method it would leave out', () => {
      expect(() => parseOrgConfigFiles({ orgYaml: signIn([OIDC]) })).toThrow(/clientSecretRef/);
    });

    it('reports the OIDC method it leaves out, by path and never by ref', () => {
      const off: string[] = [];
      readStoredOrgConfig(stored({ orgYaml: signIn([GOOGLE, OIDC]) }), { onTurnedOff: (file, path, reason) => off.push(`${file} ${path}: ${reason}`) });
      expect(off).toEqual([expect.stringMatching(/^org\.yaml auth\.providers\[1\]: /)]);
      expect(off.join('\n')).not.toContain('SLACK_SIGNING_SECRET');
    });

    it('names the issuer of the OIDC method it leaves out', () => {
      const reasons: string[] = [];
      readStoredOrgConfig(stored({ orgYaml: signIn([OIDC]) }), { onTurnedOff: (_file, _path, reason) => reasons.push(reason) });
      expect(reasons).toEqual([expect.stringContaining('(oidc, issuer https://idp.example.com)')]);
    });

    it('reports an issue on a method after the left-out one at its stored path and line', () => {
      const orgYaml = [
        'auth:',
        '  providers:',
        '    - type: oidc',
        '      issuer: https://idp.example.com',
        '      clientId: id',
        '      clientSecretRef: env:SLACK_SIGNING_SECRET',
        '    - type: google',
        '      clientId: 5',
        '      clientSecretRef: secret:GOOGLE_SECRET',
        '',
      ].join('\n');
      const issues = (readStoredOrgConfig(stored({ orgYaml })).sections.auth as OrgConfigError).issues;
      expect(issues.map(({ path, line }) => ({ path, line }))).toEqual([{ path: 'auth.providers[1].clientId', line: 8 }]);
    });

    it('reports an unknown key on a method after the left-out one at its stored path', () => {
      const unknown: string[] = [];
      const orgYaml = signIn([OIDC, { ...GOOGLE, newKnob: 1 }]);
      readStoredOrgConfig(stored({ orgYaml }), { onUnknownKey: (_file, path) => unknown.push(path) });
      expect(new Set(unknown)).toEqual(new Set(['auth.providers[1].newKnob']));
    });

    it('leaves an OIDC ref that no rule allows for the schema to reject', () => {
      const read = readStoredOrgConfig(stored({ orgYaml: signIn([{ ...OIDC, clientSecretRef: 'env:AUTH_SECRET' }]) }));
      expect((read.auth as OrgConfigError).message).toMatch(/auth\.providers\[0\]\.clientSecretRef: "env:AUTH_SECRET" names a deploy-level secret/);
    });

    it('turns off a pack integration its offOnRead rule names, keeping its settings', () => {
      const { sections } = readStoredOrgConfig(stored({ orgYaml: API }));
      expect((sections.integrations as Record<string, unknown>).exampleApi).toMatchObject({ enabled: false, keyRef: 'env:ANTHROPIC_API_KEY', allowedTables: ['calls'] });
    });

    it('leaves a pack integration ref that no rule allows for the schema to reject, without reporting it', () => {
      const off: string[] = [];
      const orgYaml = stringify({ integrations: { exampleApi: { urlRef: 'secret:API_URL', keyRef: 'env:AUTH_SECRET' } } });
      const { sections } = readStoredOrgConfig(stored({ orgYaml }), { onTurnedOff: (_file, path) => off.push(path) });
      expect((sections.integrations as OrgConfigError).issues.map((i) => i.path)).toContain('integrations.exampleApi.keyRef');
      expect(off).toEqual([]);
    });

    it('leaves an inline key for the schema to reject, without reporting it', () => {
      const off: string[] = [];
      const orgYaml = stringify({ integrations: { exampleApi: { urlRef: 'secret:API_URL', keyRef: 'hunter2' } } });
      const { sections } = readStoredOrgConfig(stored({ orgYaml }), { onTurnedOff: (_file, path) => off.push(path) });
      expect((sections.integrations as OrgConfigError).issues.map((i) => i.path)).toContain('integrations.exampleApi.keyRef');
      expect(off).toEqual([]);
    });

    it('leaves a pack integration whose enabled is not a boolean for the schema to reject', () => {
      const orgYaml = stringify({ integrations: { exampleApi: { enabled: 'no', urlRef: 'secret:API_URL', keyRef: 'env:ANTHROPIC_API_KEY' } } });
      const { sections } = readStoredOrgConfig(stored({ orgYaml }));
      expect((sections.integrations as OrgConfigError).issues.map((i) => i.path)).toContain('integrations.exampleApi.enabled');
    });

    it('reports the pack integration it turns off, by path', () => {
      const off: string[] = [];
      readStoredOrgConfig(stored({ orgYaml: API }), { onTurnedOff: (file, path) => off.push(`${file} ${path}`) });
      expect(off).toEqual(['org.yaml integrations.exampleApi']);
    });

    it('still refuses to save the OIDC method', () => {
      expect(() => parseOrgConfigFiles({ orgYaml: signIn([OIDC]) })).toThrow(/auth\.providers\[0\]\.clientSecretRef/);
    });

    it('still refuses to save the enabled pack integration', () => {
      expect(() => parseOrgConfigFiles({ orgYaml: API })).toThrow(/integrations\.exampleApi\.keyRef/);
    });
  });

  it('fails every section of a file that does not load, and only those', () => {
    const { config, sections } = readStoredOrgConfig(stored({ orgYaml: 'org: [', semanticYaml: 'cubes: []\n', knowledgeMd: 'Facts.' }));
    for (const s of [config, sections.org, sections.llm, sections.warehouse]) expect(s).toBeInstanceOf(OrgConfigError);
    expect(sections.semantic).toMatchObject({ cubes: [] });
    expect(sections.knowledge).toBe('Facts.');
  });

  it('keeps only the starter questions saving would accept, not failing the org section over them', () => {
    const many = Array.from({ length: STARTER_QUESTIONS_MAX }, (_, i) => `Question ${i}?`);
    const orgYaml = stringify({ org: { id: 'acme', starterQuestions: [7, null, 'Orders?', ' orders? ', '  ', 'x'.repeat(STARTER_QUESTION_MAX_CHARS + 1), ...many] } });
    expect(() => parseOrgConfigFiles({ orgYaml })).toThrow(OrgConfigError);
    const read = readStoredOrgConfig(stored({ orgYaml }));
    expect(read.sections.org).toMatchObject({ id: 'acme', starterQuestions: ['Orders?', ...many.slice(0, STARTER_QUESTIONS_MAX - 1)] });
    expect(read.config).not.toBeInstanceOf(OrgConfigError);
    expect(read.auth).not.toBeInstanceOf(OrgConfigError);
  });

  it('caps the composite guidance and dashboard source notes on save, and cuts them to the cap on read', () => {
    const semantic = (body: string, notes: string[]) =>
      stringify({ metrics: [{ name: 'ARR', composite: { of: ['ARR', 'OVERAGE'], rule: 'ARR plus overage' } }], compositeGuidance: { heading: 'Overage', body }, dashboardSourceNotes: notes });
    const half = 'n'.repeat(PROMPT_NOTES_MAX_CHARS / 2);
    expect(() => parseOrgConfigFiles({ semanticYaml: semantic('b'.repeat(PROMPT_NOTES_MAX_CHARS), [half, half]) })).not.toThrow();
    expect(issuesOf(() => parseOrgConfigFiles({ semanticYaml: semantic('b'.repeat(PROMPT_NOTES_MAX_CHARS + 1), [half, half, 'x']) }))).toEqual([
      expect.objectContaining({ file: 'semantic.yaml', path: 'compositeGuidance.body', message: '8,001 characters; the limit is 8,000' }),
      expect.objectContaining({ file: 'semantic.yaml', path: 'dashboardSourceNotes', message: '8,001 characters; the limit is 8,000' }),
    ]);

    const read = readStoredOrgConfig(stored({ semanticYaml: semantic('b'.repeat(PROMPT_NOTES_MAX_CHARS + 1), [half, half, 'x', 'y']) }));
    expect(read.sections.semantic).toMatchObject({ compositeGuidance: { body: 'b'.repeat(PROMPT_NOTES_MAX_CHARS) }, dashboardSourceNotes: [half, half] });
    expect(read.config).not.toBeInstanceOf(OrgConfigError);
  });

  it('keeps on read the source notes that save at the cap with trailing newlines', () => {
    const notes = ['n'.repeat(PROMPT_NOTES_MAX_CHARS / 2) + '\n', 'm'.repeat(PROMPT_NOTES_MAX_CHARS / 2) + '\n'];
    const semanticYaml = stringify({ dashboardSourceNotes: notes });
    expect(() => parseOrgConfigFiles({ semanticYaml })).not.toThrow();
    expect(readStoredOrgConfig(stored({ semanticYaml })).sections.semantic).toMatchObject({ dashboardSourceNotes: notes.map((n) => n.trim()) });
  });

  it('cuts an over-long composite guidance body after its leading whitespace', () => {
    const semanticYaml = stringify({
      metrics: [{ name: 'ARR', composite: { of: ['ARR', 'OVERAGE'], rule: 'ARR plus overage' } }],
      compositeGuidance: { heading: 'Overage', body: `\n${'b'.repeat(PROMPT_NOTES_MAX_CHARS)}x` },
    });
    expect(readStoredOrgConfig(stored({ semanticYaml })).sections.semantic).toMatchObject({ compositeGuidance: { body: 'b'.repeat(PROMPT_NOTES_MAX_CHARS) } });
  });

  it('cuts an over-long composite guidance body before a surrogate pair the cap would split', () => {
    const semanticYaml = stringify({
      metrics: [{ name: 'ARR', composite: { of: ['ARR', 'OVERAGE'], rule: 'ARR plus overage' } }],
      compositeGuidance: { heading: 'Overage', body: `${'b'.repeat(PROMPT_NOTES_MAX_CHARS - 1)}😀` },
    });
    expect(readStoredOrgConfig(stored({ semanticYaml })).sections.semantic).toMatchObject({ compositeGuidance: { body: 'b'.repeat(PROMPT_NOTES_MAX_CHARS - 1) } });
  });

  it('migrates a version saved under an older schema before validating it', () => {
    // A fake schema 2 that renamed doctrine.windowDays to doctrine.defaultWindowDays.
    const renameWindow = vi.fn((docs: OrgConfigDocuments) => {
      const { windowDays, ...doctrine } = (docs.org.doctrine ?? {}) as Record<string, unknown>;
      return { ...docs, org: { ...docs.org, doctrine: { ...doctrine, defaultWindowDays: windowDays } } };
    });
    const orgYaml = 'doctrine:\n  windowDays: 7\n';
    const migrated = readStoredOrgConfig(stored({ orgYaml }), { migrations: [renameWindow] });
    expect(migrated.sections.doctrine).toEqual({ defaultWindowDays: 7 });
    expect(migrated.config).not.toBeInstanceOf(OrgConfigError);
    expect(renameWindow).toHaveBeenCalledTimes(1);

    // Saved under schema 2 already: not migrated again.
    const current = readStoredOrgConfig(stored({ orgYaml: 'doctrine:\n  defaultWindowDays: 9\n', schemaVersion: 2 }), { migrations: [renameWindow] });
    expect(current.sections.doctrine).toEqual({ defaultWindowDays: 9 });
    expect(renameWindow).toHaveBeenCalledTimes(1);
  });
});

describe('OrgConfigError messages', () => {
  const lines = (files: OrgConfigFiles) => {
    try {
      parseOrgConfigFiles(files);
    } catch (err) {
      if (err instanceof OrgConfigError) return err.message.split('\n').slice(1);
      throw err;
    }
    throw new Error('expected an OrgConfigError');
  };

  it('reports an unknown key on its own line, with a suggestion when one is close', () => {
    const orgYaml = ['brandng:', '  productName: Acme', 'org:', '  id: acme', '  alowedEmailDomains: [acme.com]', '  foo: 1'].join('\n');
    expect(lines({ orgYaml })).toEqual([
      '  org.yaml:5 org.alowedEmailDomains: Unknown key "alowedEmailDomains"; did you mean allowedEmailDomains?',
      '  org.yaml:6 org.foo: Unknown key "foo"',
      '  org.yaml:1 brandng: Unknown key "brandng"; did you mean branding?',
    ]);
  });

  it('suggests a key for a typo but not for an unrelated short key', () => {
    const orgYaml = ['org:', '  id: acme', '  displayNme: Acme', '  xy: 1', '  ab: 2'].join('\n');
    expect(lines({ orgYaml })).toEqual([
      '  org.yaml:3 org.displayNme: Unknown key "displayNme"; did you mean displayName?',
      '  org.yaml:4 org.xy: Unknown key "xy"',
      '  org.yaml:5 org.ab: Unknown key "ab"',
    ]);
  });

  it('names enableDataRequests as the reason Linear request settings are required', () => {
    const orgYaml = ['integrations:', '  linear:', '    apiKeyRef: env:LINEAR', '    enableDataRequests: true', '    requestLabel: data'].join('\n');
    expect(lines({ orgYaml })).toEqual([
      '  org.yaml:3 integrations.linear.requestTeamKey: Required when enableDataRequests is true',
    ]);
  });

  it('lists the allowed auth provider types', () => {
    const orgYaml = ['auth:', '  providers:', '    - type: saml'].join('\n');
    expect(lines({ orgYaml })).toEqual([
      '  org.yaml:3 auth.providers[0].type: Must be one of: google, microsoft-entra-id, oidc, trusted-header, email-link, dev',
    ]);
  });

  it('reports YAML syntax errors once, without the parser\'s location suffix', () => {
    expect(lines({ orgYaml: ['org:', '  id: a: b: c'].join('\n') })).toEqual([
      '  org.yaml:2: Nested mappings are not allowed in compact mappings',
    ]);
    expect(lines({ orgYaml: 'org: [' })).toEqual([
      '  org.yaml:1: Flow sequence in block collection must be sufficiently indented and end with a ]',
    ]);
  });

  it('reports YAML alias errors as issues and still checks the other files', () => {
    expect(lines({ orgYaml: ['org:', '  displayName: *nope'].join('\n'), knowledgeMd: 'x'.repeat(20_001) })).toEqual([
      '  org.yaml: Unresolved alias (the anchor must be set before the alias): nope',
      '  knowledge.md: 20,001 characters; the limit is 20,000',
    ]);
  });

  it('gives the knowledge.md length and the limit', () => {
    expect(lines({ knowledgeMd: 'x'.repeat(20_513) })).toEqual(['  knowledge.md: 20,513 characters; the limit is 20,000']);
  });

  it('says "Required" for a missing key, at the parent mapping line', () => {
    const orgYaml = ['llm:', '  provider: anthropic', 'doctrine:', '  defaultWindowDays: abc'].join('\n');
    expect(lines({ orgYaml })).toEqual([
      '  org.yaml:4 doctrine.defaultWindowDays: Invalid input: expected number, received string',
      '  org.yaml:2 llm.defaultModel: Required',
    ]);
  });
});
