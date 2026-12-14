import { DIALECTS } from '../dialects';
import { QUERY_DEADLINES_MS } from '../deadlines';
import { type DatabricksSettings, warehouseIdFromHttpPath } from '../settings/databricks';

const q = (name: string) => DIALECTS.databricks.quoteIdentifier(name);

/**
 * The STATEMENT_TIMEOUT to ask for: our longest client deadline. The
 * Statement Execution API is sessionless and takes no timeout, so a statement
 * left running when this process dies stops only at the warehouse's or the
 * workspace's STATEMENT_TIMEOUT. No margin is needed: Databricks
 * counts from the start of execution, after our deadline's clock started.
 */
export const RECOMMENDED_STATEMENT_TIMEOUT_S = Math.max(...Object.values(QUERY_DEADLINES_MS)) / 1000;

/** Seconds in the largest whole unit: "30 minutes", "2 days", "90 seconds". */
export function formatDuration(seconds: number): string {
  const units: [string, number][] = [['day', 86_400], ['hour', 3_600], ['minute', 60]];
  for (const [unit, size] of units) {
    if (seconds % size === 0) return `${seconds / size} ${unit}${seconds === size ? '' : 's'}`;
  }
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

export function minimalGrants(catalog: string, schemas: readonly string[], principal: string): string[] {
  return [
    `GRANT USE CATALOG ON CATALOG ${q(catalog)} TO ${q(principal)};`,
    ...schemas.flatMap((s) => [
      `GRANT USE SCHEMA ON SCHEMA ${q(catalog)}.${q(s)} TO ${q(principal)};`,
      `GRANT SELECT ON SCHEMA ${q(catalog)}.${q(s)} TO ${q(principal)};`,
    ]),
  ];
}

export function databricksSetupGuide(settings: Partial<DatabricksSettings>): string {
  const principal = settings.auth?.mode === 'oauth-m2m' ? settings.auth.clientId : '<service principal application id>';
  const catalog = settings.catalog ?? '<catalog>';
  const schemas = settings.schemas && settings.schemas.length > 0 ? settings.schemas : ['<schema>'];
  const parsed = settings.httpPath ? warehouseIdFromHttpPath(settings.httpPath) : undefined;
  const warehouse = parsed && 'id' in parsed ? parsed.id : '<warehouse id>';
  return [
    '### Create a read-only service principal',
    '',
    '1. In the account or workspace admin settings, add a service principal (e.g. `query-new-reader`). Note its application id.',
    '2. As the catalog owner or a metastore admin, grant read access to the configured schemas only:',
    '',
    '```sql',
    ...minimalGrants(catalog, schemas, principal),
    '```',
    '',
    `3. On SQL warehouse \`${warehouse}\`, give the service principal **CAN USE** (Permissions in the warehouse's page, or the permissions API). Nothing more.`,
    '4. Create a credential for it:',
    '   - **OAuth secret (recommended):** on the service principal\'s Secrets tab, generate a secret. Use its client id and the secret with auth mode `oauth-m2m`.',
    '   - **Personal access token:** create a token for the service principal (workspace admins may need to allow it), and use auth mode `pat`.',
    '',
    'Grant nothing else: no `MODIFY`, `CREATE`, `MANAGE` or `ALL PRIVILEGES`, and don\'t make the service principal the owner of the catalog, the schemas or their tables. Databricks has no read-only session mode, so these grants are the boundary.',
    '',
    '### Limit how long a statement can run',
    '',
    `Set \`STATEMENT_TIMEOUT\` to \`${RECOMMENDED_STATEMENT_TIMEOUT_S}\` (${formatDuration(RECOMMENDED_STATEMENT_TIMEOUT_S)}, query.new's longest time limit). query.new cancels each statement at its own limit, but the Statement Execution API can't carry a limit with the statement, so one left running when query.new's server stops runs until \`STATEMENT_TIMEOUT\`: 2 days by default. Either:`,
    '',
    `- **This warehouse only:** \`statement_timeout\` in the SQL warehouses API (Beta, no UI): \`POST /api/2.0/sql/warehouses/${warehouse}/edit\` with the warehouse's other settings (as \`GET\` returns them) and \`"statement_timeout": ${RECOMMENDED_STATEMENT_TIMEOUT_S}\`. A running warehouse restarts.`,
    `- **Every warehouse in the workspace:** as a workspace admin, Settings → Compute → SQL warehouses → Manage → SQL configuration parameters: \`STATEMENT_TIMEOUT ${RECOMMENDED_STATEMENT_TIMEOUT_S}\`. Running warehouses restart. It applies only to warehouses without a \`statement_timeout\` of their own: Databricks takes the session's value (query.new sets none), else the warehouse's, else the workspace's.`,
    '',
    `Either one also stops every other query on the warehouses it covers (dbt jobs, BI dashboards) at ${formatDuration(RECOMMENDED_STATEMENT_TIMEOUT_S)}. To leave those alone, give query.new a SQL warehouse of its own and set \`statement_timeout\` on that one.`,
    '',
    'Test connection reads the value in effect and warns when it is longer. query.new reads it again while it runs queries, at most once an hour per warehouse, and logs a warning on its server when it is longer.',
  ].join('\n');
}
