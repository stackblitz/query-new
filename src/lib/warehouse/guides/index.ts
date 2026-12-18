import { CONNECTION_FORMS, type FormValues, isFieldShown } from '../forms';
import type { ConnectionSettings, ConnectionType } from '../settings';
import { bigQuerySetupGuide } from './bigquery';
import { clickHouseSetupGuide } from './clickhouse';
import { databricksSetupGuide } from './databricks';
import { motherDuckSetupGuide } from './motherduck';
import { mysqlSetupGuide } from './mysql';
import { postgresSetupGuide } from './postgres';
import { redshiftSetupGuide } from './redshift';
import { snowflakeSetupGuide } from './snowflake';

// Each engine's setup guide: markdown with the SQL a DBA runs to
// create a read-only user. Driver-free, so the add form can show it as the
// admin types; each adapter's setupGuide is the same function, and Test
// connection's "How to fix" SQL quotes names with the same helpers. Every name
// that goes into SQL is quoted for its engine: the DBA pastes it as is.

/** Every engine's setup guide, by type. */
export const SETUP_GUIDES = {
  snowflake: snowflakeSetupGuide,
  postgres: postgresSetupGuide,
  redshift: redshiftSetupGuide,
  bigquery: bigQuerySetupGuide,
  databricks: databricksSetupGuide,
  clickhouse: clickHouseSetupGuide,
  motherduck: motherDuckSetupGuide,
  mysql: mysqlSetupGuide,
  spreadsheet: () => 'Upload a CSV or Excel sheet with column names in the first row. The saved copy is read-only. Upload again to replace it.',
} as const satisfies { [T in ConnectionType]: (settings: Partial<ConnectionSettings<T>>) => string };

const isUnset = (value: unknown) => value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

/**
 * Line breaks, other control characters and format (bidi) characters: in a
 * name they would let it close the guide's code block and show text of its
 * own as instructions, or show a line of SQL that is really inside a quoted
 * name. Quoting can't help there, so such a value stays a placeholder.
 */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const isShowable = (value: unknown): boolean =>
  typeof value === 'string' ? !UNSHOWABLE.test(value) : Array.isArray(value) ? value.every(isShowable) : true;

/**
 * The settings a guide gets from the form's values: the shown fields' only,
 * each once its own schema accepts it (trimmed, as saving stores it), so the
 * guide names what Test connection and Save will use and a value its field
 * refuses stays a placeholder, as does one with a line break or another
 * character that can't be shown as is (UNSHOWABLE). Secret fields never go in.
 */
export function guideSettings(type: ConnectionType, values: FormValues): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const field of CONNECTION_FORMS[type].fields) {
    if (field.kind === 'secret' || !isFieldShown(field, values)) continue;
    const value = values[field.key];
    const parsed = field.schema.safeParse(isUnset(value) ? undefined : value);
    if (!parsed.success || parsed.data === undefined || !isShowable(parsed.data)) continue;
    const parts = field.key.split('.');
    let at = settings;
    for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as Record<string, unknown>;
    at[parts[parts.length - 1]] = parsed.data;
  }
  return settings;
}

/** The engine's setup guide for what the form holds so far. */
export function setupGuideFor(type: ConnectionType, values: FormValues): string {
  // Each value passed its own field's schema; the guides take partial settings.
  const guide = SETUP_GUIDES[type] as (settings: Record<string, unknown>) => string;
  return guide(guideSettings(type, values));
}
