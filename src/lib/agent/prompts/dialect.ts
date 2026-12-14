import { orgConnections } from '@/lib/org-config/connections';
import { connectionDialect, dialectHints, type DialectHints } from '@/lib/warehouse/dialect-hints';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { orgBeforePicks } from '@/lib/warehouse/run-connections';
import type { SqlDialect } from '@/lib/warehouse/types';
import type { PromptConfig } from './types';

// Which SQL the prompts teach (W.2): the dialect of the connection a
// query runs on when it names none. A `warehouse` section, or no config at all,
// is Snowflake, so those orgs' prompts are unchanged (golden.test.ts).

/** The default connection's dialect; Snowflake with none (the SNOWFLAKE_* env fallback). */
export function promptDialect(cfg: PromptConfig): SqlDialect {
  const connection = cfg ? orgConnections(cfg.org).find((c) => c.default) : undefined;
  if (!connection) return 'snowflake';
  return connectionDialect(connection.type, connection.type === 'mysql' ? connection.settings : undefined);
}

/** The default connection's dialect hints, whose `sql` builds the SQL the prompts show. */
export function promptHints(cfg: PromptConfig): DialectHints {
  return dialectHints(promptDialect(cfg));
}

/** The default connection's engine, as prose names it ("Snowflake", "PostgreSQL"). */
export function warehouseLabel(cfg: PromptConfig): string {
  return DIALECTS[promptDialect(cfg)].label;
}

/**
 * Whether the org has an enabled Snowflake connection, where semantic views (cubes) live. None stored reads as the
 * SNOWFLAKE_* env; picks with none left (withPickedConnections) don't: the run has no connection.
 */
export function hasSnowflakeConnection(cfg: PromptConfig): boolean {
  const connections = cfg ? orgConnections(cfg.org) : [];
  if (connections.length === 0) return !cfg || orgBeforePicks(cfg.org) === cfg.org;
  return connections.some((c) => c.type === 'snowflake' && c.enabled);
}
