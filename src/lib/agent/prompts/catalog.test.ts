import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

vi.mock('@/lib/db/pg-notify', () => ({ subscribeToOrgConfigChanges: () => {} }));

// The org config store, in memory: every org's latest saved version.
let latest: { version: number; orgYaml: string; semanticYaml: string; knowledgeMd: string } | null = null;
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: async () => latest && { schemaVersion: 1, ...latest },
}));

const { getPromptConfig, invalidateOrgConfigCache } = await import('@/lib/org-config/current');
const { getCatalogScope } = await import('@/lib/org-config/catalog');
const { usesDeploymentSettings } = await import('@/lib/orgs/platform');
const { ALL_CONNECTOR_TYPES } = await import('../connectors/registry');
const { certificationReviewSystemPrompt } = await import('../certification-prompt');
const { dashboardDrilldownSystemPrompt, dashboardSystemPrompt } = await import('../dashboard-prompt');
const { analyticsSystemPrompt } = await import('./chat');
const { marts, promptCatalogScope } = await import('./catalog');
const { withPickedConnections } = await import('@/lib/warehouse/run-connections');

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

/** Every mode prompt that names the catalog, rendered as run.ts renders it for `orgId`. */
async function modePrompts(orgId: string): Promise<string[]> {
  const cfg = await getPromptConfig(orgId);
  const deploymentEnv = usesDeploymentSettings(orgId);
  return [
    analyticsSystemPrompt(cfg, ALL_CONNECTOR_TYPES, deploymentEnv),
    dashboardDrilldownSystemPrompt(cfg, ALL_CONNECTOR_TYPES, deploymentEnv),
    dashboardSystemPrompt(cfg, ALL_CONNECTOR_TYPES, deploymentEnv),
    certificationReviewSystemPrompt(cfg, ALL_CONNECTOR_TYPES, deploymentEnv),
  ];
}

describe('the catalog scope a prompt names', () => {
  beforeEach(() => {
    // An answer surface and no warehouse section, on a deployment whose env names a connection.
    latest = {
      version: 1,
      orgYaml: 'catalog:\n  answerSurface:\n    database: ANALYTICS\n    schemas: [CORE, FINANCE]\n',
      semanticYaml: '',
      knowledgeMd: '',
    };
    invalidateOrgConfigCache();
    vi.stubEnv('SNOWFLAKE_DATABASE', 'ANALYTICS');
    vi.stubEnv('SNOWFLAKE_SCHEMA', 'DEPLOYMENT_SCHEMA');
  });
  afterEach(() => vi.unstubAllEnvs());

  it("never takes another org's bare-name schema from the deployment env", async () => {
    const cfg = await getPromptConfig(OTHER_ORG);
    expect(marts(cfg)).toBeDefined();
    expect(promptCatalogScope(cfg, usesDeploymentSettings(OTHER_ORG))).toEqual(await getCatalogScope(OTHER_ORG));
    for (const prompt of await modePrompts(OTHER_ORG)) {
      expect(prompt).not.toContain('DEPLOYMENT_SCHEMA');
      expect(prompt).toContain("The connection's default schema is `CORE`, so a bare name only ever resolves there.");
    }
  });

  it("names the first pick's own scope in a chat that left the org's default out, as its check does", async () => {
    const snowflake = (id: string, extra: string) => `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} warehouse.\n${extra}    account: a\n    username: u\n    warehouse: w\n    database: ${id.toUpperCase()}\n    schema: REPORTING\n    auth: { mode: pat, secretRef: secret:SF }\n`;
    const answerCatalog = '    answerCatalog:\n      answerSurface: { database: OPS, schemas: [REPORTING, FINANCE] }\n';
    latest = { ...latest!, orgYaml: `${latest!.orgYaml}connections:\n${snowflake('finance', '    default: true\n')}${snowflake('ops', answerCatalog)}` };
    invalidateOrgConfigCache();
    const cfg = withPickedConnections(await getPromptConfig(OTHER_ORG), ['ops']);
    expect(promptCatalogScope(cfg, false)).toEqual(await getCatalogScope(OTHER_ORG, 'ops'));
    expect(marts(cfg)).toMatchObject({ database: 'OPS', start: 'ops.reporting.*' });
    expect(analyticsSystemPrompt(cfg, ALL_CONNECTOR_TYPES, false)).toContain("The connection's default schema is `REPORTING`, so a bare name only ever resolves there.");
  });

  it("takes the deployment org's from its env, as its tools do", async () => {
    const cfg = await getPromptConfig(SINGLE_ORG_ID);
    expect(promptCatalogScope(cfg, usesDeploymentSettings(SINGLE_ORG_ID))).toEqual(await getCatalogScope(SINGLE_ORG_ID));
    for (const prompt of await modePrompts(SINGLE_ORG_ID)) {
      expect(prompt).toContain("The connection's default schema is `DEPLOYMENT_SCHEMA`, so a bare name only ever resolves there.");
    }
  });
});
