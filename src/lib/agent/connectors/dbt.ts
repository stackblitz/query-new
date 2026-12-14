import {
  githubTools,
  executeGetDbtFile,
  executeSearchDbtCode,
  executeGetMetricsDocs,
  getDbtFileSchema,
  searchDbtCodeSchema,
  getMetricsDocsSchema,
  dbtFileForModel,
  searchResultsForModel,
} from '../tools/github';
import { configOrEnvHealth } from './health';
import { unknownTool, type Connector } from './types';

/** The dbt project on GitHub: file reads, code search and the metrics doc. */
export const dbtConnector: Connector = {
  type: 'dbt',
  tools: githubTools,
  concurrencySafe: ['get_dbt_file', 'search_dbt_code', 'get_metrics_docs'],
  promptSection: () => undefined,
  // The dbt tools read their repo and credentials from the stored config
  // themselves (tools/github.ts), not from the run's settings.
  async execute(name, toolInput, ctx) {
    // Secrets and settings are per org; a call outside a run's org has neither.
    if (!ctx.orgId) return { type: 'error', error: 'The dbt tools need the run\'s org' };
    const { orgId } = ctx;
    switch (name) {
      case 'get_dbt_file': {
        const args = getDbtFileSchema.parse(toolInput);
        const result = await executeGetDbtFile(orgId, args);
        return { type: 'data', data: result, modelData: dbtFileForModel(result, args.path, args.offset) };
      }
      case 'search_dbt_code': {
        const args = searchDbtCodeSchema.parse(toolInput);
        const result = await executeSearchDbtCode(orgId, args);
        return { type: 'data', data: result, modelData: searchResultsForModel(result) };
      }
      case 'get_metrics_docs': {
        const args = getMetricsDocsSchema.parse(toolInput);
        const result = await executeGetMetricsDocs(orgId, args);
        return { type: 'data', data: result };
      }
      default:
        return unknownTool(name);
    }
  },
  // Mirrors getAuthToken (tools/github.ts): GitHub App, else a PAT.
  health: async (stored, deploymentEnv) =>
    configOrEnvHealth(
      stored,
      'dbt',
      () =>
        process.env.GITHUB_PERSONAL_ACCESS_TOKEN || (process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY)
          ? []
          : ['GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY or GITHUB_PERSONAL_ACCESS_TOKEN'],
      deploymentEnv,
    ),
};
