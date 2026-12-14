import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  addConnectionToOrgYaml,
  orgYamlConnectionIds,
  removeConnectionFromOrgYaml,
  setConnectionDescriptionInOrgYaml,
  setConnectionEnabledInOrgYaml,
  setDefaultConnectionInOrgYaml,
  updateConnectionInOrgYaml,
} from './connection-yaml';
import { resolveCatalogScope } from './catalog';
import { parseOrgConfigFiles } from './loader';
import { OrgYamlEditError } from './warehouse-form';

/** `yaml` with each `find` replaced once; throws when the fixture no longer has one, so a test can't silently lose what it checks. */
function withEdits(yaml: string, edits: [find: string, replace: string][]): string {
  for (const [find, replace] of edits) {
    if (!yaml.includes(find)) throw new Error(`the example pack fixture has no ${JSON.stringify(find)}`);
    yaml = yaml.replace(find, replace);
  }
  return yaml;
}

/** The example pack's org.yaml, with comments in its catalog section, which an edit must keep. */
const PACK_ORG_YAML = withEdits(readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8'), [
  ['    schemas: [marts, sales, support, finance, product]\n', '    # The schemas check_data_availability enforces.\n    schemas: [marts, sales, support, finance, product]\n'],
  ['  excludeSchemaPrefixes: [DBT_]\n', '  excludeSchemaPrefixes: [DBT_] # personal dbt dev schemas, DBT_<user>\n'],
  ['  reportingSchemas: ', '  # What the agent prompts say about the catalog\n  # (src/lib/agent/prompts/catalog.ts).\n  reportingSchemas: '],
]);

const APP_DB = {
  type: 'postgres',
  label: 'Product database',
  description: 'Live app tables.',
  settings: {
    host: 'db.example.com',
    port: 5432,
    database: 'app',
    user: 'reader',
    schemas: ['public'],
    ssl: { mode: 'verify-full' },
    auth: { mode: 'password', secretRef: 'secret:DB_APP_DB_PASSWORD' },
  },
};

const POSTGRES_KEYS = ['host', 'port', 'database', 'user', 'schemas', 'ssl', 'auth'];

const TWO = `# org
org:
  allowedEmailDomains: [acme.com]

connections:
  # the warehouse
  finance:
    type: snowflake
    label: Finance # shown in Settings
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
    host: db.example.com # the replica
    database: app
    user: reader
    schemas: [public]
    auth:
      mode: password
      secretRef: secret:DB_APP_DB_PASSWORD
`;

const validates = (orgYaml: string) => parseOrgConfigFiles({ orgYaml, semanticYaml: '', knowledgeMd: '' });

describe('connection-yaml', () => {
  it('moves the legacy warehouse section into connections.warehouse, comments and the rest of the file kept', () => {
    const withComment = PACK_ORG_YAML.replace('\nwarehouse:\n', '\n# where queries run\nwarehouse:\n');
    const out = addConnectionToOrgYaml(withComment, 'app_db', APP_DB, false);
    expect(out).toContain('# where queries run\nconnections:\n  warehouse:\n    type: snowflake\n    label: Warehouse\n    default: true\n    account: example-account');
    expect(out.slice(0, out.indexOf('# where queries run'))).toBe(withComment.slice(0, withComment.indexOf('# where queries run')));
    expect(out.slice(out.indexOf('\ncatalog:\n'))).toBe(withComment.slice(withComment.indexOf('\ncatalog:\n')));
    const doc = parse(out);
    expect(doc.warehouse).toBeUndefined();
    expect(Object.keys(doc.connections)).toEqual(['warehouse', 'app_db']);
    expect(doc.connections.app_db).toEqual({ type: 'postgres', label: 'Product database', description: 'Live app tables.', ...APP_DB.settings });
    expect(orgYamlConnectionIds(PACK_ORG_YAML)).toEqual(['warehouse']);
  });

  it('adds the first connection of a file with none, as the default', () => {
    const out = addConnectionToOrgYaml('org:\n  allowedEmailDomains: [acme.com]\n', 'app_db', APP_DB, true);
    expect(parse(out).connections.app_db.default).toBe(true);
    expect(validates(out).org.connections?.app_db.default).toBe(true);
  });

  it('refuses an id that exists', () => {
    expect(() => addConnectionToOrgYaml(TWO, 'finance', APP_DB, false)).toThrow(OrgYamlEditError);
  });

  it('edits an entry in place: comments kept, an equal value untouched, a key the settings dropped removed', () => {
    const out = updateConnectionInOrgYaml(TWO, 'app_db', { ...APP_DB, label: 'App', description: 'App tables.', settings: { ...APP_DB.settings, host: 'db2.example.com', ssl: { mode: 'require' } } }, POSTGRES_KEYS);
    expect(out).toContain('host: db2.example.com # the replica');
    expect(out).toContain('  # the warehouse\n  finance:\n    type: snowflake\n    label: Finance # shown in Settings');
    const entry = parse(out).connections.app_db;
    expect(entry).toMatchObject({ type: 'postgres', label: 'App', port: 5432, ssl: { mode: 'require' } });
    validates(out);

    const noDescription = updateConnectionInOrgYaml(TWO, 'app_db', { ...APP_DB, description: undefined }, POSTGRES_KEYS);
    expect(parse(noDescription).connections.app_db.description).toBeUndefined();
  });

  it('writes healthCheck: false only, and an edit that turns it back on removes the key', () => {
    const added = addConnectionToOrgYaml(TWO, 'other_db', { ...APP_DB, healthCheck: false }, false);
    expect(parse(added).connections.other_db.healthCheck).toBe(false);
    expect(validates(added).org.connections?.other_db.healthCheck).toBe(false);
    expect('healthCheck' in parse(addConnectionToOrgYaml(TWO, 'other_db', { ...APP_DB, healthCheck: true }, false)).connections.other_db).toBe(false);

    const off = updateConnectionInOrgYaml(TWO, 'app_db', { ...APP_DB, healthCheck: false }, POSTGRES_KEYS);
    expect(parse(off).connections.app_db.healthCheck).toBe(false);
    expect(off).toContain('host: db.example.com # the replica');
    validates(off);
    expect('healthCheck' in parse(updateConnectionInOrgYaml(off, 'app_db', APP_DB, POSTGRES_KEYS)).connections.app_db).toBe(false);
  });

  it('keeps a controlPlane set in org.yaml through a Settings → Databases edit, which does not own it', () => {
    const withControlPlane = TWO.replace(
      '    host: db.example.com # the replica\n',
      '    host: db.example.com # the replica\n    controlPlane: { provider: neon, apiKeyRef: secret:NEON_API_KEY, projectId: shiny-wind-028834, endpointId: ep-little-smoke-851426 }\n',
    );
    expect(withControlPlane).not.toBe(TWO);
    const edited = updateConnectionInOrgYaml(withControlPlane, 'app_db', { ...APP_DB, label: 'Renamed' }, POSTGRES_KEYS);
    expect(parse(edited).connections.app_db.label).toBe('Renamed');
    expect(parse(edited).connections.app_db.controlPlane).toEqual({ provider: 'neon', apiKeyRef: 'secret:NEON_API_KEY', projectId: 'shiny-wind-028834', endpointId: 'ep-little-smoke-851426' });
    validates(edited);
  });

  it('refuses an edit that would change the type', () => {
    expect(() => updateConnectionInOrgYaml(TWO, 'finance', APP_DB, POSTGRES_KEYS)).toThrow(/snowflake connection, not postgres/);
  });

  it("sets a description right after the label, comments kept, or replaces one in place", () => {
    const bare = TWO.replace('    description: Revenue marts.\n', '');
    const out = setConnectionDescriptionInOrgYaml(bare, 'finance', 'Revenue marts, again.');
    expect(out).toContain('    label: Finance # shown in Settings\n    description: Revenue marts, again.\n    default: true');
    expect(setConnectionDescriptionInOrgYaml(TWO, 'app_db', 'Replica tables.')).toContain('    label: App\n    description: Replica tables.\n    host:');
    expect(() => setConnectionDescriptionInOrgYaml(TWO, 'lake', 'x')).toThrow(OrgYamlEditError);
  });

  it('makes one connection the default and no other', () => {
    const out = setDefaultConnectionInOrgYaml(TWO, 'app_db');
    const doc = parse(out);
    expect(doc.connections.app_db.default).toBe(true);
    expect('default' in doc.connections.finance).toBe(false);
    expect(validates(out).org.connections?.app_db.default).toBe(true);
  });

  describe('make default swaps the catalogs', () => {
    const CATALOG = `
# the default's catalog
catalog:
  answerSurface: { database: DB, schemas: [MARTS] }
  excludeSchemas: [SANDBOX] # not reporting data
`;
    const APP_CATALOG = '    answerCatalog:\n      answerSurface: { database: app, schemas: [public] }\n      dbtOnlyLayers: [stg_] # app models\n';
    const BOTH = TWO.replace('    schemas: [public]\n', `    schemas: [public]\n${APP_CATALOG}`) + CATALOG;

    it("moves the outgoing default's catalog to its answerCatalog and the new default's answerCatalog to the top level, and back", () => {
      expect(parse(BOTH).connections.app_db.answerCatalog).toBeDefined();
      const out = setDefaultConnectionInOrgYaml(BOTH, 'app_db');
      const doc = parse(out);
      expect(doc.connections.finance.answerCatalog).toEqual({ answerSurface: { database: 'DB', schemas: ['MARTS'] }, excludeSchemas: ['SANDBOX'] });
      expect('answerCatalog' in doc.connections.app_db).toBe(false);
      expect(doc.catalog).toEqual({ answerSurface: { database: 'app', schemas: ['public'] }, dbtOnlyLayers: ['stg_'] });
      expect(out).toContain('excludeSchemas: [SANDBOX] # not reporting data');
      expect(out).toContain('dbtOnlyLayers: [stg_] # app models');
      const cfg = validates(out);
      expect(resolveCatalogScope(cfg, false, 'finance')).toMatchObject({ source: 'org-config', database: 'DB', schemas: ['MARTS'] });
      expect(resolveCatalogScope(cfg, false, 'app_db')).toMatchObject({ source: 'org-config', database: 'app', schemas: ['public'], dbtOnlyLayers: ['stg_'] });

      const back = parse(setDefaultConnectionInOrgYaml(out, 'finance'));
      expect(back.catalog).toEqual(parse(BOTH).catalog);
      expect(back.connections.app_db.answerCatalog).toEqual(parse(BOTH).connections.app_db.answerCatalog);
      expect('answerCatalog' in back.connections.finance).toBe(false);
    });

    it("keeps the outgoing default's catalog as its answerCatalog and removes the top-level one when the new default has none", () => {
      const out = setDefaultConnectionInOrgYaml(TWO + CATALOG, 'app_db');
      const doc = parse(out);
      expect(doc.connections.finance.answerCatalog).toEqual({ answerSurface: { database: 'DB', schemas: ['MARTS'] }, excludeSchemas: ['SANDBOX'] });
      expect('catalog' in doc).toBe(false);
      const cfg = validates(out);
      expect(resolveCatalogScope(cfg, false, 'finance')).toMatchObject({ source: 'org-config', database: 'DB' });
      expect(resolveCatalogScope(cfg, false)).toMatchObject({ source: 'default', database: '' });
    });

    it('moves nothing when there is no catalog, or the connection is already the default', () => {
      const out = parse(setDefaultConnectionInOrgYaml(TWO, 'app_db'));
      expect('answerCatalog' in out.connections.finance).toBe(false);
      expect('catalog' in out).toBe(false);
      expect(parse(setDefaultConnectionInOrgYaml(BOTH, 'finance'))).toEqual(parse(BOTH));
    });

    // The catalog section as written: its keys, their order, comments and quoting.
    const catalogText = (yaml: string) => yaml.match(/^catalog:\n(?:[ #].*\n|\n)*/m)?.[0];

    it("moves every key that describes the default's database, and keeps the org-wide ones top-level, on the pack's org.yaml, and back", () => {
      const pack = setConnectionDescriptionInOrgYaml(addConnectionToOrgYaml(PACK_ORG_YAML, 'app_db', APP_DB, false), 'warehouse', 'Snowflake marts.');
      const before = parse(pack).catalog;
      const out = setDefaultConnectionInOrgYaml(pack, 'app_db');
      const doc = parse(out);
      const { dataFlow, joinExamples, upstreamSources, ...database } = before;
      expect(Object.keys(database)).toEqual([
        'answerSurface', 'dbtOnlyLayers', 'excludeSchemas', 'excludeSchemaPrefixes', 'reportingSchemas', 'qualifiedNameExample', 'intermediateSchemas', 'excludeSchemaNotes', 'joins',
      ]);
      expect(doc.connections.warehouse.answerCatalog).toEqual(database);
      expect(doc.catalog).toEqual({ dataFlow, joinExamples, upstreamSources });
      expect(out).toContain('      # What the agent prompts say about the catalog\n      # (src/lib/agent/prompts/catalog.ts).\n');
      expect(out).toContain('excludeSchemaPrefixes: [DBT_] # personal dbt dev schemas, DBT_<user>');
      const cfg = validates(out);
      expect(cfg.org.catalog.dataFlow).toBe(before.dataFlow);
      expect(cfg.org.catalog.reportingSchemas).toBeUndefined();
      expect(cfg.org.catalog.qualifiedNameExample).toBeUndefined();
      expect(resolveCatalogScope(cfg, false, 'warehouse')).toMatchObject({ source: 'org-config', database: 'EXAMPLE_MARTS', schemas: before.answerSurface.schemas });

      const back = setDefaultConnectionInOrgYaml(out, 'warehouse');
      expect(catalogText(back)).toBe(catalogText(pack));
      expect('answerCatalog' in parse(back).connections.app_db).toBe(false);
      expect('answerCatalog' in parse(back).connections.warehouse).toBe(false);
      expect(validates(back).org.catalog).toEqual(validates(pack).org.catalog);
    });

    it("gives a new default with its own answerCatalog none of the outgoing default's database keys, and swaps back losslessly", () => {
      const pack = setConnectionDescriptionInOrgYaml(addConnectionToOrgYaml(PACK_ORG_YAML, 'app_db', APP_DB, false), 'warehouse', 'Snowflake marts.');
      const withAppCatalog = pack.replace(/(\n  app_db:\n)/, '$1    answerCatalog:\n      answerSurface: { database: app, schemas: [public] }\n');
      expect(withAppCatalog).not.toBe(pack);
      const before = parse(withAppCatalog);
      const app = setDefaultConnectionInOrgYaml(withAppCatalog, 'app_db');
      const doc = parse(app);
      expect(doc.catalog).toEqual({ answerSurface: { database: 'app', schemas: ['public'] }, dataFlow: before.catalog.dataFlow, joinExamples: before.catalog.joinExamples, upstreamSources: before.catalog.upstreamSources });
      expect(doc.connections.warehouse.answerCatalog).toMatchObject({
        reportingSchemas: before.catalog.reportingSchemas,
        qualifiedNameExample: 'example_marts.product.fact_feature_usage_daily',
        intermediateSchemas: ['EXAMPLE_INTERMEDIATE.METRICS'],
        excludeSchemaNotes: before.catalog.excludeSchemaNotes,
      });
      const cfg = validates(app);
      expect(cfg.org.catalog).toMatchObject({ answerSurface: { database: 'app', schemas: ['public'] }, intermediateSchemas: [], excludeSchemaNotes: [] });
      expect(cfg.org.catalog.reportingSchemas).toBeUndefined();
      expect(cfg.org.catalog.qualifiedNameExample).toBeUndefined();

      const back = setDefaultConnectionInOrgYaml(app, 'warehouse');
      expect(catalogText(back)).toBe(catalogText(withAppCatalog));
      expect(parse(back).connections.app_db.answerCatalog).toEqual(before.connections.app_db.answerCatalog);
      validates(back);
    });

    it("moves answerSurface.defaultSchema with the surface, and back", () => {
      // Printed once, as every edit prints it.
      const catalog = setDefaultConnectionInOrgYaml(`${TWO}catalog:\n  answerSurface: { database: DB, defaultSchema: CX, schemas: [MARTS, CX] }\n  dataFlow: raw -> marts\n`, 'finance');
      const out = setDefaultConnectionInOrgYaml(catalog, 'app_db');
      const doc = parse(out);
      expect(doc.connections.finance.answerCatalog).toEqual({ answerSurface: { database: 'DB', defaultSchema: 'CX', schemas: ['MARTS', 'CX'] } });
      expect(doc.catalog).toEqual({ dataFlow: 'raw -> marts' });
      validates(out);
      expect(catalogText(setDefaultConnectionInOrgYaml(out, 'finance'))).toBe(catalogText(catalog));
    });
  });

  it('disables and enables', () => {
    const off = setConnectionEnabledInOrgYaml(TWO, 'app_db', false);
    expect(parse(off).connections.app_db.enabled).toBe(false);
    validates(off);
    expect('enabled' in parse(setConnectionEnabledInOrgYaml(off, 'app_db', true)).connections.app_db).toBe(false);
  });

  it('removes a connection, and the section with the last one', () => {
    const one = removeConnectionFromOrgYaml(TWO, 'app_db');
    expect(Object.keys(parse(one).connections)).toEqual(['finance']);
    expect(parse(removeConnectionFromOrgYaml(one, 'finance')).connections).toBeUndefined();
    expect(parse(removeConnectionFromOrgYaml(PACK_ORG_YAML, 'warehouse')).warehouse).toBeUndefined();
  });

  it('refuses an unknown id, both sections at once, and an entry shared through an alias', () => {
    expect(() => setDefaultConnectionInOrgYaml(TWO, 'nope')).toThrow(/no connection "nope"/);
    expect(() => removeConnectionFromOrgYaml(`${TWO}warehouse:\n  type: snowflake\n`, 'app_db')).toThrow(/both connections and warehouse/);
    const aliased = TWO.replace('  app_db:\n', '  app_db: &app\n') + 'other: *app\n';
    expect(() => setConnectionEnabledInOrgYaml(aliased, 'app_db', false)).toThrow(/YAML alias/);
  });
});
