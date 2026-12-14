import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import type { ConnectorSetup } from '@/lib/agent/connectors/types';
import type { LlmProviderConfig } from '@/lib/agent/provider-config';
import type { WarehouseSection } from '@/lib/org-config/warehouse';
import type { CheckDataAvailabilityCtx } from '@/lib/agent/tools/scoping';

type Audit = typeof import('@/lib/dashboards/certification-audit');

// Every helper that falls back to the deployment's env takes the org
// (or the deployment-env flag) as a required argument, so a caller that leaves
// it out doesn't compile, and one that loses it at runtime throws before any
// env is read.

const getOrgSection = vi.fn(async () => undefined);
vi.mock('@/lib/org-config/current', () => ({ getOrgSection }));

// Imported up front: the connector registry is slow to load under a full parallel run.
const { usesDeploymentSettings } = await import('./platform');
const { agentRunModel, buildAnthropicClient, resolveLlmProviderConfig } = await import('@/lib/agent/provider-config');
const { classifierModel } = await import('@/lib/agent/route-classifier');
const { loadConnectorSetup } = await import('@/lib/agent/connectors/setup');

// Never called: tsc checks each line errors. A default put back leaves its
// expect-error directive unused, which fails the typecheck.
async function orglessCallsDoNotCompile(m: {
  setup: typeof import('@/lib/agent/connectors/setup');
  health: typeof import('@/lib/agent/connectors/health');
  connector: import('@/lib/agent/connectors/types').Connector;
  provider: typeof import('@/lib/agent/provider-config');
  store: typeof import('@/lib/org-config/store');
  resolve: typeof import('@/lib/warehouse/adapters/snowflake/resolve');
  testConnection: typeof import('@/lib/warehouse/adapters/snowflake/test-connection');
  auth: typeof import('@/lib/auth/config');
  warehouse: typeof import('@/lib/org-config/warehouse');
  catalog: typeof import('@/lib/org-config/catalog');
  dbt: typeof import('@/lib/org-config/dbt');
  checkSettings: typeof import('@/lib/agent/connectors/check-settings');
  scoping: typeof import('@/lib/agent/tools/scoping');
  audit: Audit;
  section: WarehouseSection;
  widget: Parameters<Audit['proposalProblems']>[0];
  proposal: Parameters<Audit['proposalProblems']>[1];
  scope: Parameters<Audit['proposalProblems']>[3];
}) {
  // @ts-expect-error the org is required
  await m.setup.loadConnectorSetup();
  // @ts-expect-error the flag is required
  await m.setup.enabledConnectors(undefined);
  // @ts-expect-error the flag is required
  m.health.configOrEnvHealth(undefined, 'linear', () => []);
  // @ts-expect-error the flag is required
  await m.connector.health(undefined);
  // @ts-expect-error the flag is required
  const setup: ConnectorSetup = { config: undefined, secrets: async () => '', enabled: new Set() };
  // @ts-expect-error the org is required
  await m.provider.getLlmProviderConfig();
  // @ts-expect-error the org is required
  m.provider.resolveLlmProviderConfig(undefined);
  // @ts-expect-error the org is required
  const llm: LlmProviderConfig = { ...m.provider.resolveLlmProviderConfig(undefined, SINGLE_ORG_ID), orgId: undefined };
  // @ts-expect-error the org is required
  await m.store.getLatestOrgConfigVersion();
  // @ts-expect-error the org is required
  await m.resolve.getDefaultCredentials();
  // @ts-expect-error the flag is required
  m.resolve.warehouseConnectionId(undefined);
  // @ts-expect-error the org is required
  await m.testConnection.testWarehouseConnection(m.section);
  // @ts-expect-error the sign-in org is passed explicitly
  await m.auth.getAuthSettings();
  // @ts-expect-error the sign-in org is passed explicitly
  await m.auth.getAllowedEmailDomains();
  // @ts-expect-error the flag is required
  m.warehouse.resolveWarehouseSettings(undefined);
  // @ts-expect-error the flag is required
  m.catalog.resolveCatalogScope(undefined);
  // @ts-expect-error the flag is required
  m.dbt.dbtRepo(undefined);
  // @ts-expect-error the flag is required
  m.dbt.dbtCredentials(undefined);
  // @ts-expect-error the flag is required
  await m.checkSettings.checkConnectorSettings('front', {}, { connectors: [], secretProblem: async () => null });
  // @ts-expect-error the org's scope is required
  m.scoping.getMartsConfig();
  // @ts-expect-error the org's scope is required
  const ctx: CheckDataAvailabilityCtx = { runShow: async () => [] };
  // @ts-expect-error the org's scope is required
  m.audit.classifyTable(['T']);
  // @ts-expect-error the org's scope is required
  m.audit.extractTableRefs('select 1');
  // @ts-expect-error the org's scope is required
  m.audit.proposalProblems(m.widget, m.proposal, []);
  // @ts-expect-error no filter defaults: the scope after them is required
  m.audit.proposalProblems(m.widget, m.proposal, undefined, m.scope);
  return { setup, llm, ctx };
}
void orglessCallsDoNotCompile;

// What an org-less call could reach: the deployment's model overrides, key and connector env.
const DEPLOYMENT_ENV = { AGENT_MODEL: 'env-agent-model', CLASSIFIER_MODEL: 'env-classifier-model', ANTHROPIC_API_KEY: 'env-key', LINEAR_API_KEY: 'env-linear' };

// An org lost on the way: a job payload or eval case that names none, past the types.
const lostOrg = (JSON.parse('{}') as { orgId: string }).orgId;

describe('an org-less call at runtime', () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(DEPLOYMENT_ENV)) vi.stubEnv(name, value);
    getOrgSection.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('throws in usesDeploymentSettings, where every env fallback is decided', () => {
    expect(() => usesDeploymentSettings(lostOrg)).toThrow(TypeError);
    expect(() => usesDeploymentSettings(null as unknown as string)).toThrow(TypeError);
  });

  it("never gets the deployment's model overrides or key", async () => {
    const orgless = { ...resolveLlmProviderConfig(undefined, SINGLE_ORG_ID), orgId: lostOrg };
    expect(() => agentRunModel(undefined, orgless)).toThrow(TypeError);
    expect(() => classifierModel(orgless)).toThrow(TypeError);
    await expect(buildAnthropicClient(orgless)).rejects.toThrow(TypeError);
    // The deployment's own org, named, still gets them.
    const own = resolveLlmProviderConfig(undefined, SINGLE_ORG_ID);
    expect(agentRunModel(undefined, own)).toBe('env-agent-model');
    expect(classifierModel(own)).toBe('env-classifier-model');
  });

  it("never gets the deployment's connector env, and reads nothing first", async () => {
    await expect(loadConnectorSetup(lostOrg)).rejects.toThrow(TypeError);
    expect(getOrgSection).not.toHaveBeenCalled();
    expect((await loadConnectorSetup(SINGLE_ORG_ID)).enabled.has('linear')).toBe(true);
  });
});
