import { dialectHints } from '@/lib/warehouse/dialect-hints';
import { DIALECTS } from '@/lib/warehouse/dialects';
import type { RunConnection } from '@/lib/warehouse/run-connections';
import { RUN_SQL_TOOL } from '../tool-names';
import { MAX_FRESHNESS_TABLES } from './scoping';
import { QUERY_MAX_LIMIT } from './snowflake';

// The SQL tools' model-facing text for the run's connections (W.9).
// One Snowflake connection (or none stored: the env fallback): the static
// definitions, byte for byte. One connection of another engine: its name instead
// of Snowflake's, and no semantic views. Two or more: `connection`, an enum of
// their ids, optional on list_tables (it then searches them all) and required
// on describe_table and run_sql, so SQL never goes to an engine by default.
//
// The tools that save SQL (a widget's, an app query's) take it too:
// the SQL is saved where it ran, and refreshes and runs there. One connection
// of another engine than Snowflake: their text names that engine and teaches
// its SQL. Two or more: it names no engine, whatever the default's,
// since the connection the call names decides it.
//
// check_data_availability reads the default connection: with one of another
// engine, its text names that engine and the freshness it adds. In a
// conversation limited to picks that leave the org's default out it refuses, and
// its text says so instead of inviting it, whatever the picks' engines,
// unless the first pick has its own catalog: it then checks that pick in the
// default's place, and its text says so, with no prod marts or dbt.
// With two or more connections it takes `connection`, optional: another of the
// run's to check instead, across what that one answers from.

interface ToolShape {
  name: string;
  description?: string;
  input_schema: { type: 'object'; properties?: unknown; required?: string[] | readonly string[] | null; [key: string]: unknown };
}

type Properties = Record<string, unknown>;

const RUN_SQL_RESULT = `Returns {columns, rows, row_count}: rows are arrays in column order, and can be passed to generate_chart or a dashboard widget's data as-is. truncated: true means the query had more rows than the limit; aggregate, filter, or raise limit (max ${QUERY_MAX_LIMIT}).`;

function rewrite<T extends ToolShape>(tool: T, description: string, properties: Properties, required: string[]): T {
  return { ...tool, description, input_schema: { ...tool.input_schema, properties, required } };
}

/** `properties` with each named property's description replaced. */
function describeProperties(properties: Properties, descriptions: Record<string, string>): Properties {
  return Object.fromEntries(
    Object.entries(properties).map(([key, value]) => [key, key in descriptions ? { ...(value as object), description: descriptions[key] } : value]),
  );
}

const SNOWFLAKE_SQL = dialectHints('snowflake').sql;
const SNOWFLAKE_RANGE = `BETWEEN ${SNOWFLAKE_SQL.rangeBound('range_start')} AND ${SNOWFLAKE_SQL.rangeBound('range_end')}`;
const SNOWFLAKE_WINDOW = SNOWFLAKE_SQL.minus('day', '30', '...', { bareUnit: true });

/** The widget and app tools' text for one connection, a default of another engine than Snowflake. */
function onOtherEngineDefault<T extends ToolShape>(tool: T, engine: RunConnection): T {
  const label = DIALECTS[engine.dialect].label;
  const properties = (tool.input_schema.properties ?? {}) as Properties;
  const required = [...(tool.input_schema.required ?? [])];
  const description = tool.description ?? '';
  switch (tool.name) {
    case 'add_dashboard_widget': {
      const { sql } = dialectHints(engine.dialect);
      return rewrite(
        tool,
        description
          .replace(SNOWFLAKE_RANGE, `BETWEEN ${sql.rangeBound('range_start')} AND ${sql.rangeBound('range_end')}`)
          .replace(`(${SNOWFLAKE_WINDOW})`, `(${sql.minus('day', '30', '...', { bareUnit: true })})`),
        describeProperties(properties, {
          query: `SQL query for data refresh (${label} widgets only)`,
          data_source: String((properties.data_source as { description?: string } | undefined)?.description ?? '').replace('Non-Snowflake', `Non-${label}`),
        }),
        required,
      );
    }
    case 'update_dashboard_widget':
      return rewrite(tool, description, describeProperties(properties, { data_source: `Updated non-${label} data source for refresh (see add_dashboard_widget).` }), required);
    case 'validate_dashboard_widgets':
      return rewrite(tool, description.replace('against Snowflake', `against ${label}`), properties, required);
    case 'save_app_query':
      return rewrite(tool, description.replace('read-only Snowflake query', `read-only ${label} query`), properties, required);
    default:
      return tool;
  }
}

/**
 * The widget and app tools' text with two or more connections, whatever the default's engine. Their SQL is
 * saved, refreshed and validated on the connection each call names, which this text, written once per run,
 * can't know: naming the default's engine there kept a widget's or app query's SQL to it. So it names none, and points
 * at the dialect hints the prompt's Connections section gives each connection.
 */
function onSeveralConnections<T extends ToolShape>(tool: T): T {
  const properties = (tool.input_schema.properties ?? {}) as Properties;
  const required = [...(tool.input_schema.required ?? [])];
  const description = tool.description ?? '';
  switch (tool.name) {
    case 'add_dashboard_widget':
      return rewrite(
        tool,
        description
          .replace(SNOWFLAKE_RANGE, 'BETWEEN :range_start AND :range_end, each bound as the widget\'s connection writes it (its "Dashboard range" under "Connections")')
          .replace(`(${SNOWFLAKE_WINDOW})`, '(as that connection\'s "Date windows" write one)'),
        describeProperties(properties, {
          query: "SQL query for data refresh, in the dialect of the widget's `connection` (not for tool-backed widgets)",
          data_source: String((properties.data_source as { description?: string } | undefined)?.description ?? '').replace('Non-Snowflake', 'Non-SQL'),
        }),
        required,
      );
    case 'update_dashboard_widget':
      return rewrite(tool, description, describeProperties(properties, { data_source: 'Updated non-SQL data source for refresh (see add_dashboard_widget).' }), required);
    case 'validate_dashboard_widgets':
      // Each widget runs on its own connection; one on a connection that isn't among this
      // run's (disabled, removed, unbound) is skipped.
      return rewrite(
        tool,
        description
          .replace('against Snowflake', 'on the connection it runs on')
          .replace('which errored.', "which errored. A widget on a connection that isn't one of this run's (disabled or removed) is skipped, not run."),
        properties,
        required,
      );
    case 'save_app_query':
      return rewrite(tool, description.replace('read-only Snowflake query', 'read-only SQL query'), properties, required);
    default:
      return tool;
  }
}

/** With two or more connections: the `connection` each tool that saves SQL takes, and whether its schema requires it. */
const SAVED_SQL_CONNECTION: Record<string, { description: string; required: boolean }> = {
  add_dashboard_widget: {
    description: "The connection the widget's SQL (query, grains, aggregate) ran on: its run_sql `connection`. The widget refreshes there. Required when the widget has SQL.",
    required: false,
  },
  update_dashboard_widget: {
    description: "The connection the edit's SQL ran on: its run_sql `connection`. Required when the edit changes the widget's SQL (query, query_params, grains, aggregate). On a widget that already has SQL it must be the widget's own connection: to move a widget to another, add a new one there.",
    required: false,
  },
  save_app_query: {
    description: 'The connection the SQL ran on: its run_sql `connection`. The query is test-run and saved there, and the app runs it there.',
    required: true,
  },
};

/**
 * `tools` with the SQL tools' text and schemas for `connections` (runConnectionList); the same array when nothing changes.
 * `orgDefaultRefusal`: the run's RunConnections.orgDefaultRefusal, set when check_data_availability can't run.
 * `pickedDefaultCatalog`: the run's RunConnections.pickedDefaultCatalog, set when it checks the first pick instead.
 */
export function withConnectionTools<T extends ToolShape>(
  tools: T[],
  connections: readonly RunConnection[],
  { orgDefaultRefusal, pickedDefaultCatalog = false }: { orgDefaultRefusal?: string; pickedDefaultCatalog?: boolean } = {},
): T[] {
  const out = withConnectionText(tools, connections, pickedDefaultCatalog);
  if (orgDefaultRefusal === undefined) return out;
  return out.map((tool) =>
    tool.name === 'check_data_availability'
      ? {
          ...tool,
          description: `Checks whether data is in the prod marts of the org's default connection, and only that one, so this conversation can't use it: every call is refused. ${orgDefaultRefusal} Look data up with list_tables and describe_table instead.`,
        }
      : tool,
  );
}

function withConnectionText<T extends ToolShape>(tools: T[], connections: readonly RunConnection[], pickedDefaultCatalog: boolean): T[] {
  const fallback = connections.find((c) => c.default) ?? connections[0];
  const multi = connections.length > 1;
  if (!multi && (!fallback || fallback.type === 'snowflake')) return tools;

  const ids = connections.map((c) => c.id);
  const withSemanticViews = connections.some((c) => c.type === 'snowflake');
  const engine = fallback ? DIALECTS[fallback.dialect].label : 'Snowflake';
  const connectionProperty = (description: string) => ({ connection: { type: 'string', enum: ids, description } });
  const otherEngineDefault = fallback && fallback.type !== 'snowflake' ? fallback : undefined;

  return tools.map((tool) => {
    const properties = (tool.input_schema.properties ?? {}) as Properties;
    const required = [...(tool.input_schema.required ?? [])];
    switch (tool.name) {
      case 'list_tables':
        return multi
          ? rewrite(
              tool,
              `List tables${withSemanticViews ? ', views, and semantic views' : ' and views'} across the org's databases; each entry carries its \`connection\` and object_type (TABLE, VIEW${withSemanticViews ? ', SEMANTIC_VIEW' : ''}, ...). Without \`connection\` it searches every connection, which also answers "which database has X?". Use this to discover available objects before querying.${withSemanticViews ? ' SEMANTIC_VIEW objects (Snowflake) can only be queried through SELECT * FROM SEMANTIC_VIEW(...).' : ''}`,
              { ...connectionProperty('The connection (database) to list; omit it to search every connection'), ...properties },
              required,
            )
          : rewrite(
              tool,
              `List tables and views in the connected ${engine} database (each entry carries object_type: TABLE, VIEW, ...). Use this to discover available objects before querying.`,
              properties,
              required,
            );
      case 'describe_table': {
        // Row counts and semantic views are Snowflake's.
        const { include_stats: _stats, ...rest } = properties;
        const table = { type: 'string', description: 'Full table or view name (schema.name, or just name)' };
        return multi
          ? rewrite(
              tool,
              `Get column names, types, and descriptions for a table or view on one connection. Use this to understand structure before writing queries.${withSemanticViews ? ' For a Snowflake semantic view (cube) it returns its dimensions, metrics, and facts, each tagged with semantic_role.' : ''}`,
              { ...connectionProperty('The connection (database) the table is in'), ...(withSemanticViews ? properties : { ...rest, table }) },
              ['connection', ...required],
            )
          : rewrite(tool, 'Get column names, types, and descriptions for a table or view. Use this to understand structure before writing queries.', { ...rest, table }, required);
      }
      case RUN_SQL_TOOL:
        return multi
          ? rewrite(
              tool,
              `Execute a read-only SQL query on one connection, written in that connection's SQL dialect (see "Connections"). One statement runs on one connection: there are no cross-database joins. Only SELECT statements are allowed. ${RUN_SQL_RESULT}`,
              { ...connectionProperty('The connection (database) to run it on'), ...properties },
              ['connection', ...required],
            )
          : rewrite(tool, `Execute a read-only SQL query against ${engine}. Only SELECT statements are allowed. ${RUN_SQL_RESULT}`, properties, required);
      case 'check_data_availability': {
        // Without `connection` it reads the org's default: a limited run that left that one out has the first pick here, and the tool
        // refuses, unless that pick has its own catalog: it is checked as the default then.
        if (!(fallback?.default || pickedDefaultCatalog) || !tool.description) return tool;
        const freshness = `with a date or timestamp column (the first ${MAX_FRESHNESS_TABLES} such) also carries freshness: {column, latest}, that column's latest value; say how recent the data is before answering about a recent period. freshness.error means it was not read, not that the data is stale.`;
        if (!multi) {
          if (fallback.type === 'snowflake') return tool;
          return {
            ...tool,
            description: `${tool.description.replace("(the object's Snowflake comment)", `(the object's ${engine} comment)`)}

It checks the default connection (${engine}). Each matched table ${freshness}`,
          };
        }
        // The connection a call names decides the engine, as for the widget tools.
        // A first pick standing in is checked as another connection is (connectors/scoping.ts): its own catalog, no prod marts or dbt.
        const without = pickedDefaultCatalog
          ? `Without \`connection\` it checks the first pick, \`${fallback.id}\` (${engine}), in the schemas its own catalog answers from. With \`connection\` it checks that connection instead, in the schemas it answers from ("Answers from" under "Connections"). Neither looks up dbt upstream.`
          : `Without \`connection\` it checks the default connection, \`${fallback.id}\` (${engine}). With \`connection\` it checks that connection instead, in the schemas it answers from ("Answers from" under "Connections"), with no dbt upstream lookup.`;
        return rewrite(
          tool,
          `${tool.description.replace("(the object's Snowflake comment)", "(the object's comment)")}

${without} On a connection of another engine than Snowflake, each matched table ${freshness}`,
          {
            ...connectionProperty(pickedDefaultCatalog ? `The connection (database) to check; omit it for the first pick, \`${fallback.id}\`` : "The connection (database) to check; omit it for the default connection's prod marts"),
            ...properties,
          },
          required,
        );
      }
      default: {
        const text = multi ? onSeveralConnections(tool) : otherEngineDefault ? onOtherEngineDefault(tool, otherEngineDefault) : tool;
        const saved = multi ? SAVED_SQL_CONNECTION[tool.name] : undefined;
        if (!saved) return text;
        const textRequired = [...(text.input_schema.required ?? [])];
        const input_schema = {
          ...text.input_schema,
          properties: { ...(text.input_schema.properties as Properties), ...connectionProperty(saved.description) },
          required: saved.required ? [...textRequired, 'connection'] : textRequired,
        };
        return { ...text, input_schema };
      }
    }
  });
}
