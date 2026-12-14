import {
  dashboardTools,
  addDashboardWidgetSchema,
  updateDashboardWidgetSchema,
  removeDashboardWidgetSchema,
  setDashboardFiltersSchema,
  validateDashboardWidgetsSchema,
  executeAddDashboardWidget,
  executeUpdateDashboardWidget,
  executeRemoveDashboardWidget,
  executeSetDashboardFilters,
  executeValidateDashboardWidgets,
} from '../tools/dashboard';
import { agentQueryLog } from '@/lib/warehouse/query-log';
import { builtinHealth } from './health';
import { unknownTool, type Connector } from './types';

export const dashboardConnector: Connector = {
  type: 'dashboard',
  tools: dashboardTools,
  concurrencySafe: ['validate_dashboard_widgets'],
  promptSection: () => undefined,
  async execute(name, toolInput, { dashboardId, orgId, snowflakeConnection, connectionId, connections, userId, runId, signal }) {
    const noOrg = { type: 'error' as const, error: `orgId required for ${name}` };
    switch (name) {
      case 'add_dashboard_widget': {
        // Inject the real dashboardId so the agent doesn't need to guess it
        const input = dashboardId ? { ...toolInput, dashboard_id: dashboardId } : toolInput;
        const args = addDashboardWidgetSchema.parse(input);
        if (!orgId) return noOrg;
        // Its SQL is test-run before it is saved, and in history as the run's.
        const log = agentQueryLog({ orgId, userId, runId, dashboardId: args.dashboard_id, connectionId });
        return { type: 'data', data: await executeAddDashboardWidget(args, orgId, connectionId, connections, { snowflake: snowflakeConnection, log, signal }) };
      }
      case 'update_dashboard_widget': {
        if (!dashboardId) return { type: 'error', error: 'update_dashboard_widget requires a dashboard run' };
        const args = updateDashboardWidgetSchema.parse(toolInput);
        if (!orgId) return noOrg;
        return { type: 'data', data: await executeUpdateDashboardWidget(args, dashboardId, orgId, connectionId, connections?.list) };
      }
      case 'remove_dashboard_widget': {
        if (!dashboardId) return { type: 'error', error: 'remove_dashboard_widget requires a dashboard run' };
        const args = removeDashboardWidgetSchema.parse(toolInput);
        if (!orgId) return noOrg;
        return { type: 'data', data: await executeRemoveDashboardWidget(args, dashboardId, orgId) };
      }
      case 'set_dashboard_filters': {
        const input = dashboardId ? { ...toolInput, dashboard_id: dashboardId } : toolInput;
        const args = setDashboardFiltersSchema.parse(input);
        if (!orgId) return noOrg;
        return { type: 'data', data: await executeSetDashboardFilters(args, orgId) };
      }
      case 'validate_dashboard_widgets': {
        const input = dashboardId ? { ...toolInput, dashboard_id: dashboardId } : toolInput;
        const args = validateDashboardWidgetsSchema.parse(input);
        if (!orgId) return noOrg;
        const log = agentQueryLog({ orgId, userId, runId, dashboardId: args.dashboard_id, connectionId });
        return {
          type: 'data',
          data: connections
            ? await executeValidateDashboardWidgets(args, snowflakeConnection, orgId, log, connectionId, signal, connections)
            : await executeValidateDashboardWidgets(args, snowflakeConnection, orgId, log, connectionId, signal),
        };
      }
      default:
        return unknownTool(name);
    }
  },
  health: builtinHealth,
};
