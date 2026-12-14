import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import type { OrgYaml } from '@/lib/org-config/schema';
import { builderTools, certificationReviewTools, chatTools, dashboardTools, ALL_CONNECTOR_TYPES, CONNECTORS } from './registry';
import { connectorSettings } from './settings';
import type { ConnectorType } from './types';

// The build's pack connectors are a neutral pack's (example-db), whatever pack it compiles in.
vi.mock('@org-pack/connectors', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('@org-pack/connector-prompts', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('#org-pack/connector-config', () => import('@/lib/org-config/__fixtures__/example-pack'));

const ORG = SINGLE_ORG_ID;
// Another org, for what reads the org's own store: SINGLE_ORG_ID is also the
// default org, so a dropped org id would pass with it.
const ORG_A = '00000000-0000-0000-0000-0000000000a1';

// The stored org.yaml sections, each a value or the error its getter throws
// (as getOrgSection does); undefined = nothing saved.
let stored: { [K in keyof OrgYaml]?: OrgYaml[K] | Error } | undefined;
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (_orgId: string, name: keyof OrgYaml) => {
    const section = stored?.[name];
    if (section instanceof Error) throw section;
    return section;
  },
}));
const orgSections = (orgYaml: string) => parseOrgConfigFiles({ orgYaml }).org;
const invalid = (path: string) => new OrgConfigError([{ file: 'org.yaml', path, message: 'Required' }]);
const resolveSecretRef = vi.fn(async (ref: string) => `value-of-${ref}`);
vi.mock('@/lib/org-config/secrets', () => ({ resolveSecretRef }));

const { enabledConnectors, isToolEnabled, loadConnectorSetup } = await import('./setup');

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../../${rel}`, import.meta.url)), 'utf8');
const EXAMPLE_PACK_DIR = 'src/lib/org-config/__fixtures__/packs';

// Every env var a connector's env fallback checks.
const CONNECTOR_ENV = [
  'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'LINEAR_API_KEY', 'SENTRY_PAT',
  'FRONT_TOOL_CALL_TOKEN', 'MINTLIFY_TOKEN', 'MINTLIFY_PRODUCT_ID', 'INCIDENT_IO_API_KEY', 'STRIPE_RESTRICTED_KEY',
  'EXAMPLE_DB_URL', 'ANSWER_SURFACE_DATABASE', 'ANSWER_SURFACE_SCHEMAS',
  'SNOWFLAKE_ACCOUNT', 'SNOWFLAKE_USERNAME', 'SNOWFLAKE_TOKEN', 'SNOWFLAKE_PASSWORD',
];

// What a fresh install with nothing configured runs with: the SQL tools (kept
// on until warehouse setup gates them), charts, Python, the web fetch, the
// research second opinions, and the dashboard, certification and builder tools.
const BUILT_IN = ['snowflake', 'charts', 'python', 'research', 'web', 'dashboard', 'certification', 'workflow-builder', 'paper'];

beforeEach(() => {
  stored = undefined;
  for (const name of CONNECTOR_ENV) vi.stubEnv(name, '');
  resolveSecretRef.mockClear();
});

afterEach(() => vi.unstubAllEnvs());

describe('enabledConnectors', () => {
  it('with nothing configured, turns on only the built-in connectors', async () => {
    expect([...(await enabledConnectors(undefined, true))].sort()).toEqual([...BUILT_IN].sort());
  });

  it('with nothing configured, the model sees the Snowflake, chart, Python, web, research, paper and dashboard tools only', async () => {
    const enabled = await enabledConnectors(undefined, true);
    // Of the paper tools, chat gets reading, editing and saving the chat as a paper (CHAT_PAPER_TOOLS); a paper's own chat gets the rest.
    expect(chatTools(enabled).map((t) => t.name)).toEqual([
      'list_tables',
      'describe_table',
      'run_sql',
      'generate_chart',
      'execute_python',
      'review_analysis',
      'deep_research',
      'fetch_url',
      'read_paper',
      'edit_paper',
      'save_chat_as_paper',
    ]);
    expect(dashboardTools(enabled).map((t) => t.name)).toEqual([
      'list_tables',
      'describe_table',
      'run_sql',
      'review_analysis',
      'deep_research',
      'fetch_url',
      'add_dashboard_widget',
      'update_dashboard_widget',
      'remove_dashboard_widget',
      'validate_dashboard_widgets',
      'set_dashboard_filters',
    ]);
    expect(certificationReviewTools(enabled).map((t) => t.name)).toEqual([
      'list_tables',
      'describe_table',
      'run_sql',
      'submit_certification_review',
    ]);
    expect(builderTools(enabled).map((t) => t.name)).not.toContain('get_metrics_docs');
  });

  it('with nothing stored, turns on the integrations whose env is set (today\'s behaviour)', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'lin_x');
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts');
    const enabled = await enabledConnectors(undefined, true);
    expect(enabled.has('linear')).toBe(true);
    expect(enabled.has('scoping')).toBe(true);
    expect(enabled.has('sentry')).toBe(false);
  });

  it('with a stored config, only its enabled integrations, whatever the env', async () => {
    for (const name of CONNECTOR_ENV) vi.stubEnv(name, 'set');
    const enabled = await enabledConnectors(
      orgSections('integrations:\n  linear:\n    apiKeyRef: secret:L\n  sentry:\n    enabled: false\n'),
      true,
    );
    // Mintlify, with no section, follows its env this release (see connectors/mintlify.ts).
    expect([...enabled].filter((c) => !BUILT_IN.includes(c)).sort()).toEqual(['linear', 'mintlify', 'scoping']);
  });

  // dbt lineage is off too: the pack sets no dbt manifest source.
  // GitHub too: the pack has no github section, and it has no env fallback.
  it("turns on every connector for a full pack but Sentry, the pack connector without its section, Stripe, dbt lineage, GitHub, Bolt and MCP servers, with Mintlify on its env", async () => {
    const orgYaml = read(`${EXAMPLE_PACK_DIR}/example/org.yaml`);
    const pack = orgSections(orgYaml);
    const off = ['sentry', 'example-db', 'stripe', 'dbt-lineage', 'github', 'bolt', 'mcp'];
    expect([...(await enabledConnectors(pack, true))].sort()).toEqual([...ALL_CONNECTOR_TYPES].filter((c) => c !== 'mintlify' && !off.includes(c)).sort());
    vi.stubEnv('MINTLIFY_TOKEN', 'mint_x');
    vi.stubEnv('MINTLIFY_PRODUCT_ID', 'proj_x');
    // The pack's lack of a section wins over the env.
    vi.stubEnv('SENTRY_PAT', 'sntrys_x');
    vi.stubEnv('EXAMPLE_DB_URL', 'postgres://x');
    expect([...(await enabledConnectors(pack, true))].sort()).toEqual([...ALL_CONNECTOR_TYPES].filter((c) => !off.includes(c)).sort());
    // Its section turns the pack connector on (integrations is the last section of its org.yaml).
    const withExampleDb = orgSections(`${orgYaml}  exampleDb:\n    connectionStringRef: env:EXAMPLE_DB_URL\n`);
    expect((await enabledConnectors(withExampleDb, true)).has('example-db' as ConnectorType)).toBe(true);
  });

  it('leaves Mintlify to its env while a stored config has no mintlify section, never past enabled: false', async () => {
    vi.stubEnv('MINTLIFY_TOKEN', 'mint_x');
    vi.stubEnv('MINTLIFY_PRODUCT_ID', 'proj_x');
    expect((await enabledConnectors(orgSections('integrations: {}\n'), true)).has('mintlify')).toBe(true);
    const off = orgSections('integrations:\n  mintlify:\n    enabled: false\n');
    expect((await enabledConnectors(off, true)).has('mintlify')).toBe(false);
    vi.stubEnv('MINTLIFY_PRODUCT_ID', '');
    expect((await enabledConnectors(orgSections('integrations: {}\n'), true)).has('mintlify')).toBe(false);
  });
});

describe('loadConnectorSetup', () => {
  it('with nothing saved, has no config and follows the env', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'lin_x');
    const setup = await loadConnectorSetup(ORG);
    expect(setup.config).toBeUndefined();
    expect(setup.enabled.has('linear')).toBe(true);
  });

  it('reads the stored connector sections', async () => {
    const org = orgSections('integrations:\n  front:\n    tokenRef: secret:FRONT\n    inboxIds: [inb_1]\n');
    stored = org;
    const setup = await loadConnectorSetup(ORG);
    expect(setup.config).toEqual({ integrations: org.integrations, warehouse: undefined, catalog: org.catalog });
    expect(setup.enabled.has('front')).toBe(true);
    expect(setup.enabled.has('linear')).toBe(false);
  });

  it('resolves each secret once per setup, and retries one that failed', async () => {
    const setup = await loadConnectorSetup(ORG_A);
    expect(await setup.secrets('secret:A')).toBe('value-of-secret:A');
    expect(await setup.secrets('secret:A')).toBe('value-of-secret:A');
    expect(resolveSecretRef).toHaveBeenCalledTimes(1);
    expect(resolveSecretRef).toHaveBeenCalledWith('secret:A', ORG_A);

    resolveSecretRef.mockRejectedValueOnce(new Error('no org secret named "B"'));
    await expect(setup.secrets('secret:B')).rejects.toThrow('no org secret named "B"');
    expect(await setup.secrets('secret:B')).toBe('value-of-secret:B');

    // A new setup (the next run) reads the store again, so a rotated secret applies.
    await (await loadConnectorSetup(ORG_A)).secrets('secret:A');
    expect(resolveSecretRef).toHaveBeenCalledTimes(4);
  });

  it('rejects when the stored integrations do not validate, rather than falling back to env', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'lin_x');
    stored = { ...orgSections(''), integrations: invalid('integrations.linear.apiKeyRef') };
    await expect(loadConnectorSetup(ORG)).rejects.toThrow(OrgConfigError);
  });

  it('reads an invalid warehouse or catalog as unset, rather than taking every connector off', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts');
    const org = orgSections('integrations:\n  linear:\n    apiKeyRef: secret:L\ncatalog:\n  answerSurface:\n    database: DB\n    schemas: [S]\n');
    stored = { ...org, warehouse: invalid('warehouse.account'), catalog: invalid('catalog.answerSurface') };
    const setup = await loadConnectorSetup(ORG);
    expect(setup.config?.warehouse).toBeUndefined();
    expect(setup.config?.catalog).toBeUndefined();
    expect(setup.enabled.has('linear')).toBe(true);
    // The scope check falls back to ANSWER_SURFACE_* rather than the invalid answer surface.
    expect(setup.enabled.has('scoping')).toBe(true);
  });
});

describe("loadConnectorSetup for another org than the deployment's", () => {
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

  it('with nothing saved, turns on only the built-in connectors, whatever the env and the pack', async () => {
    for (const name of CONNECTOR_ENV) vi.stubEnv(name, 'set');
    vi.stubEnv('QN_PACKS_DIR', EXAMPLE_PACK_DIR);
    vi.stubEnv('ORG_CONFIG_PACK', 'example');
    const setup = await loadConnectorSetup(OTHER_ORG);
    expect([...setup.enabled].sort()).toEqual([...BUILT_IN].sort());
    expect(setup.config).toEqual({ integrations: orgSections('').integrations });
    expect(setup.deploymentEnv).toBe(false);
  });

  it("never hands a tool the env settings, so the deployment's connector secrets are never read", async () => {
    for (const name of CONNECTOR_ENV) vi.stubEnv(name, 'set');
    const setup = await loadConnectorSetup(OTHER_ORG);
    expect(() => connectorSettings(setup, 'linear')).toThrow('The linear integration is not enabled in the org config');
    // Even a setup built without config, as no caller should for this org.
    expect(() => connectorSettings({ ...setup, config: undefined }, 'sentry')).toThrow('not enabled');
  });

  it('with a stored config, only its own integrations: Mintlify, SQL and scope checks ignore the env too', async () => {
    for (const name of CONNECTOR_ENV) vi.stubEnv(name, 'set');
    stored = orgSections('integrations:\n  linear:\n    apiKeyRef: secret:L\n');
    const setup = await loadConnectorSetup(OTHER_ORG);
    expect([...setup.enabled].filter((c) => !BUILT_IN.includes(c)).sort()).toEqual(['linear']);
    expect(connectorSettings(setup, 'linear')).toMatchObject({ source: 'org-config', config: { apiKeyRef: 'secret:L' } });
    // The deployment's own org keeps the Mintlify rollout and the ANSWER_SURFACE_* scope check.
    expect([...(await loadConnectorSetup(SINGLE_ORG_ID)).enabled].filter((c) => !BUILT_IN.includes(c)).sort()).toEqual(['linear', 'mintlify', 'scoping']);
  });

  it('reports the SQL connector ok for a connections-only org with a Snowflake default, as for warehouse', async () => {
    for (const name of CONNECTOR_ENV) vi.stubEnv(name, 'set');
    const settings = 'account: a, username: u, warehouse: w, database: d, schema: s, auth: { mode: pat, secretRef: "secret:T" }';
    const snowflake = (deploymentEnv: boolean) =>
      loadConnectorSetup(deploymentEnv ? SINGLE_ORG_ID : OTHER_ORG).then((s) => CONNECTORS.find((c) => c.type === 'snowflake')!.health(s.config, s.deploymentEnv));
    stored = orgSections(`warehouse: { type: snowflake, ${settings} }`);
    const legacy = [await snowflake(true), await snowflake(false)];
    expect(legacy).toEqual([{ status: 'ok', source: 'org-config' }, { status: 'ok', source: 'org-config' }]);
    stored = orgSections(`connections: { finance: { type: snowflake, label: F, default: true, ${settings} } }`);
    expect([await snowflake(true), await snowflake(false)]).toEqual(legacy);
    // Another engine as the default: unconfigured, never the SNOWFLAKE_* env.
    stored = orgSections('connections: { app: { type: postgres, label: A, default: true, host: h.example.com, database: d, user: u, schemas: [public], auth: { mode: password, secretRef: "secret:P" } } }');
    expect(await snowflake(true)).toEqual({ status: 'unconfigured', source: 'org-config' });
  });

  it('offers the scope check on a default of another engine with catalog.answerSurface, never from the ANSWER_SURFACE_* env', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'MARTS');
    const surface = 'catalog:\n  answerSurface:\n    database: DB\n    schemas: [S]\n';
    const postgres = 'connections: { app: { type: postgres, label: A, default: true, host: h.example.com, database: d, user: u, schemas: [public], auth: { mode: password, secretRef: "secret:P" } } }\n';
    const snowflake = 'connections: { finance: { type: snowflake, label: F, default: true, account: a, username: u, warehouse: w, database: d, schema: s, auth: { mode: pat, secretRef: "secret:T" } } }\n';
    expect((await enabledConnectors(orgSections(`${surface}${postgres}`), true)).has('scoping')).toBe(true);
    expect((await enabledConnectors(orgSections(`${surface}${snowflake}`), true)).has('scoping')).toBe(true);
    const scoping = CONNECTORS.find((c) => c.type === 'scoping')!;
    expect(await scoping.health(orgSections(postgres), true)).toEqual({ status: 'unconfigured', source: 'org-config', missing: ['catalog.answerSurface'] });
    // A Snowflake default still falls back to the env.
    expect(await scoping.health(orgSections(snowflake), true)).toEqual({ status: 'ok', source: 'env' });
  });

  it('reports the SQL and scope-check connectors unconfigured without their own sections', async () => {
    for (const name of CONNECTOR_ENV) vi.stubEnv(name, 'set');
    const sections = orgSections('');
    const health = Object.fromEntries(await Promise.all(CONNECTORS.map(async (c) => [c.type, await c.health(sections, false)] as const)));
    expect(health.snowflake).toEqual({ status: 'unconfigured', source: 'org-config' });
    expect(health.scoping).toEqual({ status: 'unconfigured', source: 'org-config' });
    expect(health.mintlify).toEqual({ status: 'unconfigured', source: 'org-config' });
    expect(Object.entries(health).filter(([, h]) => h.source === 'env').map(([t]) => t)).toEqual([]);
    const none = Object.fromEntries(await Promise.all(CONNECTORS.map(async (c) => [c.type, await c.health(undefined, false)] as const)));
    // The pack's connectors (packs/<pack>/connectors) take the flag too, now that it is required.
    expect(Object.entries(none).filter(([, h]) => h.source === 'env').map(([t]) => t).sort()).toEqual([]);
  });
});

describe('isToolEnabled', () => {
  it('is whether the tool\'s connector is on', () => {
    const setup = { config: undefined, deploymentEnv: true, secrets: resolveSecretRef, enabled: new Set(['linear'] as const) };
    expect(isToolEnabled(setup, 'list_linear_issues')).toBe(true);
    expect(isToolEnabled(setup, 'query_example_db')).toBe(false);
    expect(isToolEnabled(setup, 'not_a_tool')).toBe(false);
  });
});
