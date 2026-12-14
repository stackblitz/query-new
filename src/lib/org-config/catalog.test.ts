import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgConfig } from './schema';
import type { SqlDialect } from '@/lib/warehouse/types';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

const ORG = SINGLE_ORG_ID;

let saved: { config: OrgConfig; source: 'db' | 'empty' } | null = null;
vi.mock('./current', () => ({
  getOrgSection: async (_orgId: string, name: 'catalog' | 'warehouse' | 'connections') => (saved!.source === 'db' ? saved!.config.org[name] : undefined),
}));

const { getCatalogScope, resolveCatalogScope } = await import('./catalog');
const { parseOrgConfigFiles } = await import('./loader');
const { classifyTable, extractTableRefs, proposalProblems } = await import('@/lib/dashboards/certification-audit');
const { executeCheckDataAvailability, getMartsConfig } = await import('@/lib/agent/tools/scoping');

// A deployment's env naming its answer surface.
const PROD_ENV = { ANSWER_SURFACE_DATABASE: 'REPORTING', ANSWER_SURFACE_SCHEMAS: 'marts,sales,cx,marketing,product,finance,usage' };

const CONFIGURED_ORG_YAML = `
catalog:
  answerSurface:
    database: ANALYTICS
    defaultSchema: CORE
    schemas: [CORE, FINANCE]
  dbtOnlyLayers: [stg_, base_]
  excludeSchemas: [SCRATCH]
  excludeSchemaPrefixes: [DEV_]
`;
const configured = () => parseOrgConfigFiles({ orgYaml: CONFIGURED_ORG_YAML });

const stubProdEnv = () => {
  for (const [k, v] of Object.entries(PROD_ENV)) vi.stubEnv(k, v);
};

beforeEach(() => {
  saved = null;
  // Org configs without a warehouse section resolve bare names against these.
  vi.stubEnv('SNOWFLAKE_DATABASE', '');
  vi.stubEnv('SNOWFLAKE_SCHEMA', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// certification-audit.ts classifyTable before the catalog scope, verbatim but for its
// built-in database, now `database` (the env's; '' unset): the oracle the
// fallback must reproduce.
function legacyClassify(parts: string[], database: string) {
  const NON_MART_SCHEMAS = new Set(['INFORMATION_SCHEMA', 'SANDBOX', 'SNAPSHOTS', 'SEEDS', 'REVERSE_ETL']);
  const isNonMartSchema = (schema: string) => NON_MART_SCHEMAS.has(schema) || schema.startsWith('DBT_');
  const name = parts.join('.');
  let db = database;
  let schema = 'MARTS';
  let table = parts[parts.length - 1];
  if (parts.length === 3) [db, schema, table] = parts;
  else if (parts.length === 2) [schema, table] = parts;
  const resolved = `${db}.${schema}.${table}`;
  const dbtLayer = /^(INT|STG)_/.test(table);
  const isMart = database !== '' && db === database && !isNonMartSchema(schema) && !dbtLayer;
  return { name, resolved, isMart };
}

const DBS = ['REPORTING', 'INTERMEDIATE', 'RAW', 'ANALYTICS'];
const SCHEMAS = ['MARTS', 'METRICS', 'LIFECYCLE', 'FINANCE', 'INFORMATION_SCHEMA', 'SANDBOX', 'SNAPSHOTS', 'SEEDS', 'REVERSE_ETL', 'DBT_JDOE', 'DBT', 'CORE', 'SCRATCH'];
const TABLES = ['FACT_X', 'INT_METRICS__X', 'STG_STRIPE', 'INTERVALS', 'STAGING_X', 'BASE_X', 'CUBE_ACCOUNTS_DAILY'];
const allParts = () => [
  ...TABLES.map((t) => [t]),
  ...SCHEMAS.flatMap((s) => TABLES.map((t) => [s, t])),
  ...DBS.flatMap((d) => SCHEMAS.flatMap((s) => TABLES.map((t) => [d, s, t]))),
];

describe('resolveCatalogScope — fallback (no answerSurface configured)', () => {
  it('reproduces the prod env and certification constants exactly', () => {
    stubProdEnv();
    expect(resolveCatalogScope(undefined, true)).toEqual({
      source: 'env',
      database: 'REPORTING',
      schemas: ['marts', 'sales', 'cx', 'marketing', 'product', 'finance', 'usage'],
      defaultDatabase: 'REPORTING',
      defaultSchema: 'MARTS',
      excludeSchemas: ['INFORMATION_SCHEMA', 'SANDBOX', 'SNAPSHOTS', 'SEEDS', 'REVERSE_ETL'],
      excludeSchemaPrefixes: ['DBT_'],
      dbtOnlyLayers: ['int_', 'stg_'],
    });
  });

  it('has no built-in database: with the env unset, nothing is on the surface', () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', '');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', '');
    expect(resolveCatalogScope(undefined, true)).toEqual({
      source: 'default',
      database: '',
      schemas: [],
      defaultDatabase: '',
      defaultSchema: 'MARTS',
      excludeSchemas: ['INFORMATION_SCHEMA', 'SANDBOX', 'SNAPSHOTS', 'SEEDS', 'REVERSE_ETL'],
      excludeSchemaPrefixes: ['DBT_'],
      dbtOnlyLayers: ['int_', 'stg_'],
    });
  });

  it('treats the empty config (nothing saved) as unconfigured', () => {
    stubProdEnv();
    expect(resolveCatalogScope(parseOrgConfigFiles({}), true)).toEqual(resolveCatalogScope(undefined, true));
  });

  it('treats a saved config without answerSurface as unconfigured, ignoring its other catalog fields', () => {
    stubProdEnv();
    const cfg = parseOrgConfigFiles({ orgYaml: 'catalog:\n  excludeSchemas: [SCRATCH]\n' });
    expect(resolveCatalogScope(cfg, true)).toEqual(resolveCatalogScope(undefined, true));
  });

  it('scoping gets exactly the env database and schemas', () => {
    stubProdEnv();
    expect(getMartsConfig(resolveCatalogScope(undefined, true))).toEqual({
      database: 'REPORTING',
      schemas: ['marts', 'sales', 'cx', 'marketing', 'product', 'finance', 'usage'],
    });
  });

  it.each([
    ['database unset', { ANSWER_SURFACE_DATABASE: '', ANSWER_SURFACE_SCHEMAS: 'marts' }],
    ['schemas unset', { ANSWER_SURFACE_DATABASE: 'REPORTING', ANSWER_SURFACE_SCHEMAS: '' }],
    ['both blank', { ANSWER_SURFACE_DATABASE: '  ', ANSWER_SURFACE_SCHEMAS: ' , ' }],
  ])('scoping still fails closed when %s', (_, env) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    expect(() => getMartsConfig(resolveCatalogScope(undefined, true))).toThrow(/ANSWER_SURFACE_DATABASE and ANSWER_SURFACE_SCHEMAS/);
  });

  it.each([
    ['with the prod env', PROD_ENV, 'REPORTING'],
    ['with no env (no database: nothing is a mart)', { ANSWER_SURFACE_DATABASE: '', ANSWER_SURFACE_SCHEMAS: '' }, ''],
    ['with the database alone (certification never needed the schemas)', { ANSWER_SURFACE_DATABASE: 'REPORTING', ANSWER_SURFACE_SCHEMAS: '' }, 'REPORTING'],
  ])('certification classifies every table as it did before, %s', (_, env, database) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const scope = resolveCatalogScope(undefined, true);
    for (const parts of allParts()) {
      expect(classifyTable(parts, scope), parts.join('.')).toEqual(legacyClassify(parts, database));
    }
  });
});

describe("resolveCatalogScope — another org than the deployment's", () => {
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

  it('uses neither the ANSWER_SURFACE_* env nor the built-in values: nothing is on the surface', async () => {
    stubProdEnv();
    saved = { config: parseOrgConfigFiles({}), source: 'empty' };
    const scope = await getCatalogScope(OTHER_ORG);
    expect(scope).toEqual({
      source: 'default',
      database: '',
      schemas: [],
      defaultDatabase: '',
      defaultSchema: '',
      excludeSchemas: ['INFORMATION_SCHEMA'],
      excludeSchemaPrefixes: [],
      dbtOnlyLayers: [],
    });
    expect(classifyTable(['REPORTING', 'MARTS', 'FCT_X'], scope).isMart).toBe(false);
    // Resolved against an unknown ('') database, a two-part name isn't on the empty surface either.
    expect(classifyTable(['MARTS', 'FCT_X'], scope).isMart).toBe(false);
    expect(() => getMartsConfig(scope)).toThrow('check_data_availability is not configured');
  });

  it('resolves bare names against its answer surface, not the SNOWFLAKE_* env connection', async () => {
    vi.stubEnv('SNOWFLAKE_DATABASE', 'RAW');
    vi.stubEnv('SNOWFLAKE_SCHEMA', 'LANDING');
    saved = { config: configured(), source: 'db' };
    const scope = await getCatalogScope(OTHER_ORG);
    expect(classifyTable(['FACT_X'], scope).resolved).toBe('ANALYTICS.CORE.FACT_X');
    // The deployment's own org keeps the env connection.
    expect(classifyTable(['FACT_X'], await getCatalogScope(ORG)).resolved).toBe('RAW.LANDING.FACT_X');
  });
});

describe('resolveCatalogScope — configured (catalog.answerSurface)', () => {
  it('takes every field from the org config, keeping INFORMATION_SCHEMA excluded', () => {
    stubProdEnv(); // ignored once configured
    expect(resolveCatalogScope(configured(), true)).toEqual({
      source: 'org-config',
      database: 'ANALYTICS',
      schemas: ['CORE', 'FINANCE'],
      defaultDatabase: 'ANALYTICS',
      defaultSchema: 'CORE',
      excludeSchemas: ['SCRATCH', 'INFORMATION_SCHEMA'],
      excludeSchemaPrefixes: ['DEV_'],
      dbtOnlyLayers: ['stg_', 'base_'],
    });
  });

  it('defaults the bare-name schema to the warehouse connection schema, then the first listed schema', () => {
    const base = 'catalog:\n  answerSurface:\n    database: ANALYTICS\n    schemas: [GOLD, SILVER]\n';
    expect(resolveCatalogScope(parseOrgConfigFiles({ orgYaml: base }), true).defaultSchema).toBe('GOLD');
    const withWarehouse =
      base +
      'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: ANALYTICS\n  schema: CONN\n  auth:\n    mode: pat\n    secretRef: env:X\n';
    expect(resolveCatalogScope(parseOrgConfigFiles({ orgYaml: withWarehouse }), true).defaultSchema).toBe('CONN');
  });

  it('a connections-only org with a Snowflake default scopes exactly as the same settings under warehouse', async () => {
    vi.stubEnv('SNOWFLAKE_DATABASE', 'RAW');
    vi.stubEnv('SNOWFLAKE_SCHEMA', 'LANDING');
    const settings = '  account: a\n  username: u\n  warehouse: w\n  database: ANALYTICS\n  schema: FINANCE\n  auth:\n    mode: pat\n    secretRef: env:X\n';
    const legacy = parseOrgConfigFiles({ orgYaml: `${CONFIGURED_ORG_YAML}warehouse:\n  type: snowflake\n${settings}` });
    const entry = `  finance:\n    type: snowflake\n    label: Finance\n    default: true\n${settings.replace(/^/gm, '  ').trimEnd()}\n`;
    const connections = parseOrgConfigFiles({ orgYaml: `${CONFIGURED_ORG_YAML}connections:\n${entry}` });
    for (const deploymentEnv of [true, false]) expect(resolveCatalogScope(connections, deploymentEnv)).toEqual(resolveCatalogScope(legacy, deploymentEnv));
    expect(resolveCatalogScope(connections, true).defaultSchema).toBe('FINANCE');
    saved = { config: connections, source: 'db' };
    expect(await getCatalogScope(ORG)).toEqual(resolveCatalogScope(legacy, true));

    // Another engine as the default: no Snowflake connection, and no env fallback once connections are stored.
    const postgres = parseOrgConfigFiles({
      orgYaml: `${CONFIGURED_ORG_YAML}connections:\n  app_db:\n    type: postgres\n    label: App\n    default: true\n    host: db.example.com\n    database: app\n    user: r\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:PG }\n`,
    });
    // Postgres takes the role's search_path, which the adapter doesn't set: a bare name's schema is unknown, so it is on no surface.
    expect(resolveCatalogScope(postgres, true)).toMatchObject({ defaultDatabase: 'ANALYTICS', defaultSchema: '' });
    expect(classifyTable(['FACT_X'], resolveCatalogScope(postgres, true))).toEqual({ name: 'FACT_X', resolved: 'FACT_X', isMart: false });
    expect(classifyTable(['CORE', 'FACT_X'], resolveCatalogScope(postgres, true)).isMart).toBe(true);

    // Databricks statements run in the connection's catalog and first schema.
    const databricks = parseOrgConfigFiles({
      orgYaml: `${CONFIGURED_ORG_YAML}connections:\n  lake:\n    type: databricks\n    label: Lake\n    default: true\n    host: dbc-1.cloud.databricks.com\n    httpPath: /sql/1.0/warehouses/1234567890abcdef\n    catalog: analytics\n    schemas: [finance, core]\n    auth: { mode: pat, secretRef: secret:DBX }\n`,
    });
    expect(resolveCatalogScope(databricks, true)).toMatchObject({ defaultDatabase: 'analytics', defaultSchema: 'finance' });

    // BigQuery resolves dataset.table in the billing project, not the surface's project.
    const bigquery = parseOrgConfigFiles({
      orgYaml: `${CONFIGURED_ORG_YAML.replace('database: ANALYTICS', 'database: data-proj')}connections:\n  bq:\n    type: bigquery\n    label: BQ\n    default: true\n    projectId: billing-proj\n    location: US\n    datasets: [data-proj.core, data-proj.finance]\n    auth: { mode: service-account-json, secretRef: secret:BQ }\n`,
    });
    const bqScope = resolveCatalogScope(bigquery, true);
    expect(bqScope).toMatchObject({ database: 'data-proj', defaultDatabase: 'billing-proj', defaultSchema: '' });
    expect(classifyTable(['CORE', 'FACT_X'], bqScope)).toMatchObject({ resolved: 'BILLING-PROJ.CORE.FACT_X', isMart: false });
    expect(classifyTable(['DATA-PROJ', 'CORE', 'FACT_X'], bqScope).isMart).toBe(true);
  });

  it('resolves a bare name against warehouse.schema, not a different answerSurface.defaultSchema', () => {
    vi.stubEnv('SNOWFLAKE_SCHEMA', 'ENV_SCHEMA');
    const orgYaml =
      CONFIGURED_ORG_YAML +
      'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: ANALYTICS\n  schema: FINANCE\n  auth:\n    mode: pat\n    secretRef: env:X\n';
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml }), true);
    expect(scope.defaultSchema).toBe('FINANCE');
    expect(classifyTable(['FACT_X'], scope).resolved).toBe('ANALYTICS.FINANCE.FACT_X');
  });

  it('without a warehouse section, resolves bare names against the env connection', () => {
    vi.stubEnv('SNOWFLAKE_DATABASE', 'RAW');
    vi.stubEnv('SNOWFLAKE_SCHEMA', 'LANDING');
    expect(classifyTable(['FACT_X'], resolveCatalogScope(configured(), true))).toEqual({
      name: 'FACT_X',
      resolved: 'RAW.LANDING.FACT_X',
      isMart: false,
    });
  });

  it('with only SNOWFLAKE_DATABASE set, resolves bare names against its PUBLIC schema', () => {
    vi.stubEnv('SNOWFLAKE_DATABASE', 'RAW');
    expect(classifyTable(['FACT_X'], resolveCatalogScope(configured(), true)).resolved).toBe('RAW.PUBLIC.FACT_X');
  });

  it('with only SNOWFLAKE_SCHEMA set, ignores it and uses the answerSurface pair', () => {
    vi.stubEnv('SNOWFLAKE_SCHEMA', 'LANDING');
    expect(classifyTable(['FACT_X'], resolveCatalogScope(configured(), true)).resolved).toBe('ANALYTICS.CORE.FACT_X');
  });

  it('without a warehouse section or env connection, resolves bare names against answerSurface', () => {
    expect(classifyTable(['FACT_X'], resolveCatalogScope(configured(), true)).resolved).toBe('ANALYTICS.CORE.FACT_X');
  });

  it('resolves bare and two-part names against the warehouse connection, not the answer-surface database', () => {
    const orgYaml =
      CONFIGURED_ORG_YAML +
      'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: RAW\n  schema: PUBLIC\n  auth:\n    mode: pat\n    secretRef: env:X\n';
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml }), true);
    expect(classifyTable(['FACT_X'], scope)).toEqual({ name: 'FACT_X', resolved: 'RAW.PUBLIC.FACT_X', isMart: false });
    expect(classifyTable(['CORE', 'FACT_X'], scope)).toEqual({ name: 'CORE.FACT_X', resolved: 'RAW.CORE.FACT_X', isMart: false });
    expect(classifyTable(['ANALYTICS', 'CORE', 'FACT_X'], scope).isMart).toBe(true);
  });

  it('drives scoping: SHOW statements target the configured database and schemas', async () => {
    stubProdEnv();
    const calls: string[] = [];
    await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['fact_x'] },
      { runShow: async (sql) => (calls.push(sql), []), catalogScope: resolveCatalogScope(configured(), true) },
    );
    expect(calls).toEqual([
      'SHOW OBJECTS IN SCHEMA ANALYTICS.CORE',
      'SHOW OBJECTS IN SCHEMA ANALYTICS.FINANCE',
      'SHOW SEMANTIC VIEWS IN SCHEMA ANALYTICS.CORE',
      'SHOW SEMANTIC VIEWS IN SCHEMA ANALYTICS.FINANCE',
      'SHOW COLUMNS IN SCHEMA ANALYTICS.CORE',
      'SHOW COLUMNS IN SCHEMA ANALYTICS.FINANCE',
    ]);
  });

  it('drives certification: database, default schema, excludes and dbt-only layers', () => {
    const scope = resolveCatalogScope(configured(), true);
    expect(classifyTable(['FACT_X'], scope)).toEqual({ name: 'FACT_X', resolved: 'ANALYTICS.CORE.FACT_X', isMart: true });
    expect(classifyTable(['OPS', 'FACT_X'], scope).isMart).toBe(true); // unlisted, not excluded
    expect(classifyTable(['analytics', 'finance', 'fact_x'].map((s) => s.toUpperCase()), scope).isMart).toBe(true);
    expect(classifyTable(['REPORTING', 'MARTS', 'FACT_X'], scope).isMart).toBe(false);
    expect(classifyTable(['SCRATCH', 'FACT_X'], scope).isMart).toBe(false);
    expect(classifyTable(['INFORMATION_SCHEMA', 'TABLES'], scope).isMart).toBe(false);
    expect(classifyTable(['DEV_JDOE', 'FACT_X'], scope).isMart).toBe(false);
    expect(classifyTable(['DBT_JDOE', 'FACT_X'], scope).isMart).toBe(true); // DBT_ is the fallback's prefix, not this org's
    expect(classifyTable(['BASE_ORDERS'], scope).isMart).toBe(false);
    expect(classifyTable(['INT_ORDERS'], scope).isMart).toBe(true);
    expect(extractTableRefs('SELECT * FROM fact_x JOIN scratch.y ON true', scope).map((t) => [t.resolved, t.isMart])).toEqual([
      ['ANALYTICS.CORE.FACT_X', true],
      ['ANALYTICS.SCRATCH.Y', false],
    ]);
    expect(
      proposalProblems({ type: 'table', title: 'T', config: {} }, { sql: 'SELECT a FROM scratch.y' }, [], scope).join('\n'),
    ).toContain('ANALYTICS.SCRATCH.Y');
  });
});

describe('resolveCatalogScope — per connection', () => {
  const finance = (extra = '') => `  finance:
    type: snowflake
    label: Finance
    description: The finance warehouse.
    default: true
    account: a
    username: u
    warehouse: w
    database: ANALYTICS
    schema: CORE
    auth: { mode: pat, secretRef: secret:SF }
${extra}`;
  const product = (catalog = '') => `  product:
    type: snowflake
    label: Product
    description: The product warehouse.
    account: b
    username: u
    warehouse: w
    database: PRODUCT_RAW
    schema: LANDING
    auth: { mode: pat, secretRef: secret:SF2 }
${catalog}`;
  const PRODUCT_CATALOG = `    answerCatalog:
      answerSurface: { database: PRODUCT, schemas: [MARTS, USAGE] }
      excludeSchemas: [SANDBOX]
      dbtOnlyLayers: [stg_]
`;
  const twoConnections = (catalog = PRODUCT_CATALOG) => parseOrgConfigFiles({ orgYaml: `${CONFIGURED_ORG_YAML}connections:\n${finance()}${product(catalog)}` });

  it("the default connection keeps the top-level catalog, named or not; another takes its own answerCatalog", () => {
    const cfg = twoConnections();
    const single = parseOrgConfigFiles({ orgYaml: `${CONFIGURED_ORG_YAML}connections:\n${finance()}` });
    for (const id of [undefined, null, 'finance']) expect(resolveCatalogScope(cfg, true, id)).toEqual(resolveCatalogScope(single, true));
    expect(resolveCatalogScope(cfg, true, 'product')).toEqual({
      source: 'org-config',
      database: 'PRODUCT',
      schemas: ['MARTS', 'USAGE'],
      // Its own session's database and schema, as for the default's warehouse settings.
      defaultDatabase: 'PRODUCT_RAW',
      defaultSchema: 'LANDING',
      excludeSchemas: ['SANDBOX', 'INFORMATION_SCHEMA'],
      excludeSchemaPrefixes: [],
      dbtOnlyLayers: ['stg_'],
    });
  });

  it("each connection's tables are on its own answer surface only", () => {
    const cfg = twoConnections();
    const onDefault = resolveCatalogScope(cfg, true);
    const onProduct = resolveCatalogScope(cfg, true, 'product');
    expect(classifyTable(['ANALYTICS', 'CORE', 'FACT_X'], onDefault).isMart).toBe(true);
    expect(classifyTable(['ANALYTICS', 'CORE', 'FACT_X'], onProduct).isMart).toBe(false);
    expect(classifyTable(['PRODUCT', 'MARTS', 'FACT_X'], onProduct).isMart).toBe(true);
    expect(classifyTable(['PRODUCT', 'MARTS', 'FACT_X'], onDefault).isMart).toBe(false);
    expect(classifyTable(['PRODUCT', 'SANDBOX', 'FACT_X'], onProduct).isMart).toBe(false);
    expect(classifyTable(['PRODUCT', 'MARTS', 'STG_X'], onProduct).isMart).toBe(false);
    // A bare name resolves in the connection's own session schema, which isn't on its surface.
    expect(classifyTable(['FACT_X'], onProduct)).toEqual({ name: 'FACT_X', resolved: 'PRODUCT_RAW.LANDING.FACT_X', isMart: false });
  });

  it('the ANSWER_SURFACE_* fallback is the default connection\'s only, in the deployment org only', () => {
    stubProdEnv();
    const cfg = parseOrgConfigFiles({ orgYaml: `connections:\n${finance()}${product()}` });
    expect(resolveCatalogScope(cfg, true)).toMatchObject({ source: 'env', database: 'REPORTING' });
    // Nothing stored: the env connection is the default, and saved SQL names it "warehouse".
    expect(resolveCatalogScope(undefined, true, 'warehouse')).toEqual(resolveCatalogScope(undefined, true));
    const none = { source: 'default', database: '', schemas: [], defaultDatabase: '', defaultSchema: '', excludeSchemas: ['INFORMATION_SCHEMA'], excludeSchemaPrefixes: [], dbtOnlyLayers: [] };
    for (const deploymentEnv of [true, false]) {
      expect(resolveCatalogScope(cfg, deploymentEnv, 'product')).toEqual(none);
      expect(resolveCatalogScope(cfg, deploymentEnv, 'gone')).toEqual(none);
    }
    expect(resolveCatalogScope(undefined, true, 'gone')).toEqual(none);
  });

  it('with no answer surface, no name of any length is on it', () => {
    stubProdEnv();
    const none = resolveCatalogScope(twoConnections(''), true, 'product');
    for (const parts of allParts()) expect(classifyTable(parts, none).isMart, parts.join('.')).toBe(false);
    expect(() => getMartsConfig(none)).toThrow('check_data_availability is not configured');
  });

  it("drives scoping on the connection's own surface", async () => {
    const calls: string[] = [];
    await executeCheckDataAvailability({ question: 'q', candidate_tables: ['fact_x'] }, { runShow: async (sql) => (calls.push(sql), []), catalogScope: resolveCatalogScope(twoConnections(), true, 'product') });
    expect(calls.filter((s) => s.startsWith('SHOW OBJECTS'))).toEqual(['SHOW OBJECTS IN SCHEMA PRODUCT.MARTS', 'SHOW OBJECTS IN SCHEMA PRODUCT.USAGE']);
  });

  it('resolves names on another engine as its sessions do', () => {
    const bigquery = `  bq:
    type: bigquery
    label: BQ
    description: Events.
    projectId: billing-proj
    location: US
    datasets: [data-proj.events]
    auth: { mode: service-account-json, secretRef: secret:BQ }
    answerCatalog:
      answerSurface: { database: data-proj, schemas: [events] }
`;
    const cfg = parseOrgConfigFiles({ orgYaml: `connections:\n${finance()}${bigquery}` });
    const scope = resolveCatalogScope(cfg, false, 'bq');
    expect(scope).toMatchObject({ source: 'org-config', database: 'data-proj', schemas: ['events'], defaultDatabase: 'billing-proj', defaultSchema: '' });
    expect(classifyTable(['data-proj', 'events', 'clicks'], scope, 'bigquery').isMart).toBe(true);
    expect(classifyTable(['events', 'clicks'], scope, 'bigquery').isMart).toBe(false);
  });

  // With no level above the schema, every two-part name resolves to the surface's database.
  const ENGINES_WITHOUT_DATABASES = {
    postgres: 'host: db.example.com, database: app, user: r, schemas: [marts, raw], auth: { mode: password, secretRef: secret:P }',
    redshift: 'host: c.abc.us-east-1.redshift.amazonaws.com, user: r, schemas: [marts, raw], auth: { mode: password, secretRef: secret:P }',
    mysql: 'host: db.example.com, databases: [marts, raw], user: r, auth: { mode: password, secretRef: secret:P }',
    clickhouse: 'url: "https://ch.example.com:8443", databases: [marts, raw], username: r, auth: { mode: password, secretRef: secret:P }',
  } as const;
  const appDb = (type: string, settings: string, extra = '') => `  app_db: { type: ${type}, label: App, description: d, ${settings}${extra} }
`;
  const SURFACE = ', answerCatalog: { answerSurface: { database: app, schemas: [marts] } }';

  it.each(Object.entries(ENGINES_WITHOUT_DATABASES))('on %s, only the catalog\'s schemas are on the surface', (type, settings) => {
    const dialect = type as SqlDialect;
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml: `connections:\n${finance()}${appDb(type, settings, SURFACE)}` }), false, 'app_db');
    expect(scope).toMatchObject({ database: 'app', schemas: ['marts'], listedSchemasOnly: true });
    expect(classifyTable(['raw', 'events'], scope, dialect).isMart).toBe(false);
    expect(classifyTable(['public', 'users'], scope, dialect).isMart).toBe(false);
    expect(classifyTable(['app', 'raw', 'events'], scope, dialect).isMart).toBe(false);
    expect(classifyTable(['marts', 'orders'], scope, dialect).isMart).toBe(true);
    expect(classifyTable(['app', 'marts', 'orders'], scope, dialect).isMart).toBe(true);
    // A schema named as written: MARTS is another schema than marts on these engines.
    expect(classifyTable(['MARTS', 'orders'], scope, dialect).isMart).toBe(false);
    // Excludes and dbt-only layers still apply inside a listed schema.
    expect(classifyTable(['marts', 'stg_orders'], { ...scope, dbtOnlyLayers: ['stg_'] }, dialect).isMart).toBe(false);
  });

  it.each([
    ['postgres', '"MARTS".orders', false],
    ['postgres', 'MARTS.orders', true],
    ['postgres', '"marts".orders', true],
    ['redshift', '"MARTS".orders', false],
    ['redshift', 'MARTS.orders', true],
    ['mysql', 'MARTS.orders', false],
    ['mysql', '`MARTS`.orders', false],
    ['mysql', '`marts`.orders', true],
    ['clickhouse', 'MARTS.orders', false],
    ['clickhouse', '"MARTS".orders', false],
    ['clickhouse', '`marts`.orders', true],
  ] as const)('on %s, %s matches the catalog\'s marts as the engine resolves it: %s', (type, from, isMart) => {
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml: `connections:\n${finance()}${appDb(type, ENGINES_WITHOUT_DATABASES[type], SURFACE)}` }), false, 'app_db');
    expect(extractTableRefs(`SELECT * FROM ${from}`, scope, type).map((t) => t.isMart)).toEqual([isMart]);
  });

  it('a Postgres catalog read as Snowflake SQL (no run connections) still takes its schemas in either case', () => {
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml: `connections:\n${finance()}${appDb('postgres', ENGINES_WITHOUT_DATABASES.postgres, SURFACE)}` }), false, 'app_db');
    expect(extractTableRefs('SELECT * FROM marts.orders JOIN raw.events ON TRUE', scope).map((t) => [t.resolved, t.isMart])).toEqual([
      ['APP.MARTS.ORDERS', true],
      ['APP.RAW.EVENTS', false],
    ]);
  });

  it('on MotherDuck, which attaches one database, only the catalog\'s schemas are on the surface', () => {
    const settings = 'database: app, schemas: [marts, raw], auth: { mode: token, secretRef: secret:T }';
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml: `connections:\n${finance()}${appDb('motherduck', settings, SURFACE)}` }), false, 'app_db');
    expect(scope).toMatchObject({ database: 'app', schemas: ['marts'], listedSchemasOnly: true });
    expect(classifyTable(['raw', 'events'], scope, 'duckdb').isMart).toBe(false);
    expect(classifyTable(['main', 'users'], scope, 'duckdb').isMart).toBe(false);
    expect(classifyTable(['app', 'raw', 'events'], scope, 'duckdb').isMart).toBe(false);
    expect(classifyTable(['marts', 'orders'], scope, 'duckdb').isMart).toBe(true);
    expect(classifyTable(['MARTS', 'orders'], scope, 'duckdb').isMart).toBe(true);
    expect(classifyTable(['app', 'marts', 'orders'], scope, 'duckdb').isMart).toBe(true);
    expect(classifyTable(['marts', 'stg_orders'], { ...scope, dbtOnlyLayers: ['stg_'] }, 'duckdb').isMart).toBe(false);
    // DuckDB resolves every name case-insensitively, quoted or not.
    expect(extractTableRefs('SELECT * FROM "MARTS".orders JOIN MARTS.items ON TRUE', scope, 'duckdb').map((t) => t.isMart)).toEqual([true, true]);
  });

  it('on a MotherDuck default connection, the top-level catalog is limited to its schemas too', () => {
    const settings = 'database: app, schemas: [marts, raw], auth: { mode: token, secretRef: secret:T }';
    const orgYaml = `catalog:\n  answerSurface: { database: app, schemas: [marts] }\nconnections:\n${appDb('motherduck', settings, ', default: true')}`;
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml }), false);
    expect(scope).toMatchObject({ database: 'app', schemas: ['marts'], listedSchemasOnly: true });
    expect(extractTableRefs('SELECT * FROM raw.events', scope, 'duckdb')).toEqual([{ name: 'raw.events', resolved: 'app.raw.events', isMart: false }]);
    expect(extractTableRefs('SELECT * FROM marts.orders', scope, 'duckdb')).toEqual([{ name: 'marts.orders', resolved: 'app.marts.orders', isMart: true }]);
  });

  it('on a Postgres default connection, the top-level catalog is limited to its schemas too', () => {
    const orgYaml = `catalog:\n  answerSurface: { database: app, schemas: [marts] }\nconnections:\n${appDb('postgres', ENGINES_WITHOUT_DATABASES.postgres, ', default: true')}`;
    const scope = resolveCatalogScope(parseOrgConfigFiles({ orgYaml }), false);
    expect(scope).toMatchObject({ database: 'app', schemas: ['marts'], listedSchemasOnly: true });
    expect(extractTableRefs('SELECT * FROM raw.events', scope, 'postgres')).toEqual([{ name: 'raw.events', resolved: 'app.raw.events', isMart: false }]);
    expect(extractTableRefs('SELECT * FROM marts.orders', scope, 'postgres')).toEqual([{ name: 'marts.orders', resolved: 'app.marts.orders', isMart: true }]);
  });

  it('Snowflake, BigQuery and Databricks still accept any schema of the surface that is not excluded', () => {
    const databricks = appDb('databricks', 'host: dbc-1234abcd-5678.cloud.databricks.com, httpPath: /sql/1.0/warehouses/abc123, catalog: main, schemas: [gold], auth: { mode: pat, secretRef: secret:T }', ', answerCatalog: { answerSurface: { database: main, schemas: [gold] } }');
    const bigquery = appDb('bigquery', 'projectId: acme-analytics, location: US, datasets: [gold], auth: { mode: service-account-json, secretRef: secret:K }', ', answerCatalog: { answerSurface: { database: acme-analytics, schemas: [gold] } }').replace('app_db', 'bq');
    const cfg = parseOrgConfigFiles({ orgYaml: `${CONFIGURED_ORG_YAML}connections:\n${finance()}${product(PRODUCT_CATALOG)}${databricks}${bigquery}` });
    const cases = [
      [resolveCatalogScope(cfg, true), ['ANALYTICS', 'METRICS', 'FACT_X'], 'snowflake'],
      [resolveCatalogScope(cfg, true, 'product'), ['PRODUCT', 'LIFECYCLE', 'FACT_X'], 'snowflake'],
      [resolveCatalogScope(cfg, true, 'app_db'), ['main', 'silver', 'orders'], 'databricks'],
      [resolveCatalogScope(cfg, true, 'bq'), ['acme-analytics', 'silver', 'orders'], 'bigquery'],
    ] as const;
    for (const [scope, parts, dialect] of cases) {
      expect(scope).not.toHaveProperty('listedSchemasOnly');
      expect(classifyTable([...parts], scope, dialect).isMart, parts.join('.')).toBe(true);
    }
  });

  it("getCatalogScope reads the named connection's", async () => {
    saved = { config: twoConnections(), source: 'db' };
    expect(await getCatalogScope(ORG, 'product')).toEqual(resolveCatalogScope(twoConnections(), true, 'product'));
    expect(await getCatalogScope(ORG, 'finance')).toEqual(await getCatalogScope(ORG));
  });

  it("saving refuses an answerCatalog on the default connection, whose catalog is the top-level one", () => {
    const orgYaml = `connections:\n${finance(PRODUCT_CATALOG)}${product()}`;
    expect(() => parseOrgConfigFiles({ orgYaml })).toThrow(/connections\.finance\.answerCatalog: The default connection's catalog is the top-level catalog: move it there/);
  });
});

describe('getCatalogScope', () => {
  it('uses the saved config when its source is the DB', async () => {
    saved = { config: configured(), source: 'db' };
    expect((await getCatalogScope(ORG)).database).toBe('ANALYTICS');
  });

  it('falls back when nothing is saved', async () => {
    stubProdEnv();
    saved = { config: parseOrgConfigFiles({}), source: 'empty' };
    expect(await getCatalogScope(ORG)).toEqual(resolveCatalogScope(undefined, true));
  });

  it('picks up a newly saved config on the next call', async () => {
    stubProdEnv();
    saved = { config: parseOrgConfigFiles({}), source: 'empty' };
    expect((await getCatalogScope(ORG)).database).toBe('REPORTING');
    saved = { config: configured(), source: 'db' };
    expect((await getCatalogScope(ORG)).database).toBe('ANALYTICS');
  });
});

describe("scoping and certification can't drift", () => {
  it('both consumers read the same scope object', () => {
    stubProdEnv();
    const scope = resolveCatalogScope(undefined, true);
    scope.database = 'SHARED_DB';
    scope.defaultDatabase = 'SHARED_DB';
    scope.defaultSchema = 'S1';
    scope.schemas = ['S1'];
    expect(getMartsConfig(scope).database).toBe('SHARED_DB');
    expect(classifyTable(['FACT_X'], scope)).toMatchObject({ resolved: 'SHARED_DB.S1.FACT_X', isMart: true });
    expect(classifyTable(['REPORTING', 'MARTS', 'FACT_X'], scope).isMart).toBe(false);
  });

  const source = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');

  it('neither consumer keeps its own copy of the surface', () => {
    for (const file of ['src/lib/agent/tools/scoping.ts', 'src/lib/dashboards/certification-audit.ts']) {
      const code = source(file);
      expect(code, file).not.toMatch(/process\.env/);
      expect(code, file).not.toMatch(/'MARTS'|'SANDBOX'|'REVERSE_ETL'|'DBT_'|\(INT\|STG\)/);
      expect(code, file).toMatch(/from '@\/lib\/org-config\/catalog'/);
    }
  });

  it('every production entry point resolves the scope through getCatalogScope()', () => {
    // Both catalog paths (Snowflake SHOW, another engine's adapter) take the one scope.
    expect(source('src/lib/agent/connectors/scoping.ts')).toMatch(/const catalogScope = await getCatalogScope\(orgId\);[\s\S]*const common = \{[^}]*\bcatalogScope,/);
    expect(source('src/lib/dashboards/certification.ts')).toMatch(/extractTableRefs\(s\.sql, scope, dialect\)/);
    // Each widget's tables against the answer surface of the connection it runs on.
    expect(source('src/lib/dashboards/certification.ts')).toMatch(/await getCatalogScope\(orgId, id\)[\s\S]*const scope = scopes\.get\(connectionOf\(w\)\)!/);
    expect(source('src/lib/agent/tools/certification.ts')).toMatch(/proposalProblems\(widget, w\.proposal, filterDefs, scope, semantic, dialect, connectionId \?\? unsetRunsOn\)/);
    expect(source('src/lib/agent/tools/certification.ts')).toMatch(/await getCatalogScope\(orgId, id\)[\s\S]*const connectionId = connectionOf\(widget\);[\s\S]*const scope = scopes\.get\(connectionId\)!/);
  });
});
