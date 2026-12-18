import type { z } from 'zod';

// What org config needs of each engine (W.6): the settings schema a
// `connections` entry is validated against, its secret references and the host
// it connects to. Kept apart from the adapters so org-config/schema.ts can load
// them without a driver: these modules import zod and .ts siblings only, like
// schema.ts (the docs script and vitest.eval.config.ts load that chain as is).

/** Engines with an adapter under src/lib/warehouse/adapters, in the order the docs list them. */
export const CONNECTION_TYPES = ['snowflake', 'postgres', 'redshift', 'bigquery', 'databricks', 'clickhouse', 'motherduck', 'mysql', 'spreadsheet'] as const;

export type ConnectionType = (typeof CONNECTION_TYPES)[number];

export interface ConnectionSpec<Schema extends z.ZodObject = z.ZodObject> {
  readonly type: ConnectionType;
  /** Display name, e.g. "PostgreSQL". */
  readonly label: string;
  /** A connection's engine settings, secrets as `secret:` (or `env:`) references. */
  readonly settingsSchema: Schema;
  /**
   * What a read of a stored version validates `settings` with, where a rule
   * came after versions were stored without it: the value then accepted still
   * loads, and saving (settingsSchema) refuses it. Same output. Unset = settingsSchema.
   */
  readonly storedSettingsSchema?: z.ZodObject;
  /** The secret references in `settings` by role, e.g. { password: 'secret:DB_PASSWORD' }. */
  secretRefs(settings: z.output<Schema>): Record<string, string>;
  /** The host `settings` connect to, checked against the host policy on save; null when the engine's endpoint is fixed. */
  host(settings: z.output<Schema>): string | null;
  /** The settings key that names the host, for where a refused host is reported. */
  readonly hostKey: string | null;
}
