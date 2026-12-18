import type { ConnectionType } from '../settings/spec.ts';
import { bigQueryForm } from './bigquery.ts';
import { clickHouseForm } from './clickhouse.ts';
import { databricksForm } from './databricks.ts';
import type { ConnectionFormDefinition } from './form.ts';
import { motherDuckForm } from './motherduck.ts';
import { mysqlForm } from './mysql.ts';
import { postgresForm } from './postgres.ts';
import { redshiftForm } from './redshift.ts';
import { spreadsheetForm } from './spreadsheet.ts';
import { snowflakeForm } from './snowflake.ts';

export * from './form.ts';
export * from './secrets.ts';

/** Every engine's Settings → Databases form, by type. Driver-free: the browser loads this. */
export const CONNECTION_FORMS = {
  snowflake: snowflakeForm,
  postgres: postgresForm,
  redshift: redshiftForm,
  bigquery: bigQueryForm,
  databricks: databricksForm,
  clickhouse: clickHouseForm,
  motherduck: motherDuckForm,
  mysql: mysqlForm,
  spreadsheet: spreadsheetForm,
} as const satisfies { [T in ConnectionType]: ConnectionFormDefinition & { type: T } };
