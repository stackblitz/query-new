import { dbtManifestSource, dbtSection } from '@/lib/org-config/dbt';
import { getDbtManifest } from '../tools/github';
import { executeGetModelLineage, getModelLineageSchema, modelLineageTools } from '../tools/dbt-lineage';
import { dbtConnector } from './dbt';
import { unknownTool, type Connector } from './types';

// get_model_lineage: the dbt connector's repo and credentials plus a
// manifest source (integrations.dbt.manifestArtifact or manifestPath). Its own
// connector so the tool and its prompt text are gated on that source: with
// none configured the tool doesn't exist for the run.
export const dbtLineageConnector: Connector = {
  type: 'dbt-lineage',
  tools: modelLineageTools,
  concurrencySafe: ['get_model_lineage'],
  promptSection: () => undefined,
  async execute(name, toolInput, { orgId }) {
    if (name !== 'get_model_lineage') return unknownTool(name);
    // The manifest is read with the org's dbt repo and credentials.
    if (!orgId) return { type: 'error', error: 'get_model_lineage needs the run\'s org' };
    const args = getModelLineageSchema.parse(toolInput);
    return { type: 'data', data: await executeGetModelLineage(args, () => getDbtManifest(orgId)) };
  },
  // The dbt connector's health, then the manifest source getDbtManifest reads:
  // the stored config's, else (nothing stored) the declared pack's, for the
  // deployment's own org only.
  health: async (stored, deploymentEnv) => {
    const dbt = await dbtConnector.health(stored, deploymentEnv);
    if (dbt.status !== 'ok') return dbt;
    const { getDeclaredPackConfig } = await import('@/lib/org-config/pack');
    const cfg = stored ? { org: { integrations: stored.integrations } } : deploymentEnv ? getDeclaredPackConfig() : undefined;
    return dbtManifestSource(dbtSection(cfg))
      ? dbt
      : { status: 'unconfigured', source: dbt.source, missing: ['integrations.dbt.manifestArtifact or integrations.dbt.manifestPath'] };
  },
};
