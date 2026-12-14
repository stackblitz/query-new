import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { builderSystemPrompt } from '../builder-prompt';
import { certificationReviewSystemPrompt } from '../certification-prompt';
import { runConnectionList } from '@/lib/warehouse/run-connections';
import { dashboardDrilldownSystemPrompt, dashboardSystemPrompt } from '../dashboard-prompt';
import { ALL_CONNECTOR_TYPES, builderTools, certificationFixTools, certificationReviewTools, chatTools, dashboardTools } from '../connectors/registry';
import { withConnectionTools } from '../tools/connections';
import { withMetricsDocsDescription } from '../tools/github';
import { analyticsSystemPrompt } from './chat';
import { marts } from './catalog';
import { hasSnowflakeConnection, promptDialect } from './dialect';
import { financialCube, hasCubes } from './semantic';

// The SQL the prompts teach follows the default connection's dialect.
// A Snowflake org's prompts are pinned byte for byte by golden.test.ts; these
// cover the same pack with another engine as its default: here the neutral
// Example Co fixture pack.

// The build's pack connectors are a neutral pack's (example-db), whatever pack it compiles in.
vi.mock('@org-pack/connectors', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('@org-pack/connector-prompts', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('#org-pack/connector-config', () => import('@/lib/org-config/__fixtures__/example-pack'));

const root = new URL('../../../../', import.meta.url);
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, root)), 'utf8');
const EXAMPLE = 'src/lib/org-config/__fixtures__/packs/example/';

const PACK_ORG = read(`${EXAMPLE}org.yaml`);
const WAREHOUSE_SECTION = /^warehouse:\n(?: {2}.*\n)+/m;
const POSTGRES = `connections:
  app_db:
    type: postgres
    label: App database
    default: true
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:PG }
`;
const SNOWFLAKE_TOO = `  finance:
    type: snowflake
    label: Finance
    description: The finance warehouse.
    account: a
    username: u
    warehouse: w
    database: EXAMPLE_MARTS
    schema: MARTS
    auth: { mode: pat, secretRef: secret:SF }
`;

const pack = (orgYaml: string) =>
  parseOrgConfigFiles({ orgYaml, semanticYaml: read(`${EXAMPLE}semantic.yaml`), knowledgeMd: read(`${EXAMPLE}knowledge.md`) });

const snowflakePack = pack(PACK_ORG);
const postgresPack = pack(PACK_ORG.replace(WAREHOUSE_SECTION, POSTGRES));
const postgresWithSnowflake = pack(PACK_ORG.replace(WAREHOUSE_SECTION, POSTGRES.replace('    auth: { mode: password, secretRef: secret:PG }\n', '    description: The app database.\n    auth: { mode: password, secretRef: secret:PG }\n') + SNOWFLAKE_TOO));

const prompts = (cfg: typeof snowflakePack) => ({
  chat: analyticsSystemPrompt(cfg, ALL_CONNECTOR_TYPES),
  dashboard: dashboardSystemPrompt(cfg, ALL_CONNECTOR_TYPES),
  certification: certificationReviewSystemPrompt(cfg, ALL_CONNECTOR_TYPES),
  builder: builderSystemPrompt(cfg),
});

describe('prompt dialect', () => {
  it("is the default connection's, Snowflake for a warehouse section or no config", () => {
    expect(promptDialect(undefined)).toBe('snowflake');
    expect(promptDialect(snowflakePack)).toBe('snowflake');
    expect(promptDialect(postgresPack)).toBe('postgres');
    expect(promptDialect(postgresWithSnowflake)).toBe('postgres');
  });

  it('teaches Postgres SQL when the default connection is Postgres', () => {
    for (const [mode, text] of Object.entries(prompts(postgresPack))) {
      for (const snowflakeOnly of ['DATEADD(', 'TO_DATE(:range', 'CURRENT_DATE()', 'upper-cases unquoted names', 'TO_CHAR(d, \'YYYY-MM-DD\') AS "month"']) {
        expect(text, `${mode}: ${snowflakeOnly}`).not.toContain(snowflakeOnly);
      }
    }
    const { chat, dashboard, certification, builder } = prompts(postgresPack);
    expect(chat).toContain("`date_col >= CURRENT_DATE - INTERVAL 'N day' AND date_col < CURRENT_DATE`");
    expect(dashboard).toContain('`WHERE date_col BETWEEN :range_start AND :range_end`');
    expect(dashboard).toContain('You have access to PostgreSQL for querying data');
    expect(certification).toContain('`WHERE date_col BETWEEN :range_start AND :range_end`');
    expect(builder).toContain("`WHERE day >= CURRENT_DATE - :days * INTERVAL '1 day'`");
    expect(builder).toContain('PostgreSQL folds unquoted names to lower case');
  });

  it("renders no Snowflake text with one BigQuery connection, and that engine's hints", () => {
    const bigquery = parseOrgConfigFiles({
      orgYaml: `connections:
  public:
    type: bigquery
    label: Public data
    default: true
    projectId: my-billing
    location: US
    datasets: [bigquery-public-data.samples]
    auth: { mode: service-account-json, secretRef: secret:BQ }
`,
    });
    // check_data_availability included: it runs on any engine's default.
    const connectors = ALL_CONNECTOR_TYPES;
    const chat = analyticsSystemPrompt(bigquery, connectors);
    for (const [mode, text] of Object.entries({ chat, certification: certificationReviewSystemPrompt(bigquery, connectors), builder: builderSystemPrompt(bigquery) })) {
      expect(text, mode).not.toMatch(/snowflake|SEMANTIC_VIEW|DATEADD|COMMENT ILIKE/i);
    }
    expect(chat).toContain('- **run_sql**: Execute SQL queries against BigQuery.');
    expect(chat).toContain('## SQL Dialect\n\nThe database is BigQuery: write every query in its dialect. Answers from: `bigquery-public-data.samples`.');
    expect(chat).toContain('**BigQuery dialect**\n- Date windows');
    expect(chat).toContain('DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY)');
    expect(chat).not.toContain('## Connections');
  });

  it("names the default's engine in the scope check and its freshness off Snowflake, and keeps Snowflake's text on Snowflake", () => {
    const freshness = 'A matched table with a date or timestamp column also carries `freshness`';
    for (const mode of ['chat', 'dashboard'] as const) {
      const postgres = prompts(postgresPack)[mode];
      expect(postgres, mode).toContain("Read any `matched[].description` (the object's PostgreSQL comment)");
      expect(postgres, mode).toContain("When a matched object's description (its PostgreSQL comment) hints");
      expect(postgres, mode).toContain("Part of the catalog check failed or was incomplete (some tables' columns were not read: a lookup failed or ran out of time, or there were too many tables to read them all)");
      expect(postgres, mode).toContain(freshness);
      const snowflake = prompts(snowflakePack)[mode];
      expect(snowflake, mode).toContain("Read any `matched[].description` (the object's Snowflake comment)");
      expect(snowflake, mode).toContain("Part of the catalog check failed or was incomplete (a `SHOW SEMANTIC VIEWS`/`SHOW COLUMNS` lookup failed, or a `SHOW` returned Snowflake's 10,000-row maximum and may have been cut)");
      expect(snowflake, mode).not.toContain(freshness);
    }
  });

  it('lists every connection with its engine, the routing rules and each dialect, with two or more', () => {
    const chat = prompts(postgresWithSnowflake).chat;
    expect(chat).toContain('## Connections\n\nThis org has 2 databases.');
    expect(chat).toContain('- **`app_db`**: App database (PostgreSQL, the default). The app database. Answers from: `public`.');
    expect(chat).toContain('- **`finance`**: Finance (Snowflake). The finance warehouse. Answers from: `EXAMPLE_MARTS.MARTS`.');
    expect(chat).toContain('- One statement runs on one connection. There are no cross-database joins');
    expect(chat).toContain('aggregate each side to a shared grain (day, week, customer id) in its own database');
    expect(chat).toContain('### `app_db`\n\n**PostgreSQL dialect**');
    expect(chat).toContain('### `finance`\n\n**Snowflake dialect**');
    // The pack has cubes: the Snowflake hints keep their semantic-view trap.
    expect(chat).toContain('a semantic view is queried through `SELECT * FROM SEMANTIC_VIEW(...)`');
    expect(chat).toContain('- **run_sql**: Execute SQL queries on the connection it names (see "Connections").');
    for (const mode of ['dashboard', 'certification', 'builder'] as const) expect(prompts(postgresWithSnowflake)[mode], mode).toContain('## Connections');
    // Widgets and app queries are saved on the connection their tool names: no prompt keeps them on the default.
    for (const mode of ['chat', 'dashboard', 'certification', 'builder'] as const) {
      expect(prompts(postgresWithSnowflake)[mode], mode).not.toMatch(/runs? on the default connection|save only SQL you ran there|build widgets only from SQL/);
    }
    expect(prompts(postgresWithSnowflake).builder).toContain('### `finance`\n\n**Snowflake dialect**');
    // One connection of another engine: the builder's own hints already teach it.
    expect(prompts(postgresPack).builder).not.toMatch(/## Connections|## SQL Dialect/);
    for (const text of Object.values(prompts(snowflakePack))) expect(text).not.toMatch(/## Connections|## SQL Dialect/);
  });

  it("describes each connection's own answer surface, calendar table and join keys, and none for the default", () => {
    const catalog = `    answerCatalog:
      answerSurface: { database: ANALYTICS, schemas: [CORE, FINANCE] }
      calendarTable: ANALYTICS.CORE.DIM_DATES
      joins:
        - { from: fct_orders.customer_id, to: dim_customers.customer_id }
        - { from: fct_orders.date_day, to: dim_dates.date_day }
`;
    const cfg = pack(PACK_ORG.replace(WAREHOUSE_SECTION, POSTGRES.replace('    auth: { mode: password, secretRef: secret:PG }\n', '    description: The app database.\n    auth: { mode: password, secretRef: secret:PG }\n') + SNOWFLAKE_TOO + catalog));
    const chat = prompts(cfg).chat;
    expect(chat).toContain(
      '- **`finance`**: Finance (Snowflake). The finance warehouse. Answers from: `ANALYTICS.CORE`, `ANALYTICS.FINANCE`. Calendar table: `ANALYTICS.CORE.DIM_DATES`. Join keys: `fct_orders.customer_id` → `dim_customers.customer_id`, `fct_orders.date_day` → `dim_dates.date_day`.',
    );
    expect(chat).toContain('- **`app_db`**: App database (PostgreSQL, the default). The app database. Answers from: `public`.\n');
    // Everything else is the prompt the same org renders without it.
    expect(chat.replace(/ Answers from: `ANALYTICS[^\n]*/, ' Answers from: `EXAMPLE_MARTS.MARTS`.')).toBe(prompts(postgresWithSnowflake).chat);
  });

  it('describes semantic-view cubes only with a Snowflake connection', () => {
    expect(hasCubes(snowflakePack)).toBe(true);
    expect(hasCubes(postgresPack)).toBe(false);
    expect(financialCube(postgresPack)).toBeUndefined();
    expect(hasSnowflakeConnection(postgresWithSnowflake)).toBe(true);
    expect(hasCubes(postgresWithSnowflake)).toBe(true);
    // The pack's knowledge.md still names its cubes: that is the org's text, not the app's.
    const cubeSections = ['## Semantic Cubes — FIND THE RIGHT CUBE FIRST', '## PRIMARY SOURCE FOR ARR/FINANCIAL QUERIES', 'SELECT * FROM SEMANTIC_VIEW('];
    const postgresChat = prompts(postgresPack).chat;
    for (const section of cubeSections) {
      expect(postgresChat).not.toContain(section);
      expect(prompts(snowflakePack).chat).toContain(section);
    }
    expect(postgresChat).toContain('## Plain Marts — FIND THE DOCUMENTED TABLE FIRST');
  });
});

// The lines #636 rewrote, left out of W.2's first PR: the dashboard
// prompt's names for the widget SQL's engine, and the tool text, which W.9's
// per-connection descriptions now carry.
describe('the remaining Snowflake text, with another default', () => {
  // check_data_availability is off without a Snowflake default (its health), as in the BigQuery case above.
  const connectors = new Set([...ALL_CONNECTOR_TYPES].filter((c) => c !== 'scoping'));
  const allTools = () => [
    ...chatTools(connectors),
    ...dashboardTools(connectors),
    ...builderTools(connectors),
    ...certificationReviewTools(connectors),
    ...certificationFixTools(connectors),
  ];
  // As run.ts applies them.
  const toolsFor = (cfg: typeof snowflakePack) => withMetricsDocsDescription(withConnectionTools(allTools(), runConnectionList(cfg?.org)), cfg);
  // The app's text, not the org's: a pack's semantic.yaml may say which events ARE in Snowflake.
  const SNOWFLAKE_NAMES = ['NON-SNOWFLAKE', 'Non-Snowflake', 'non-Snowflake', 'Snowflake widget', 'Snowflake queries', 'Snowflake tables', 'Snowflake table', 'Snowflake KPIs', 'NOT a Snowflake', 'Snowflake `SELECT', 'Snowflake data', 'live in Snowflake', 'outside Snowflake', 'instead of Snowflake', 'back to Snowflake', 'query Snowflake', 'exploring Snowflake'];

  it('names the default\'s engine in the dashboard and drill-down prompts, where they said Snowflake', () => {
    const dashboard = dashboardSystemPrompt(postgresPack, connectors);
    const drilldown = dashboardDrilldownSystemPrompt(postgresPack, connectors);
    for (const name of SNOWFLAKE_NAMES) {
      expect(dashboard, name).not.toContain(name);
      expect(drilldown, name).not.toContain(name);
    }
    expect(dashboard).toContain('## NON-POSTGRESQL DATA SOURCES\n\nSome data lives outside PostgreSQL.');
    expect(dashboard).toContain('1. **For PostgreSQL widgets: always query data first**');
    expect(dashboard).toContain('(Tool-backed widgets: call the tool first instead — see "NON-POSTGRESQL DATA SOURCES".)');
    expect(dashboard).toContain('- **list_tables**: Discover available PostgreSQL tables');
    expect(dashboard).toContain('## Non-PostgreSQL Source Reference');
    // The pack's own connector text takes the engine too.
    expect(dashboard).toContain('0. **Route to the right source FIRST** — example-database questions use `query_example_db`, not PostgreSQL.');
    expect(dashboard).toContain('This data does NOT live in PostgreSQL.');
    expect(drilldown).toContain('3. You may run new PostgreSQL queries for follow-up cuts');
    // Snowflake's are the goldens (golden.test.ts); the drill-down's too.
    expect(dashboardSystemPrompt(snowflakePack, connectors)).toContain('## NON-SNOWFLAKE DATA SOURCES\n\nSome data lives outside Snowflake.');
  });

  it('teaches no Snowflake SQL and names no Snowflake in any tool text with one Postgres connection', () => {
    for (const tool of toolsFor(postgresPack)) {
      expect(JSON.stringify(tool), tool.name).not.toMatch(/snowflake|TO_DATE\(|DATEADD|SEMANTIC_VIEW/i);
    }
    const byName = Object.fromEntries(toolsFor(postgresPack).map((t) => [t.name, t]));
    const property = (tool: string, name: string) => (byName[tool].input_schema.properties as Record<string, { description: string }>)[name].description;
    expect(byName.add_dashboard_widget.description).toContain('  WHERE date_col BETWEEN :range_start AND :range_end\nHardcode a window (... - INTERVAL \'30 day\')');
    expect(property('add_dashboard_widget', 'query')).toBe('SQL query for data refresh (PostgreSQL widgets only)');
    expect(property('add_dashboard_widget', 'data_source')).toMatch(/^Non-PostgreSQL data source for refresh\. For tool-backed widgets/);
    expect(property('update_dashboard_widget', 'data_source')).toBe('Updated non-PostgreSQL data source for refresh (see add_dashboard_widget).');
    expect(byName.validate_dashboard_widgets.description).toMatch(/^Run every widget's SQL query against PostgreSQL using/);
    expect(byName.save_app_query.description).toMatch(/^Save \(or replace\) a named, read-only PostgreSQL query/);
    expect(byName.get_metrics_docs.description).toContain('It includes the correct PostgreSQL tables, ready-to-run SQL');
    // The pack's metric families stay listed.
    expect(byName.get_metrics_docs.description).toContain('ALL metrics — revenue (ARR, MRR)');
  });

  // With two or more, a widget's or app query's SQL is saved on the connection its call names: the tool text,
  // written once per run, names no engine, whatever the default's.
  const snowflakeDefault = pack(PACK_ORG.replace(WAREHOUSE_SECTION, `connections:\n${SNOWFLAKE_TOO.replace('    label: Finance\n', '    label: Finance\n    default: true\n')}${POSTGRES.replace('connections:\n', '').replace('    default: true\n', '    description: The app database.\n')}`));
  const SAVED_SQL_TOOLS = ['add_dashboard_widget', 'update_dashboard_widget', 'validate_dashboard_widgets', 'save_app_query'];

  it('names no engine and teaches no one engine\'s SQL in the widget and app tools with Snowflake and Postgres, whichever is the default', () => {
    expect(runConnectionList(snowflakeDefault.org).map((c) => [c.id, c.default])).toEqual([['finance', true], ['app_db', false]]);
    const withoutConnection = (tool: ReturnType<typeof toolsFor>[number]) => {
      const { connection: _connection, ...properties } = tool.input_schema.properties as Record<string, unknown>;
      return { ...tool, input_schema: { ...tool.input_schema, properties } };
    };
    const [postgresFirst, snowflakeFirst] = [postgresWithSnowflake, snowflakeDefault].map((cfg) => Object.fromEntries(toolsFor(cfg).map((t) => [t.name, t])));
    for (const byName of [postgresFirst, snowflakeFirst]) {
      for (const name of SAVED_SQL_TOOLS) expect(JSON.stringify(byName[name]), name).not.toMatch(/snowflake|postgres|TO_DATE\(|DATEADD|INTERVAL/i);
      const property = (tool: string, name: string) => (byName[tool].input_schema.properties as Record<string, { description: string }>)[name].description;
      expect(property('add_dashboard_widget', 'query')).toBe("SQL query for data refresh, in the dialect of the widget's `connection` (not for tool-backed widgets)");
      expect(property('add_dashboard_widget', 'data_source')).toMatch(/^Non-SQL data source for refresh\. For tool-backed widgets/);
      expect(property('update_dashboard_widget', 'data_source')).toBe('Updated non-SQL data source for refresh (see add_dashboard_widget).');
      expect(byName.add_dashboard_widget.description).toContain('  WHERE date_col BETWEEN :range_start AND :range_end, each bound as the widget\'s connection writes it (its "Dashboard range" under "Connections")\nHardcode a window (as that connection\'s "Date windows" write one) only when');
      expect(byName.save_app_query.description).toMatch(/^Save \(or replace\) a named, read-only SQL query the app can run/);
    }
    // The same text whichever is the default.
    for (const name of SAVED_SQL_TOOLS) expect(withoutConnection(snowflakeFirst[name]), name).toEqual(withoutConnection(postgresFirst[name]));
    // The hints it points at are in every prompt these tools are offered in.
    for (const cfg of [postgresWithSnowflake, snowflakeDefault]) {
      for (const [mode, text] of Object.entries(prompts(cfg))) {
        expect(text, mode).toContain('- Dashboard range: `d BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end)`');
        expect(text, mode).toContain('- Dashboard range: `d BETWEEN :range_start AND :range_end`');
      }
    }
  });

  it("writes the widget tools for the Postgres default beside a Snowflake connection, each widget's validation on its own connection", () => {
    const byName = Object.fromEntries(toolsFor(postgresWithSnowflake).map((t) => [t.name, t]));
    for (const name of [...SAVED_SQL_TOOLS, 'get_metrics_docs']) {
      expect(JSON.stringify(byName[name]), name).not.toMatch(/snowflake|TO_DATE\(|DATEADD/i);
    }
    // Each widget runs on its own connection; one the run doesn't have is skipped.
    expect(byName.validate_dashboard_widgets.description).toMatch(/^Run every widget's SQL query on the connection it runs on using the dashboard's current filter values and report which widgets return data, which are empty, and which errored\. A widget on a connection that isn't one of this run's \(disabled or removed\) is skipped, not run\.\n/);
    // The metrics doc's tables may be on either connection: it names no engine.
    expect(byName.get_metrics_docs.description).toContain('It includes the correct tables, ready-to-run SQL');
    expect(byName.get_metrics_docs.description).toContain('ALL metrics — revenue (ARR, MRR)');
  });

  it('leaves every tool text as it is with a Snowflake default alone, and the metrics doc beside another engine', () => {
    const statics = Object.fromEntries(withMetricsDocsDescription(allTools(), snowflakePack).map((t) => [t.name, t]));
    for (const tool of toolsFor(snowflakePack)) expect(tool, tool.name).toEqual(statics[tool.name]);
    // Beside another engine the widget and app tools name none (above).
    const withPostgres = Object.fromEntries(toolsFor(snowflakeDefault).map((t) => [t.name, t]));
    expect(withPostgres.get_metrics_docs).toEqual(statics.get_metrics_docs);
  });
});

describe('where the prompts start, by the engine', () => {
  const MYSQL = POSTGRES.replace('type: postgres', 'type: mysql').replace('    database: app\n', '    databases: [shop, reporting]\n').replace('    schemas: [public]\n', '');
  const surface = (org: string) => org.replace(/^ {2}answerSurface:\n(?: {4}.*\n)+/m, '  answerSurface:\n    database: shop\n    schemas: [reporting]\n');

  it('is database.schema.* on an engine with a level above schemas', () => {
    expect(marts(pack(surface(PACK_ORG)))?.start).toBe('shop.reporting.*');
    expect(marts(pack(surface(PACK_ORG.replace(WAREHOUSE_SECTION, POSTGRES))))?.start).toBe('shop.reporting.*');
  });

  it("is database.* on MySQL, whose tables are named database.table, never under the connection's first database", () => {
    expect(marts(pack(surface(PACK_ORG.replace(WAREHOUSE_SECTION, MYSQL))))?.start).toBe('reporting.*');
  });
});
