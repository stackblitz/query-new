import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { builderSystemPrompt } from '../builder-prompt';
import { certificationReviewSystemPrompt } from '../certification-prompt';
import { dashboardSystemPrompt } from '../dashboard-prompt';
import { ALL_CONNECTOR_TYPES } from '../connectors/registry';
import { analyticsSystemPrompt } from './chat';
import { connectionsSection, exampleConnections, joinExampleTargets } from './connections';
import { withPickedConnections } from '@/lib/warehouse/run-connections';

// Example SQL under the connection it is written for: each reference
// query and the catalog's join examples, with two or more connections. One
// connection renders neither, so the goldens are unchanged (golden.test.ts).
// The org is the neutral Example Co fixture pack.

// The build's pack connectors are a neutral pack's (example-db), whatever pack it compiles in.
vi.mock('@org-pack/connectors', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('@org-pack/connector-prompts', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('#org-pack/connector-config', () => import('@/lib/org-config/__fixtures__/example-pack'));

const root = new URL('../../../../', import.meta.url);
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, root)), 'utf8');
const EXAMPLE = 'src/lib/org-config/__fixtures__/packs/example/';

// Plus a join example that names no cube, as a pack's catalog may have.
const FACT_JOIN_EXAMPLE = `    - title: Direct Fact Table to Accounts
      sql: |-
        SELECT metrics.*, accounts.*
        FROM example_marts.marts.fact_account_metrics_daily metrics
        JOIN example_marts.marts.dim_accounts accounts
            ON metrics.account_id = accounts.account_id
`;
const PACK_ORG = read(`${EXAMPLE}org.yaml`).replace('  upstreamSources:\n', `${FACT_JOIN_EXAMPLE}  upstreamSources:\n`);
const WAREHOUSE_SECTION = /^warehouse:\n(?: {2}.*\n)+/m;
const connection = (id: string, type: 'snowflake' | 'postgres', isDefault: boolean, database = 'EXAMPLE_MARTS') =>
  type === 'postgres'
    ? `  ${id}:
    type: postgres
    label: App database
    description: The app database.
${isDefault ? '    default: true\n' : ''}    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:PG }
`
    : `  ${id}:
    type: snowflake
    label: Finance ${id}
    description: The ${id} warehouse.
${isDefault ? '    default: true\n' : ''}    account: a
    username: u
    warehouse: w
    database: ${database}
    schema: MARTS
    auth: { mode: pat, secretRef: secret:SF }
`;
const pack = (...connections: string[]) =>
  parseOrgConfigFiles({
    orgYaml: PACK_ORG.replace(WAREHOUSE_SECTION, `connections:\n${connections.join('')}`),
    semanticYaml: read(`${EXAMPLE}semantic.yaml`),
    knowledgeMd: read(`${EXAMPLE}knowledge.md`),
  });
const singleSnowflake = parseOrgConfigFiles({ orgYaml: PACK_ORG, semanticYaml: read(`${EXAMPLE}semantic.yaml`), knowledgeMd: read(`${EXAMPLE}knowledge.md`) });
// The pack's join examples read `example_marts.marts.*`: here no connection's database, so the non-cube join stays on the default.
const postgresDefault = pack(connection('app_db', 'postgres', true), connection('finance', 'snowflake', false, 'FINANCE'));

const REFERENCE = '### Reference Query — Day-by-day revenue (recent days, short trends)\n\n';
const JOINS = '### Common Join Patterns\n\n';
const CUBE_JOIN = '**Accounts cube with account details:**';
const FACT_JOIN = '**Direct Fact Table to Accounts:**';
const modes = (cfg: typeof singleSnowflake) => ({
  chat: analyticsSystemPrompt(cfg, ALL_CONNECTOR_TYPES),
  dashboard: dashboardSystemPrompt(cfg, ALL_CONNECTOR_TYPES),
  certification: certificationReviewSystemPrompt(cfg, ALL_CONNECTOR_TYPES),
});

describe('example SQL under its connection', () => {
  it('runs the reference queries and a join naming a cube on the Snowflake connection, and the other joins on the default, with Snowflake plus Postgres and the joins\' tables in neither database', () => {
    expect(exampleConnections(postgresDefault)).toMatchObject({ joinExamples: { id: 'app_db' }, referenceQueries: { id: 'finance' } });
    expect(joinExampleTargets(postgresDefault)).toMatchObject([
      { title: 'Accounts cube with account details', connection: { id: 'finance' }, cube: 'CUBE_ACCOUNTS_DAILY' },
      { title: 'Direct Fact Table to Accounts', connection: { id: 'app_db' } },
    ]);
    for (const [mode, text] of Object.entries(modes(postgresDefault))) {
      // Where each renders.
      expect(text, mode).toContain(`${REFERENCE}Run it on \`finance\` (Snowflake).\n\n\`\`\`sql\nSELECT`);
      // The cube join reads a Snowflake semantic view: not runnable on the Postgres default, so each join says where it runs.
      expect(text, mode).toContain(`${JOINS}${CUBE_JOIN} Run it on \`finance\` (Snowflake).\n\`\`\`sql\n`);
      expect(text, mode).toContain(`\n\n${FACT_JOIN} Run it on \`app_db\` (PostgreSQL).\n\`\`\`sql\n`);
      expect(text, mode).not.toContain('run them there');
      // Under each connection in the Connections section, beside its engine's hints.
      // From its heading to the next heading, ### or ##.
      const section = (id: string) => {
        const start = text.indexOf(`### \`${id}\`\n\n**`);
        const ends = ['\n\n### ', '\n\n## '].map((h) => text.indexOf(h, start + 1)).filter((i) => i > 0);
        return text.slice(start, Math.min(...ends));
      };
      expect(section('app_db'), mode).toMatch(/^### `app_db`\n\n\*\*PostgreSQL dialect\*\*\n[\s\S]+\n\nExample SQL written for it: Common Join Patterns — Direct Fact Table to Accounts\.$/);
      expect(section('finance'), mode).toMatch(
        /^### `finance`\n\n\*\*Snowflake dialect\*\*\n[\s\S]+\n\nExample SQL written for it: Reference Query — Day-by-day revenue \(recent days, short trends\); Reference Query — Month-end revenue by plan \(closed months\); Common Join Patterns — Accounts cube with account details\.$/,
      );
    }
    // The builder renders neither the queries nor the joins, so its Connections section lists none.
    expect(builderSystemPrompt(postgresDefault)).toContain('## Connections');
    expect(builderSystemPrompt(postgresDefault)).not.toContain('Example SQL written for it');
    expect(connectionsSection(postgresDefault)).not.toContain('Example SQL written for it');
  });

  it('runs a join whose tables are in a Snowflake connection\'s database there, not on the Postgres default', () => {
    const cfg = pack(connection('app_db', 'postgres', true), connection('finance', 'snowflake', false));
    expect(joinExampleTargets(cfg)).toMatchObject([
      { title: 'Accounts cube with account details', connection: { id: 'finance' }, cube: 'CUBE_ACCOUNTS_DAILY' },
      // `example_marts.marts.fact_account_metrics_daily`: finance's database, EXAMPLE_MARTS.
      { title: 'Direct Fact Table to Accounts', connection: { id: 'finance' } },
    ]);
    for (const [mode, text] of Object.entries(modes(cfg))) {
      expect(text, mode).toContain(`${JOINS}Written for \`finance\` (Snowflake): run them there.\n\n${CUBE_JOIN}\n\`\`\`sql`);
      expect(text, mode).not.toContain('Run it on `app_db`');
      expect(text, mode).toMatch(/### `finance`\n\n\*\*Snowflake dialect\*\*\n[\s\S]+?\n\nExample SQL written for it: Reference Query — [^\n]+; Common Join Patterns\.\n/);
      expect(text.split('Example SQL written for it').length, mode).toBe(2);
    }
  });

  it('reads quoted three-part names as Snowflake resolves them, and not names in comments or strings', () => {
    const base = pack(connection('app_db', 'postgres', true), connection('finance', 'snowflake', false));
    const runsOn = (...sql: string[]) =>
      joinExampleTargets({ ...base, org: { ...base.org, catalog: { ...base.org.catalog!, joinExamples: sql.map((s, i) => ({ title: `J${i}`, sql: s })) } } })?.map(
        (t) => t.connection?.id,
      );
    // finance's database is EXAMPLE_MARTS: "EXAMPLE_MARTS" is it, quoted; "example_marts" is another database.
    expect(
      runsOn(
        'SELECT * FROM "EXAMPLE_MARTS"."MARTS"."DIM_USERS"',
        'SELECT * FROM "EXAMPLE_MARTS".marts.dim_users',
        'SELECT * FROM Example_Marts.Marts.Dim_Users',
        'SELECT * FROM example_marts . marts . dim_users',
        'SELECT * FROM "example_marts"."marts"."dim_users"',
      ),
    ).toEqual(['finance', 'finance', 'finance', 'finance', 'app_db']);
    // A comment or a string literal names nothing the query reads.
    expect(
      runsOn(
        '-- copied from example_marts.marts.dim_users\nSELECT * FROM public.users',
        '/* example_marts.marts.dim_users */ SELECT * FROM public.users',
        "SELECT * FROM public.users WHERE note = 'example_marts.marts.dim_users'",
        "SELECT * FROM public.users WHERE note = 'it''s CUBE_ACCOUNTS_DAILY'",
        'SELECT "it\'s" FROM example_marts.marts.dim_users',
      ),
    ).toEqual(['app_db', 'app_db', 'app_db', 'app_db', 'finance']);
  });

  it('puts both on a Snowflake default', () => {
    const cfg = pack(connection('finance', 'snowflake', true), connection('app_db', 'postgres', false));
    const { chat } = modes(cfg);
    expect(chat).toContain(`${REFERENCE}Run it on \`finance\` (Snowflake).`);
    // Every join runs on the Snowflake default, the cube one too: one line for the block.
    expect(chat).toContain(`${JOINS}Written for \`finance\` (Snowflake): run them there.\n\n${CUBE_JOIN}\n\`\`\`sql`);
    expect(chat).toMatch(/Example SQL written for it: Reference Query — [^\n]+; Common Join Patterns\.\n\n### `app_db`/);
    expect(chat.split('Example SQL written for it').length).toBe(2);
  });

  it('names no connection for the reference queries, or a join in a database both have, with two Snowflake connections, neither the default', () => {
    const cfg = pack(connection('app_db', 'postgres', true), connection('finance', 'snowflake', false), connection('sales', 'snowflake', false));
    const { chat } = modes(cfg);
    expect(exampleConnections(cfg)?.referenceQueries).toBeUndefined();
    expect(chat).toContain(`${REFERENCE}Snowflake SQL: run it on the connection with the \`CUBE_ACCOUNTS_DAILY\` semantic view.\n\n\`\`\`sql`);
    expect(chat).toContain(`${JOINS}${CUBE_JOIN} Snowflake SQL: run it on the connection with the \`CUBE_ACCOUNTS_DAILY\` semantic view.\n\`\`\`sql\n`);
    // finance and sales are both EXAMPLE_MARTS: no one connection, so it is unlabelled rather than put on the default.
    expect(joinExampleTargets(cfg)?.[1]).toEqual({ title: 'Direct Fact Table to Accounts', connection: undefined });
    expect(chat).toContain(`\n\n${FACT_JOIN}\n\`\`\`sql\n`);
    expect(chat).not.toContain('Example SQL written for it');
    // With sales on another database, it is finance's.
    const apart = pack(connection('app_db', 'postgres', true), connection('finance', 'snowflake', false), connection('sales', 'snowflake', false, 'SALES'));
    expect(joinExampleTargets(apart)?.[1].connection?.id).toBe('finance');
  });

  it('renders neither with one connection, so those prompts are unchanged', () => {
    expect(exampleConnections(singleSnowflake)).toBeUndefined();
    expect(joinExampleTargets(singleSnowflake)).toBeUndefined();
    for (const text of Object.values(modes(singleSnowflake))) {
      expect(text).toContain(`${REFERENCE}\`\`\`sql\nSELECT`);
      expect(text).toContain(`${JOINS}**Accounts cube with account details:**`);
      expect(text).not.toMatch(/Run it on|Written for|Example SQL written for it/);
    }
  });
});

// The catalog and semantic.yaml's tables are the org's default's until W.6 gives them a connection, and
// the cubes are on the connection with the semantic views: a chat limited to picks hears only about those it picked,
// and its join examples are placed by the org's own connections, not the narrowed view's promoted default.
describe('a chat limited to picks hears only about their tables and examples', () => {
  // finance (the default) holds EXAMPLE_MARTS, the catalog's database, and the cubes; ops is another Snowflake database.
  const cfg = pack(connection('finance', 'snowflake', true), connection('ops', 'snowflake', false, 'OPS'), connection('app_db', 'postgres', false));
  const withoutDbt = new Set([...ALL_CONNECTOR_TYPES].filter((c) => c !== 'dbt' && c !== 'dbt-lineage'));
  const chat = (picked: string[] | undefined, on = cfg) => analyticsSystemPrompt(withPickedConnections(on, picked), withoutDbt);
  // The pack's Snowflake tables, cubes and examples, and the sections that list them.
  const SNOWFLAKE_ONLY = /example_marts|\b(fact|dim|int|stg)_[a-z]|CUBE_|SEMANTIC_VIEW|Common Join Patterns|Data Flow Overview|Join Relationships|Upstream Data Sources|Finance closed-book|Add-ons Count Toward|## Semantic Cubes/i;

  it.each([[['app_db']], [['ops']], [['ops', 'app_db']]])('names none of the default\'s tables, cubes or examples with %j picked', (picked) => {
    const text = chat(picked);
    expect(text.match(SNOWFLAKE_ONLY)?.[0], String(picked)).toBeUndefined();
    // Not even on a Snowflake pick: neither the semantic-view trap nor a join placed on it.
    expect(text).not.toMatch(/Run it on|Written for|Example SQL written for it/);
    expect(text).toContain('## Plain Marts — FIND THE DOCUMENTED TABLE FIRST');
  });

  it('names none of them, nor any connection, when no pick is an enabled connection', () => {
    const text = chat(['gone']);
    expect(text.match(SNOWFLAKE_ONLY)?.[0]).toBeUndefined();
    expect(text).not.toMatch(/## Connections|`(finance|ops|app_db)`/);
    // An org with no Snowflake connection: no cubes either, as the no-Snowflake org's own prompt has none.
    const postgres = pack(connection('app_db', 'postgres', true), connection('billing_db', 'postgres', false));
    expect(chat(undefined, postgres)).not.toContain('## Semantic Cubes');
    expect(chat(['gone'], postgres)).not.toMatch(/## Semantic Cubes|## Connections|`(app_db|billing_db)`/);
  });

  it('keeps them, placed as before, with the default picked', () => {
    for (const text of [chat(['finance', 'app_db']), chat(['finance', 'ops']), chat(undefined)]) {
      expect(text).toContain(`${JOINS}Written for \`finance\` (Snowflake): run them there.\n\n${CUBE_JOIN}`);
      expect(text).toContain('### Data Flow Overview');
      expect(text).toContain('## Semantic Cubes — FIND THE RIGHT CUBE FIRST');
      expect(text).toContain('## Finance closed-book tables');
      expect(text).toContain('Watch out: a semantic view is queried through `SELECT * FROM SEMANTIC_VIEW(...)`');
    }
  });

  it('keeps the cubes and the examples on them with their connection picked, not the default\'s catalog, and the reverse', () => {
    // A Postgres default whose catalog the pack stands in for, and finance the only Snowflake connection, with the cubes.
    const postgres = pack(connection('app_db', 'postgres', true), connection('finance', 'snowflake', false), connection('other', 'postgres', false));
    const cubes = chat(['finance', 'other'], postgres);
    expect(cubes).toContain('## Semantic Cubes — FIND THE RIGHT CUBE FIRST');
    expect(cubes).toContain(`${REFERENCE}Run it on \`finance\` (Snowflake).`);
    // Both joins read finance: the cube one through its semantic view, the other through EXAMPLE_MARTS, its database.
    expect(cubes).toContain(`${JOINS}Written for \`finance\` (Snowflake): run them there.\n\n${CUBE_JOIN}`);
    expect(cubes).not.toMatch(/Data Flow Overview|Join Relationships|Finance closed-book|example_marts\.marts\.\*/);
    // The default picked, finance not: the catalog, but no cube and no join on finance (#731 put them on app_db).
    const catalog = chat(['app_db', 'other'], postgres);
    expect(catalog).toContain('### Data Flow Overview');
    expect(catalog).not.toMatch(/Common Join Patterns|FROM CUBE_ACCOUNTS_DAILY|SEMANTIC_VIEW|Add-ons Count Toward|## Semantic Cubes/);
  });

  it('keeps a join naming a database two connections share when a pick has it, labelled as the picks place it', () => {
    // finance (the default) and ops are both EXAMPLE_MARTS, the join's database: the org places it on neither.
    const shared = pack(connection('finance', 'snowflake', true), connection('ops', 'snowflake', false), connection('app_db', 'postgres', false));
    const joins = (text: string) => text.slice(text.indexOf(JOINS), text.indexOf('\n\n## ', text.indexOf(JOINS)));
    // Only finance has it among the picks: both joins on finance.
    expect(chat(['finance', 'app_db'], shared)).toContain(`${JOINS}Written for \`finance\` (Snowflake): run them there.\n\n${CUBE_JOIN}`);
    expect(chat(['finance', 'app_db'], shared)).toContain(FACT_JOIN);
    // Both have it: unlabelled, as in an unlimited chat.
    expect(joins(chat(['finance', 'ops'], shared))).toContain(FACT_JOIN);
    expect(joins(chat(['finance', 'ops'], shared))).toBe(joins(chat(undefined, shared)));
    // Neither picked: gone.
    expect(chat(['app_db'], shared)).not.toContain(FACT_JOIN);
  });

  it('drops a join reading two connections\' databases unless both are picked', () => {
    // finance (the default) is EXAMPLE_MARTS, ops is OPS: the join reads both, so the org places it on neither.
    const SQL = 'SELECT * FROM example_marts.marts.fact_x JOIN ops.marts.dim_y USING (id)';
    const apart = { ...cfg, org: { ...cfg.org, catalog: { ...cfg.org.catalog!, joinExamples: [...cfg.org.catalog!.joinExamples, { title: 'Two Databases', sql: SQL }] } } };
    for (const picked of [['ops'], ['ops', 'app_db'], ['finance', 'app_db']]) {
      expect(chat(picked, apart), String(picked)).not.toContain(SQL);
    }
    // Both picked, or no limit: kept, unlabelled, since no one connection runs it.
    for (const picked of [['finance', 'ops'], undefined]) {
      expect(chat(picked, apart), String(picked)).toContain(`\n\n**Two Databases:**\n\`\`\`sql\n${SQL}\n\`\`\``);
    }
  });

  it('drops the cubes when no one connection has them and a Snowflake connection they may be on isn\'t picked', () => {
    // A Postgres default and two Snowflake connections: the cubes are on finance or sales.
    const two = pack(connection('app_db', 'postgres', true), connection('finance', 'snowflake', false), connection('sales', 'snowflake', false, 'SALES'));
    // With app_db picked the catalog's text still names the cube (Data Flow Overview), as with finance not picked above.
    for (const picked of [['finance'], ['finance', 'app_db'], ['sales', 'app_db']]) {
      expect(chat(picked, two), String(picked)).not.toMatch(/## Semantic Cubes|SEMANTIC_VIEW|FROM CUBE_ACCOUNTS_DAILY|Add-ons Count Toward|Accounts cube with account details/);
    }
    const both = chat(['finance', 'sales'], two);
    expect(both).toContain('## Semantic Cubes — FIND THE RIGHT CUBE FIRST');
    expect(both).toContain(`${REFERENCE}Snowflake SQL: run it on the connection with the \`CUBE_ACCOUNTS_DAILY\` semantic view.`);
  });
});

// semantic.yaml records the connection each cube's semantic view is on: only that connection's hints teach
// SEMANTIC_VIEW, and the reference queries and joins on a cube run there. Unnamed, a cube is on the default
// when it is Snowflake, else on the only Snowflake connection, else on any Snowflake connection, as before.
describe('the semantic views on the connection semantic.yaml names', () => {
  const TRAP = 'Watch out: a semantic view is queried through `SELECT * FROM SEMANTIC_VIEW(...)`';
  const cubesOn = (on: string | undefined, ...connections: string[]) =>
    parseOrgConfigFiles({
      orgYaml: connections.length > 0 ? PACK_ORG.replace(WAREHOUSE_SECTION, `connections:\n${connections.join('')}`) : PACK_ORG,
      semanticYaml: on ? read(`${EXAMPLE}semantic.yaml`).replace(/^( {2}- name: EXAMPLE_MARTS\.\w+\.CUBE_\w+\n)/gm, `$1    connection: ${on}\n`) : read(`${EXAMPLE}semantic.yaml`),
      knowledgeMd: read(`${EXAMPLE}knowledge.md`),
    });
  // A connection's part of the Connections section: from its heading to the next heading, ### or ##.
  const section = (text: string, id: string) => {
    const start = text.indexOf(`### \`${id}\`\n\n**`);
    expect(start, id).toBeGreaterThan(-1);
    const ends = ['\n\n### ', '\n\n## '].map((h) => text.indexOf(h, start + 1)).filter((i) => i > 0);
    return text.slice(start, Math.min(...ends));
  };
  // finance (the default) is EXAMPLE_MARTS, the pack's join database; sales is another Snowflake database.
  const finance = connection('finance', 'snowflake', true);
  const sales = connection('sales', 'snowflake', false, 'SALES');
  const appDb = connection('app_db', 'postgres', false);

  it('teaches SEMANTIC_VIEW only under the connection the cubes name, and runs their examples there', () => {
    const cfg = cubesOn('sales', finance, sales, appDb);
    expect(cfg.semantic.cubes.map((c) => c.connection)).toEqual(['sales', 'sales']);
    expect(exampleConnections(cfg)).toMatchObject({ joinExamples: { id: 'finance' }, referenceQueries: { id: 'sales' } });
    expect(joinExampleTargets(cfg)).toMatchObject([
      { title: 'Accounts cube with account details', connection: { id: 'sales' }, cube: 'CUBE_ACCOUNTS_DAILY' },
      { title: 'Direct Fact Table to Accounts', connection: { id: 'finance' } },
    ]);
    for (const [mode, text] of Object.entries({ ...modes(cfg), builder: builderSystemPrompt(cfg) })) {
      expect(section(text, 'sales'), mode).toContain(TRAP);
      expect(section(text, 'finance'), mode).toContain('**Snowflake dialect**');
      expect(section(text, 'finance'), mode).not.toContain('SEMANTIC_VIEW');
      expect(section(text, 'app_db'), mode).not.toContain('SEMANTIC_VIEW');
      if (mode !== 'builder') expect(text, mode).toContain(`${REFERENCE}Run it on \`sales\` (Snowflake).`);
    }
  });

  it('teaches it only under the default with the cubes unnamed and a Snowflake default, and under each Snowflake connection with none determined', () => {
    const onDefault = modes(cubesOn(undefined, finance, sales, appDb)).chat;
    expect(section(onDefault, 'finance')).toContain(TRAP);
    expect(section(onDefault, 'sales')).not.toContain('SEMANTIC_VIEW');
    // The same as naming the default.
    expect(modes(cubesOn('finance', finance, sales, appDb)).chat).toBe(onDefault);
    // A Postgres default and two Snowflake connections: the cubes may be on either.
    const undetermined = modes(cubesOn(undefined, connection('app_db', 'postgres', true), connection('finance', 'snowflake', false), sales)).chat;
    expect(section(undetermined, 'finance')).toContain(TRAP);
    expect(section(undetermined, 'sales')).toContain(TRAP);
    // Named, only there.
    const named = modes(cubesOn('sales', connection('app_db', 'postgres', true), connection('finance', 'snowflake', false), sales)).chat;
    expect(section(named, 'sales')).toContain(TRAP);
    expect(section(named, 'finance')).not.toContain('SEMANTIC_VIEW');
    expect(named).toContain(`${REFERENCE}Run it on \`sales\` (Snowflake).`);
  });

  it("keeps the cubes in a chat limited to picks only with the connection they name picked", () => {
    const cfg = cubesOn('sales', finance, sales, appDb);
    const withoutDbt = new Set([...ALL_CONNECTOR_TYPES].filter((c) => c !== 'dbt' && c !== 'dbt-lineage'));
    const chat = (picked: string[]) => analyticsSystemPrompt(withPickedConnections(cfg, picked), withoutDbt);
    for (const picked of [['finance'], ['finance', 'app_db']]) {
      expect(chat(picked), String(picked)).not.toMatch(/## Semantic Cubes|SEMANTIC_VIEW|FROM CUBE_ACCOUNTS_DAILY|Accounts cube with account details/);
    }
    const picked = chat(['sales', 'app_db']);
    expect(picked).toContain('## Semantic Cubes — FIND THE RIGHT CUBE FIRST');
    expect(section(picked, 'sales')).toContain(TRAP);
    expect(picked).toContain(`${REFERENCE}Run it on \`sales\` (Snowflake).`);
    expect(chat(['sales'])).toContain('## Semantic Cubes — FIND THE RIGHT CUBE FIRST');
  });

  it('renders the same prompts with one connection whether the cubes name it or not', () => {
    const named = cubesOn('warehouse');
    expect(named.semantic.cubes.map((c) => c.connection)).toEqual(['warehouse', 'warehouse']);
    expect(modes(named)).toEqual(modes(singleSnowflake));
    expect(builderSystemPrompt(named)).toBe(builderSystemPrompt(singleSnowflake));
  });
});

// semantic.yaml's routing rules, reference queries and retired tables can name a connection too: a rule
// applies, and a reference query runs, only there. With two or more connections the prompts say which; a chat that
// doesn't have it (not picked, disabled or removed since) isn't told it. Unnamed, each is placed as before.
describe('routing rules and reference queries on the connection semantic.yaml names', () => {
  const CUBE_RULE = '  - when: Revenue totals and month-end revenue by region or plan\n';
  const CLOSED_BOOK_RULE = '  - when: "The **MRR bridge** (new, expansion, contraction, churn) as finance closed it each month"\n';
  const MONTHLY = '  - question: Month-end revenue by plan (closed months)\n';
  const RETIRED = '  - name: ledger_net_new_monthly\n';
  // The rule preferring the primary cube can only name the cube's connection: cubeRuleOn.
  const namedApart = (on: string, cubeRuleOn: string, ...connections: string[]) =>
    parseOrgConfigFiles({
      orgYaml: connections.length > 0 ? PACK_ORG.replace(WAREHOUSE_SECTION, `connections:\n${connections.join('')}`) : PACK_ORG,
      semanticYaml: ([[CUBE_RULE, cubeRuleOn], [CLOSED_BOOK_RULE, on], [MONTHLY, on], [RETIRED, on]] as const).reduce(
        (yaml, [entry, connection]) => yaml.replace(entry, `${entry}    connection: ${connection}\n`),
        read(`${EXAMPLE}semantic.yaml`),
      ),
      knowledgeMd: read(`${EXAMPLE}knowledge.md`),
    });
  const named = (on: string, ...connections: string[]) => namedApart(on, on, ...connections);
  const finance = connection('finance', 'snowflake', true);
  const sales = connection('sales', 'snowflake', false, 'SALES');
  const appDb = connection('app_db', 'postgres', false);
  const MONTHLY_REFERENCE = '### Reference Query — Month-end revenue by plan (closed months)\n\n';
  const CUBE_NOTE = '**For Revenue totals and month-end revenue by region or plan';
  const CLOSED_BOOK_ROW = '| The **MRR bridge** (new, expansion, contraction, churn) as finance closed it each month | `ledger_mrr_movement_monthly`';

  it('renders the same prompts with one connection whether the entries name it or not', () => {
    const cfg = named('warehouse');
    expect(cfg.semantic.referenceQueries.map((q) => q.connection)).toEqual([undefined, 'warehouse']);
    expect(modes(cfg)).toEqual(modes(singleSnowflake));
    expect(builderSystemPrompt(cfg)).toBe(builderSystemPrompt(singleSnowflake));
  });

  it('names the connection with two or more, and runs a reference query there', () => {
    const cfg = namedApart('sales', 'finance', finance, sales, appDb);
    for (const [mode, text] of Object.entries(modes(cfg))) {
      expect(text, mode).toContain(`${CUBE_NOTE} on \`finance\` (Snowflake), use \`CUBE_ACCOUNTS_DAILY\``);
      expect(text, mode).toContain(`${CLOSED_BOOK_ROW} on \`sales\` (Snowflake) (`);
      expect(text, mode).toContain(`${MONTHLY_REFERENCE}Run it on \`sales\` (Snowflake).`);
      // The unnamed one runs where the cube is, as before.
      expect(text, mode).toContain(`${REFERENCE}Run it on \`finance\` (Snowflake).`);
      expect(text, mode).toContain('Example SQL written for it: Reference Query — Month-end revenue by plan (closed months).');
    }
    // Naming the default reads as an unnamed entry, but for saying where.
    const onDefault = modes(named('finance', finance, sales, appDb)).chat;
    expect(onDefault).toContain(`${CUBE_NOTE} on \`finance\` (Snowflake), use`);
    expect(onDefault).toContain(`${MONTHLY_REFERENCE}Run it on \`finance\` (Snowflake).`);
  });

  it("leaves them out of a chat that doesn't have the connection, picked or since removed", () => {
    const cfg = namedApart('sales', 'finance', finance, sales, appDb);
    const withoutDbt = new Set([...ALL_CONNECTOR_TYPES].filter((c) => c !== 'dbt' && c !== 'dbt-lineage'));
    const unpicked = analyticsSystemPrompt(withPickedConnections(cfg, ['finance', 'app_db']), withoutDbt);
    const removed = analyticsSystemPrompt(
      {
        ...cfg,
        semantic: {
          ...cfg.semantic,
          routingRules: cfg.semantic.routingRules.map((r) => (r.connection ? { ...r, connection: 'gone' } : r)),
          referenceQueries: cfg.semantic.referenceQueries.map((q) => (q.connection ? { ...q, connection: 'gone' } : q)),
        },
      },
      withoutDbt,
    );
    // The cube's rule goes with the cube, on finance.
    expect(unpicked).toContain(`${CUBE_NOTE} on \`finance\` (Snowflake), use`);
    expect(removed).not.toContain(CUBE_NOTE);
    for (const text of [unpicked, removed]) {
      expect(text).not.toContain(CLOSED_BOOK_ROW);
      expect(text).not.toContain('Month-end revenue by plan (closed months)');
      // The others stay.
      expect(text).toContain('## Finance closed-book tables');
      expect(text).toContain(`${REFERENCE}Run it on \`finance\` (Snowflake).`);
    }
    // Picked, they stay, with one pick read as a single-connection org.
    const picked = analyticsSystemPrompt(withPickedConnections(cfg, ['finance', 'sales']), withoutDbt);
    expect(picked).toContain(`${CUBE_NOTE} on \`finance\` (Snowflake), use`);
    expect(picked).toContain(`${MONTHLY_REFERENCE}Run it on \`sales\` (Snowflake).`);
    const onlySales = analyticsSystemPrompt(withPickedConnections(named('sales', sales.replace('    description', '    default: true\n    description'), connection('finance', 'snowflake', false)), ['sales']), withoutDbt);
    expect(onlySales).toContain(`${CUBE_NOTE}, use`);
  });
});

// A retired table on a connection the chat has: list_tables marks it, and the chat prompt says to use its
// replacement. Without one in view, the prompt reads as before.
describe('retired tables in the chat prompt', () => {
  const RETIRED_SENTENCE = ' A table it marks `retired: true` must not be queried: use its `replacement` instead (describe_table marks it too).';
  const pack = (on: string | undefined, ...connections: string[]) =>
    parseOrgConfigFiles({
      orgYaml: connections.length > 0 ? PACK_ORG.replace(WAREHOUSE_SECTION, `connections:\n${connections.join('')}`) : PACK_ORG,
      semanticYaml: on === undefined
        ? read(`${EXAMPLE}semantic.yaml`)
        : read(`${EXAMPLE}semantic.yaml`).replace('  - name: ledger_net_new_monthly\n', `$&    connection: ${on}\n`),
      knowledgeMd: read(`${EXAMPLE}knowledge.md`),
    });
  const finance = connection('finance', 'snowflake', true);
  const sales = connection('sales', 'snowflake', false, 'SALES');

  it('tells the chat to use the replacement, and reads as before without retired tables', () => {
    const cfg = pack(undefined);
    const text = analyticsSystemPrompt(cfg, ALL_CONNECTOR_TYPES);
    expect(text).toContain(RETIRED_SENTENCE);
    expect(analyticsSystemPrompt({ ...cfg, semantic: { ...cfg.semantic, retiredTables: [] } }, ALL_CONNECTOR_TYPES)).toBe(text.replace(RETIRED_SENTENCE, ''));
  });

  it("leaves it out of a chat that doesn't have the retired table's connection", () => {
    const cfg = pack('sales', finance, sales);
    expect(analyticsSystemPrompt(cfg, ALL_CONNECTOR_TYPES)).toContain(RETIRED_SENTENCE);
    expect(analyticsSystemPrompt(withPickedConnections(cfg, ['sales']), ALL_CONNECTOR_TYPES)).toContain(RETIRED_SENTENCE);
    expect(analyticsSystemPrompt(withPickedConnections(cfg, ['finance']), ALL_CONNECTOR_TYPES)).not.toContain(RETIRED_SENTENCE);
  });
});

