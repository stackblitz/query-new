import type { z } from 'zod';
import { bigQueryConnection } from './bigquery.ts';
import { clickHouseConnection } from './clickhouse.ts';
import { databricksConnection } from './databricks.ts';
import { motherDuckConnection } from './motherduck.ts';
import { mysqlConnection } from './mysql.ts';
import { postgresConnection } from './postgres.ts';
import { redshiftConnection } from './redshift.ts';
import { spreadsheetConnection } from './spreadsheet.ts';
import { snowflakeConnection } from './snowflake.ts';
import { CONNECTION_TYPES, type ConnectionSpec, type ConnectionType } from './spec.ts';

export { CONNECTION_TYPES, type ConnectionSpec, type ConnectionType };

/** Every engine's connection spec, by type: what org config validates and checks a connection with. */
export const CONNECTION_SPECS = {
  snowflake: snowflakeConnection,
  postgres: postgresConnection,
  redshift: redshiftConnection,
  bigquery: bigQueryConnection,
  databricks: databricksConnection,
  clickhouse: clickHouseConnection,
  motherduck: motherDuckConnection,
  mysql: mysqlConnection,
  spreadsheet: spreadsheetConnection,
} as const satisfies { [T in ConnectionType]: ConnectionSpec & { type: T } };

/** A connection's validated settings, by type. */
export type ConnectionSettings<T extends ConnectionType = ConnectionType> = { [K in T]: z.output<(typeof CONNECTION_SPECS)[K]['settingsSchema']> }[T];

// The spec's functions take their own type's settings; `type` and `settings` were validated together.
const specOf = (type: ConnectionType) => CONNECTION_SPECS[type] as unknown as ConnectionSpec;

/** The secret references in a connection's settings, by role (ConnectionSpec.secretRefs). */
export function connectionSecretRefs(type: ConnectionType, settings: ConnectionSettings): Record<string, string> {
  return specOf(type).secretRefs(settings);
}

/** The host a connection's settings connect to and the key naming it; null host when the endpoint is fixed. */
export function connectionHost(type: ConnectionType, settings: ConnectionSettings): { host: string | null; key: string | null } {
  const spec = specOf(type);
  return { host: spec.host(settings), key: spec.hostKey };
}
