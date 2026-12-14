import { describe, expect, it } from 'vitest';
import type { RunConnection } from '@/lib/warehouse/run-connections';
import { scopingTools } from './scoping';
import { snowflakeTools } from './snowflake';
import { withConnectionTools } from './connections';
import { dashboardTools } from './dashboard';
import { workflowAppTools } from './workflow-app';

const conn = (id: string, type: RunConnection['type'], dialect: RunConnection['dialect'], isDefault = false): RunConnection => ({
  id,
  label: id,
  type,
  dialect,
  default: isDefault,
  scope: [],
});

const OTHER = { name: 'generate_chart', description: 'Charts.', input_schema: { type: 'object' as const, properties: {}, required: [] } };
const tools = [...snowflakeTools, ...scopingTools, OTHER];
const byName = (list: typeof tools) => Object.fromEntries(list.map((t) => [t.name, t]));

describe('withConnectionTools', () => {
  it('leaves the definitions as they are with one Snowflake connection or none stored', () => {
    expect(withConnectionTools(tools, [])).toBe(tools);
    expect(withConnectionTools(tools, [conn('warehouse', 'snowflake', 'snowflake', true)])).toBe(tools);
  });

  it("names a single connection's engine instead of Snowflake, and drops semantic views and row counts", () => {
    const out = byName(withConnectionTools(tools, [conn('public', 'bigquery', 'bigquery', true)]));
    for (const name of ['list_tables', 'describe_table', 'run_sql']) {
      expect(JSON.stringify(out[name]), name).not.toMatch(/snowflake|SEMANTIC_VIEW|semantic view/i);
      expect(out[name].input_schema.properties).not.toHaveProperty('connection');
    }
    expect(out.run_sql.description).toMatch(/^Execute a read-only SQL query against BigQuery\. /);
    expect(out.list_tables.description).toContain('connected BigQuery database');
    expect(out.describe_table.input_schema.properties).not.toHaveProperty('include_stats');
    expect(out.generate_chart).toBe(OTHER);
  });

  it('takes connection with two or more: an enum of their ids, required except on list_tables, which then searches them all', () => {
    const list = [conn('finance', 'snowflake', 'snowflake', true), conn('app_db', 'postgres', 'postgres')];
    const out = byName(withConnectionTools(tools, list));
    for (const name of ['list_tables', 'describe_table', 'run_sql']) {
      const properties = out[name].input_schema.properties as Record<string, { enum?: string[] }>;
      expect(Object.keys(properties)[0], name).toBe('connection');
      expect(properties.connection.enum).toEqual(['finance', 'app_db']);
    }
    expect(out.list_tables.input_schema.required).toEqual([]);
    expect(out.describe_table.input_schema.required).toEqual(['connection', 'table']);
    expect(out.run_sql.input_schema.required).toEqual(['connection', 'sql']);
    expect(out.run_sql.description).toContain('One statement runs on one connection: there are no cross-database joins.');
    // A Snowflake connection among them: its semantic views are still described.
    expect(out.list_tables.description).toContain('SEMANTIC_VIEW');
    expect(out.describe_table.input_schema.properties).toHaveProperty('include_stats');
  });

  // SQL is saved where it ran, so a widget or an app query names that connection.
  describe('the tools that save SQL', () => {
    const saving = [...dashboardTools, ...workflowAppTools];
    const savingByName = (list: typeof saving) => Object.fromEntries(list.map((t) => [t.name, t]));

    it('take connection with two or more: required on save_app_query, and on the widget tools when they write SQL', () => {
      const out = savingByName(withConnectionTools(saving, [conn('finance', 'snowflake', 'snowflake', true), conn('app_db', 'postgres', 'postgres')]));
      for (const name of ['add_dashboard_widget', 'update_dashboard_widget', 'save_app_query']) {
        const { properties } = out[name].input_schema as { properties: Record<string, { enum?: string[] }> };
        expect(properties.connection?.enum, name).toEqual(['finance', 'app_db']);
      }
      expect(out.save_app_query.input_schema.required).toEqual(['workflow_id', 'name', 'sql', 'connection']);
      expect(out.add_dashboard_widget.input_schema.required).toEqual(['dashboard_id', 'type', 'title', 'config']);
      expect(out.update_dashboard_widget.input_schema.required).toEqual(['widget_id']);
      // Their text names no engine, the Snowflake default's included (dialect.test.ts); the tools that touch no SQL are unchanged.
      expect(out.save_app_query.description).toBe(workflowAppTools.find((t) => t.name === 'save_app_query')!.description?.replace('read-only Snowflake query', 'read-only SQL query'));
      expect(out.validate_dashboard_widgets.description).toMatch(/^Run every widget's SQL query on the connection it runs on using/);
      for (const name of ['remove_dashboard_widget', 'set_dashboard_filters', 'write_app_files', 'delete_app_query']) {
        expect(out[name], name).toBe(saving.find((t) => t.name === name));
      }
    });

    it('take no connection with one, of any engine', () => {
      expect(withConnectionTools(saving, [conn('warehouse', 'snowflake', 'snowflake', true)])).toBe(saving);
      // Another engine's text is tested in dialect.test.ts; the schemas stay as they are.
      const out = withConnectionTools(saving, [conn('app_db', 'postgres', 'postgres', true)]);
      out.forEach((tool, i) => {
        expect(Object.keys(tool.input_schema.properties as object), tool.name).toEqual(Object.keys(saving[i].input_schema.properties as object));
        expect(tool.input_schema.required, tool.name).toEqual(saving[i].input_schema.required);
      });
    });
  });

  it('describes no semantic views when none of the connections is Snowflake', () => {
    const out = byName(withConnectionTools(tools, [conn('app_db', 'postgres', 'postgres', true), conn('public', 'bigquery', 'bigquery')]));
    expect(JSON.stringify([out.list_tables, out.describe_table])).not.toMatch(/SEMANTIC_VIEW|semantic view/i);
    expect(out.describe_table.input_schema.properties).not.toHaveProperty('include_stats');
  });

  it("names the default's engine and freshness in check_data_availability off Snowflake, and leaves it as it is on a Snowflake default", () => {
    const [scoping] = scopingTools;
    const one = byName(withConnectionTools(tools, [conn('app_db', 'postgres', 'postgres', true)])).check_data_availability;
    expect(one.description).toContain("(the object's PostgreSQL comment)");
    expect(one.description).toContain('It checks the default connection (PostgreSQL). Each matched table with a date or timestamp column (the first 5 such) also carries freshness: {column, latest}');
    expect(one.description).not.toMatch(/snowflake/i);
    expect(one.input_schema).toBe(scoping.input_schema);
    expect(byName(withConnectionTools(tools, [conn('finance', 'snowflake', 'snowflake', true)])).check_data_availability).toBe(scoping);
  });

  it('takes an optional connection on check_data_availability with two or more, whatever the default engine, and says what another is checked on', () => {
    const [scoping] = scopingTools;
    for (const [list, engine] of [
      [[conn('app_db', 'postgres', 'postgres', true), conn('finance', 'snowflake', 'snowflake')], 'PostgreSQL'],
      [[conn('finance', 'snowflake', 'snowflake', true), conn('app_db', 'postgres', 'postgres'), conn('public', 'bigquery', 'bigquery')], 'Snowflake'],
    ] as const) {
      const tool = byName(withConnectionTools(tools, [...list])).check_data_availability;
      expect(tool.input_schema.properties).toEqual({
        connection: { type: 'string', enum: list.map((c) => c.id), description: "The connection (database) to check; omit it for the default connection's prod marts" },
        ...scoping.input_schema.properties,
      });
      expect(tool.input_schema.required).toEqual(['question']);
      expect(tool.description).toContain(
        `Without \`connection\` it checks the default connection, \`${list[0].id}\` (${engine}). With \`connection\` it checks that connection instead, in the schemas it answers from ("Answers from" under "Connections"), with no dbt upstream lookup. On a connection of another engine than Snowflake, each matched table with a date or timestamp column (the first 5 such) also carries freshness: {column, latest}`,
      );
      // The connection a call names decides the engine.
      expect(tool.description).toContain("(the object's comment)");
      expect(tool.description).not.toContain("(the object's Snowflake comment)");
    }
  });

  it("never says check_data_availability checks a pick in a run limited to picks that leave the org's default out", () => {
    const [scoping] = scopingTools;
    for (const picks of [[conn('app_db', 'postgres', 'postgres')], [conn('app_db', 'postgres', 'postgres'), conn('public', 'bigquery', 'bigquery')]]) {
      const out = byName(withConnectionTools(tools, picks));
      expect(out.check_data_availability).toBe(scoping);
      // The SQL tools still name the picks' engine.
      expect(out.run_sql.description).not.toMatch(/snowflake/i);
    }
  });

  it("leaves check_data_availability as it is in an unlimited run of an org with no default, whatever its first connection's engine", () => {
    // With no default the tool runs on the Snowflake path (connectors/scoping.ts), so it never checks the first connection.
    const [scoping] = scopingTools;
    for (const list of [[conn('app_db', 'postgres', 'postgres')], [conn('app_db', 'postgres', 'postgres'), conn('finance', 'snowflake', 'snowflake')]]) {
      expect(byName(withConnectionTools(tools, list)).check_data_availability).toBe(scoping);
    }
  });

  it("says check_data_availability refuses, and why, in a run limited to picks that leave the org's default out, whatever their engines", () => {
    const [scoping] = scopingTools;
    const refusal = 'This conversation is limited to the databases picked in the composer (ops): "finance" isn\'t one of them. The user can add it in the composer\'s Sources.';
    // One Snowflake pick (whose SQL tools keep the static definitions), one of another engine, two, and none left.
    for (const picks of [[conn('ops', 'snowflake', 'snowflake')], [conn('app_db', 'postgres', 'postgres')], [conn('app_db', 'postgres', 'postgres'), conn('ops', 'snowflake', 'snowflake')], []]) {
      const without = byName(withConnectionTools(tools, picks));
      const out = byName(withConnectionTools(tools, picks, { orgDefaultRefusal: refusal }));
      expect(out.check_data_availability.description, picks.map((c) => c.id).join()).toBe(
        `Checks whether data is in the prod marts of the org's default connection, and only that one, so this conversation can't use it: every call is refused. ${refusal} Look data up with list_tables and describe_table instead.`,
      );
      expect(out.check_data_availability.input_schema).toBe(scoping.input_schema);
      for (const name of ['list_tables', 'describe_table', 'run_sql', 'generate_chart']) expect(out[name]).toEqual(without[name]);
    }
    expect(withConnectionTools(tools, [conn('ops', 'snowflake', 'snowflake')], { orgDefaultRefusal: refusal }).filter((t) => t.name !== 'check_data_availability')).toEqual(tools.filter((t) => t.name !== 'check_data_availability'));
  });

  // The first pick, with its own catalog, is checked in place of the default, as another connection is (connectors/scoping.ts).
  it("describes check_data_availability as checking the first pick's own catalog when it stands in for the default, taking connection with two", () => {
    const [scoping] = scopingTools;
    const picks = [conn('app_db', 'postgres', 'postgres'), conn('ops', 'snowflake', 'snowflake')];
    const two = byName(withConnectionTools(tools, picks, { pickedDefaultCatalog: true })).check_data_availability;
    expect(two.input_schema.properties).toEqual({
      connection: { type: 'string', enum: ['app_db', 'ops'], description: 'The connection (database) to check; omit it for the first pick, `app_db`' },
      ...scoping.input_schema.properties,
    });
    expect(two.description).toContain(
      'Without `connection` it checks the first pick, `app_db` (PostgreSQL), in the schemas its own catalog answers from. With `connection` it checks that connection instead, in the schemas it answers from ("Answers from" under "Connections"). Neither looks up dbt upstream. On a connection of another engine than Snowflake, each matched table',
    );
    // Not the org's default: no prod marts and no dbt upstream lookup without `connection`.
    expect(two.description).not.toContain('Without `connection` it checks the default connection');
    expect(two.description).not.toContain('with no dbt upstream lookup');
    // One Postgres pick: its engine, not Snowflake's.
    const one = byName(withConnectionTools(tools, [picks[0]], { pickedDefaultCatalog: true })).check_data_availability;
    expect(one.description).toContain('It checks the default connection (PostgreSQL).');
    expect(one.description).not.toMatch(/snowflake/i);
    // One Snowflake pick: the static definition.
    expect(byName(withConnectionTools(tools, [picks[1]], { pickedDefaultCatalog: true })).check_data_availability).toBe(scoping);
  });
});
