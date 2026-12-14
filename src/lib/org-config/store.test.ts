import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { parseEvalsYaml } from '../evals/case-schema';
import { parseDocument } from 'yaml';
import { brandingFormFromSection, setBrandingInOrgYaml, type BrandingForm } from './branding-form';
import { OrgConfigError, parseOrgConfigFiles, readStoredOrgConfig } from './loader';
import { EMAIL_SENDER_OWNER_ONLY, SIGN_IN_OWNER_ONLY, signInOwnerRefusal } from './org-yaml-checks';
import { ORG_CONFIG_SCHEMA_VERSION } from './schema';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

const dialect = new PgDialect();
const executed: { sql: string; params: unknown[] }[] = [];
const insertedValues: Record<string, unknown>[] = [];
const ORG = 'org-a';
/** The highest version over every org. */
let maxVersion: number | null = null;
/** The highest version of the saving org; undefined = the same as maxVersion (one org). */
let orgMaxVersion: number | null | undefined;
const orgWheres: { sql: string; params: unknown[] }[] = [];
const transaction = vi.fn();
/** evals.yaml of the version a save is made over. */
let storedEvalsYaml = '';
/** org.yaml of the version a save is made over. */
let storedOrgYaml = '';
/** org.yaml of the org's versions before that one, newest first (orgConfigHistory). */
let olderOrgYamls: string[] = [];
const pinUnsetSavedSql = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock('@/lib/warehouse/pin-unset-saved-sql', () => ({ pinUnsetSavedSql }));
// Whether the one-time pin of unset saved SQL has committed.
const step = vi.hoisted(() => ({ hasRun: true as boolean | Error }));
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({
  unsetSavedSqlFollowsDefault: async () => {
    if (step.hasRun instanceof Error) throw step.hasRun;
    return step.hasRun;
  },
}));

// The save-time revisit of an org the one-time widget unbind skipped; unbind-foreign-connections.db.test.ts runs it.
const revisitSkippedOrgOnSave = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<number | null> => null));
vi.mock('@/lib/dashboards/unbind-foreign-connections', () => ({ revisitSkippedOrgOnSave }));

vi.mock('@/lib/db', () => ({
  db: {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      transaction();
      const tx = {
        execute: async (query: SQL) => {
          const q = dialect.sqlToQuery(query);
          executed.push(q);
          if (q.sql.includes('FROM app.org_config_versions')) return { rows: olderOrgYamls.map((org_yaml) => ({ org_yaml, schema_version: ORG_CONFIG_SCHEMA_VERSION })) };
          // No saved SQL names any connection (saved-sql-connections.db.test.ts covers the counts).
          return { rows: [] };
        },
        // Awaited bare: the global max; with .where(): the org's.
        select: () => ({
          from: () =>
            Object.assign(Promise.resolve([{ maxVersion }]), {
              where: async (where: SQL) => {
                const { sql, params } = dialect.sqlToQuery(where);
                orgWheres.push({ sql, params });
                if (/"version" = \$2\)$/.test(sql)) {
                  return [{ orgYaml: storedOrgYaml, semanticYaml: '', knowledgeMd: '', evalsYaml: storedEvalsYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION }];
                }
                return [{ maxVersion: orgMaxVersion === undefined ? maxVersion : orgMaxVersion }];
              },
            }),
        }),
        insert: () => ({
          values: (values: Record<string, unknown>) => {
            insertedValues.push(values);
            return {
              returning: async () => [
                { id: 'id-1', version: values.version, createdAt: new Date('2026-11-01T00:00:00Z'), createdBy: values.createdBy, note: values.note },
              ],
            };
          },
        }),
      };
      return fn(tx);
    },
  },
}));

vi.mock('./current', () => ({ invalidateOrgConfigCache: vi.fn() }));

// The saving admin's role in the org: an owner unless a test says otherwise (signInOwnerRefusal).
const access = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'admin' }));
const getOrgAccess = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ role: access.role, disabled: false, profileId: 'p-1' })));
vi.mock('@/lib/admin', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/admin')>()), getOrgAccess }));

const { legacyUnsetSqlPinTarget, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } = await import('./store');
const { invalidateOrgConfigCache } = await import('./current');

beforeEach(() => {
  executed.length = 0;
  insertedValues.length = 0;
  maxVersion = null;
  orgMaxVersion = undefined;
  orgWheres.length = 0;
  storedEvalsYaml = '';
  storedOrgYaml = '';
  olderOrgYamls = [];
  pinUnsetSavedSql.mockClear();
  revisitSkippedOrgOnSave.mockReset().mockResolvedValue(null);
  step.hasRun = true;
  access.role = 'owner';
  getOrgAccess.mockClear();
  transaction.mockClear();
  vi.mocked(invalidateOrgConfigCache).mockClear();
});

describe("saving another org's config", () => {
  const ENV_REFS = 'llm:\n  provider: anthropic\n  apiKeyRef: env:ANTHROPIC_API_KEY\n  defaultModel: claude-opus-5-5\nintegrations:\n  linear:\n    apiKeyRef: env:LINEAR_API_KEY\n';

  it('refuses env: secret references, naming each, and writes nothing', async () => {
    const err = await seedOrgConfigIfEmpty(ORG, { orgYaml: ENV_REFS, actor: 'a@acme.com' }).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as OrgConfigError).issues).toEqual([
      { file: 'org.yaml', path: 'llm.apiKeyRef', line: 3, message: 'Secret reference "env:ANTHROPIC_API_KEY": only secret: references can be used in this organization' },
      { file: 'org.yaml', path: 'integrations.linear.apiKeyRef', line: 7, message: 'Secret reference "env:LINEAR_API_KEY": only secret: references can be used in this organization' },
    ]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('accepts secret: references, and env: ones in the deployment org', async () => {
    await seedOrgConfigIfEmpty(ORG, { orgYaml: ENV_REFS.replaceAll('env:', 'secret:'), actor: 'a@acme.com' });
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: ENV_REFS, actor: 'a@example.com' });
    expect(transaction).toHaveBeenCalledTimes(2);
  });
});

describe("reference SQL on the deployment org's env connection", () => {
  const evalsYaml = (sql: string) =>
    `cases:\n  - id: c1\n    question: How many?\n    expect:\n      kpis:\n        - name: N\n          column: N\n          referenceSql: ${JSON.stringify(sql)}\n          connection: warehouse\n`;

  it('is checked as Snowflake SQL while org.yaml has no connection, and writes nothing when refused', async () => {
    const err = await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: '', evalsYaml: evalsYaml('SELECT 1 AS n # DELETE'), actor: 'a@example.com' }).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as OrgConfigError).issues).toEqual([
      {
        file: 'evals.yaml',
        path: 'cases[0].expect.kpis[0].referenceSql',
        line: 8,
        message: 'Must be a single read-only query (SELECT or WITH) in Snowflake SQL, the dialect of connection "warehouse"',
      },
    ]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('saves Snowflake-only SQL on it, which reads back', async () => {
    // One SELECT in Snowflake, where a backslash escapes the quote; a SELECT and a DELETE in PostgreSQL.
    const saved = evalsYaml("SELECT 'x\\'; DELETE FROM t; --' AS n");
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: '', evalsYaml: saved, actor: 'a@example.com' });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(insertedValues[0].evalsYaml).toBe(saved);
    expect(parseEvalsYaml(saved).ok).toBe(true);
  });

  it("leaves another org's \"warehouse\" to the connection check: it has no env connection", async () => {
    const err = await seedOrgConfigIfEmpty(ORG, { orgYaml: '', evalsYaml: evalsYaml('SELECT 1 AS n # DELETE'), actor: 'a@acme.com' }).catch((e) => e);
    // Which refuses it under the save lock, not as SQL in another dialect.
    expect((err as OrgConfigError).issues).toEqual([expect.objectContaining({ path: 'cases[0].expect.kpis[0].connection', message: expect.stringContaining('"warehouse", which org.yaml doesn\'t have') })]);
    expect(insertedValues).toEqual([]);
  });
});

describe('outbound hosts on save', () => {
  const orgYaml = (hosts: { issuer: string; baseUrl: string; sentry: string; incidentIo: string; smtp: string }) => `org:
  allowedEmailDomains: [acme.com]
auth:
  providers:
    - type: oidc
      issuer: "${hosts.issuer}"
      clientId: c
      clientSecretRef: secret:OIDC
llm:
  provider: anthropic
  baseUrl: "${hosts.baseUrl}"
  apiKeyRef: secret:LLM
  defaultModel: claude-opus-5-5
integrations:
  sentry: { enabled: true, tokenRef: secret:S, orgSlug: acme, apiUrl: "${hosts.sentry}" }
  incidentIo: { enabled: true, apiKeyRef: secret:I, apiUrl: "${hosts.incidentIo}" }
email:
  provider: smtp
  from: mail@acme.com
  smtp: { host: "${hosts.smtp}" }
`;
  const PRIVATE = orgYaml({
    issuer: 'https://10.0.0.5',
    baseUrl: 'https://llm.internal/anthropic',
    sentry: 'https://sentry.corp/api/0',
    incidentIo: 'https://[fd12::1]',
    smtp: 'mail',
  });
  const PATHS = ['llm.baseUrl', 'auth.providers[0].issuer', 'integrations.sentry.apiUrl', 'integrations.incidentIo.apiUrl', 'email.smtp.host'];
  const issuesOf = async (orgId: string, yaml: string) => {
    const err = await seedOrgConfigIfEmpty(orgId, { orgYaml: yaml, actor: 'a@acme.com' }).catch((e) => e);
    return err instanceof OrgConfigError ? err.issues : err;
  };

  it("refuses a tenant's private hosts in a multi-tenant deployment, naming each field, and writes nothing", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      const issues = await issuesOf(ORG, PRIVATE);
      expect(issues.map((i: { path: string }) => i.path)).toEqual(PATHS);
      for (const issue of issues) expect(issue.message).toMatch(/is a private network address/);
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts private hosts for the deployment org and in a single-tenant install', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: PRIVATE, actor: 'a@acme.com' });
    } finally {
      vi.unstubAllEnvs();
    }
    await seedOrgConfigIfEmpty(ORG, { orgYaml: PRIVATE, actor: 'a@acme.com' });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('refuses loopback, link-local and metadata hosts in every org', async () => {
    const internal = orgYaml({
      issuer: 'https://169.254.169.254',
      baseUrl: 'https://localhost/anthropic',
      sentry: 'https://metadata.google.internal/api/0',
      incidentIo: 'https://2130706433',
      smtp: '127.0.0.1',
    });
    const issues = await issuesOf(SINGLE_ORG_ID, internal);
    expect(issues.map((i: { path: string }) => i.path)).toEqual(PATHS);
    for (const issue of issues) expect(issue.message).toMatch(/is a loopback, link-local, cloud metadata or other internal address/);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('checks each llm.providers[] baseUrl too, at its own path', async () => {
    const yaml = orgYaml({ issuer: 'https://acme.okta.com', baseUrl: 'https://api.anthropic.com', sentry: 'https://us.sentry.io/api/0', incidentIo: 'https://api.incident.io', smtp: 'smtp.acme.com' }).replace(
      '  apiKeyRef: secret:LLM\n',
      '  apiKeyRef: secret:LLM\n  providers:\n    - id: gw\n      provider: anthropic\n      baseUrl: "https://169.254.169.254"\n      apiKeyRef: secret:GW\n',
    );
    const issues = await issuesOf(SINGLE_ORG_ID, yaml);
    expect(issues).toEqual([{ file: 'org.yaml', path: 'llm.providers[0].baseUrl', line: 16, message: expect.stringMatching(/is a loopback, link-local, cloud metadata or other internal address/) }]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('accepts public hosts and the first-party endpoints', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      await seedOrgConfigIfEmpty(ORG, {
        orgYaml: orgYaml({ issuer: 'https://acme.okta.com', baseUrl: 'https://api.anthropic.com', sentry: 'https://us.sentry.io/api/0', incidentIo: 'https://api.incident.io', smtp: 'smtp.acme.com' }),
        actor: 'a@acme.com',
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(transaction).toHaveBeenCalledOnce();
  });
});

describe('connections on save', () => {
  const connections = (ref: string, hosts: { pg: string; ch: string }) => `connections:
  finance:
    type: snowflake
    label: Finance
    description: Marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: ${ref} }
  app_db:
    type: postgres
    label: App
    description: Live tables.
    host: "${hosts.pg}"
    database: app
    user: r
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }
  events:
    type: clickhouse
    label: Events
    description: Events.
    enabled: false
    url: "${hosts.ch}"
    databases: [default]
    username: r
    auth: { mode: password, secretRef: secret:CH_PASSWORD }
`;
  const PUBLIC = { pg: 'db.acme.com', ch: 'https://ch.acme.com:8443' };
  const issuesOf = async (orgId: string, yaml: string) => {
    const err = await seedOrgConfigIfEmpty(orgId, { orgYaml: yaml, actor: 'a@acme.com' }).catch((e) => e);
    return err instanceof OrgConfigError ? err.issues : err;
  };

  it("refuses a tenant's env: secret reference in a connection, with its line", async () => {
    expect(await issuesOf(ORG, connections('env:SNOWFLAKE_TOKEN', PUBLIC))).toEqual([
      { file: 'org.yaml', path: 'connections.finance.auth.secretRef', line: 12, message: 'Secret reference "env:SNOWFLAKE_TOKEN": only secret: references can be used in this organization' },
    ]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('accepts secret: references, and env: ones in the deployment org', async () => {
    await seedOrgConfigIfEmpty(ORG, { orgYaml: connections('secret:SNOWFLAKE_TOKEN', PUBLIC), actor: 'a@acme.com' });
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: connections('env:SNOWFLAKE_TOKEN', PUBLIC), actor: 'a@example.com' });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  // One connection of each engine, its credential an env: ref (found in review): refused wherever the
  // config picks the host, in the deployment org too; kept where the endpoint is the vendor's own.
  const withEnvRef = (entry: string) =>
    `connections:\n  db:\n    { type: ${entry.replaceAll('REF', 'env:SNOWFLAKE_TOKEN')}, label: L, default: true }\n`;
  const HOST_CHOSEN = {
    postgres: ['postgres, host: db.acme.com, database: app, user: r, schemas: [public], auth: { mode: password, secretRef: REF }', 'auth.secretRef'],
    redshift: ['redshift, host: c.abc.us-east-1.redshift.amazonaws.com, user: r, schemas: [public], auth: { mode: password, secretRef: REF }', 'auth.secretRef'],
    clickhouse: ['clickhouse, url: "https://ch.acme.com:8443", databases: [default], username: r, auth: { mode: password, secretRef: REF }', 'auth.secretRef'],
    mysql: ['mysql, host: db.acme.com, databases: [app], user: r, auth: { mode: password, secretRef: REF }', 'auth.secretRef'],
    'databricks PAT': ['databricks, host: dbc-1.cloud.databricks.com, httpPath: /sql/1.0/warehouses/abc123, catalog: main, schemas: [gold], auth: { mode: pat, secretRef: REF }', 'auth.secretRef'],
    'databricks OAuth': ['databricks, host: dbc-1.cloud.databricks.com, httpPath: /sql/1.0/warehouses/abc123, catalog: main, schemas: [gold], auth: { mode: oauth-m2m, clientId: c, secretRef: REF }', 'auth.secretRef'],
  };
  const VENDOR_ENDPOINT = {
    snowflake: 'snowflake, account: acme-xy12345, username: U, warehouse: W, database: D, schema: S, auth: { mode: pat, secretRef: REF }',
    bigquery: 'bigquery, projectId: acme-analytics, location: US, datasets: [marts], auth: { mode: service-account-json, secretRef: REF }',
    motherduck: 'motherduck, database: analytics, auth: { mode: token, secretRef: REF }',
  };

  it.each(Object.entries(HOST_CHOSEN))('refuses an env: credential on %s, whose host the config sets, in the deployment org too', async (_, [entry, at]) => {
    for (const orgId of [SINGLE_ORG_ID, ORG]) {
      const issues = await issuesOf(orgId, withEnvRef(entry));
      expect(issues, orgId).toContainEqual(
        expect.objectContaining({ path: `connections.db.${at}`, message: expect.stringMatching(/^Must be a "secret:NAME" ref: the host is set here/) }),
      );
    }
    expect(transaction).not.toHaveBeenCalled();
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: withEnvRef(entry).replace('env:SNOWFLAKE_TOKEN', 'secret:DB_PASSWORD'), actor: 'a@example.com' });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it.each(Object.entries(VENDOR_ENDPOINT))("accepts an env: credential on %s, whose endpoint is the vendor's, in the deployment org only", async (_, entry) => {
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: withEnvRef(entry), actor: 'a@example.com' });
    expect(transaction).toHaveBeenCalledOnce();
    expect(await issuesOf(ORG, withEnvRef(entry))).toEqual([
      expect.objectContaining({ path: 'connections.db.auth.secretRef', message: expect.stringMatching(/only secret: references can be used in this organization/) }),
    ]);
  });

  it("refuses a tenant's private connection hosts, disabled connections included, at the host key's line", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      const issues = await issuesOf(ORG, connections('secret:T', { pg: '10.0.0.5', ch: 'https://clickhouse.internal:8443' }));
      expect(issues).toEqual([
        { file: 'org.yaml', path: 'connections.app_db.host', line: 17, message: expect.stringMatching(/is a private network address/) },
        { file: 'org.yaml', path: 'connections.events.url', line: 27, message: expect.stringMatching(/is a private network address/) },
      ]);
      expect(transaction).not.toHaveBeenCalled();
      // The deployment's own org may reach its private network.
      await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: connections('secret:T', { pg: '10.0.0.5', ch: 'https://clickhouse.internal:8443' }), actor: 'a@acme.com' });
      expect(transaction).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses loopback and metadata connection hosts in every org', async () => {
    const issues = await issuesOf(SINGLE_ORG_ID, connections('secret:T', { pg: '127.0.0.1', ch: 'http://169.254.169.254:8123' }));
    expect(issues.map((i: { path: string }) => i.path)).toEqual(['connections.app_db.host', 'connections.events.url']);
    for (const issue of issues) expect(issue.message).toMatch(/is a loopback, link-local, cloud metadata or other internal address/);
  });
});

describe('seedOrgConfigIfEmpty', () => {
  it('stores omitted files as empty text under the current schema version', async () => {
    await seedOrgConfigIfEmpty(ORG, { actor: 'a@example.com' });
    expect(insertedValues[0]).toMatchObject({ orgId: ORG, orgYaml: '', semanticYaml: '', knowledgeMd: '', schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
  });

  it('stores version 1 when nothing is saved', async () => {
    const saved = await seedOrgConfigIfEmpty(ORG, { knowledgeMd: 'Facts.', actor: 'bootstrap:pack', note: 'seeded' });
    expect(saved?.version).toBe(1);
    expect(insertedValues[0]).toMatchObject({ version: 1, knowledgeMd: 'Facts.', createdBy: 'bootstrap:pack', note: 'seeded' });
    expect(executed.map((q) => q.sql)).toEqual([expect.stringContaining('pg_advisory_xact_lock'), 'SELECT pg_notify($1, $2)']);
    expect(invalidateOrgConfigCache).toHaveBeenCalledTimes(1);
  });

  it('writes nothing once a version exists, checked under the save lock', async () => {
    maxVersion = 1;
    expect(await seedOrgConfigIfEmpty(ORG, { knowledgeMd: 'Facts.', actor: 'bootstrap:pack' })).toBeNull();
    expect(insertedValues).toEqual([]);
    expect(executed.map((q) => q.sql)).toEqual([expect.stringContaining('pg_advisory_xact_lock')]);
    expect(invalidateOrgConfigCache).not.toHaveBeenCalled();
  });

  it('rejects an invalid config with readable issues before touching the database', async () => {
    const err = await seedOrgConfigIfEmpty(ORG, { orgYaml: 'unknownKey: 1\n', actor: 'bootstrap:pack' }).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as OrgConfigError).issues[0]).toMatchObject({ file: 'org.yaml' });
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('saveOrgConfigIfLatest', () => {
  it('stores the next version while the expected one is still the latest', async () => {
    maxVersion = 3;
    const saved = await saveOrgConfigIfLatest(ORG, { knowledgeMd: 'Facts.', actor: 'bootstrap:pack', note: 'updated' }, 3);
    expect(saved?.version).toBe(4);
    expect(insertedValues[0]).toMatchObject({ version: 4, createdBy: 'bootstrap:pack', note: 'updated' });
    expect(invalidateOrgConfigCache).toHaveBeenCalledTimes(1);
  });

  it('keeps the raw text', async () => {
    maxVersion = 3;
    const orgYaml = '# keep this comment\n';
    await saveOrgConfigIfLatest(ORG, { orgYaml, actor: 'a@example.com' }, 3);
    expect(insertedValues[0]).toMatchObject({ orgYaml });
  });

  it('notifies with the new version inside the transaction, after the save lock', async () => {
    maxVersion = 1;
    await saveOrgConfigIfLatest(ORG, { actor: 'a@example.com' }, 1);
    expect(executed[0].sql).toContain('pg_advisory_xact_lock');
    expect(executed[1]).toMatchObject({ sql: 'SELECT pg_notify($1, $2)', params: ['org_config', '2'] });
  });

  it('records the audit event in the same transaction, in the saving org, with the new version', async () => {
    maxVersion = 3;
    await saveOrgConfigIfLatest(
      ORG,
      { knowledgeMd: 'Facts.', actor: 'a@acme.com', audit: { action: 'org_config.file_save', target: 'knowledge.md', metadata: { rebasedFrom: null } } },
      3,
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(insertedValues).toEqual([
      expect.objectContaining({ orgId: ORG, version: 4 }),
      { orgId: ORG, actorEmail: 'a@acme.com', action: 'org_config.file_save', target: 'knowledge.md', metadata: { version: 4, rebasedFrom: null } },
    ]);
  });

  it("records the saved version, whatever version the caller's metadata names", async () => {
    maxVersion = 3;
    await saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com', audit: { action: 'org_config.file_save', metadata: { version: 99 } } }, 3);
    expect(insertedValues[1]).toMatchObject({ metadata: { version: 4 } });
  });

  it('records no audit event when the save writes nothing', async () => {
    maxVersion = 4;
    await saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com', audit: { action: 'org_config.file_save' } }, 3);
    expect(insertedValues).toEqual([]);
  });

  it('writes nothing once another version landed, checked under the save lock', async () => {
    maxVersion = 4;
    expect(await saveOrgConfigIfLatest(ORG, { knowledgeMd: 'Facts.', actor: 'bootstrap:pack' }, 3)).toBeNull();
    maxVersion = null;
    expect(await saveOrgConfigIfLatest(ORG, { knowledgeMd: 'Facts.', actor: 'bootstrap:pack' }, 3)).toBeNull();
    expect(insertedValues).toEqual([]);
    expect(invalidateOrgConfigCache).not.toHaveBeenCalled();
  });

  it('revisits an org the widget unbind skipped in its transaction, with the org.yaml it saves, and logs once it commits', async () => {
    maxVersion = 3;
    const orgYaml = 'org:\n  allowedEmailDomains: [acme.com]\n';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let insertedBefore = -1;
    revisitSkippedOrgOnSave.mockImplementation(async () => {
      insertedBefore = insertedValues.length;
      return 2;
    });
    try {
      await saveOrgConfigIfLatest(ORG, { orgYaml, actor: 'a@acme.com' }, 3);
      expect(revisitSkippedOrgOnSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ execute: expect.any(Function) }), ORG, { orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
      // After the version it reads is written, before the NOTIFY.
      expect(insertedBefore).toBe(1);
      expect(executed.at(-1)?.sql).toBe('SELECT pg_notify($1, $2)');
      expect(log).toHaveBeenCalledWith(`[dashboards] Org ${ORG}: revisited by the unbind on saving its config, unbound 2 widget(s) on an id it has no connection for`);

      // Not revisited (not listed, or still unreadable): nothing logged.
      log.mockClear();
      revisitSkippedOrgOnSave.mockResolvedValue(null);
      await saveOrgConfigIfLatest(ORG, { orgYaml, actor: 'a@acme.com' }, 3);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('fails the save when the revisit fails, and logs nothing', async () => {
    maxVersion = 3;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    revisitSkippedOrgOnSave.mockRejectedValue(new Error('deadlock detected'));
    try {
      await expect(saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com' }, 3)).rejects.toThrow('deadlock detected');
      expect(executed.map((q) => q.sql)).not.toContain('SELECT pg_notify($1, $2)');
      expect(invalidateOrgConfigCache).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

describe('sign-in and email sender changes, whatever page saves', () => {
  const PLAIN = `org:
  allowedEmailDomains: [acme.com]
auth:
  providers:
    - type: oidc
      issuer: https://idp.acme.com
      clientId: c
      clientSecretRef: secret:OIDC
branding:
  productName: Acme
  logoUrl: https://cdn.acme.com/logo.png
`;
  // The same settings, with the issuer and the domain aliased to branding scalars.
  const ALIASED = `branding:
  productName: &domain acme.com
  logoUrl: &issuer https://idp.acme.com
org:
  allowedEmailDomains: [*domain]
auth:
  providers:
    - type: oidc
      issuer: *issuer
      clientId: c
      clientSecretRef: secret:OIDC
`;
  /** What Settings → Admin → Branding saves over `orgYaml` with `edit` (branding/route.ts). */
  const brandingEdit = (orgYaml: string, edit: Partial<BrandingForm>) => {
    const section = readStoredOrgConfig({ orgYaml, semanticYaml: '', knowledgeMd: '', schemaVersion: ORG_CONFIG_SCHEMA_VERSION }).sections.branding;
    if (section instanceof OrgConfigError) throw section;
    const current = brandingFormFromSection(section);
    return setBrandingInOrgYaml(orgYaml, { ...current, ...edit }, current);
  };

  it.each([
    ['the issuer, through the logo URL', { logoUrl: 'https://idp.attacker.test' }, ['auth', 'providers', 0, 'issuer'], 'https://idp.attacker.test'],
    ['the allowed domain, through the product name', { productName: 'attacker.test' }, ['org', 'allowedEmailDomains', 0], 'attacker.test'],
  ])("refuses a non-owner's branding edit that changes %s via an alias the previous save added", async (_name, edit, path, value) => {
    access.role = 'admin';
    maxVersion = 3;
    // Step 1: the aliases change none of the settings, so a non-owner may save them (the import's check agrees).
    storedOrgYaml = PLAIN;
    expect(await signInOwnerRefusal(ORG, 'a@acme.com', { orgYaml: PLAIN, semanticYaml: '', knowledgeMd: '', schemaVersion: ORG_CONFIG_SCHEMA_VERSION }, parseOrgConfigFiles({ orgYaml: ALIASED, semanticYaml: '', knowledgeMd: '' }))).toBeNull();
    expect(await saveOrgConfigIfLatest(ORG, { orgYaml: ALIASED, actor: 'a@acme.com' }, 3)).not.toBeNull();

    // Step 2: the branding page edits the anchored scalar, and the alias follows it.
    storedOrgYaml = ALIASED;
    insertedValues.length = 0;
    const edited = brandingEdit(ALIASED, edit);
    expect(path.reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], parseDocument(edited).toJS())).toBe(value);
    const err = await saveOrgConfigIfLatest(ORG, { orgYaml: edited, actor: 'a@acme.com' }, 3).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as OrgConfigError).issues).toEqual([{ file: 'org.yaml', path: '', message: SIGN_IN_OWNER_ONLY }]);
    expect(getOrgAccess).toHaveBeenLastCalledWith('a@acme.com', ORG);
    expect(insertedValues).toEqual([]);

    // An owner may.
    access.role = 'owner';
    expect(await saveOrgConfigIfLatest(ORG, { orgYaml: edited, actor: 'o@acme.com' }, 3)).not.toBeNull();
  });

  it("refuses a non-owner's change to the email section, compared with the version it replaces", async () => {
    access.role = 'admin';
    maxVersion = 3;
    storedOrgYaml = `${PLAIN}email:\n  provider: smtp\n  from: mail@acme.com\n  smtp: { host: smtp.acme.com }\n`;
    const err = await saveOrgConfigIfLatest(ORG, { orgYaml: storedOrgYaml.replace('smtp.acme.com', 'smtp.attacker.test'), actor: 'a@acme.com' }, 3).catch((e) => e);
    expect((err as OrgConfigError).issues).toEqual([{ file: 'org.yaml', path: '', message: EMAIL_SENDER_OWNER_ONLY }]);
    expect(insertedValues).toEqual([]);
  });

  it("doesn't look the actor up for a save that keeps the settings, or keeps org.yaml, or the pack's", async () => {
    access.role = 'admin';
    maxVersion = 3;
    storedOrgYaml = PLAIN;
    await saveOrgConfigIfLatest(ORG, { orgYaml: PLAIN.replace('productName: Acme', 'productName: Acme Inc'), actor: 'a@acme.com' }, 3);
    await saveOrgConfigIfLatest(ORG, { orgYaml: PLAIN, knowledgeMd: 'Facts.', actor: 'a@acme.com' }, 3);
    await saveOrgConfigIfLatest(ORG, { orgYaml: PLAIN.replace('acme.com]', 'acme.com, acme.org]'), actor: 'bootstrap:pack' }, 3);
    expect(insertedValues).toHaveLength(3);
    expect(getOrgAccess).not.toHaveBeenCalled();
  });
});

describe('versions across orgs', () => {
  it('numbers versions over every org, and checks the expected version against the saving org only', async () => {
    maxVersion = 7;
    orgMaxVersion = 3;
    expect(await saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com' }, 7)).toBeNull();
    const saved = await saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com' }, 3);
    expect(saved?.version).toBe(8);
    expect(insertedValues).toEqual([expect.objectContaining({ orgId: ORG, version: 8 })]);
    expect(orgWheres).toEqual([
      { sql: expect.stringMatching(/"org_id" = \$1$/), params: [ORG] },
      { sql: expect.stringMatching(/"org_id" = \$1$/), params: [ORG] },
      // evals.yaml kept from the saving org's own latest version.
      { sql: expect.stringMatching(/"org_id" = \$1 and .*"version" = \$2\)$/), params: [ORG, 3] },
    ]);
  });

  it("keeps the latest version's evals.yaml when the save doesn't carry one, and saves the one it does", async () => {
    maxVersion = 3;
    storedEvalsYaml = 'cases: []\n';
    await saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com' }, 3);
    expect(insertedValues.at(-1)).toMatchObject({ evalsYaml: 'cases: []\n' });

    maxVersion = 4;
    await saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com', evalsYaml: '' }, 4);
    expect(insertedValues.at(-1)).toMatchObject({ evalsYaml: '' });
  });

  it('validates the evals.yaml a save carries, before any write', async () => {
    const err = await saveOrgConfigIfLatest(ORG, { actor: 'a@acme.com', evalsYaml: 'cases: [{ id: x }]' }, 3).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as OrgConfigError).issues).toContainEqual({ file: 'evals.yaml', path: 'cases[0].question', line: 1, message: 'Required' });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('seeds an org that has no version yet while others do', async () => {
    maxVersion = 5;
    orgMaxVersion = null;
    expect((await seedOrgConfigIfEmpty(ORG, { actor: 'bootstrap:pack' }))?.version).toBe(6);
    // No version to keep evals.yaml from.
    expect(insertedValues.at(-1)).toMatchObject({ evalsYaml: '' });
  });
});

describe('evals.yaml cases on a connection org.yaml lacks or has disabled', () => {
  // The import, a restore and the pack save evals.yaml here, not through the file editor's check.
  const snowflake = (id: string, extra = '') =>
    `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: Marts.\n${extra}    account: acct\n    username: SVC\n    warehouse: WH\n    database: DB\n    schema: S\n    auth: { mode: pat, secretRef: 'secret:${id}' }\n`;
  const ORG_YAML = `connections:\n${snowflake('finance', '    default: true\n')}${snowflake('sales', '    enabled: false\n')}`;
  const onConnection = (...ids: string[]) =>
    `cases:\n${ids.map((id, i) => `  - id: c${i}\n    question: Q${i}?\n    expect:\n      kpis: [{ name: N, column: N, referenceSql: "SELECT 1 AS n", connection: ${id} }]\n`).join('')}`;
  const importOver = (evalsYaml: string, extra: Partial<Parameters<typeof saveOrgConfigIfLatest>[1]> = {}) => {
    maxVersion = 3;
    storedOrgYaml = ORG_YAML;
    return saveOrgConfigIfLatest(ORG, { orgYaml: ORG_YAML, evalsYaml, actor: 'a@acme.com', ...extra }, 3);
  };

  it('refuses an import or restore adding a case on an unknown or disabled connection, naming both at its line, and writes nothing', async () => {
    const err = await importOver(onConnection('finance', 'crm', 'sales')).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as OrgConfigError).issues).toEqual([
      {
        file: 'evals.yaml',
        path: 'cases[1].expect.kpis[0].connection',
        line: 9,
        message: 'Case "c1" runs its reference SQL on connection "crm", which org.yaml doesn\'t have. Name one it has ("finance", "sales"), or add "crm" in Settings → Databases first.',
      },
      {
        file: 'evals.yaml',
        path: 'cases[2].expect.kpis[0].connection',
        line: 13,
        message: 'Case "c2" runs its reference SQL on connection "sales", which is disabled in org.yaml. Enable it in Settings → Databases first, or name another connection.',
      },
    ]);
    expect(insertedValues).toEqual([]);
    expect(pinUnsetSavedSql).not.toHaveBeenCalled();
    expect((await importOver(onConnection('finance')))?.version).toBe(4);
  });

  it("checks against the org.yaml the save stores, and a first version's too", async () => {
    // A restore brings back that version's org.yaml with its evals.yaml: "crm" is there, enabled.
    const withCrm = ORG_YAML + snowflake('crm');
    maxVersion = 3;
    storedOrgYaml = ORG_YAML;
    expect((await saveOrgConfigIfLatest(ORG, { orgYaml: withCrm, evalsYaml: onConnection('crm'), actor: 'a@acme.com' }, 3))?.version).toBe(4);
    maxVersion = null;
    const err = await seedOrgConfigIfEmpty(ORG, { orgYaml: ORG_YAML, evalsYaml: onConnection('crm'), actor: 'a@acme.com' }).catch((e) => e);
    expect((err as OrgConfigError).issues).toEqual([expect.objectContaining({ path: 'cases[0].expect.kpis[0].connection' })]);
  });

  it("doesn't refuse a case the replaced version already ran there, nor a save that keeps evals.yaml", async () => {
    storedEvalsYaml = onConnection('sales');
    // Disabled since: the org.yaml save's to report, not a reason to block other edits.
    expect((await importOver(onConnection('sales', 'finance')))?.version).toBe(4);
    expect((await importOver(onConnection('sales')))?.version).toBe(4);
    maxVersion = 3;
    expect((await saveOrgConfigIfLatest(ORG, { orgYaml: ORG_YAML, actor: 'a@acme.com' }, 3))?.version).toBe(4);
  });

  it("saves the pack's, and warns naming the case and connection once it commits", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const evals = onConnection('crm');
      expect((await importOver(evals, { actor: 'bootstrap:pack', warnOnEvalCaseConnections: true }))?.version).toBe(4);
      expect(insertedValues.at(-1)).toMatchObject({ evalsYaml: evals });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^\[org-config\] Saved version 4 with evals.yaml cases that will error when run: evals.yaml:5 Case "c0" runs its reference SQL on connection "crm", which org.yaml doesn't have/),
      );
      // Nothing saved, nothing to warn about.
      warn.mockClear();
      orgMaxVersion = 4;
      expect(await importOver(evals, { warnOnEvalCaseConnections: true })).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('a save that moves the default connection', () => {
  // Saved SQL with no connection runs on the default. Every org.yaml writer (the
  // Databases page, the import, the file editor, a version restore) saves here,
  // so the save pins that SQL to the default it ran on, in its transaction.
  const entry = {
    finance: `  finance:
    type: snowflake
    label: Finance
    description: Marts.
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: secret:SF_TOKEN }
`,
    app_db: `  app_db:
    type: postgres
    label: App
    description: Live tables.
    host: db.acme.com
    database: app
    user: r
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }
`,
  };
  const orgYaml = (defaultId: keyof typeof entry | null, ids: (keyof typeof entry)[] = ['finance', 'app_db']) =>
    `connections:\n${ids.map((id) => (id === defaultId ? entry[id].replace(/(\n    type: \w+\n)/, '$1    default: true\n') : entry[id])).join('')}`;
  const save = async (from: string, to: string, orgId = ORG) => {
    maxVersion = 3;
    storedOrgYaml = from;
    return saveOrgConfigIfLatest(orgId, { orgYaml: to, actor: 'a@acme.com' }, 3);
  };
  /** org.yaml whose only connection, the default, is `entry[from]` under the id `id`. */
  const soleDefault = (from: keyof typeof entry, id: string) =>
    `connections:\n${entry[from].replace(`${from}:`, `${id}:`).replace(/(\n    type: \w+\n)/, '$1    default: true\n')}`;
  const SAVE_TX = expect.objectContaining({ execute: expect.any(Function) });

  it('refuses dropping a connection an eval case names, with the evals.yaml the save stores', async () => {
    const evals = (connection: string) => `cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats", connection: ${connection} }\n`;
    storedEvalsYaml = evals('finance');
    const err = await save(orgYaml('finance'), orgYaml('app_db', ['app_db'])).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as OrgConfigError).issues).toEqual([
      expect.objectContaining({ file: 'org.yaml', path: 'connections', message: expect.stringContaining('1 eval case in evals.yaml ("seats") runs its reference SQL on connection "finance", which this org.yaml no longer has') }),
    ]);
    expect(insertedValues).toEqual([]);
    // A save that carries an evals.yaml is checked against it, not the stored one.
    maxVersion = 3;
    storedOrgYaml = orgYaml('finance');
    expect((await saveOrgConfigIfLatest(ORG, { orgYaml: orgYaml('app_db', ['app_db']), evalsYaml: evals('app_db'), actor: 'a@acme.com' }, 3))?.version).toBe(4);
  });

  it('pins to the outgoing default when an import, file edit or restore names another one', async () => {
    expect((await save(orgYaml('finance'), orgYaml('app_db')))?.version).toBe(4);
    expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, ORG, 'finance');
  });

  // Same id, another engine: unset Snowflake SQL would otherwise run on Postgres unchecked.
  it('pins to the default when a save keeps its id but moves it to another engine', async () => {
    const retyped = `connections:\n${entry.app_db.replace('app_db:', 'finance:').replace(/(\n    type: \w+\n)/, '$1    default: true\n')}`;
    expect((await save(orgYaml('finance', ['finance']), retyped))?.version).toBe(4);
    expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, ORG, 'finance');
    // Retyping a connection that isn't the default moves no unset SQL.
    await save(orgYaml('finance'), `connections:\n${entry.finance.replace(/(\n    type: \w+\n)/, '$1    default: true\n')}${entry.finance.replaceAll('finance', 'app_db').replace('Finance', 'App')}`);
    expect(pinUnsetSavedSql).toHaveBeenCalledTimes(1);
  });

  it('pins when the default goes with every connection, and when a first connection replaces the env fallback', async () => {
    await save(orgYaml('finance', ['finance']), '');
    expect(pinUnsetSavedSql).toHaveBeenLastCalledWith(SAVE_TX, ORG, 'finance');
    await save('', orgYaml('app_db', ['app_db']), SINGLE_ORG_ID);
    expect(pinUnsetSavedSql).toHaveBeenLastCalledWith(SAVE_TX, SINGLE_ORG_ID, 'warehouse');
    expect(pinUnsetSavedSql).toHaveBeenCalledTimes(2);
  });

  // A tenant has no env fallback: with nothing stored, its unset SQL runs nowhere, as the drop/retype guard reads it.
  it("pins a tenant's last connection `warehouse` when it is deleted, and nothing when a connection is added to an empty org.yaml", async () => {
    await save(soleDefault('finance', 'warehouse'), '');
    expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, ORG, 'warehouse');
    await save('', soleDefault('app_db', 'warehouse'));
    await save('', orgYaml('app_db', ['app_db']));
    expect(pinUnsetSavedSql).toHaveBeenCalledTimes(1);
  });

  // The deployment's own org runs unset SQL on the SNOWFLAKE_* env fallback before its first version.
  it("pins to the env fallback when the deployment org's first version names another default", async () => {
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: orgYaml('app_db'), actor: 'a@example.com' });
    expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, SINGLE_ORG_ID, 'warehouse');
  });

  it("pins nothing when the deployment org's first version keeps the env fallback the default", async () => {
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { knowledgeMd: 'Facts.', actor: 'bootstrap:pack' });
    maxVersion = null;
    await seedOrgConfigIfEmpty(SINGLE_ORG_ID, {
      orgYaml: 'warehouse:\n  type: snowflake\n  account: acme-xy12345\n  username: SVC\n  warehouse: WH\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:SF_TOKEN }\n',
      actor: 'a@example.com',
    });
    expect(insertedValues).toHaveLength(2);
    expect(pinUnsetSavedSql).not.toHaveBeenCalled();
  });

  it('pins nothing while the default stays, for a first version, or when the replaced version has no default to pin to', async () => {
    await save(orgYaml('finance'), orgYaml('finance'));
    await save(orgYaml('finance'), orgYaml('finance', ['finance']));
    await save('', '');
    maxVersion = null;
    await seedOrgConfigIfEmpty(ORG, { orgYaml: orgYaml('app_db'), actor: 'a@acme.com' });
    await save('connections: [not, a, map]\n', orgYaml('app_db'));
    expect(insertedValues).toHaveLength(5);
    expect(pinUnsetSavedSql).not.toHaveBeenCalled();
  });

  describe('eval KPIs with no connection', () => {
    // Their reference SQL ran on the default too: pinned with the saved SQL, in the evals.yaml the save stores.
    const evals = `cases:\n  - id: arr\n    question: ARR?\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 1 AS arr" }\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 2", connection: app_db }\n`;
    const pinnedTo = (id: string) => evals.replace('"SELECT 1 AS arr" }', `"SELECT 1 AS arr", connection: ${id} }`);

    it('pins them to the outgoing default in the evals.yaml the save keeps, carried or not', async () => {
      storedEvalsYaml = evals;
      await save(orgYaml('finance'), orgYaml('app_db'));
      expect(insertedValues.findLast((v) => 'evalsYaml' in v)).toMatchObject({ evalsYaml: pinnedTo('finance') });
      // A Config files save of org.yaml carries the latest evals.yaml as it is.
      await saveOrgConfigIfLatest(ORG, { orgYaml: orgYaml('app_db'), evalsYaml: evals, actor: 'a@acme.com' }, 3);
      expect(insertedValues.findLast((v) => 'evalsYaml' in v)).toMatchObject({ evalsYaml: pinnedTo('finance') });
    });

    // Then counted by the drop/retype guard, as pinned saved SQL is: a retype or drop of that default is refused, naming them.
    it('refuses a save that retypes or drops the default it pins them to, naming them', async () => {
      storedEvalsYaml = evals;
      const cases = [
        [orgYaml('finance', ['finance']), soleDefault('app_db', 'finance'), 'connection "finance", which this org.yaml makes PostgreSQL'],
        [soleDefault('finance', 'warehouse'), '', 'connection "warehouse", which this org.yaml no longer has'],
      ] as const;
      for (const [from, to, why] of cases) {
        const err = await save(from, to).catch((e) => e);
        expect(err).toBeInstanceOf(OrgConfigError);
        expect((err as OrgConfigError).issues).toEqual([expect.objectContaining({ file: 'org.yaml', message: expect.stringContaining(`1 eval case in evals.yaml ("arr") runs its reference SQL on ${why}`) })]);
      }
      expect(insertedValues).toEqual([]);
    });

    // They grade on a default of any engine: moved off a PostgreSQL default, they stay pinned there with the saved SQL.
    it('pins them to an outgoing default of another engine, and refuses retyping it', async () => {
      storedEvalsYaml = evals;
      await save(orgYaml('app_db'), orgYaml('finance'));
      expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, ORG, 'app_db');
      expect(insertedValues.findLast((v) => 'evalsYaml' in v)).toMatchObject({ evalsYaml: pinnedTo('app_db') });
      insertedValues.length = 0;
      const err = await save(soleDefault('app_db', 'warehouse'), soleDefault('finance', 'warehouse')).catch((e) => e);
      expect(err).toBeInstanceOf(OrgConfigError);
      expect((err as OrgConfigError).issues).toEqual([expect.objectContaining({ file: 'org.yaml', message: expect.stringContaining('1 eval case in evals.yaml ("arr") runs its reference SQL on connection "warehouse"') })]);
      expect(insertedValues).toEqual([]);
    });

    // Pinned there, SQL only Snowflake reads would be checked as PostgreSQL by every later save of the file, and refuse it.
    it("leaves one whose SQL isn't a query in the outgoing default's dialect, so later saves still go through", async () => {
      const file = evals.replace('"SELECT 2", connection: app_db }', `${JSON.stringify("SELECT 'it\\'s' AS seats")} }`);
      storedEvalsYaml = file;
      await save(orgYaml('app_db'), orgYaml('finance'));
      const stored = file.replace('"SELECT 1 AS arr" }', '"SELECT 1 AS arr", connection: app_db }');
      expect(insertedValues.findLast((v) => 'evalsYaml' in v)).toMatchObject({ evalsYaml: stored });
      // A Config files save of another file carries it, and is validated against it in full.
      storedOrgYaml = orgYaml('finance');
      storedEvalsYaml = stored;
      const knowledge = { orgYaml: orgYaml('finance'), knowledgeMd: 'Seats are billed monthly.', actor: 'a@acme.com' };
      expect((await saveOrgConfigIfLatest(ORG, { ...knowledge, evalsYaml: stored }, 3))?.version).toBe(4);
      const pinned = stored.replace(`AS seats" }`, 'AS seats", connection: app_db }');
      const err = await saveOrgConfigIfLatest(ORG, { ...knowledge, evalsYaml: pinned }, 3).catch((e) => e);
      expect(err).toBeInstanceOf(OrgConfigError);
      expect((err as OrgConfigError).issues).toEqual([expect.objectContaining({ file: 'evals.yaml', path: 'cases[0].expect.kpis[1].referenceSql', message: expect.stringContaining('PostgreSQL SQL') })]);
    });

    it('records a pin for the pack sync, and a pin a pack save carries', async () => {
      const pin = (target: string | null, pinnedFrom: number) => ({ orgId: ORG, actorEmail: 'a@acme.com', action: 'org_config.evals_pin', target, metadata: { pinnedFrom, version: 4 } });
      storedEvalsYaml = evals;
      await save(orgYaml('finance'), orgYaml('app_db'));
      expect(insertedValues.at(-1)).toEqual(pin('finance', 3));
      // Nothing pinned, nothing recorded.
      insertedValues.length = 0;
      await save(orgYaml('finance'), orgYaml('finance').replace('label: App', 'label: App tables'));
      expect(insertedValues).toHaveLength(1);
      // The pack sync keeping a pinned file: recorded again, from the same version, with no connection of its own.
      storedEvalsYaml = pinnedTo('finance');
      insertedValues.length = 0;
      storedOrgYaml = orgYaml('app_db');
      await saveOrgConfigIfLatest(ORG, { orgYaml: orgYaml('finance'), evalsYaml: pinnedTo('finance'), evalsPinnedFrom: 2, actor: 'a@acme.com' }, 3);
      expect(insertedValues.at(-1)).toEqual(pin(null, 2));
      // Not when the save changes evals.yaml.
      insertedValues.length = 0;
      await saveOrgConfigIfLatest(ORG, { orgYaml: orgYaml('finance'), evalsYaml: evals, evalsPinnedFrom: 2, actor: 'a@acme.com' }, 3);
      expect(insertedValues).toEqual([expect.objectContaining({ evalsYaml: evals })]);
    });

    it('leaves them while the default stays, and takes an evals.yaml the save changes as written', async () => {
      storedEvalsYaml = evals;
      // An org.yaml change that keeps every connection, so no guard refuses it.
      await save(orgYaml('finance'), orgYaml('finance').replace('label: App', 'label: App tables'));
      expect(insertedValues.at(-1)).toMatchObject({ evalsYaml: evals });
      const edited = evals.replace('ARR?', 'What is ARR?');
      maxVersion = 3;
      await saveOrgConfigIfLatest(ORG, { orgYaml: orgYaml('app_db'), evalsYaml: edited, actor: 'a@acme.com' }, 3);
      expect(insertedValues.at(-1)).toMatchObject({ evalsYaml: edited });
      // Before the first version there are no cases to pin: the file is the first version's own.
      maxVersion = null;
      await seedOrgConfigIfEmpty(SINGLE_ORG_ID, { orgYaml: orgYaml('app_db'), evalsYaml: evals, actor: 'a@example.com' });
      expect(pinUnsetSavedSql).toHaveBeenLastCalledWith(SAVE_TX, SINGLE_ORG_ID, 'warehouse');
      expect(insertedValues.at(-1)).toMatchObject({ evalsYaml: evals });
    });
  });

  it('rolls the save back when the pin fails', async () => {
    pinUnsetSavedSql.mockRejectedValueOnce(new Error('deadlock'));
    await expect(save(orgYaml('finance'), orgYaml('app_db'))).rejects.toThrow('deadlock');
    expect(invalidateOrgConfigCache).not.toHaveBeenCalled();
  });

  // Until it commits, unset SQL over a default that isn't Snowflake is the Snowflake SQL it pins.
  describe('before the one-time pin has committed', () => {
    beforeEach(() => {
      step.hasRun = false;
    });

    it('pins it as the step would, not to the outgoing default of another engine', async () => {
      // The step would then see a Snowflake default and skip the org: an app_db pin would be permanent.
      olderOrgYamls = [orgYaml('finance')];
      await save(orgYaml('app_db'), orgYaml('finance'));
      expect(pinUnsetSavedSql).toHaveBeenCalledTimes(2);
      // Where it last ran, still a Snowflake connection in the version this save replaces.
      expect(pinUnsetSavedSql).toHaveBeenNthCalledWith(1, SAVE_TX, ORG, 'finance');
      // What follows finds nothing left unset (the real pin sets only rows with no connection).
      expect(pinUnsetSavedSql).toHaveBeenNthCalledWith(2, SAVE_TX, ORG, 'app_db');
      // No version had a Snowflake default: finance, never one, isn't where it ran.
      olderOrgYamls = [];
      await save(orgYaml('app_db'), orgYaml('finance'));
      expect(pinUnsetSavedSql).toHaveBeenNthCalledWith(3, SAVE_TX, ORG, 'unbound:snowflake:warehouse');
      // A tenant's first version: nothing stored, so no default.
      maxVersion = null;
      await seedOrgConfigIfEmpty(ORG, { orgYaml: orgYaml('finance'), actor: 'a@acme.com' });
      expect(pinUnsetSavedSql).toHaveBeenLastCalledWith(SAVE_TX, ORG, 'unbound:snowflake:warehouse');
    });

    it('pins to an id that never resolves when the org stores `warehouse` as another engine', async () => {
      olderOrgYamls = [soleDefault('finance', 'warehouse')];
      await save(soleDefault('app_db', 'warehouse'), `${soleDefault('app_db', 'warehouse')}${entry.finance}`);
      expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, ORG, 'unbound:snowflake:warehouse');
    });

    // The retype guard can't read the replaced version's connections, so it counts nothing: a bare
    // `warehouse` pin would let this save make `warehouse` Postgres under Snowflake SQL.
    it('pins to an id that never resolves over a version this build cannot read', async () => {
      olderOrgYamls = [soleDefault('finance', 'warehouse')];
      expect(await save('connections: [not, a, map]\n', soleDefault('app_db', 'warehouse'))).not.toBeNull();
      expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, ORG, 'unbound:snowflake:warehouse');
    });

    // Read as false, the save would pin SQL that already follows the default, for good.
    it('fails the save and pins nothing when it cannot read whether the step has run', async () => {
      step.hasRun = new Error('canceling statement due to lock timeout');
      await expect(save(orgYaml('app_db'), orgYaml('finance'))).rejects.toThrow('lock timeout');
      expect(pinUnsetSavedSql).not.toHaveBeenCalled();
      expect(insertedValues).toEqual([]);
    });

    it('leaves a Snowflake default to the usual pin, and the env fallback alone', async () => {
      await save(orgYaml('finance'), orgYaml('app_db'));
      expect(pinUnsetSavedSql).toHaveBeenCalledExactlyOnceWith(SAVE_TX, ORG, 'finance');
      await save('', orgYaml('finance'), SINGLE_ORG_ID);
      expect(pinUnsetSavedSql).toHaveBeenCalledTimes(2);
      expect(pinUnsetSavedSql).toHaveBeenLastCalledWith(SAVE_TX, SINGLE_ORG_ID, 'warehouse');
    });
  });

  // Where the one-time pin sends unset SQL: where it came from, the newest Snowflake default, only
  // while that id is a Snowflake connection; otherwise an id that never resolves.
  describe('legacyUnsetSqlPinTarget', () => {
    const sf = (id: string, flags: { default?: boolean; enabled?: boolean } = {}) =>
      entry.finance.replace('finance:', `${id}:`).replace(/(\n    type: \w+\n)/, `$1${flags.default ? '    default: true\n' : ''}${flags.enabled === false ? '    enabled: false\n' : ''}`);
    const pgDefault = entry.app_db.replace(/(\n    type: \w+\n)/, '$1    default: true\n');
    const v = (...entries: string[]) => ({ orgYaml: entries.length ? `connections:\n${entries.join('')}` : '', semanticYaml: '', knowledgeMd: '', schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
    const unreadable = { orgYaml: 'connections: [not, a, map]\n', semanticYaml: '', knowledgeMd: '', schemaVersion: ORG_CONFIG_SCHEMA_VERSION };

    it('leaves a Snowflake default and the env fallback alone', () => {
      expect(legacyUnsetSqlPinTarget(ORG, [v(sf('finance', { default: true }), entry.app_db)])).toBeUndefined();
      expect(legacyUnsetSqlPinTarget(SINGLE_ORG_ID, [])).toBeUndefined();
      expect(legacyUnsetSqlPinTarget(SINGLE_ORG_ID, [v()])).toBeUndefined();
    });

    it('pins to the newest Snowflake default while it is a Snowflake connection, enabled or not', () => {
      // Two Snowflake connections: finance was the default it ran on, not warehouse.
      expect(legacyUnsetSqlPinTarget(ORG, [v(pgDefault, sf('finance'), sf('warehouse')), v(sf('finance', { default: true }), sf('warehouse'))])).toEqual({ id: 'finance', ranOn: 'finance' });
      expect(
        legacyUnsetSqlPinTarget(ORG, [v(pgDefault, sf('finance'), sf('warehouse')), v(sf('warehouse', { default: true }), sf('finance')), v(sf('finance', { default: true }))]),
      ).toEqual({ id: 'warehouse', ranOn: 'warehouse' });
      expect(legacyUnsetSqlPinTarget(ORG, [v(pgDefault, sf('finance', { enabled: false })), v(sf('finance', { default: true }))])).toEqual({ id: 'finance', ranOn: 'finance' });
      // The deployment org's first database takes over the env fallback as `warehouse`.
      expect(legacyUnsetSqlPinTarget(SINGLE_ORG_ID, [v(pgDefault, sf('warehouse'))])).toEqual({ id: 'warehouse', ranOn: 'warehouse' });
    });

    it('pins to an unbound id when that connection is now another engine or gone, even with another Snowflake connection live', () => {
      const retyped = entry.app_db.replace('app_db:', 'finance:').replace(/(\n    type: \w+\n)/, '$1    default: true\n');
      expect(legacyUnsetSqlPinTarget(ORG, [v(retyped), v(sf('finance', { default: true }))])).toEqual({ id: 'unbound:snowflake:finance', ranOn: 'finance' });
      expect(legacyUnsetSqlPinTarget(ORG, [v(pgDefault, sf('warehouse')), v(sf('finance', { default: true }), sf('warehouse'))])).toEqual({
        id: 'unbound:snowflake:finance',
        ranOn: 'finance',
      });
      // A tenant that deleted its last connection.
      expect(legacyUnsetSqlPinTarget(ORG, [v(), v(sf('warehouse', { default: true }))])).toEqual({ id: 'unbound:snowflake:warehouse', ranOn: 'warehouse' });
      expect(legacyUnsetSqlPinTarget(SINGLE_ORG_ID, [v(pgDefault)])).toEqual({ id: 'unbound:snowflake:warehouse', ranOn: 'warehouse' });
    });

    it('pins to an unbound `warehouse` when no Snowflake default it ran on is known', () => {
      const none = { id: 'unbound:snowflake:warehouse', ranOn: null };
      expect(legacyUnsetSqlPinTarget(ORG, [])).toEqual(none);
      // finance is live Snowflake but was never the default.
      expect(legacyUnsetSqlPinTarget(ORG, [v(pgDefault, sf('finance'))])).toEqual(none);
      // What stood before a version this build can't read says nothing of where it ran after.
      expect(legacyUnsetSqlPinTarget(ORG, [v(pgDefault, sf('finance')), unreadable, v(sf('finance', { default: true }))])).toEqual(none);
      expect(legacyUnsetSqlPinTarget(ORG, [unreadable, v(sf('finance', { default: true }))])).toEqual(none);
    });
  });
});
