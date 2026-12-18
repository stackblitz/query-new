import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONNECTION_TYPES } from '../warehouse/settings';
import { OrgConfigError, parseOrgConfigFiles, readStoredOrgConfig, type OrgConfigIssue } from './loader';
import { orgConnections } from './connections';
import { CONNECTION_CATALOG_KEYS } from './connections-schema';
import { CATALOG_SECTION_KEYS, ORG_CONFIG_SCHEMA_VERSION } from './schema';

function issuesOf(orgYaml: string): OrgConfigIssue[] {
  try {
    parseOrgConfigFiles({ orgYaml });
  } catch (error) {
    if (error instanceof OrgConfigError) return error.issues;
    throw error;
  }
  return [];
}

const parse = (orgYaml: string) => parseOrgConfigFiles({ orgYaml }).org.connections;

const SNOWFLAKE = `    type: snowflake
    label: Finance warehouse
    description: Revenue and billing marts.
    account: acme-xy12345
    username: SVC_QUERY
    warehouse: ANALYTICS_WH
    database: ANALYTICS
    schema: MARTS
    auth: { mode: keypair, secretRef: secret:SNOWFLAKE_KEY }`;

const POSTGRES = `    type: postgres
    label: Product database
    description: Live app tables.
    host: replica.example.com
    database: app
    user: qn_reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }`;

/** A minimal valid entry of every engine, by type. */
const MINIMAL: Record<(typeof CONNECTION_TYPES)[number], string> = {
  snowflake: 'account: a-b1, username: U, warehouse: W, database: D, schema: S, auth: { mode: pat, secretRef: secret:T }',
  postgres: 'host: db.example.com, database: app, user: r, schemas: [public], auth: { mode: password, secretRef: secret:P }',
  redshift: 'host: c.abc.us-east-1.redshift.amazonaws.com, user: r, schemas: [public], auth: { mode: password, secretRef: secret:P }',
  bigquery: 'projectId: acme-analytics, location: US, datasets: [marts], auth: { mode: service-account-json, secretRef: secret:K }',
  databricks: 'host: dbc-1234abcd-5678.cloud.databricks.com, httpPath: /sql/1.0/warehouses/abc123, catalog: main, schemas: [gold], auth: { mode: pat, secretRef: secret:T }',
  clickhouse: 'url: "https://ch.example.com:8443", databases: [default], username: r, auth: { mode: password, secretRef: secret:P }',
  spreadsheet: 'sheetRef: secret:DB_SALES_SHEET',
  motherduck: 'database: analytics, auth: { mode: token, secretRef: secret:T }',
  mysql: 'host: db.example.com, databases: [app], user: r, auth: { mode: password, secretRef: secret:P }',
};

describe('connections in org.yaml', () => {
  it('parses two connections of different engines, with their settings defaults', () => {
    const connections = parse(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  app_db:\n${POSTGRES}\n`);
    expect(connections?.finance).toMatchObject({ type: 'snowflake', label: 'Finance warehouse', default: true, enabled: true, runAs: 'service' });
    expect(connections?.app_db).toMatchObject({ type: 'postgres', default: false, enabled: true, port: 5432, ssl: { mode: 'verify-full' } });
  });

  it.each(CONNECTION_TYPES)('accepts a minimal %s connection, validated by its own settings schema', (type) => {
    const connections = parse(`connections:\n  db:\n    { type: ${type}, label: L, default: true, ${MINIMAL[type]} }\n`);
    expect(connections?.db.type).toBe(type);
  });

  it.each(['Finance', '1db', 'app-db', '_x', 'a'.repeat(41)])('refuses the id %j, with its line', (id) => {
    expect(issuesOf(`connections:\n  ${id}:\n${SNOWFLAKE}\n    default: true\n`)).toEqual([
      expect.objectContaining({ path: `connections.${id}`, line: 2, message: expect.stringMatching(/^Connection id: A lowercase slug/) }),
    ]);
  });

  it('accepts slug ids up to 40 characters', () => {
    expect(issuesOf(`connections:\n  ${'a'.repeat(40)}:\n${SNOWFLAKE}\n    default: true\n`)).toEqual([]);
    expect(issuesOf(`connections:\n  app_db_2:\n${POSTGRES}\n    default: true\n`)).toEqual([]);
  });

  it('refuses a repeated id (ids are unique)', () => {
    const issues = issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  finance:\n${POSTGRES}\n`);
    expect(issues).toEqual([expect.objectContaining({ path: '', line: 13, message: expect.stringMatching(/Map keys must be unique/) })]);
  });

  it('requires exactly one default', () => {
    expect(issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n`)).toEqual([
      { file: 'org.yaml', path: 'connections', line: 2, message: 'Exactly one connection must set default: true; none does' },
    ]);
    expect(issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  app_db:\n${POSTGRES}\n    default: true\n`)).toEqual([
      { file: 'org.yaml', path: 'connections.app_db.default', line: 22, message: 'Only one connection may be the default; "finance" already is' },
    ]);
  });

  it("refuses a disabled default, and accepts a disabled other connection", () => {
    expect(issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n    enabled: false\n`)).toEqual([
      { file: 'org.yaml', path: 'connections.finance.enabled', line: 13, message: "The default connection can't be disabled" },
    ]);
    expect(parse(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  app_db:\n${POSTGRES}\n    enabled: false\n`)?.app_db.enabled).toBe(false);
  });

  it('takes healthCheck: false on any connection, and carries it into the connection list', () => {
    const connections = parse(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n    healthCheck: false\n  app_db:\n${POSTGRES}\n`);
    expect(connections?.finance.healthCheck).toBe(false);
    expect(connections?.app_db.healthCheck).toBeUndefined();
    const listed = orgConnections({ connections });
    expect(listed.map((c) => [c.id, c.healthCheck])).toEqual([['finance', false], ['app_db', undefined]]);
    expect(listed[0].settings).not.toHaveProperty('healthCheck');
    expect(listed[1]).not.toHaveProperty('healthCheck');
    expect(issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n    healthCheck: no thanks\n`)).toEqual([
      expect.objectContaining({ path: 'connections.finance.healthCheck', line: 13 }),
    ]);
  });

  describe('controlPlane', () => {
    const NEON = '    controlPlane: { provider: neon, apiKeyRef: secret:NEON_API_KEY, projectId: shiny-wind-028834, endpointId: ep-little-smoke-851426 }';
    const pgDefault = (controlPlane: string) => `connections:\n  app_db:\n${POSTGRES}\n    default: true\n${controlPlane}\n`;

    it('takes a Neon control plane on a Postgres connection, kept out of its engine settings', () => {
      const connections = parse(pgDefault(NEON));
      expect(connections?.app_db.controlPlane).toEqual({ provider: 'neon', apiKeyRef: 'secret:NEON_API_KEY', projectId: 'shiny-wind-028834', endpointId: 'ep-little-smoke-851426' });
      const [listed] = orgConnections({ connections });
      expect(listed.controlPlane).toEqual(connections?.app_db.controlPlane);
      expect(listed.settings).not.toHaveProperty('controlPlane');
    });

    it('refuses it on an engine Neon does not serve', () => {
      expect(issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n${NEON}\n`)).toEqual([
        expect.objectContaining({ path: 'connections.finance.controlPlane.provider', message: 'A neon control plane only serves postgres connections' }),
      ]);
    });

    it.each([
      ['an inline key', 'apiKeyRef: napi_abc123', 'apiKeyRef'],
      ['a deploy-level env secret', 'apiKeyRef: env:DATABASE_URL', 'apiKeyRef'],
      ['a project id with a path in it', 'projectId: ../../users/me', 'projectId'],
      ['a project id with a query string', 'projectId: "p?x=1"', 'projectId'],
      ['an endpoint id that is not one', 'endpointId: br-aged-salad-637688', 'endpointId'],
      ['an endpoint id with a slash', 'endpointId: ep-a/b', 'endpointId'],
    ])('refuses %s', (_label, field, key) => {
      const [name] = field.split(':');
      const replaced = NEON.replace(new RegExp(`${name}: [^,}]+`), field);
      expect(replaced).not.toBe(NEON);
      expect(issuesOf(pgDefault(replaced)).map((i) => i.path)).toEqual([`connections.app_db.controlPlane.${key}`]);
    });

    it.each([
      ['a provider a newer build added', '    controlPlane: { provider: planetscale, apiKeyRef: secret:K, org: acme }', 'provider "planetscale" is unknown to this build'],
      ['a provider serving an engine a newer build let it', NEON, 'provider "neon" doesn\'t serve type "snowflake" in this build'],
    ])('reads past a stored controlPlane of %s, keeping the connection and the config; saving refuses it', (_label, controlPlane, reason) => {
      const entry = controlPlane === NEON ? SNOWFLAKE : POSTGRES;
      const orgYaml = `connections:\n  app_db:\n${entry}\n    default: true\n${controlPlane}\nllm:\n  defaultModel: m\n`;
      const turnedOff: string[] = [];
      const stored = readStoredOrgConfig(
        { orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION },
        { onTurnedOff: (file, at, why) => turnedOff.push(`${file} ${at}: ${why}`) },
      );
      expect(stored.sections.connections).toEqual({ app_db: expect.objectContaining({ default: true }) });
      expect(stored.sections.connections).not.toHaveProperty('app_db.controlPlane');
      expect(stored.config).not.toBeInstanceOf(OrgConfigError);
      expect(turnedOff).toEqual([`org.yaml connections.app_db.controlPlane: left out: ${reason}`]);
      expect(issuesOf(orgYaml)).not.toEqual([]);
    });

    it('reads a stored Neon control plane on a Postgres connection as saved', () => {
      const stored = readStoredOrgConfig({ orgYaml: pgDefault(NEON), schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, { onTurnedOff: () => expect.unreachable() });
      expect(stored.sections.connections).toMatchObject({ app_db: { controlPlane: { provider: 'neon', projectId: 'shiny-wind-028834' } } });
    });

    it('refuses an unknown provider or a missing field', () => {
      expect(issuesOf(pgDefault('    controlPlane: { provider: planetscale, apiKeyRef: secret:K }'))).not.toEqual([]);
      expect(issuesOf(pgDefault(NEON.replace(', endpointId: ep-little-smoke-851426', '')))).toEqual([expect.objectContaining({ path: 'connections.app_db.controlPlane.endpointId' })]);
    });

    describe('ClickHouse Cloud', () => {
      const CLICKHOUSE_CLOUD =
        '    controlPlane: { provider: clickhouse-cloud, keyIdRef: secret:CH_KEY_ID, keySecretRef: secret:CH_KEY_SECRET, organizationId: 4a1b2c3d-1111-4222-8333-444455556666, serviceId: 9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff }';
      const chDefault = (controlPlane: string) =>
        `connections:\n  events:\n    type: clickhouse\n    label: Events\n    default: true\n    url: "https://abc123.us-east-1.aws.clickhouse.cloud:8443"\n    databases: [default]\n    username: r\n    auth: { mode: password, secretRef: secret:CH_PASSWORD }\n${controlPlane}\n`;
      const SAVED = {
        provider: 'clickhouse-cloud',
        keyIdRef: 'secret:CH_KEY_ID',
        keySecretRef: 'secret:CH_KEY_SECRET',
        organizationId: '4a1b2c3d-1111-4222-8333-444455556666',
        serviceId: '9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff',
      };

      it('parses on a ClickHouse connection, kept apart from its settings', () => {
        const connections = parse(chDefault(CLICKHOUSE_CLOUD));
        expect(connections?.events.controlPlane).toEqual(SAVED);
        const [listed] = orgConnections({ connections });
        expect(listed.controlPlane).toEqual(SAVED);
        expect(listed.settings).not.toHaveProperty('controlPlane');
      });

      it('refuses it on an engine ClickHouse Cloud does not serve', () => {
        expect(issuesOf(pgDefault(CLICKHOUSE_CLOUD))).toEqual([
          expect.objectContaining({ path: 'connections.app_db.controlPlane.provider', message: 'A clickhouse-cloud control plane only serves clickhouse connections' }),
        ]);
      });

      it.each([
        ['an inline key secret', 'keySecretRef: ck_s3cr3t', 'keySecretRef'],
        ['an inline key ID', 'keyIdRef: ckKeyIdAbC123', 'keyIdRef'],
        ['a deploy-level env secret', 'keySecretRef: env:DATABASE_URL', 'keySecretRef'],
        ['an organization id with a path in it', 'organizationId: ../../organizations', 'organizationId'],
        ['a service id that is not a UUID', 'serviceId: prod-events', 'serviceId'],
        ['a service id with a query string', 'serviceId: "9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff?x=1"', 'serviceId'],
        ['a service id with a path after it', 'serviceId: 9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff/state', 'serviceId'],
      ])('refuses %s', (_label, field, key) => {
        const [name] = field.split(':');
        const replaced = CLICKHOUSE_CLOUD.replace(new RegExp(`${name}: [^,}]+`), field);
        expect(replaced).not.toBe(CLICKHOUSE_CLOUD);
        expect(issuesOf(chDefault(replaced)).map((i) => i.path)).toEqual([`connections.events.controlPlane.${key}`]);
      });

      it('reads a stored one on a ClickHouse connection as saved', () => {
        const stored = readStoredOrgConfig({ orgYaml: chDefault(CLICKHOUSE_CLOUD), schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, { onTurnedOff: () => expect.unreachable() });
        expect(stored.sections.connections).toMatchObject({ events: { controlPlane: SAVED } });
      });

      it('reads past a stored one on a Postgres connection, keeping the connection', () => {
        const turnedOff: string[] = [];
        const stored = readStoredOrgConfig(
          { orgYaml: `${pgDefault(CLICKHOUSE_CLOUD)}llm:\n  defaultModel: m\n`, schemaVersion: ORG_CONFIG_SCHEMA_VERSION },
          { onTurnedOff: (file, at, why) => turnedOff.push(`${file} ${at}: ${why}`) },
        );
        expect(stored.sections.connections).not.toHaveProperty('app_db.controlPlane');
        expect(stored.config).not.toBeInstanceOf(OrgConfigError);
        expect(turnedOff).toEqual(['org.yaml connections.app_db.controlPlane: left out: provider "clickhouse-cloud" doesn\'t serve type "postgres" in this build']);
      });
    });

    describe('Redshift Serverless', () => {
      const REDSHIFT_SERVERLESS =
        '    controlPlane: { provider: redshift-serverless, accessKeyIdRef: secret:AWS_KEY_ID, secretAccessKeyRef: secret:AWS_SECRET, region: eu-west-1, workgroupName: analytics }';
      const rsDefault = (controlPlane: string) =>
        `connections:\n  warehouse:\n    type: redshift\n    label: Warehouse\n    default: true\n    host: analytics.123456789012.eu-west-1.redshift-serverless.amazonaws.com\n    user: query_ro\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:RS_PASSWORD }\n${controlPlane}\n`;
      const SAVED = { provider: 'redshift-serverless', accessKeyIdRef: 'secret:AWS_KEY_ID', secretAccessKeyRef: 'secret:AWS_SECRET', region: 'eu-west-1', workgroupName: 'analytics' };

      it('parses on a Redshift connection, kept apart from its settings', () => {
        const connections = parse(rsDefault(REDSHIFT_SERVERLESS));
        expect(connections?.warehouse.controlPlane).toEqual(SAVED);
        const [listed] = orgConnections({ connections });
        expect(listed.controlPlane).toEqual(SAVED);
        expect(listed.settings).not.toHaveProperty('controlPlane');
      });

      it.each(['us-east-1', 'ap-southeast-5', 'il-central-1', 'us-gov-west-1', 'cn-northwest-1'])('takes the region %s', (region) => {
        expect(issuesOf(rsDefault(REDSHIFT_SERVERLESS.replace('eu-west-1', region)))).toEqual([]);
      });

      it('refuses it on an engine Redshift Serverless does not serve', () => {
        expect(issuesOf(pgDefault(REDSHIFT_SERVERLESS))).toEqual([
          expect.objectContaining({ path: 'connections.app_db.controlPlane.provider', message: 'A redshift-serverless control plane only serves redshift connections' }),
        ]);
      });

      it.each([
        ['an inline secret access key', 'secretAccessKeyRef: wJalrXUtnFEMI/K7MDENG', 'secretAccessKeyRef'],
        ['an inline access key ID', 'accessKeyIdRef: AKIAIOSFODNN7EXAMPLE', 'accessKeyIdRef'],
        ['a deploy-level env secret', 'secretAccessKeyRef: env:DATABASE_PASSWORD', 'secretAccessKeyRef'],
        ['a region that is a host', 'region: evil.example.com', 'region'],
        ['a region with a path', 'region: eu-west-1/x', 'region'],
        ['a region in upper case', 'region: EU-WEST-1', 'region'],
        ['a made-up partition', 'region: xx-west-1', 'region'],
        ['a workgroup name in upper case', 'workgroupName: Analytics', 'workgroupName'],
        ['a workgroup name too short', 'workgroupName: ab', 'workgroupName'],
        ['a workgroup name with a quote', 'workgroupName: "a\\"b-c"', 'workgroupName'],
      ])('refuses %s', (_label, field, key) => {
        const [name] = field.split(':');
        const replaced = REDSHIFT_SERVERLESS.replace(new RegExp(`${name}: [^,}]+`), field);
        expect(replaced).not.toBe(REDSHIFT_SERVERLESS);
        expect(issuesOf(rsDefault(replaced)).map((i) => i.path)).toEqual([`connections.warehouse.controlPlane.${key}`]);
      });

      it('reads a stored one on a Redshift connection as saved', () => {
        const stored = readStoredOrgConfig({ orgYaml: rsDefault(REDSHIFT_SERVERLESS), schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, { onTurnedOff: () => expect.unreachable() });
        expect(stored.sections.connections).toMatchObject({ warehouse: { controlPlane: SAVED } });
      });

      it('reads past a stored one on a Postgres connection, keeping the connection', () => {
        const turnedOff: string[] = [];
        const stored = readStoredOrgConfig(
          { orgYaml: `${pgDefault(REDSHIFT_SERVERLESS)}llm:\n  defaultModel: m\n`, schemaVersion: ORG_CONFIG_SCHEMA_VERSION },
          { onTurnedOff: (file, at, why) => turnedOff.push(`${file} ${at}: ${why}`) },
        );
        expect(stored.sections.connections).not.toHaveProperty('app_db.controlPlane');
        expect(stored.config).not.toBeInstanceOf(OrgConfigError);
        expect(turnedOff).toEqual(['org.yaml connections.app_db.controlPlane: left out: provider "redshift-serverless" doesn\'t serve type "postgres" in this build']);
      });
    });

    describe('Aurora', () => {
      const AURORA =
        '    controlPlane: { provider: aurora, accessKeyIdRef: secret:AWS_KEY_ID, secretAccessKeyRef: secret:AWS_SECRET, region: eu-west-1, dbClusterIdentifier: analytics-cluster }';
      const mysqlDefault = (controlPlane: string) =>
        `connections:\n  shop:\n    type: mysql\n    label: Shop\n    default: true\n    host: shop.cluster-abc123.eu-west-1.rds.amazonaws.com\n    user: reader\n    databases: [shop]\n    auth: { mode: password, secretRef: secret:MY }\n${controlPlane}\n`;
      const SAVED = { provider: 'aurora', accessKeyIdRef: 'secret:AWS_KEY_ID', secretAccessKeyRef: 'secret:AWS_SECRET', region: 'eu-west-1', dbClusterIdentifier: 'analytics-cluster' };

      it.each([
        ['Postgres', pgDefault, 'app_db'],
        ['MySQL', mysqlDefault, 'shop'],
      ] as const)('parses on a %s connection, kept apart from its settings', (_engine, entry, id) => {
        const connections = parse(entry(AURORA));
        expect(connections?.[id].controlPlane).toEqual(SAVED);
        const [listed] = orgConnections({ connections });
        expect(listed.controlPlane).toEqual(SAVED);
        expect(listed.settings).not.toHaveProperty('controlPlane');
      });

      it.each(['a', 'A1', 'my-cluster1', `c${'a'.repeat(62)}`])('takes the cluster identifier %s', (identifier) => {
        expect(issuesOf(pgDefault(AURORA.replace('analytics-cluster', identifier)))).toEqual([]);
      });

      it('refuses it on an engine Aurora does not serve', () => {
        const rsDefault = `connections:\n  warehouse:\n    type: redshift\n    label: Warehouse\n    default: true\n    host: c.abc.us-east-1.redshift.amazonaws.com\n    user: r\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:P }\n${AURORA}\n`;
        expect(issuesOf(rsDefault)).toEqual([
          expect.objectContaining({ path: 'connections.warehouse.controlPlane.provider', message: 'A aurora control plane only serves postgres, mysql connections' }),
        ]);
      });

      it.each([
        ['an inline secret access key', 'secretAccessKeyRef: wJalrXUtnFEMI/K7MDENG', 'secretAccessKeyRef'],
        ['a deploy-level env secret', 'secretAccessKeyRef: env:DATABASE_PASSWORD', 'secretAccessKeyRef'],
        ['a region that is a host', 'region: evil.example.com', 'region'],
        ['a region with a path', 'region: eu-west-1/x', 'region'],
        ['a made-up partition', 'region: xx-west-1', 'region'],
        ['an identifier starting with a digit', 'dbClusterIdentifier: 1cluster', 'dbClusterIdentifier'],
        ['an identifier ending with a hyphen', 'dbClusterIdentifier: cluster-', 'dbClusterIdentifier'],
        ['an identifier with two hyphens in a row', 'dbClusterIdentifier: my--cluster', 'dbClusterIdentifier'],
        ['an identifier of 64 characters', `dbClusterIdentifier: c${'a'.repeat(63)}`, 'dbClusterIdentifier'],
        ['an ARN', 'dbClusterIdentifier: "arn:aws:rds:eu-west-1:123456789012:cluster:analytics"', 'dbClusterIdentifier'],
        ['an identifier with a form separator', 'dbClusterIdentifier: "a&Action=DeleteDBCluster"', 'dbClusterIdentifier'],
      ])('refuses %s', (_label, field, key) => {
        const [name] = field.split(':');
        const replaced = AURORA.replace(new RegExp(`${name}: [^,}]+`), field);
        expect(replaced).not.toBe(AURORA);
        expect(issuesOf(pgDefault(replaced)).map((i) => i.path)).toEqual([`connections.app_db.controlPlane.${key}`]);
      });

      it('reads a stored one on a MySQL connection as saved', () => {
        const stored = readStoredOrgConfig({ orgYaml: mysqlDefault(AURORA), schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, { onTurnedOff: () => expect.unreachable() });
        expect(stored.sections.connections).toMatchObject({ shop: { controlPlane: SAVED } });
      });
    });
  });

  it('requires a description once there are two or more connections, not with one', () => {
    const noDescription = (entry: string) => entry.replace(/\n {4}description: .*/, '');
    expect(issuesOf(`connections:\n  finance:\n${noDescription(SNOWFLAKE)}\n    default: true\n`)).toEqual([]);
    expect(issuesOf(`connections:\n  finance:\n${noDescription(SNOWFLAKE)}\n    default: true\n  app_db:\n${noDescription(POSTGRES)}\n`)).toEqual([
      expect.objectContaining({ path: 'connections.finance.description', line: 3, message: expect.stringMatching(/^Required once there are two or more connections/) }),
      expect.objectContaining({ path: 'connections.app_db.description', line: 13 }),
    ]);
  });

  it('refuses an unknown type, listing the engines', () => {
    expect(issuesOf('connections:\n  db:\n    type: oracle\n    label: L\n    default: true\n')).toEqual([
      { file: 'org.yaml', path: 'connections.db.type', line: 3, message: `Must be one of: ${CONNECTION_TYPES.join(', ')}` },
    ]);
  });

  it("reports each engine's settings errors at their path and line", () => {
    const yaml = `connections:
  finance:
${SNOWFLAKE}
    default: true
  app_db:
    type: postgres
    label: App
    description: d
    database: app
    user: r
    schemas: [public]
    auth: { mode: password, secretRef: env:DB_PASSWORD }
  marketing:
    type: bigquery
    label: Marketing
    description: d
    projectId: acme-analytics
    location: US
    datasets: [bad.dataset.name!]
    auth: { mode: service-account-json, secretRef: secret:K }
  events:
    type: clickhouse
    label: Events
    description: d
    url: "https://ch.example.com:8443/db"
    databases: [default]
    username: r
    auth: { mode: password, secretRef: secret:P }
    timeout: 5
`;
    expect(issuesOf(yaml)).toEqual([
      // A missing key is reported on its connection's line.
      { file: 'org.yaml', path: 'connections.app_db.host', line: 14, message: 'Required' },
      { file: 'org.yaml', path: 'connections.app_db.auth.secretRef', line: 20, message: expect.stringMatching(/^Must be a "secret:NAME" ref/) },
      { file: 'org.yaml', path: 'connections.marketing.datasets[0]', line: 27, message: expect.stringMatching(/is not "dataset" or "project.dataset"/) },
      { file: 'org.yaml', path: 'connections.events.url', line: 33, message: expect.stringMatching(/^url must not have a path/) },
      { file: 'org.yaml', path: 'connections.events.timeout', line: 37, message: 'Unknown key "timeout"' },
    ]);
  });

  it('suggests the key a typo in a connection meant', () => {
    expect(issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n    defualt: true\n`)).toContainEqual(
      expect.objectContaining({ path: 'connections.finance.defualt', line: 12, message: 'Unknown key "defualt"; did you mean default?' }),
    );
  });

  it('refuses connections and warehouse together, saying to move warehouse into connections', () => {
    const warehouse = 'warehouse:\n  type: snowflake\n  account: a-b1\n  username: U\n  warehouse: W\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:T }\n';
    expect(issuesOf(`${warehouse}connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n`)).toEqual([
      {
        file: 'org.yaml',
        path: 'connections',
        line: 10,
        message:
          'Set connections or warehouse, not both: move warehouse to connections.warehouse (type: snowflake, default: true)',
      },
    ]);
  });

  it('reads a stored entry tolerantly: an unknown key is dropped, the connection kept', () => {
    const dropped: string[] = [];
    const stored = readStoredOrgConfig(
      { orgYaml: `connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n    sshTunnel: { host: bastion }\n`, schemaVersion: ORG_CONFIG_SCHEMA_VERSION },
      { onUnknownKey: (file, key) => dropped.push(`${file}:${key}`) },
    );
    expect(stored.sections.connections).toMatchObject({ finance: { type: 'snowflake', account: 'acme-xy12345' } });
    expect(new Set(dropped)).toEqual(new Set(['org.yaml:connections.finance.sshTunnel']));
  });

  it("takes an answerCatalog on a connection other than the default, carried into the list apart from its settings; refuses one on the default when saving, reads it", () => {
    const catalog = '    answerCatalog:\n      answerSurface: { database: app, schemas: [marts] }\n      joins: [{ from: orders.user_id, to: users.id }]\n';
    const connections = parse(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  app_db:\n${POSTGRES}\n${catalog}`);
    const [, appDb] = orgConnections({ connections });
    expect(appDb.catalog).toEqual({
      answerSurface: { database: 'app', schemas: ['marts'] }, dbtOnlyLayers: [], excludeSchemas: [], excludeSchemaPrefixes: [], intermediateSchemas: [], excludeSchemaNotes: [], joins: [{ from: 'orders.user_id', to: 'users.id' }],
    });
    expect(appDb.settings).not.toHaveProperty('answerCatalog');

    const onDefault = `connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n${catalog}`;
    expect(issuesOf(onDefault)).toEqual([
      expect.objectContaining({ path: 'connections.finance.answerCatalog', message: "The default connection's catalog is the top-level catalog: move it there" }),
    ]);
    const stored = readStoredOrgConfig({ orgYaml: onDefault, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
    expect(stored.sections.connections).toMatchObject({ finance: { default: true, answerCatalog: { answerSurface: { database: 'app' } } } });
  });

  it("takes every top-level catalog key that describes a database, checked as there; the org-wide ones stay top-level only", () => {
    // Make default moves the first set both ways (connection-yaml.ts): a new top-level catalog key goes in one or the other.
    expect(new Set([...CONNECTION_CATALOG_KEYS, 'dataFlow', 'joinExamples', 'upstreamSources'])).toEqual(new Set(CATALOG_SECTION_KEYS));
    expect(CONNECTION_CATALOG_KEYS).toHaveLength(CATALOG_SECTION_KEYS.length - 3);

    const withCatalog = (catalog: string) => `connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  app_db:\n${POSTGRES}\n    answerCatalog:\n${catalog}`;
    const full = [
      '      answerSurface: { database: app, defaultSchema: marts, schemas: [marts, ops] }',
      '      dbtOnlyLayers: [int_]',
      '      excludeSchemas: [exports]',
      '      reportingSchemas: [marts, ops, metrics]',
      '      qualifiedNameExample: app.ops.tickets',
      '      intermediateSchemas: [app.intermediate]',
      '      excludeSchemaNotes: [{ schema: exports, note: reverse-ETL copies }]',
      '',
    ].join('\n');
    expect(parse(withCatalog(full))!.app_db.answerCatalog).toMatchObject({
      answerSurface: { database: 'app', defaultSchema: 'marts', schemas: ['marts', 'ops'] },
      reportingSchemas: ['marts', 'ops', 'metrics'],
      qualifiedNameExample: 'app.ops.tickets',
      intermediateSchemas: ['app.intermediate'],
      excludeSchemaNotes: [{ schema: 'exports', note: 'reverse-ETL copies' }],
    });
    expect(issuesOf(withCatalog('      answerSurface: { database: app, schemas: [marts] }\n      intermediateSchemas: [app.intermediate]\n      excludeSchemaNotes: [{ schema: exports, note: n }]\n')).map((i) => [i.path, i.message])).toEqual([
      ['connections.app_db.answerCatalog.excludeSchemaNotes[0].schema', '"exports" is not in excludeSchemas'],
      ['connections.app_db.answerCatalog.intermediateSchemas', 'intermediateSchemas needs "int_" in dbtOnlyLayers'],
    ]);
    expect(issuesOf(withCatalog('      dataFlow: raw -> marts\n'))).toEqual([expect.objectContaining({ path: 'connections.app_db.answerCatalog.dataFlow', message: 'Unknown key "dataFlow"' })]);
  });

  it("refuses a Snowflake answerCatalog's database or schema that isn't a Snowflake name when saving, at its path; reads a stored one", () => {
    const catalog = '    answerCatalog:\n      answerSurface: { database: MY$DB, schemas: [MY$SCHEMA, "marts; drop"] }\n      excludeSchemas: ["x\'y"]\n';
    const orgYaml = `connections:\n  app_db:\n${POSTGRES}\n    default: true\n  finance:\n${SNOWFLAKE}\n${catalog}`;
    expect(issuesOf(orgYaml)).toEqual([
      expect.objectContaining({ path: 'connections.finance.answerCatalog.answerSurface.schemas[1]', message: expect.stringContaining('A Snowflake name') }),
    ]);
    const stored = readStoredOrgConfig({ orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
    expect(stored.sections.connections).toMatchObject({ finance: { answerCatalog: { answerSurface: { schemas: ['MY$SCHEMA', 'marts; drop'] } } } });
  });

  it("checks no other name of a Snowflake answerCatalog: the keys moved there never reach SQL", () => {
    const catalog = [
      '    answerCatalog:',
      '      answerSurface: { database: FIN, defaultSchema: "my-schema", schemas: [MARTS] }',
      '      dbtOnlyLayers: [int_]',
      '      excludeSchemas: ["x-y"]',
      '      reportingSchemas: [MARTS, "sales v2"]',
      '      qualifiedNameExample: fin-db.ops-1.tickets',
      '      intermediateSchemas: [fin-db.int-models]',
      '      excludeSchemaNotes: [{ schema: "x-y", note: n }]',
      '',
    ].join('\n');
    expect(issuesOf(`connections:\n  app_db:\n${POSTGRES}\n    default: true\n  finance:\n${SNOWFLAKE}\n${catalog}`)).toEqual([]);
  });

  it("checks no name of another engine's answerCatalog: it never reaches SQL", () => {
    const catalog = '    answerCatalog:\n      answerSurface: { database: app, schemas: [marts, "sales v2"] }\n';
    expect(issuesOf(`connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  app_db:\n${POSTGRES}\n${catalog}`)).toEqual([]);
  });

  it("reads past a stored entry of an engine a newer build added, keeping the rest of the config; saving refuses it", () => {
    const orgYaml = `connections:\n  finance:\n${SNOWFLAKE}\n    default: true\n  lake:\n    type: trino\n    label: Lake\n    description: d\n    host: trino.example.com\n`;
    const turnedOff: string[] = [];
    const stored = readStoredOrgConfig(
      { orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION },
      { onTurnedOff: (file, at, reason) => turnedOff.push(`${file} ${at}: ${reason}`) },
    );
    expect(Object.keys(stored.sections.connections as object)).toEqual(['finance']);
    expect(stored.config).not.toBeInstanceOf(OrgConfigError);
    expect(new Set(turnedOff)).toEqual(new Set(['org.yaml connections.lake: left out: type "trino" is unknown to this build']));
    expect(issuesOf(orgYaml)).toEqual([expect.objectContaining({ path: 'connections.lake.type', message: expect.stringMatching(/^Must be one of/) })]);
  });

  describe('a stored default of an engine a newer build added', () => {
    const LAKE = '    type: trino\n    label: Lake\n    description: d\n    host: trino.example.com\n';
    const read = (orgYaml: string) => readStoredOrgConfig({ orgYaml: orgYaml + 'llm:\n  defaultModel: m\n', schemaVersion: ORG_CONFIG_SCHEMA_VERSION });

    it('keeps the other connections and the whole config, promoting none to default', () => {
      const orgYaml = `connections:\n  lake:\n${LAKE}    default: true\n  app_db:\n${POSTGRES}\n`;
      const stored = read(orgYaml);
      expect(stored.sections.connections).toEqual({ app_db: expect.objectContaining({ type: 'postgres', default: false }) });
      expect(stored.config).not.toBeInstanceOf(OrgConfigError);
      expect(stored.config instanceof OrgConfigError ? null : [stored.config.org.connections?.app_db.default, stored.config.org.llm?.defaultModel]).toEqual([false, 'm']);
      // Saving stays strict: the unknown type, and without it, no default.
      expect(issuesOf(orgYaml)).toEqual([expect.objectContaining({ path: 'connections.lake.type' })]);
      expect(issuesOf(`connections:\n  app_db:\n${POSTGRES}\n`)).toEqual([expect.objectContaining({ message: 'Exactly one connection must set default: true; none does' })]);
    });

    it('reads a map whose every entry is unknown as no connections, keeping the whole config', () => {
      const stored = read(`connections:\n  lake:\n${LAKE}    default: true\n`);
      expect(stored.sections.connections).toEqual({});
      expect(stored.config).not.toBeInstanceOf(OrgConfigError);
    });

    it('still applies the other rules to what it keeps', () => {
      const stored = read(`connections:\n  lake:\n${LAKE}    default: true\n  app_db:\n${POSTGRES}\n    default: true\n  finance:\n${SNOWFLAKE}\n    default: true\n`);
      expect(stored.sections.connections).toBeInstanceOf(OrgConfigError);
      expect((stored.sections.connections as OrgConfigError).issues).toEqual([
        expect.objectContaining({ path: 'connections.finance.default', message: 'Only one connection may be the default; "app_db" already is' }),
      ]);
    });

    it('requires a default on read when no entry was left out', () => {
      const stored = read(`connections:\n  app_db:\n${POSTGRES}\n`);
      expect(stored.sections.connections).toBeInstanceOf(OrgConfigError);
      expect(stored.config).toBeInstanceOf(OrgConfigError);
    });
  });

  describe('a host or account that holds more than a host', () => {
    const HOST_RULE = 'A host name or IP address only, without a scheme, user:password@, port or path: use Port, Database and a secret for the password';
    const ACCOUNT_RULE = 'Use the account identifier (e.g. "acme-xy12345" or "xy12345.us-east-1"), not a URL.';
    const withHost = (type: 'postgres' | 'mysql', host: string) =>
      `connections:\n  db:\n    { type: ${type}, label: L, default: true, ${MINIMAL[type].replace('host: db.example.com', `host: ${JSON.stringify(host)}`)} }\n`;

    describe.each(['postgres', 'mysql'] as const)('%s host', (type) => {
      it.each([
        ['a URL with a password', 'postgres://admin:hunter2@db.example.com:5432/app'],
        ['a URL without one', 'mysql://db.example.com'],
        ['user:pass@host', 'admin:hunter2@db.example.com'],
        ['user@host', 'admin@db.example.com'],
        ['host:port', 'db.example.com:5432'],
        ['a path', 'db.example.com/app'],
        ['a bracketed IPv6 address with a port', '[2001:db8::1]:5432'],
        ['a bracketed host name', '[db.example.com]'],
      ])('refuses %s, saying where the parts go', (_, host) => {
        expect(issuesOf(withHost(type, host))).toEqual([{ file: 'org.yaml', path: 'connections.db.host', line: 3, message: HOST_RULE }]);
      });

      it.each([
        ['a host name', 'db.example.com', 'db.example.com'],
        ['a single-label name', 'localhost', 'localhost'],
        ['IPv4', '10.0.0.5', '10.0.0.5'],
        ['bare IPv6', '2001:db8::1', '2001:db8::1'],
        ['loopback IPv6', '::1', '::1'],
        ['bracketed IPv6, which comes out bare for the driver', '[2001:db8::1]', '2001:db8::1'],
        ['a Docker Compose service name with an underscore', 'postgres_db', 'postgres_db'],
        ['an underscored label in a dotted name', 'pg_primary.internal', 'pg_primary.internal'],
        ['a fully qualified name, whose trailing dot comes off for TLS SNI', 'db.example.com.', 'db.example.com'],
      ])('accepts %s', (_, host, parsed) => {
        expect(parse(withHost(type, host))?.db).toMatchObject({ type, host: parsed });
      });

      it('reads a stored bracketed IPv6 host bare too, as the live config hands it to the driver', () => {
        const stored = readStoredOrgConfig({ orgYaml: withHost(type, '[2001:db8::1]'), schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
        expect(stored.sections.connections).toMatchObject({ db: { type, host: '2001:db8::1' } });
      });

      it('reads a stored trailing-dot host without the dot, as SNI takes no trailing dot (RFC 6066 §3)', () => {
        const stored = readStoredOrgConfig({ orgYaml: withHost(type, 'db.example.com.'), schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
        expect(stored.sections.connections).toMatchObject({ db: { type, host: 'db.example.com' } });
      });

      it('still loads a stored one, without its credentials, so the rest of the config keeps working; saving refuses it', () => {
        const orgYaml = withHost(type, 'postgres://admin:hunter2@db.example.com:5432/app') + 'llm:\n  defaultModel: m\n';
        const stored = readStoredOrgConfig({ orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
        expect(stored.sections.connections).toMatchObject({ db: { type, host: 'postgres://db.example.com:5432/app' } });
        expect(stored.config).not.toBeInstanceOf(OrgConfigError);
        expect(issuesOf(orgYaml)).toEqual([expect.objectContaining({ path: 'connections.db.host', message: HOST_RULE })]);
      });
    });

    const ACCOUNT_CASES = [
      ['a URL with a password', 'https://svc:hunter2@acme-xy12345.snowflakecomputing.com'],
      ['user:pass@account', 'svc:hunter2@acme-xy12345'],
      ['account:port', 'acme-xy12345:443'],
      ['a path', 'acme-xy12345/x'],
    ];

    it.each(ACCOUNT_CASES)('refuses a snowflake connection account of %s', (_, account) => {
      const yaml = `connections:\n  db:\n    { type: snowflake, label: L, default: true, ${MINIMAL.snowflake.replace('account: a-b1', `account: ${JSON.stringify(account)}`)} }\n`;
      expect(issuesOf(yaml)).toEqual([{ file: 'org.yaml', path: 'connections.db.account', line: 3, message: ACCOUNT_RULE }]);
    });

    it.each(ACCOUNT_CASES)('refuses a warehouse section account of %s, and still loads a stored one', (_, account) => {
      const orgYaml = `warehouse:\n  type: snowflake\n  account: ${JSON.stringify(account)}\n  username: U\n  warehouse: W\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:T }\n`;
      expect(issuesOf(orgYaml)).toEqual([{ file: 'org.yaml', path: 'warehouse.account', line: 3, message: ACCOUNT_RULE }]);
      const stored = readStoredOrgConfig({ orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
      // Without its credentials.
      expect(stored.sections.warehouse).toMatchObject({ account: account.replace('svc:hunter2@', '') });
      expect(stored.config).not.toBeInstanceOf(OrgConfigError);
    });

    it('accepts the account identifiers in use: org-name, locator and locator.region', () => {
      for (const account of ['acme-xy12345', 'xy12345', 'xy12345.us-east-1', 'xy12345.us-east-2.aws', 'org_name-acct_name']) {
        const yaml = `connections:\n  db:\n    { type: snowflake, label: L, default: true, ${MINIMAL.snowflake.replace('account: a-b1', `account: ${account}`)} }\n`;
        expect(parse(yaml)?.db, account).toMatchObject({ account });
      }
    });
  });

  it('keeps the settings schemas importable without a driver: zod and relative .ts imports only', () => {
    // schema.ts loads these, and the docs script and vitest.eval.config.ts load schema.ts as is (no "@/" alias, no bundling of drivers).
    const dir = path.resolve(__dirname, '../warehouse/settings');
    const files = [
      ...readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => path.join(dir, f)),
      path.join(__dirname, 'connections-schema.ts'),
      path.join(__dirname, 'secret-ref.ts'),
    ];
    for (const file of files) {
      const specifiers = [...readFileSync(file, 'utf8').matchAll(/^import (type )?[^'"]*from '([^']+)';$/gm)];
      expect(specifiers.length, file).toBeGreaterThan(0);
      for (const [, typeOnly, specifier] of specifiers) {
        if (typeOnly) continue;
        expect(specifier === 'zod' || /^\.\.?\/.*\.ts$/.test(specifier), `${path.basename(file)} imports ${specifier}`).toBe(true);
      }
    }
  });
});
