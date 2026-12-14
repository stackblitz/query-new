import type { FormatOptionsWithLanguage } from 'sql-formatter';
import type { OrgConnectionInfo } from '@/hooks/useOrgConnections';
import type { FormatterLanguage } from '@/lib/warehouse/dialects';

/**
 * sql-formatter's language for SQL on connection `connectionId` (W.11):
 * that connection's dialect; none recorded, the org default's. Snowflake, as
 * every SQL panel formatted before, while the list loads, when it can't be read,
 * or when it doesn't have the connection (disabled, removed, or unbound).
 */
export function sqlFormatterLanguage(
  connections: readonly OrgConnectionInfo[] | null,
  connectionId: string | null | undefined,
): FormatterLanguage {
  const connection = connections?.find((c) => (connectionId ? c.id === connectionId : c.default));
  return connection?.formatter ?? 'snowflake';
}

/**
 * The SQL panels' sql-formatter options: `:name` is how dashboard and workflow SQL writes a bind in every dialect.
 * BigQuery also keeps its own `@name`, which replacing its param types would otherwise turn into a parse error.
 */
export function sqlFormatOptions(
  connections: readonly OrgConnectionInfo[] | null,
  connectionId: string | null | undefined,
): FormatOptionsWithLanguage {
  const language = sqlFormatterLanguage(connections, connectionId);
  return { language, tabWidth: 2, paramTypes: { named: language === 'bigquery' ? [':', '@'] : [':'] } };
}
