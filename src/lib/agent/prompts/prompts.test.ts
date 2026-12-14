import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import * as shared from './shared-knowledge';
import { plainMartsSection } from './plain-marts';
import * as sources from './sources';
import { analyticsSystemPrompt, chatConfigProposalSection, greenfieldSection, mcpPapersSection } from './chat';
import { dashboardDrilldownSystemPrompt, dashboardSystemPrompt } from '../dashboard-prompt';
import { certificationReviewSystemPrompt } from '../certification-prompt';
import { builderSystemPrompt } from '../builder-prompt';
import { digest, reusableSnapshot } from '../zidane/prompt-freeze';
import type { PromptConfig } from './types';
import { andList } from './catalog';
import { ALL_CONNECTOR_TYPES, getConnector } from '../connectors/registry';
import type { ConnectorType } from '../connectors/types';
import { DATA_SOURCE_CONNECTORS } from '../dashboard-prompt';
import { orgKnowledgeSection } from './org-knowledge';
import { packPrompt } from './pack-connectors';
import { withPickedConnections } from '@/lib/warehouse/run-connections';

// The build's pack connectors are a neutral pack's (example-db), whatever pack it compiles in.
vi.mock('@org-pack/connectors', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('@org-pack/connector-prompts', () => import('@/lib/org-config/__fixtures__/example-pack'));
vi.mock('#org-pack/connector-config', () => import('@/lib/org-config/__fixtures__/example-pack'));

// Every connector on; 'connector gating' below turns them off.
const ALL = ALL_CONNECTOR_TYPES;

const root = new URL('../../../../', import.meta.url);
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, root)), 'utf8');
const EXAMPLE = 'src/lib/org-config/__fixtures__/packs/example/';

// A full pack: the neutral Example Co fixture.
const loadPack = () =>
  parseOrgConfigFiles({
    orgYaml: read(`${EXAMPLE}org.yaml`),
    semanticYaml: read(`${EXAMPLE}semantic.yaml`),
    knowledgeMd: read(`${EXAMPLE}knowledge.md`),
  });

/** A saved config with nothing but a dbt integration (or nothing at all). */
function savedConfig(dbt?: string): PromptConfig {
  return parseOrgConfigFiles({
    orgYaml: dbt ? `integrations:\n  dbt:\n    repo: ${dbt}\n    tokenRef: env:GITHUB_PERSONAL_ACCESS_TOKEN\n` : '',
  });
}

const CONFIGS: Record<string, PromptConfig> = { 'a full pack': loadPack(), 'no saved config': undefined };

const DBT_HEADING = '## Data Lineage Tools (GitHub)';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(Object.keys(CONFIGS))('composed system prompts from %s', (name) => {
  const cfg = CONFIGS[name];
  const chat = analyticsSystemPrompt(cfg, ALL);
  const dashboard = dashboardSystemPrompt(cfg, ALL);
  const drilldown = dashboardDrilldownSystemPrompt(cfg, ALL);
  const certification = certificationReviewSystemPrompt(cfg, ALL);

  it('drill-down prompt is the chat prompt plus the drill-down rules', () => {
    // Prefix, not just "contains": the chat prompt must stay the cache prefix.
    expect(drilldown.startsWith(chat + '\n\n')).toBe(true);
  });

  it('offers an alert on a drop-off in the chat prompt only', () => {
    const offer = '## Offering an Alert';
    expect(chat).toContain(offer);
    // Confirm-first and ask-once are the rules that keep it from creating unasked or nagging.
    expect(chat).toContain('Only when `create_scheduled_query` is in your tool list.');
    expect(chat).toContain('id `create_alert`');
    expect(chat).toContain('**neither option is marked recommended**');
    expect(chat).toContain('At most one offer per conversation.');
    expect(chat).toContain('**material, sustained drop**');
    expect(chat).toContain('never after the user declined an alert or asked not to be offered one');
    // Rule 5 of the requirements check points at the exception it would otherwise contradict.
    expect(chat).toContain('(The one exception: offering an alert after a finished answer, see "Offering an Alert".)');
    // Drill-down inherits the text as its cache prefix but never gets the tool (run.ts).
    for (const [mode, prompt] of Object.entries({ dashboard, certification, builder: builderSystemPrompt(cfg) })) {
      expect(prompt, mode).not.toContain(offer);
      expect(prompt, mode).not.toContain('create_scheduled_query');
    }
  });

  it('tells only runs with propose_config_edit about it, propose-only and never "saved"', () => {
    const section = chatConfigProposalSection();
    expect(section).toContain('`propose_config_edit`');
    expect(section).toContain('only after the user agrees in this conversation');
    expect(section).toContain('Never say it is saved');
    expect(section).toContain('Never propose secrets, credentials, or personal data');
    // Not in any mode prompt: run.ts adds it as a per-run section to admins' chat runs only.
    for (const [mode, prompt] of Object.entries({ chat, drilldown, dashboard, certification, builder: builderSystemPrompt(cfg) })) {
      expect(prompt, mode).not.toContain('propose_config_edit');
    }
  });

  // An MCP run has no tool that creates a paper: asked for one, it re-ran the analysis for minutes.
  it("tells MCP runs the client publishes papers from this session, and not to redo the analysis for one", () => {
    const section = mcpPapersSection();
    expect(section).toContain('you have no tool that creates a paper');
    expect(section).toContain('`create_paper` and `from_session_id`');
    expect(section).toContain("don't redo it and run no queries");
    expect(section).toContain("Don't widen the analysis into a longer report");
    // Not in any mode prompt: run.ts adds it as a per-run section to MCP runs only.
    for (const [mode, prompt] of Object.entries({ chat, drilldown, dashboard, certification, builder: builderSystemPrompt(cfg) })) {
      expect(prompt, mode).not.toContain('from_session_id');
    }
  });

  // A greenfield run has no memory tool, but the mode prompt still says to check /memories.
  it('tells a greenfield run to ignore /memories and earlier investigations, outside every mode prompt', () => {
    const section = greenfieldSection();
    expect(section).toContain('You have no memory tool in this run');
    expect(section).toContain('Ignore the instructions to check or save /memories');
    expect(section).toContain("Don't refer to, assume or reuse findings from earlier investigations");
    for (const [mode, prompt] of Object.entries({ chat, drilldown, dashboard, certification, builder: builderSystemPrompt(cfg) })) {
      expect(prompt, mode).not.toContain('## Greenfield');
    }
  });

  // Prompts are template literals, so a botched merge still compiles and ships
  // both sides of the conflict to the model.
  it('no prompt carries merge-conflict markers', () => {
    for (const [mode, prompt] of Object.entries({ chat, dashboard, drilldown, certification })) {
      expect(prompt, mode).not.toMatch(/^(<{7} |={7}$|>{7} )/m);
    }
  });

  describe('sub-agents', () => {
    // A child inherits its parent's prompt; without the carve-out it would try to
    // follow instructions for tools (charts, widgets) it doesn't have.
    it('every prompt that runs with spawn carries the sub-agent section', () => {
      for (const [mode, prompt] of Object.entries({ chat, dashboard, drilldown, certification })) {
        expect(prompt.includes(shared.subagentsSection(cfg)), `${mode} is missing subagentsSection`).toBe(true);
      }
    });

    it('the dashboard places it with the builder tool list, as chat does', () => {
      const carveOut = dashboard.indexOf(shared.subagentsSection(cfg));
      expect(carveOut).toBeGreaterThan(0);
      expect(carveOut).toBeLessThan(dashboard.indexOf('# DATA KNOWLEDGE SHARED WITH CHAT'));
    });
  });

  describe('chat and dashboard share the data knowledge', () => {
    it('every shared-knowledge section appears verbatim in both prompts', () => {
      for (const [section, render] of Object.entries(shared)) {
        // dataExplorationSection's second argument is deploymentEnv, which `chat` and `dashboard` leave unset.
        const text =
          render === shared.dataExplorationSection
            ? shared.dataExplorationSection(cfg, ALL)
            : (render as (c: PromptConfig, connectors: typeof ALL) => string)(cfg, ALL);
        expect(chat.includes(text), `${section} missing from chat`).toBe(true);
        expect(dashboard.includes(text), `${section} missing from dashboard`).toBe(true);
      }
    });

    it('the dashboard gets the source sections for every source it has tools for', () => {
      for (const section of [
        sources.frontSection(cfg),
        packPrompt(ALL, 'example-db' as ConnectorType, 'sourceSection'),
        sources.dataAvailabilityToolsSection(cfg, ALL),
        sources.mintlifySection(cfg, 'add_dashboard_widget'),
        sources.linearSection(cfg, 'add_dashboard_widget'),
      ]) {
        expect(dashboard.includes(section)).toBe(true);
      }
    });

    it('the dashboard prompt never names generate_chart, which it does not have', () => {
      expect(dashboard).not.toContain('generate_chart');
    });
  });

  describe('certification review prompt', () => {
    it('carries the source-choice knowledge the reviewer judges widgets against', () => {
      for (const section of [shared.cubeFamilySection(cfg, ALL), shared.financeClosedBookSection(cfg), shared.snapshotFilterSection(cfg)]) {
        expect(certification.includes(section)).toBe(true);
      }
    });

    it('the builder recognizes the fix prompts the reviewer writes', () => {
      expect(certification).toContain('Start it with "Certification fix:"');
      expect(dashboard).toContain('Messages that start with "Certification fix:"');
    });
  });
});

describe('the dbt lineage section', () => {
  it('names the repo from the saved config, not GITHUB_DBT_REPO', () => {
    vi.stubEnv('GITHUB_DBT_REPO', 'env/repo');
    const chat = analyticsSystemPrompt(savedConfig('acme/analytics-dbt'), ALL);
    expect(chat).toContain('**dbt repo:** acme/analytics-dbt');
    expect(chat).not.toContain('env/repo');
  });

  it('is left out, without a gap, when the saved config has no dbt integration', () => {
    vi.stubEnv('GITHUB_DBT_REPO', 'env/repo');
    const cfg = savedConfig();
    for (const [mode, prompt] of Object.entries({
      chat: analyticsSystemPrompt(cfg, ALL),
      dashboard: dashboardSystemPrompt(cfg, ALL),
      drilldown: dashboardDrilldownSystemPrompt(cfg, ALL),
      certification: certificationReviewSystemPrompt(cfg, ALL),
    })) {
      expect(prompt, mode).not.toContain(DBT_HEADING);
      expect(prompt, mode).not.toContain('env/repo');
      expect(prompt, mode).not.toMatch(/\n\n\n/);
    }
  });

  it('is left out when the dbt integration is disabled', () => {
    const cfg = parseOrgConfigFiles({ orgYaml: 'integrations:\n  dbt:\n    enabled: false\n    repo: acme/analytics-dbt\n' });
    expect(analyticsSystemPrompt(cfg, ALL)).not.toContain(DBT_HEADING);
  });

  it('with no saved config, reads GITHUB_DBT_REPO when it renders, not when it is imported', () => {
    vi.stubEnv('GITHUB_DBT_REPO', 'first/repo');
    expect(analyticsSystemPrompt(undefined, ALL)).toContain('**dbt repo:** first/repo');
    vi.stubEnv('GITHUB_DBT_REPO', 'second/repo');
    expect(analyticsSystemPrompt(undefined, ALL)).toContain('**dbt repo:** second/repo');
  });

  it('is left out when nothing is saved and GITHUB_DBT_REPO is unset', () => {
    vi.stubEnv('GITHUB_DBT_REPO', '');
    expect(analyticsSystemPrompt(undefined, ALL)).not.toContain(DBT_HEADING);
  });

  it('lays the project out under the configured root, however it is written', () => {
    for (const root of ['analytics', 'analytics/', './analytics/', '/analytics']) {
      const section = shared.dbtLineageSection(
        parseOrgConfigFiles({ orgYaml: `integrations:\n  dbt:\n    repo: acme/dbt\n    root: ${root}\n    tokenRef: env:T\n` }),
        ALL,
      );
      expect(section, root).toContain('**dbt repo:** acme/dbt\n**Root path:** All dbt logic lives under the `analytics/` directory in the repo.\n');
      expect(section, root).toContain('- `analytics/models/intermediate/` — `int_*` models');
      expect(section, root).toContain('- `analytics/dbt_project.yml` — project configuration');
      expect(section, root).toContain('- analytics/models/**/schema.yml — column descriptions and tests');
      expect(section, root).not.toContain('dbt_project/');
    }
  });

  it.each([
    ['a saved config without a root', savedConfig('acme/dbt')],
    ['a root of "."', parseOrgConfigFiles({ orgYaml: 'integrations:\n  dbt:\n    repo: acme/dbt\n    root: "."\n    tokenRef: env:T\n' })],
    ['nothing saved', undefined],
  ])('with %s, names repo-root paths and no root line', (_, cfg) => {
    vi.stubEnv('GITHUB_DBT_REPO', 'acme/dbt');
    const section = shared.dbtLineageSection(cfg, ALL);
    expect(section).toContain('**dbt repo:** acme/dbt\n\n**Naming conventions');
    expect(section).toContain('- `models/intermediate/` — `int_*` models');
    expect(section).toContain('- `dbt_project.yml` — project configuration');
    expect(section).toContain('- models/ — SQL model files');
    expect(section).not.toContain('Root path');
    expect(section).not.toContain('dbt_project/');
  });
});

// The pack's pointers into its metrics doc (scopeNoteDocPointer, docPointer).
describe('the metrics-doc section references', () => {
  const NET_NEW_POINTER = ', as the conversion-rules section defines them.';
  const NEW_MRR_POINTER = '(every new account, direct or from a trial — direct-only figures are in the conversion-rules section)';
  /** The pack with its dbt section edited by `edit` (undefined = removed). */
  const packWithDbt = (edit: (dbt: Record<string, unknown>) => Record<string, unknown> | undefined) => {
    const pack = loadPack()!;
    const dbt = edit({ ...pack.org.integrations.dbt! });
    return { ...pack, org: { ...pack.org, integrations: { ...pack.org.integrations, dbt } } } as PromptConfig;
  };

  it('point at the metrics doc the pack configures', () => {
    const text = shared.primaryFinancialSourceSection(loadPack());
    expect(text).toContain(`METRIC_TRIAL_CONVERSION_MRR${NET_NEW_POINTER}`);
    expect(text).toContain(NEW_MRR_POINTER);
  });

  it.each([
    ['no dbt integration', packWithDbt(() => undefined)],
    ['a disabled dbt integration', packWithDbt((dbt) => ({ ...dbt, enabled: false }))],
    ['no metricsDocPath', packWithDbt(({ metricsDocPath: _, ...dbt }) => dbt)],
  ])('are left out, with the sentences intact, given %s', (_, cfg) => {
    const text = shared.primaryFinancialSourceSection(cfg);
    expect(text).toContain('METRIC_TRIAL_CONVERSION_MRR.\n');
    expect(text).toContain('`METRIC_NEW_MRR` (every new account, direct or from a trial)\n');
    for (const prompt of [analyticsSystemPrompt(cfg, ALL), dashboardSystemPrompt(cfg, ALL)]) {
      expect(prompt).not.toContain(NET_NEW_POINTER);
      expect(prompt).not.toContain(NEW_MRR_POINTER);
    }
  });

  it('appear in no mode prompt for an org with a primary cube and no dbt integration', () => {
    const cfg = parseOrgConfigFiles({
      semanticYaml: `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
    primary: true
    snapshotFlags:
      - column: IS_LATEST
        selects: latest-day-of-month
      - column: IS_MONTH_END
        selects: month-end
`,
    });
    expect(shared.primaryFinancialSourceSection(cfg)).toContain('## PRIMARY SOURCE FOR ARR/FINANCIAL QUERIES');
    for (const [mode, prompt] of Object.entries({
      chat: analyticsSystemPrompt(cfg, ALL),
      dashboard: dashboardSystemPrompt(cfg, ALL),
      drilldown: dashboardDrilldownSystemPrompt(cfg, ALL),
      certification: certificationReviewSystemPrompt(cfg, ALL),
    })) {
      expect(prompt, mode).not.toMatch(/32-day|conversion-rules/);
    }
  });
});

// The "By <breakdown>" hints come from the primary cube's own dimensions, never a built-in list.
describe("the primary cube's breakdown hints", () => {
  const withDimensions = (dimensions: string) =>
    parseOrgConfigFiles({
      semanticYaml: `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
    primary: true
    requiredFilters:
      - column: DIM_BASIS
        values: [booked]
    snapshotFlags:
      - column: IS_LATEST
        selects: latest-day-of-month
      - column: IS_MONTH_END
        selects: month-end
    dimensions:
${dimensions}`,
    });

  it('name its categorical and id dimensions, not its required filters, snapshot flags or other columns', () => {
    const cfg = withDimensions(
      '      - name: DIM_DATE\n      - name: DIM_BASIS\n        values: [booked]\n      - name: IS_LATEST\n      - name: DIM_REGION\n        values: [EMEA]\n      - name: DIM_ACCOUNT_ID\n      - name: DIM_MONTH_START\n',
    );
    expect(shared.primaryFinancialSourceSection(cfg)).toContain(
      '- Time-based analysis → include `DIM_DATE`\n- By region → include `DIM_REGION`\n- By account → include `DIM_ACCOUNT_ID`\n- Combine as needed (e.g., DIM_DATE, DIM_REGION for "ARR by region over time")\n\n**2.',
    );
  });

  it('fall back to generic wording when it has none', () => {
    const text = shared.primaryFinancialSourceSection(withDimensions('      - name: DIM_DATE\n'));
    expect(text).toContain('- A breakdown → add the matching dimension from "Available Dimensions" below\n');
    expect(text).not.toMatch(/^- By /m);
  });

  it('stop at four, since "Available Dimensions" lists them all', () => {
    const dims = ['A', 'B', 'C', 'D', 'E', 'F'].map((d) => `      - name: DIM_${d}\n        values: [x]\n`).join('');
    const text = shared.primaryFinancialSourceSection(withDimensions(`      - name: DIM_DATE\n${dims}`));
    expect(text.match(/^- By /gm)).toHaveLength(4);
    expect(text).toContain('- By d → include `DIM_D`\n- Combine as needed (e.g., DIM_DATE, DIM_A for "ARR by a over time")');
    expect(text).not.toContain('- By e →');
  });
});

// What the primary cube covers and which families have their own cube come from the config, never a built-in list.
describe('the cube-family guidance', () => {
  const PRIMARY = `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
    primary: true
    snapshotFlags:
      - column: IS_LATEST
        selects: latest-day-of-month
      - column: IS_MONTH_END
        selects: month-end
`;
  const texts = (cfg: PromptConfig) => ({
    data: shared.dataExplorationSection(cfg, ALL),
    cubes: shared.cubeFamilySection(cfg, ALL),
    primary: shared.primaryFinancialSourceSection(cfg),
  });

  it('names the topics, breakdowns and other families the config lists', () => {
    const { data, cubes, primary } = texts(
      parseOrgConfigFiles({
        semanticYaml: `${PRIMARY}primaryCubeTopics: [seat-expansion]\nprimaryCubeBreakdowns: [plan, region]\notherCubeFamilies: [usage, campaigns, support]\n`,
      }),
    );
    expect(data).toContain(
      '`CUBE_REVENUE` is the one for ARR/MRR/ARPU/customer-count/churn/MRR-movement/seat-expansion/NRR-GRR broken down by plan or region, but usage, campaigns, and support each have their OWN cube.',
    );
    expect(cubes).toContain('`CUBE_REVENUE` is only ONE of them — usage, campaigns and support each have their own.');
    expect(primary).toContain(
      'For ARR, MRR, ARPU, customer-count/churn, seat-expansion, and revenue-retention (NRR/GRR) questions (broken down by plan or region), the SEMANTIC_VIEW',
    );
    expect(primary).toContain('For the *other* metric families (usage, campaigns, support), use the matching cube');
  });

  it('says "has its" for a single family', () => {
    const { data, cubes } = texts(parseOrgConfigFiles({ semanticYaml: `${PRIMARY}otherCubeFamilies: [usage]\n` }));
    expect(data).toContain('but usage has its OWN cube.');
    expect(cubes).toContain('is only ONE of them — usage has its own.');
  });

  it('reads whole and generic without them', () => {
    const { data, cubes, primary } = texts(parseOrgConfigFiles({ semanticYaml: PRIMARY }));
    expect(data).toContain('is the one for ARR/MRR/ARPU/customer-count/churn/MRR-movement/NRR-GRR, but other metric families each have their OWN cube.');
    expect(cubes).toContain('`CUBE_REVENUE` is only ONE of them. They are not listed here');
    expect(primary).toContain('For ARR, MRR, ARPU, customer-count/churn, and revenue-retention (NRR/GRR) questions, the SEMANTIC_VIEW');
    expect(primary).toContain('For the *other* metric families, use the matching cube');
    for (const text of [data, cubes, primary]) {
      for (const literal of ['token', 'stickiness', 'attribution', 'country', 'company KPIs']) expect(text).not.toContain(literal);
    }
  });
});

describe('the semantic layer', () => {
  const movedSections = (cfg: PromptConfig) =>
    [
      shared.dataExplorationSection(cfg, ALL),
      shared.snapshotFilterSection(cfg),
      shared.cubeFamilySection(cfg, ALL),
      shared.financeClosedBookSection(cfg),
      shared.primaryFinancialSourceSection(cfg),
    ].join('\n');

  it.each([
    ['nothing saved and no pack', undefined],
    ['a saved config with no semantic.yaml', savedConfig()],
  ])('with %s, the semantic sections name no cube, filter or finance table', (_, cfg) => {
    const text = movedSections(cfg);
    for (const literal of ['CUBE_ACCOUNTS_DAILY', 'CUBE_KPI_DAILY', 'DIM_IS_MONTH_LATEST', 'ledger_']) {
      expect(text).not.toContain(literal);
    }
    expect(shared.financeClosedBookSection(cfg)).toBe('');
    expect(shared.primaryFinancialSourceSection(cfg)).toBe('');
    // The generic levels-vs-flows doctrine stays.
    expect(shared.snapshotFilterSection(cfg)).toMatch(/^## Levels and flows\n/);
  });

  it('with nothing saved and no pack, no mode prompt names the KPI cube, its rules or the required filter', () => {
    for (const prompt of [analyticsSystemPrompt(undefined, ALL), dashboardSystemPrompt(undefined, ALL), certificationReviewSystemPrompt(undefined, ALL)]) {
      expect(prompt).not.toContain('CUBE_KPI_DAILY');
      expect(prompt).not.toMatch(/kpi_values/i);
      expect(prompt).not.toContain('DIM_SOURCE IN (');
      expect(prompt).not.toContain('DIM_IS_MONTH_LATEST');
      // No cubes at all, so no cube preference either: the plain-marts doctrine instead.
      expect(prompt).not.toContain('`CUBE_*`');
      expect(prompt).toContain(plainMartsSection(undefined, ALL));
    }
  });

  it('with nothing saved and no pack, no mode prompt points at guidance it left out', () => {
    for (const prompt of [analyticsSystemPrompt(undefined, ALL), dashboardSystemPrompt(undefined, ALL), dashboardDrilldownSystemPrompt(undefined, ALL)]) {
      expect(prompt).not.toContain('The reference queries in the shared knowledge');
      expect(prompt).not.toContain('Incomplete trailing day');
      expect(prompt).not.toContain('the semantic view always serves');
      expect(prompt).not.toContain('those always use the semantic view');
    }
  });

  it('with nothing saved and no pack, no mode prompt names a company\'s tables', () => {
    for (const prompt of [analyticsSystemPrompt(undefined, ALL), dashboardSystemPrompt(undefined, ALL), certificationReviewSystemPrompt(undefined, ALL)]) {
      for (const literal of ['INT_METRICS__', 'int_workspace_activity_daily', 'fact_feature_usage_daily', 'dim_workspaces']) {
        expect(prompt).not.toContain(literal);
      }
    }
  });

  describe('the dashboard checks the prompts list', () => {
    const lists = (cfg: PromptConfig) => ({
      dashboard: dashboardSystemPrompt(cfg, ALL).match(/static checks of its stored query against the shared data rules \((.*?)\)\. Treat/)?.[1],
      certification: certificationReviewSystemPrompt(cfg, ALL).match(/Treat every pre-audit lint warning as a failure too \((.*?)\)\.\n/)?.[1],
    });

    it.each([
      ['nothing saved and no pack', undefined],
      ['a saved config with no semantic.yaml', savedConfig()],
    ])('with %s, list only the generic checks', (_, cfg) => {
      expect(lists(cfg)).toEqual({
        dashboard: 'a literal date that freezes on refresh, ...',
        certification: 'literal dates that freeze on refresh, ...',
      });
      const certification = certificationReviewSystemPrompt(cfg, ALL);
      expect(certification).toContain('a metric recomputed from the facts behind a table that already publishes it, a live mart');
      expect(certification).not.toContain('cube-input-fact');
    });

    it('from a full pack, list its checks', () => {
      expect(lists(loadPack())).toEqual({
        dashboard: 'a literal date that freezes on refresh, a missing `DIM_SOURCE` filter, a snapshot flag on a flow metric, ARR missing add-ons, ...',
        certification: 'literal dates that freeze on refresh, a missing DIM_SOURCE filter, snapshot flags on flow metrics, ARR missing add-ons, ...',
      });
      expect(certificationReviewSystemPrompt(loadPack(), ALL)).toContain("input fact (`cube-input-fact` lint), a live mart");
    });

    it("from another org's semantic layer, list the checks it configures and nothing else", () => {
      const cfg = parseOrgConfigFiles({
        semanticYaml: `cubes:
  - name: CUBE_A
    requiredFilters:
      - column: SOURCE
        values: [stripe]
  - name: CUBE_B
    requiredFilters:
      - column: REGION
        values: [eu]
metrics:
  - name: M_REVENUE
    composite:
      of: [M_REVENUE, M_OVERAGE]
      rule: M_REVENUE + M_OVERAGE
      widgetCheck:
        label: revenue without overage
`,
      });
      expect(lists(cfg)).toEqual({
        dashboard: 'a literal date that freezes on refresh, a missing `SOURCE` / `REGION` filter, revenue without overage, ...',
        certification: 'literal dates that freeze on refresh, a missing SOURCE / REGION filter, revenue without overage, ...',
      });
      expect(certificationReviewSystemPrompt(cfg, ALL)).not.toContain('cube-input-fact');
    });
  });

  describe("from another company's semantic layer", () => {
    const acme = (latestFlags: string) =>
      parseOrgConfigFiles({
        semanticYaml: `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
    primary: true
    inputTables: [fact_revenue]
    snapshotFlags:
${latestFlags}
  - name: ACME.MARTS.CUBE_USAGE
metrics:
  - name: METRIC_REVENUE
  - name: METRIC_SEATS
    cube: cube_revenue
  - name: METRIC_EVENTS
    cube: CUBE_USAGE
routingRules:
  - when: A metric a cube owns
    prefer: the owning cube
    avoid: [fact_revenue, fact_events_raw]
  - when: Closed-month revenue
    prefer: ACME.LEDGER.fact_close
    closedBook: true
`,
      });
    const latestOnly = '      - column: IS_LATEST\n        selects: latest-day-of-month';
    const bothFlags = `${latestOnly}\n      - column: IS_MONTH_END\n        selects: month-end`;

    it('leaves out the primary-cube guidance when the cube has no month-end flag', () => {
      const cfg = acme(latestOnly);
      expect(shared.primaryFinancialSourceSection(cfg)).toBe('');
      expect(shared.snapshotFilterSection(cfg)).toBe(shared.snapshotFilterSection(undefined));
      expect(analyticsSystemPrompt(cfg, ALL)).not.toContain('IS_LATEST');
    });

    it('lists the metrics of the primary cube only, however the metric names it', () => {
      expect(shared.primaryFinancialSourceSection(acme(bothFlags))).toMatch(
        /### Available Metrics:\n`METRIC_REVENUE`, `METRIC_SEATS`$/,
      );
    });

    it('names the inputs the cubes declare, not the rest of a routing rule', () => {
      const text = shared.cubeFamilySection(acme(bothFlags), ALL);
      expect(text).toContain('input facts (e.g. `fact_revenue`) —');
      expect(text).not.toContain('fact_events_raw');
    });

    it('quotes required-filter values as SQL literals', () => {
      const cfg = parseOrgConfigFiles({
        semanticYaml: `cubes:\n  - name: CUBE_X\n    primary: true\n    requiredFilters:\n      - column: DIM_SOURCE\n        values: ["o'brien"]\n    snapshotFlags:\n${bothFlags}\n`,
      });
      expect(shared.primaryFinancialSourceSection(cfg)).toContain("AND DIM_SOURCE IN ('o''brien')");
    });

    it('without the wording fields, a primary cube gets no built-in terms and the text reads whole', () => {
      const cfg = acme(bothFlags);
      const text = movedSections(cfg);
      for (const literal of [
        'METRIC_NEW_MRR',
        'METRIC_CHURNED_MRR',
        'METRIC_NEW_ACCOUNT_COUNT',
        'METRIC_NET_NEW_MRR',
        'METRIC_TRIAL_CONVERSION_MRR',
        'METRIC_ADDON_ARR',
        'CUBE_KPI_DAILY',
        'DIM_PLAN',
        'DIM_ACQUISITION_TYPE',
        'DIM_REGION',
        'dim_customers',
        '32-day',
        'DIM_IS_',
        'Jun 21',
        'Mar 31',
        'handful of dollars',
        'Revenue retention',
      ]) {
        expect(text).not.toContain(literal);
      }
      for (const [mode, prompt] of Object.entries({
        chat: analyticsSystemPrompt(cfg, ALL),
        dashboard: dashboardSystemPrompt(cfg, ALL),
        certification: certificationReviewSystemPrompt(cfg, ALL),
      })) {
        for (const literal of ['CUBE_KPI_DAILY', 'DIM_PLAN', 'DIM_ACQUISITION_TYPE', 'METRIC_ADDON_ARR', 'DIM_REGION', '32-day', 'DIM_IS_', 'Jun 21', 'METRIC_NET_NEW_MRR']) {
          expect(prompt, `${mode}: ${literal}`).not.toContain(literal);
        }
      }
      expect(shared.dataExplorationSection(cfg, ALL)).toContain(
        '(the month-end for completed months; the latest available day for the current in-progress month). It is fine',
      );
      expect(shared.dataExplorationSection(cfg, ALL)).toContain('collapses each month to a single point, which makes the cube look');
      expect(shared.snapshotFilterSection(cfg)).toContain('\n\nFlow metrics *can* be summed across days within a period.');
      expect(shared.snapshotFilterSection(cfg)).toContain('Spot it: its flow metrics are near zero. When building a trend');
      expect(shared.cubeFamilySection(cfg, ALL)).toMatch(/raw sources are not an answer surface\.$/);
      const primary = shared.primaryFinancialSourceSection(cfg);
      expect(primary).toContain('rather than CUBE_REVENUE.\n\n### Query Template');
      expect(primary).toContain('**2. Choose metrics based on what user asks:** pick them from "Available Metrics" below.\n\n**3.');
      // Flags are named in full without a prefix to strip.
      expect(primary).toContain('IS_LATEST for one current value,');
      expect(text).not.toMatch(/ \(\)| — \)|e\.g\. [;)]| \(, /);
    });

    it('renders the wording fields from the org\'s semantic.yaml', () => {
      const cfg = parseOrgConfigFiles({
        semanticYaml: `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
    primary: true
    snapshotFlags:
      - column: IS_LATEST
        selects: latest-day-of-month
        examples:
          monthEnds: ['2025-11-30', '2025-12-31']
          latestDay: '2026-01-09'
      - column: IS_MONTH_END
        selects: month-end
    snapshotFlagPrefix: IS_
    flowExamples: [METRIC_BOOKINGS]
    incompleteDay:
      nearZeroMetrics: [METRIC_BOOKINGS, METRIC_REFUNDS]
      nearZeroExample: a few euros
      nullMetrics: [METRIC_FX_RATE, METRIC_TAX]
    scopeNote: Refund questions are cube-native too.
    metricChoices:
      - topic: Revenue
        metrics: [METRIC_REVENUE]
      - topic: Refunds
        metrics: [METRIC_REFUNDS, METRIC_TAX]
        note: gross of tax
    notes: [First note., Second note.]
  - name: ACME.MARTS.CUBE_USAGE
metrics:
  - name: METRIC_REVENUE
  - name: METRIC_BOOKINGS
    kind: flow
  - name: METRIC_REFUNDS
    kind: flow
  - name: METRIC_FX_RATE
  - name: METRIC_TAX
routingRules:
  - when: revenue by region
    prefer: cube_revenue
    avoid: [ACME.MARTS.dim_accounts, ACME.MARTS.dim_regions]
    dimensions: [DIM_REGION]
    metrics: [METRIC_REVENUE]
    note: dim_accounts is per-account.
  - when: usage
    prefer: CUBE_USAGE
    avoid: [fact_events]
  - when: revenue, simply
    prefer: ACME.MARTS.CUBE_REVENUE
  - when: Closed-month revenue
    prefer: ACME.LEDGER.fact_close
    closedBook: true
`,
      });
      const exploration = shared.dataExplorationSection(cfg, ALL);
      expect(exploration).toContain(
        '(the month-end for completed months — e.g. Nov 30, Dec 31; the latest available day for the current in-progress month — e.g. Jan 9)',
      );
      expect(exploration).toContain('single point (e.g. a "latest week" query scoped to January returns just Jan 9), which');
      const snapshot = shared.snapshotFilterSection(cfg);
      expect(snapshot).toContain('Flow metrics (`METRIC_BOOKINGS`, etc.) *can* be summed');
      expect(snapshot).toContain(
        'Spot it: its flow metrics are near zero (`METRIC_BOOKINGS`/`METRIC_REFUNDS` ≈ 0 — e.g. a few euros) and/or `METRIC_FX_RATE`/`METRIC_TAX` are NULL while prior days are populated. When',
      );
      // Only the rules that prefer the primary cube, and aren't closed-book, become routing notes.
      expect(shared.cubeFamilySection(cfg, ALL)).toMatch(
        /surface\.\n\n\*\*For revenue by region, use `CUBE_REVENUE` \(`DIM_REGION` × `METRIC_REVENUE`\), NOT `dim_accounts`, `dim_regions`\*\* — dim_accounts is per-account\.\n\n\*\*For revenue, simply, use `CUBE_REVENUE`\*\*$/,
      );
      const primary = shared.primaryFinancialSourceSection(cfg);
      expect(primary).toContain('rather than CUBE_REVENUE. Refund questions are cube-native too.\n');
      expect(primary).toContain('LATEST for one current value,\n                         -- MONTH_END for a monthly trend');
      expect(primary).toContain(
        '**2. Choose metrics based on what user asks:**\n- Revenue → `METRIC_REVENUE`\n- Refunds → `METRIC_REFUNDS`, `METRIC_TAX` (gross of tax)\n\n**3.',
      );
      expect(primary).toMatch(/`METRIC_TAX`\n\nFirst note\.\n\nSecond note\.$/);
    });

    it('keeps a closed-book rule on the primary cube in the closed-book table, not the routing notes', () => {
      const cfg = parseOrgConfigFiles({
        semanticYaml: `cubes:\n  - name: ACME.MARTS.CUBE_X\n    primary: true\n    snapshotFlags:\n${bothFlags}\nroutingRules:\n  - when: locked numbers\n    prefer: ACME.MARTS.CUBE_X\n    closedBook: true\n`,
      });
      expect(shared.cubeFamilySection(cfg, ALL)).not.toContain('For locked numbers');
      expect(shared.financeClosedBookSection(cfg)).toContain('| locked numbers | `CUBE_X` |');
    });

    it('spots the incomplete day from whichever signals are configured', () => {
      const spot = (incompleteDay: string) =>
        shared
          .snapshotFilterSection(
            parseOrgConfigFiles({
              semanticYaml: `cubes:\n  - name: CUBE_X\n    primary: true\n    snapshotFlags:\n${bothFlags}\n    incompleteDay:\n${incompleteDay}\nmetrics:\n  - name: M_A\n`,
            }),
          )
          .match(/Spot it: .*?\. When/)?.[0];
      expect(spot('      nullMetrics: [M_A]')).toBe(
        'Spot it: its flow metrics are near zero and/or `M_A` is NULL while prior days are populated. When',
      );
      expect(spot('      nearZeroExample: cents')).toBe('Spot it: its flow metrics are near zero (e.g. cents). When');
    });

    it('names the closed-book schema from the rules', () => {
      const text = shared.financeClosedBookSection(acme(bothFlags));
      expect(text).toContain('(schema `ACME.LEDGER`)');
      expect(text).toContain('| Closed-month revenue | `fact_close` |');
    });
  });

  it('without a primary cube, levels and flows get the generic doctrine, word for word', () => {
    expect(shared.snapshotFilterSection(undefined)).toBe(`## Levels and flows

Levels (a stock measured each day: a balance, a customer count, recurring revenue) are not additive: pick **one row per period** and never \`SUM\` a level across multiple days. Flows (new, churned, events) *can* be summed across days within a period. The most recent day in a daily pull is frequently **still loading**: when building a trend or anchoring a forecast, anchor on the last *complete* day.`);
  });

  it('without a primary cube, the dashboard\'s refresh rules carry no cube guidance', () => {
    const prompt = dashboardSystemPrompt(undefined, ALL);
    const start = prompt.indexOf('## WIDGET QUERIES MUST SURVIVE REFRESH');
    const section = prompt.slice(start, prompt.indexOf('\n## ', start + 1));
    expect(section).toMatchInlineSnapshot(`
      "## WIDGET QUERIES MUST SURVIVE REFRESH

      Widget SQL is stored and re-run on every refresh and filter change — often weeks after you wrote it. A query that was right today must still be right then:
      - **Relative dates, never literals.** Use windows like \`DIM_DATE >= DATEADD('month', -12, DATE_TRUNC('month', CURRENT_DATE()))\`, not \`'2026-06-15'\`. The exception is a fixed period the user explicitly named ("Q4 2025").
      - **Daily series end before the still-loading day.** End the window at \`DIM_DATE < CURRENT_DATE()\`; if your sanity check shows the last remaining day is still incomplete, end it at \`DATEADD('day', -1, CURRENT_DATE())\` instead.
      - **No LIMIT on a series.** A LIMIT silently truncates a time series as history grows. Use LIMIT only for a top-N ranking or a detail table.
      - **Alias every output column, and keep the aliases stable.** \`xAxis\`/\`yAxis\`/\`columns\` in the widget config refer to result columns by name; renaming a column when you edit the query breaks the widget.
      - **Comparison values come from the query too.** A KPI's \`comparisonValue\` (prior period) is computed in the same SQL, never typed in.
      "
    `);
  });

  it('renders the pack\'s cubes', () => {
    const pack = loadPack();
    expect(shared.primaryFinancialSourceSection(pack)).toContain("AND DIM_SOURCE IN ('billing')");
    expect(certificationReviewSystemPrompt(pack, ALL)).toContain('### Company metrics (`EXAMPLE_MARTS.METRICS`)');
  });
});

// The Stripe connector's own section names Stripe and coupons whatever the
// config (chat, and the drill-down that carries chat's sections): the catalog
// and business-model checks render without it.
const ALL_BUT_STRIPE = new Set([...ALL].filter((c) => c !== 'stripe'));

describe('the catalog', () => {
  const allModes = (cfg: PromptConfig) => ({
    chat: analyticsSystemPrompt(cfg, ALL_BUT_STRIPE),
    dashboard: dashboardSystemPrompt(cfg, ALL_BUT_STRIPE),
    drilldown: dashboardDrilldownSystemPrompt(cfg, ALL_BUT_STRIPE),
    certification: certificationReviewSystemPrompt(cfg, ALL_BUT_STRIPE),
    builder: builderSystemPrompt(cfg),
  });

  // Catalog facts only an org's catalog may supply (catalog.* in org.yaml).
  const CATALOG_FACTS = [
    'MULTI-SCHEMA',
    'LIFECYCLE',
    'int_*',
    'stg_*',
    'REVERSE_ETL',
    'SANDBOX',
    'DBT_*',
    'HubSpot',
    'Stripe',
    'dim_users',
    '### Data Flow Overview',
    '### Join Relationships',
    '### Common Join Patterns',
    '### Upstream Data Sources',
  ];

  it.each([
    ['nothing saved and no pack', undefined],
    ['a saved config with no catalog', savedConfig()],
  ])('with %s, no mode prompt names a catalog fact or leaves a gap', (_, cfg) => {
    // With no saved config the dbt section reads env; keep its int_* examples out.
    vi.stubEnv('GITHUB_DBT_REPO', '');
    for (const [mode, prompt] of Object.entries(allModes(cfg))) {
      for (const literal of CATALOG_FACTS) expect(prompt, `${mode}: ${literal}`).not.toContain(literal);
      // The builder reads no catalog, and has blank-line runs of its own.
      if (mode === 'builder') continue;
      expect(prompt, mode).not.toMatch(/\n\n\n/);
      // A left-out value leaves no empty parentheses or orphaned punctuation behind.
      expect(prompt, mode).not.toMatch(/ \(\)| [,.] /);
    }
  });

  it('with nothing configured, the sections fall back to generic wording', () => {
    expect(shared.dataExplorationSection(undefined, ALL)).toMatch(/^## Data Exploration Guidelines:\n\n- \*\*Unfamiliar data \(fallback\)\*\*: if you can't find what a question needs in the marts tables or via/);
    expect(shared.dataExplorationSection(undefined, ALL)).toContain('on the calendar dimension (find it via `list_tables`)');
    expect(shared.cubeFamilySection(undefined, ALL)).toContain("don't drop below the marts layer to answer: raw sources are not an answer surface, even when");
    expect(shared.dataModelSection(undefined)).toMatch(/^## Data Model & Lineage Documentation\n\n### Table Descriptions\n\nPer-table knowledge/);
    expect(shared.scopeCheckHandlingSection(undefined, ALL)).toContain('first for any metric. Reach for the check');
    const certification = certificationReviewSystemPrompt(undefined, ALL);
    expect(certification).toContain('### 1. It reads the marts layer (`marts`)\nEvery table must be a published marts table. There is no semantic layer here');
    expect(certification).toContain('Anything else — `RAW`, other databases — fails.');
    expect(certification).toContain('which mart is built from the table the widget reads');
    const dashboard = dashboardSystemPrompt(undefined, ALL);
    expect(dashboard).toContain('- **Marts only.** Read tables in the marts layer, never `RAW`. Where a metric is available in more than one table');
    expect(dashboard).toContain('before building a widget from it. Returns');
  });

  describe("from another company's catalog", () => {
    const acme = (catalog: string, warehouse = 'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: ANALYTICS\n  schema: CORE\n  auth:\n    mode: pat\n    secretRef: env:SNOWFLAKE_TOKEN\n') =>
      parseOrgConfigFiles({
        orgYaml: `${warehouse}catalog:\n  answerSurface:\n    database: ANALYTICS\n    schemas: [CORE, FINANCE, OPS]\n${catalog}`,
      });
    const full = acme(`  dbtOnlyLayers: [stg_, int_]
  excludeSchemas: [INFORMATION_SCHEMA, SCRATCH, EXPORTS]
  excludeSchemaPrefixes: [DEV_]
  calendarTable: ANALYTICS.CORE.DIM_DATE
  qualifiedNameExample: analytics.ops.fact_loads
  intermediateSchemas: [ANALYTICS_INT.CORE]
  excludeSchemaNotes:
    - schema: exports
      note: reverse-ETL copies; read the source mart
  dataFlow: |-
    ERP → STAGING → MARTS
  joins:
    - from: fact_loads.account_id
      to: dim_accounts.id
  joinExamples:
    - title: Loads by account
      sql: |-
        SELECT * FROM fact_loads
        JOIN dim_accounts ON fact_loads.account_id = dim_accounts.id
  upstreamSources:
    - name: NetSuite
      description: invoices, accounts
`);

    it('renders the database, schemas, example and calendar table', () => {
      const text = shared.dataExplorationSection(full, ALL);
      expect(text).toContain('- **Default schema**: Always start by looking in `analytics.core.*` tables');
      expect(text).toContain(
        '- **`ANALYTICS` IS MULTI-SCHEMA — qualify anything outside `CORE`.** The marts layer is spread across `CORE` (core dims/facts), `FINANCE` and `OPS`. The connection\'s default schema is `CORE`, so a bare name only ever resolves there: `describe_table`/`run_sql` on `fact_loads` fails, while `analytics.ops.fact_loads` works. Every catalog entry below that carries a `(analytics.<schema>.*)` tag',
      );
      expect(text).toContain('in `analytics.core.*` or via `get_metrics_docs`');
      expect(text).toContain('on the calendar dimension (`ANALYTICS.CORE.DIM_DATE`) — do not');
      expect(shared.scopeCheckHandlingSection(full, ALL)).toContain('first for any metric and start in `analytics.core.*`. Reach');
      expect(dashboardSystemPrompt(full, ALL)).toContain('before building a widget from it. Not needed for data you already know is in `analytics.core.*`. Returns');
    });

    it('lists the reporting schemas when set, wider than the scope-check schemas', () => {
      const cfg = acme('  reportingSchemas: [CORE, FINANCE, OPS, LEGACY]\n');
      expect(shared.dataExplorationSection(cfg, ALL)).toContain('spread across `CORE` (core dims/facts), `FINANCE`, `OPS` and `LEGACY`.');
      expect(certificationReviewSystemPrompt(cfg, ALL)).toContain(
        '**Any schema in it counts**: `CORE` (core dims/facts), `FINANCE`, `OPS`, `LEGACY`, and any other ANALYTICS reporting schema.',
      );
    });

    it('notes the cubes and the company-metric definitions where the semantic layer puts them', () => {
      const cfg = parseOrgConfigFiles({
        orgYaml: 'catalog:\n  answerSurface:\n    database: ANALYTICS\n    defaultSchema: CORE\n    schemas: [CORE, KPI]\n',
        semanticYaml: 'cubes:\n  - name: ANALYTICS.CORE.CUBE_REVENUE\n  - name: ANALYTICS.KPI.CUBE_KPIS\n    preferred: true\n',
      });
      vi.stubEnv('SNOWFLAKE_DATABASE', '');
      expect(shared.dataExplorationSection(cfg, ALL)).toContain('spread across `CORE` (core dims/facts + the cubes) and `KPI` (company metric definitions).');
      expect(certificationReviewSystemPrompt(cfg, ALL)).toContain(
        '`CORE` (core dims/facts and the `CUBE_*` semantic cubes), `KPI` (company metric definitions), and any other',
      );
    });

    it('names the dbt-only layers from the marts downward, whatever order they are configured in', () => {
      const flipped = acme('  dbtOnlyLayers: [int_, stg_]\n');
      const configured = acme('  dbtOnlyLayers: [stg_, int_]\n');
      expect(shared.dataExplorationSection(configured, ALL)).toBe(shared.dataExplorationSection(flipped, ALL));
      expect(certificationReviewSystemPrompt(configured, ALL)).toBe(certificationReviewSystemPrompt(flipped, ALL));
      expect(shared.dataExplorationSection(configured, ALL)).toContain('- **Intermediate and staging models (int_*, stg_*) do NOT exist in Snowflake**');
      expect(shared.cubeFamilySection(configured, ALL)).toContain('answer: `int_*`/`stg_*` (intermediate/staging) are dbt-only and not queryable in Snowflake, and raw sources');
      expect(dashboardSystemPrompt(configured, ALL)).toContain('never `RAW`, staging (`stg_*`) or intermediate (`int_*`) models.');
    });

    it('names a layer without a dbt convention by its prefix only', () => {
      const cfg = acme('  dbtOnlyLayers: [stg_, base_]\n');
      expect(shared.dataExplorationSection(cfg, ALL)).toContain('- **dbt-only models (stg_*, base_*) do NOT exist in Snowflake**');
      expect(shared.dataExplorationSection(cfg, ALL)).not.toContain('When the docs name');
      expect(shared.cubeFamilySection(cfg, ALL)).toContain('answer: `stg_*`/`base_*` are dbt-only');
      expect(dashboardSystemPrompt(cfg, ALL)).toContain('never `RAW`, `base_*` or staging (`stg_*`) models.');
    });

    it('points the intermediate-layer guidance at the intermediate schemas', () => {
      expect(shared.dataExplorationSection(full, ALL)).toContain('  - **When the docs name an `int_*` / `ANALYTICS_INT.*` table, that is a starting point');
      expect(certificationReviewSystemPrompt(full, ALL)).toContain(
        'Anything outside ANALYTICS — `RAW`, staging (`stg_*`), intermediate (`int_*`, including `ANALYTICS_INT.CORE`), other databases — fails, and so do the non-reporting schemas inside it: `SCRATCH`, personal `DEV_*` dev schemas, and `EXPORTS` (reverse-ETL copies; read the source mart).',
      );
    });

    it('renders the data model from the catalog', () => {
      expect(shared.dataModelSection(full)).toBe(`## Data Model & Lineage Documentation

### Data Flow Overview
\`\`\`
ERP → STAGING → MARTS
\`\`\`

### Table Descriptions (analytics.*)

${shared.dataModelSection(undefined).split('### Table Descriptions\n\n')[1]}

### Join Relationships

\`\`\`
fact_loads.account_id → dim_accounts.id
\`\`\`

### Common Join Patterns

**Loads by account:**
\`\`\`sql
SELECT * FROM fact_loads
JOIN dim_accounts ON fact_loads.account_id = dim_accounts.id
\`\`\`

### Upstream Data Sources
- **NetSuite**: invoices, accounts`);
    });

    it('leaves out each data-model part the catalog does not set', () => {
      const text = shared.dataModelSection(acme(''));
      expect(text).toMatch(/^## Data Model & Lineage Documentation\n\n### Table Descriptions \(analytics\.\*\)\n\nPer-table knowledge[^#]*$/);
    });

    it('with a single reporting schema, has nothing to qualify', () => {
      const cfg = acme('  reportingSchemas: [CORE]\n');
      const text = shared.dataExplorationSection(cfg, ALL);
      expect(text).toContain('Always start by looking in `analytics.core.*` tables');
      expect(text).not.toContain('MULTI-SCHEMA');
    });

    it('when the connection defaults to another database, says bare names never resolve to the answer surface', () => {
      const cfg = acme('', 'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: OTHER\n  schema: PUBLIC\n  auth:\n    mode: pat\n    secretRef: env:SNOWFLAKE_TOKEN\n');
      const text = shared.dataExplorationSection(cfg, ALL);
      expect(text).toContain('Always start by looking in `analytics.core.*` tables');
      expect(text).toContain("qualify every table name.** The marts layer is spread across `CORE` (core dims/facts), `FINANCE` and `OPS`. The connection's default database is not `ANALYTICS`, so a bare name never resolves there. Write every table fully qualified in both tools, including those in `CORE`. An");
    });

    it('when the connection defaults to another schema of the answer surface, still starts in its default schema', () => {
      const cfg = acme('', 'warehouse:\n  type: snowflake\n  account: a\n  username: u\n  warehouse: w\n  database: ANALYTICS\n  schema: PUBLIC\n  auth:\n    mode: pat\n    secretRef: env:SNOWFLAKE_TOKEN\n');
      const text = shared.dataExplorationSection(cfg, ALL);
      expect(text).toContain('Always start by looking in `analytics.core.*` tables');
      expect(text).toContain("qualify every table name.** The marts layer is spread across `CORE` (core dims/facts), `FINANCE` and `OPS`. The connection's default schema is `PUBLIC`, so a bare name only ever resolves there. Write every table fully qualified in both tools, including those in `CORE`. An");
      expect(text).not.toContain('analytics.public');
      expect(shared.scopeCheckHandlingSection(cfg, ALL)).toContain('first for any metric and start in `analytics.core.*`. Reach');
    });

    it('names an intermediate schema inside the answer-surface database by schema, not the whole database', () => {
      const cfg = acme('  dbtOnlyLayers: [int_]\n  intermediateSchemas: [ANALYTICS.INTERMEDIATE, ANALYTICS_INT.CORE]\n');
      const text = shared.dataExplorationSection(cfg, ALL);
      expect(text).toContain('  - **When the docs name an `int_*` / `ANALYTICS.INTERMEDIATE.*` / `ANALYTICS_INT.*` table, that is a starting point');
      expect(text).not.toContain('`ANALYTICS.*`');
    });
  });

  it('andList joins like the prompts write lists', () => {
    expect(andList([])).toBe('');
    expect(andList(['a'])).toBe('a');
    expect(andList(['a', 'b'], 'or')).toBe('a or b');
    expect(andList(['a', 'b', 'c'])).toBe('a, b and c');
    expect(andList(['a', 'b'], 'and', true)).toBe('a and b');
    expect(andList(['a', 'b', 'c'], 'and', true)).toBe('a, b, and c');
  });
});

describe('the business model', () => {
  const allModes = (cfg: PromptConfig) => ({
    chat: analyticsSystemPrompt(cfg, ALL_BUT_STRIPE),
    dashboard: dashboardSystemPrompt(cfg, ALL_BUT_STRIPE),
    drilldown: dashboardDrilldownSystemPrompt(cfg, ALL_BUT_STRIPE),
    certification: certificationReviewSystemPrompt(cfg, ALL_BUT_STRIPE),
    builder: builderSystemPrompt(cfg),
  });

  // A company's business model, which only its semantic.yaml may carry: its
  // product tables, the near-duplicate tables, its metric words. These are the
  // example pack's.
  const BUSINESS_MODEL = [
    'fact_feature_usage_daily',
    'dim_workspaces',
    'fact_webinars',
    'fact_invoices_daily',
    'fact_account_metrics_daily',
    'int_workspace_activity_daily',
    'ledger_',
    'KPI reporting',
    'acquisition type',
  ];

  // Still in code, each owned by another issue. Cut out before the check, so
  // anything else that leaks still fails.
  const LEFTOVERS: string[] = [];
  const withoutLeftovers = (prompt: string) => LEFTOVERS.reduce<string>((p, l) => p.replace(l, ''), prompt);

  // A config of its own: a composite metric, an intermediate layer, a
  // non-primary cube and a routing rule.
  const MINIMAL = parseOrgConfigFiles({
    orgYaml: 'org:\n  id: acme\n  displayName: Acme\ncatalog:\n  dbtOnlyLayers: [int_]\n',
    semanticYaml: `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
metrics:
  - name: METRIC_ARR
    composite:
      of: [METRIC_ARR, METRIC_OVERAGE_ARR]
      rule: METRIC_ARR + COALESCE(METRIC_OVERAGE_ARR, 0)
routingRules:
  - when: Revenue by region
    prefer: ACME.MARTS.CUBE_REVENUE
    avoid: [fact_invoices]
`,
  });

  it.each([
    ['nothing saved and no pack', undefined],
    ['a saved config with no semantic.yaml', savedConfig()],
    ['a minimal config of its own', MINIMAL],
  ])('with %s, no mode prompt names a built-in business model or leaves a gap', (_, cfg) => {
    vi.stubEnv('GITHUB_DBT_REPO', '');
    for (const [mode, raw] of Object.entries(allModes(cfg))) {
      const prompt = withoutLeftovers(raw);
      for (const literal of BUSINESS_MODEL) expect(prompt, `${mode}: ${literal}`).not.toContain(literal);
      if (mode === 'builder') continue;
      expect(prompt, mode).not.toMatch(/\n\n\n/);
      expect(prompt, mode).not.toMatch(/ \(\)| [,.] |\(, /);
    }
  });

  it('every leftover is still there, so the list does not go stale', () => {
    const prompts = Object.values(allModes(undefined)).join('\n');
    for (const leftover of LEFTOVERS) expect(prompts).toMatch(leftover);
  });

  describe('composite metrics', () => {
    it('without one, there is no composite section', () => {
      expect(shared.compositeMetricsSection(undefined)).toBe('');
      expect(shared.compositeMetricsSection(savedConfig())).toBe('');
      expect(analyticsSystemPrompt(undefined, ALL)).not.toContain('Composite');
    });

    it('explains the composites generically, word for word', () => {
      expect(shared.compositeMetricsSection(MINIMAL)).toBe(`## Composite Metrics (Report the Composite by Default)

These metrics are reported as a combination of columns. Report the composite by default (totals, breakdowns, trends) unless the user explicitly asks for one component:
- Reported \`METRIC_ARR\` = METRIC_ARR + COALESCE(METRIC_OVERAGE_ARR, 0)

Take every component from the **same row**: the same date and the same grouping, in one query. **Never build a total from two different dates or periods.**`);
    });

    const withMonthToDate = (flagged: string[]) =>
      parseOrgConfigFiles({
        semanticYaml: `metrics:
  - name: METRIC_ARR
    composite: { of: [METRIC_ARR, METRIC_OVERAGE_ARR, METRIC_TOPUP_ARR], rule: sum of the three }
  - name: METRIC_OVERAGE_ARR
    monthToDate: ${flagged.includes('METRIC_OVERAGE_ARR')}
  - name: METRIC_TOPUP_ARR
    monthToDate: ${flagged.includes('METRIC_TOPUP_ARR')}
  - name: METRIC_USAGE
    monthToDate: ${flagged.includes('METRIC_USAGE')}
`,
      });

    it('says a month-to-date component makes the composite dip early in the month', () => {
      expect(shared.compositeMetricsSection(withMonthToDate(['METRIC_OVERAGE_ARR']))).toContain(
        '\n\n**Month-to-date metrics dip early in the month.** `METRIC_OVERAGE_ARR` accumulates through the month, so early in a month it is small and the composite dips.',
      );
      expect(shared.compositeMetricsSection(withMonthToDate(['METRIC_OVERAGE_ARR', 'METRIC_TOPUP_ARR']))).toContain(
        '`METRIC_OVERAGE_ARR` and `METRIC_TOPUP_ARR` accumulate through the month, so early in a month they are small',
      );
    });

    it('says nothing about month-to-date for a metric outside every composite', () => {
      expect(shared.compositeMetricsSection(withMonthToDate(['METRIC_USAGE']))).not.toContain('Month-to-date');
    });

    it("uses the org's own section when it has one", () => {
      const cfg = parseOrgConfigFiles({
        semanticYaml: 'metrics:\n  - name: METRIC_ARR\n    composite: { of: [METRIC_ARR, METRIC_OVERAGE_ARR], rule: r }\ncompositeGuidance:\n  heading: Overage Revenue\n  body: Count overages in ARR.\n',
      });
      expect(shared.compositeMetricsSection(cfg)).toBe('## Overage Revenue\n\nCount overages in ARR.');
    });
  });

  it('names the sibling tables when the config lists them, and otherwise keeps the generic rule', () => {
    expect(analyticsSystemPrompt(undefined, ALL)).toContain(
      "a table's `describe_table` description states which of a near-duplicate pair to use. Where a rule exists, **apply it and query**",
    );
    const cfg = parseOrgConfigFiles({ semanticYaml: 'siblingTables: ["`fact_orders_daily` vs `_latest`", the `fact_ship_*` pair]\n' });
    expect(dashboardSystemPrompt(cfg, ALL)).toContain(
      'which of a near-duplicate pair to use (`fact_orders_daily` vs `_latest`, the `fact_ship_*` pair, …). Where',
    );
  });

  describe('metrics-doc recipes on the intermediate layer', () => {
    const recipes = (dbtOnlyLayers: string, rules: string) =>
      parseOrgConfigFiles({ orgYaml: `catalog:\n  dbtOnlyLayers: ${dbtOnlyLayers}\n`, semanticYaml: `routingRules:\n${rules}` });
    const RULES = `  - when: weekly actives
    prefer: fact_sessions
    avoid: [INT_ACTIVITY__WEEKLY, analytics_int.core.int_activity__users]
    note: per-day counts of active people
  - when: '"orders placed"'
    prefer: fact_orders
    avoid: [int_orders]
  - when: logins
    prefer: fact_sessions
    avoid: [INT_LOGINS]
    note: never shown, fact_sessions already has a note
  - when: a cube metric
    prefer: the cube
    avoid: [fact_sessions, int_activity__users]
  - when: closed months
    prefer: ACME.LEDGER.int_close
    avoid: [INT_X]
    closedBook: true
`;

    it('quotes the rules whose avoided tables are all intermediate models, and the marts tables they point to', () => {
      const text = shared.dataExplorationSection(recipes('[int_, stg_]', RULES), ALL);
      expect(text).toContain(
        'written against the intermediate layer (e.g. weekly actives → `INT_ACTIVITY__WEEKLY` / `analytics_int.core.int_activity__users`; "orders placed" → `int_orders`; logins → `INT_LOGINS`), which is not',
      );
      expect(
        text.endsWith(
          'answer from there. For per-day counts of active people, that table is `fact_sessions` (see its catalog entry below). For "orders placed", that table is `fact_orders` (see its catalog entry below).',
        ),
      ).toBe(true);
      expect(text).not.toContain('never shown');
      expect(text).not.toContain('a cube metric');
      expect(text).not.toContain('closed months');
    });

    it('without such rules, gives the guidance without examples', () => {
      const text = shared.dataExplorationSection(recipes('[int_]', '  - when: x\n    prefer: y\n    avoid: [fact_y]\n  - when: z\n    prefer: w\n'), ALL);
      expect(text).toContain('written against the intermediate layer, which is not an answer surface here.');
      expect(text).toMatch(/answer from there\.$/);
    });

    it('names the table a rule without a note points to, by its signal phrase', () => {
      const text = shared.dataExplorationSection(recipes('[int_]', '  - when: weekly actives\n    prefer: fact_sessions\n    avoid: [int_activity]\n'), ALL);
      expect(text).toContain('weekly actives → `int_activity`');
      expect(text.endsWith('answer from there. For weekly actives, that table is `fact_sessions` (see its catalog entry below).')).toBe(true);
    });

    it('leaves a rule preferring the primary cube to the cube guidance, which already renders it', () => {
      const cfg = parseOrgConfigFiles({
        orgYaml: 'catalog:\n  dbtOnlyLayers: [int_]\n',
        semanticYaml: `cubes:
  - name: ACME.MARTS.CUBE_REVENUE
    primary: true
    snapshotFlags:
      - column: IS_LATEST
        selects: latest-day-of-month
      - column: IS_MONTH_END
        selects: month-end
routingRules:
  - when: revenue by plan
    prefer: CUBE_REVENUE
    avoid: [int_revenue]
    note: the plan split
  - when: weekly actives
    prefer: fact_sessions
    avoid: [int_activity]
`,
      });
      expect(shared.cubeFamilySection(cfg, ALL)).toContain('**For revenue by plan, use `CUBE_REVENUE`, NOT `int_revenue`** — the plan split');
      const text = shared.dataExplorationSection(cfg, ALL);
      expect(text).toContain('(e.g. weekly actives → `int_activity`)');
      expect(text).not.toContain('revenue by plan');
      expect(text).not.toContain('the plan split');
    });

    it('without an intermediate layer, has no guidance to attach them to', () => {
      expect(shared.dataExplorationSection(recipes('[stg_]', RULES), ALL)).not.toContain('weekly actives');
    });
  });

  it('names the product tables in chat and in the cube family', () => {
    // The cube family's marts sentence is on the cube path; without cubes it is the plain-marts section.
    const CUBES = 'cubes:\n  - name: ACME.MARTS.CUBE_REVENUE\n';
    const cfg = parseOrgConfigFiles({
      semanticYaml: `${CUBES}productTables:\n  - name: fact_sessions\n    description: app session events\n    shortDescription: sessions\n  - name: dim_apps\n    description: app metadata\n`,
    });
    expect(analyticsSystemPrompt(cfg, ALL)).toContain(
      'Product data — including sessions (`fact_sessions`) and app metadata (`dim_apps`) — lives in the marts layer',
    );
    expect(shared.cubeFamilySection(cfg, ALL)).toContain('query them directly (e.g. `fact_sessions` for app session events, `dim_apps` for app metadata).');
    expect(analyticsSystemPrompt(undefined, ALL)).toContain('Product data lives in the marts layer');
    expect(shared.cubeFamilySection(parseOrgConfigFiles({ semanticYaml: CUBES }), ALL)).toContain('ARE the answer surface — query them directly. So');
  });

  it('adds the metric examples and the metrics-doc topics the config lists', () => {
    const cfg = parseOrgConfigFiles({ semanticYaml: 'metricExamples: [seats, credits]\nmetricsDocTopics: [revenue, seats]\n' });
    expect(analyticsSystemPrompt(cfg, ALL)).toContain('(revenue, users, seats, credits, sessions, churn, events, etc.)');
    expect(dashboardSystemPrompt(cfg, ALL)).toContain('(revenue, users, seats, credits, sessions, churn, events, etc.)');
    expect(shared.dataExplorationSection(cfg, ALL)).toContain('(ARR, MRR, DAU, churn, seats, credits, sessions, etc.)');
    expect(analyticsSystemPrompt(cfg, ALL)).toContain('the single source of truth for ALL metrics: revenue and seats. It contains');
    expect(analyticsSystemPrompt(undefined, ALL)).toContain('(revenue, users, sessions, churn, events, etc.)');
    expect(shared.dataExplorationSection(undefined, ALL)).toContain('(ARR, MRR, DAU, churn, sessions, etc.)');
    expect(analyticsSystemPrompt(undefined, ALL)).toContain('the single source of truth for ALL metrics. It contains');
  });

  it('adds the dashboard source notes after the tool-source routing', () => {
    const cfg = parseOrgConfigFiles({ semanticYaml: 'dashboardSourceNotes: ["**Webinars are in Snowflake.** Use fact_webinars.", Second note.]\n' });
    expect(dashboardSystemPrompt(cfg, ALL)).toContain(
      'Only fall back to Snowflake when the data genuinely lives there.\n\n**Webinars are in Snowflake.** Use fact_webinars.\n\nSecond note.\n\n### Eligible data-source tools',
    );
    expect(dashboardSystemPrompt(undefined, ALL)).toContain('Only fall back to Snowflake when the data genuinely lives there.\n\n### Eligible data-source tools');
    // They sit in the tool-backed widget section, so no data-source connector means no notes.
    const noSources = new Set([...ALL].filter((c) => !DATA_SOURCE_CONNECTORS.includes(c)));
    expect(dashboardSystemPrompt(cfg, noSources)).not.toContain('Webinars are in Snowflake');
  });
});

describe('without a semantic layer (no cubes)', () => {
  // A company with a catalog and dbt docs but no semantic views: what most
  // installs look like before (or instead of) building cubes.
  const ORG_YAML = `catalog:
  answerSurface:
    database: ACME_ANALYTICS
    schemas: [MARTS, FINANCE]
  dbtOnlyLayers: [stg_, int_]
integrations:
  dbt:
    repo: acme/analytics-dbt
    tokenRef: env:GITHUB_PERSONAL_ACCESS_TOKEN
`;
  // Metrics and routing rules, but no cubes: the plain-marts path is chosen on cubes alone.
  const SEMANTIC_YAML = `metrics:
  - name: NET_REVENUE
routingRules:
  - when: Closed-month revenue
    prefer: ACME_ANALYTICS.FINANCE.fact_close
    closedBook: true
`;
  const NO_CUBES: Record<string, PromptConfig> = {
    'a catalog and dbt docs': parseOrgConfigFiles({ orgYaml: ORG_YAML }),
    'metrics and closed-book rules': parseOrgConfigFiles({ orgYaml: ORG_YAML, semanticYaml: SEMANTIC_YAML }),
    'nothing saved and no pack': undefined,
  };
  const modes = (cfg: PromptConfig) => ({
    chat: analyticsSystemPrompt(cfg, ALL),
    drilldown: dashboardDrilldownSystemPrompt(cfg, ALL),
    dashboard: dashboardSystemPrompt(cfg, ALL),
    certification: certificationReviewSystemPrompt(cfg, ALL),
    builder: builderSystemPrompt(cfg),
  });

  // Text other issues are taking out of the generic prompt; it can still carry
  // cube names here until those land: the data model and the multi-schema
  // bullet (catalog) and the sibling-table examples.
  const OWNED_ELSEWHERE = [/^## Data Model & Lineage Documentation$/];
  const withoutOwnedElsewhere = (prompt: string) =>
    prompt
      .split(/\n(?=## )/)
      .filter((section) => !OWNED_ELSEWHERE.some((heading) => heading.test(section.split('\n')[0])))
      .join('\n')
      .replace(/^- \*\*`[^`]+` IS MULTI-SCHEMA.*$/m, '')
      .replace(/^Sibling tables are not an ambiguity to ask about.*$/m, '');

  // Instructions that only make sense when there is a cube to use. "Cube" may
  // appear only as a gloss: "semantic views (cubes)", or describe_table's
  // "semantic view (cube)", which says what the tool returns for one.
  const CUBE_ONLY = [
    /CUBE_/,
    /SEMANTIC_VIEW/,
    /\bcubes?\b(?!\))/i,
    /(from|served by) the semantic view/,
    /semantic view serves/,
    /snapshot flag, not the range/,
  ];
  // A cube doctrine, which must not reach a config without cubes.
  const CUBE_DOCTRINE = ['DIM_IS_', 'DIM_SOURCE IN', 'METRIC_ARR', '`fact_subscriptions_*`', 'PRIMARY SOURCE'];

  describe.each(Object.keys(NO_CUBES))('from %s', (name) => {
    const cfg = NO_CUBES[name];

    it.each(Object.keys(modes(cfg)))('the %s prompt has no cube-only instruction or cube doctrine term', (mode) => {
      const prompt = withoutOwnedElsewhere(modes(cfg)[mode as keyof ReturnType<typeof modes>]);
      for (const pattern of CUBE_ONLY) expect(prompt, `${mode}: ${pattern}`).not.toMatch(pattern);
      for (const literal of CUBE_DOCTRINE) expect(prompt, `${mode}: ${literal}`).not.toContain(literal);
    });

    it('a left-out clause leaves no gap', () => {
      // The builder prompt has a blank-line run of its own, unrelated to the config.
      const { builder: _builder, ...rest } = modes(cfg);
      for (const [mode, prompt] of Object.entries(rest)) expect(prompt, mode).not.toMatch(/\n\n\n| ,| \.(?![.\w])/);
    });

    it('every analysis mode carries the plain-marts doctrine in place of the cube family', () => {
      const doctrine = plainMartsSection(cfg, ALL);
      expect(shared.cubeFamilySection(cfg, ALL)).toBe(doctrine);
      for (const [mode, prompt] of Object.entries(modes(cfg))) {
        if (mode === 'builder') continue;
        expect(prompt.split(doctrine).length - 1, mode).toBe(1);
      }
    });

    it('chat and the dashboard prefer documented tables', () => {
      expect(analyticsSystemPrompt(cfg, ALL)).toContain('- **Prefer documented marts.** There is no semantic layer here');
      expect(dashboardSystemPrompt(cfg, ALL)).toContain(
        'Where a metric is available in more than one table, prefer the one its documentation names as the source (see "Plain Marts").',
      );
    });

    it('certification judges widgets against documented marts, never against a cube', () => {
      const prompt = certificationReviewSystemPrompt(cfg, ALL);
      expect(prompt).toContain(
        'There is no semantic layer here, so judge each widget against the marts tables and their documentation. Where a metric is published in more than one table, prefer in this order: the table the metrics docs or its table comment name as the source for that metric;',
      );
      expect(prompt).toContain(
        'Fail it, with a proposal, when a documented marts table already defines the number and the widget recomputes it instead of reading that table, or when the SQL breaks',
      );
      expect(prompt).toContain('a metric recomputed from the facts behind a table that already publishes it');
      expect(prompt).toContain(
        '"Current ARR" must follow the table\'s documented current-snapshot rule (the latest complete day when the table is daily), not the range.',
      );
    });
  });

  it('points at the dbt docs only when a dbt repo is configured', () => {
    const step = '4. **The dbt docs.**';
    expect(plainMartsSection(NO_CUBES['a catalog and dbt docs'], ALL)).toContain(step);
    expect(plainMartsSection(savedConfig(), ALL)).not.toContain(step);
    expect(plainMartsSection(savedConfig(), ALL)).toMatch(/does the same for table comments\.\n\nOnly when/);
  });

  it('points at the dbt docs only when the dbt connector is on, not for a configured repo alone', () => {
    const cfg = NO_CUBES['a catalog and dbt docs'];
    const noDbt = new Set([...ALL].filter((c) => c !== 'dbt'));
    expect(plainMartsSection(cfg, noDbt)).not.toContain('4. **The dbt docs.**');
    expect(plainMartsSection(cfg, noDbt)).toMatch(/does the same for table comments\.\n\nOnly when/);
    for (const prompt of [analyticsSystemPrompt(cfg, noDbt), dashboardSystemPrompt(cfg, noDbt), certificationReviewSystemPrompt(cfg, noDbt)]) {
      expect(prompt).not.toContain('search_dbt_code` / `get_dbt_file` on the model');
    }
  });

  it("points the dashboard's first step at the closed-book tables when there are closed-book rules", () => {
    expect(dashboardSystemPrompt(NO_CUBES['metrics and closed-book rules'], ALL)).toContain(
      'pick the documented table per the shared data knowledge below (see "Plain Marts" and "Finance closed-book tables").',
    );
    expect(dashboardSystemPrompt(NO_CUBES['a catalog and dbt docs'], ALL)).toContain('per the shared data knowledge below (see "Plain Marts").');
  });

  it('words the closed-book tables against the live marts, not a cube', () => {
    const text = shared.financeClosedBookSection(NO_CUBES['metrics and closed-book rules']);
    expect(text).toContain('The other marts tables are the **live/operational** view');
    expect(text).toContain('query the FINANCE table, NOT a live `fact_*` mart.');
    expect(text).toContain('use the live mart instead — it is not "wrong,"');
  });

  it('an org with a cube but no primary one keeps the cube doctrine', () => {
    const cfg = parseOrgConfigFiles({ semanticYaml: 'cubes:\n  - name: ACME.MARTS.CUBE_USAGE\n' });
    expect(shared.cubeFamilySection(cfg, ALL)).toMatch(/^## Semantic Cubes — FIND THE RIGHT CUBE FIRST\n/);
    expect(analyticsSystemPrompt(cfg, ALL)).toContain('- **Prefer cubes.**');
    expect(analyticsSystemPrompt(cfg, ALL)).not.toContain(plainMartsSection(cfg, ALL));
    expect(builderSystemPrompt(cfg)).toContain('Prefer curated marts/cubes over raw tables.');
  });

  it('a pack with cubes gets none of it', () => {
    const pack = loadPack();
    for (const [mode, prompt] of Object.entries(modes(pack))) {
      expect(prompt, mode).not.toContain('Plain Marts');
      expect(prompt, mode).not.toContain('Prefer documented marts');
      expect(prompt, mode).not.toContain('There is no semantic layer here');
    }
  });
});

describe('prompt freeze', () => {
  // The org config renders into the base the freeze digests, so a session's
  // snapshot survives as long as the config is unchanged.
  const snapshotOf = (base: string) => ({ system: base, digests: { base: digest(base) } });

  it('the same config renders the same base, so a frozen snapshot is reused', () => {
    const snapshot = snapshotOf(analyticsSystemPrompt(loadPack(), ALL));
    expect(reusableSnapshot(snapshot, { base: analyticsSystemPrompt(loadPack(), ALL), sections: [] })).toBe(snapshot);
  });

  it('a changed config is a new base, so the snapshot is recaptured', () => {
    const snapshot = snapshotOf(analyticsSystemPrompt(savedConfig('acme/analytics-dbt'), ALL));
    const after = analyticsSystemPrompt(savedConfig('acme/analytics-dbt-v2'), ALL);
    expect(reusableSnapshot(snapshot, { base: after, sections: [] })).toBeUndefined();
  });

  // The tool list is not frozen, but the prompt describing it is: a session
  // must not keep a snapshot that describes tools it no longer has, or omits
  // ones it now has.
  it.each<ConnectorType>(['linear', 'data-requests', 'example-db' as ConnectorType, 'dbt', 'dbt-lineage', 'scoping'])('turning %s on or off is a new base, in every mode', (type) => {
    const off = new Set([...ALL].filter((c) => c !== type));
    for (const render of [analyticsSystemPrompt, dashboardSystemPrompt, dashboardDrilldownSystemPrompt]) {
      const snapshot = snapshotOf(render(loadPack(), ALL));
      expect(reusableSnapshot(snapshot, { base: render(loadPack(), off), sections: [] })).toBeUndefined();
    }
  });
});

describe('builder prompt', () => {
  it('names cubes only for an org that has them', () => {
    const pack = builderSystemPrompt(loadPack());
    expect(pack).toContain('Prefer curated marts/cubes over raw tables.');
    expect(pack).toContain('Found ARR in the revenue cube');
    for (const cfg of [undefined, savedConfig()]) {
      const plain = builderSystemPrompt(cfg);
      expect(plain).toContain('Prefer curated marts over raw tables.');
      expect(plain).toContain('Found ARR in the revenue table');
      expect(plain).not.toMatch(/cube/i);
    }
  });
});

describe('run.ts', () => {
  it('renders every mode prompt from the org config it resolves for the run', () => {
    const run = read('src/lib/agent/zidane/run.ts');
    expect(run).toMatch(/const orgConfig = await getPromptConfig\(orgId\);/);
    const renders = run.match(/activeSystemPrompt(?:: string)? = \w+SystemPrompt\(([^)]*)\)/g) ?? [];
    expect(renders.length).toBe(6);
    // With the run's connectors and whether its org uses the deployment env, except
    // the builder's, which describes no connector tools or catalog. The drill-down's
    // also takes its source widget's engine, from the run's connections.
    // Plain chat and paper's: that config as a conversation limited to its picked connections sees it.
    expect(run).toMatch(/const chatConfig = withPickedConnections\(orgConfig, picked\);/);
    for (const call of renders) expect(call).toMatch(/\((orgConfig|chatConfig)(, connectors\.enabled, deploymentEnv(, sourceEngine)?)?\)$/);
    expect(run).toMatch(/const deploymentEnv = usesDeploymentSettings\(orgId\);/);
    expect(run).toMatch(/const connectors = await loadConnectorSetup\(orgId\);/);
  });
});

describe('connector gating', () => {
  const pack = loadPack();
  const without = (...off: ConnectorType[]) => new Set([...ALL].filter((c) => !off.includes(c)));
  const modes = (connectors: ReadonlySet<ConnectorType>) => ({
    chat: analyticsSystemPrompt(pack, connectors),
    drilldown: dashboardDrilldownSystemPrompt(pack, connectors),
    dashboard: dashboardSystemPrompt(pack, connectors),
    certification: certificationReviewSystemPrompt(pack, connectors),
  });
  const toolNames = (type: ConnectorType) => getConnector(type).tools.map((t) => t.name);

  it.each<ConnectorType>(['front', 'mintlify', 'example-db' as ConnectorType, 'linear', 'data-requests', 'sentry', 'incident-io', 'stripe', 'dbt-lineage'])(
    'leaves out every %s tool, and only those, when it is off',
    (type) => {
      const on = modes(ALL);
      const off = modes(without(type));
      // The org's knowledge.md is admin free text, not a connector section, so it
      // renders whatever is on (a pack's may name a connector's tool).
      const knowledge = orgKnowledgeSection(pack);
      const gated = (prompt: string) => prompt.replace(knowledge, '');
      for (const tool of toolNames(type)) {
        expect(on.chat + on.dashboard, tool).toContain(tool);
        expect(gated(off.chat), `chat: ${tool}`).not.toContain(tool);
        expect(gated(off.drilldown), `drilldown: ${tool}`).not.toContain(tool);
        // The dashboard's filter example still names a Mintlify tool; its tool
        // lists don't. A pack's own connector tests check its tools whole.
        expect(off.dashboard, `dashboard: ${tool}`).not.toContain(`**${tool}**`);
      }
      for (const [mode, prompt] of Object.entries(off)) expect(prompt, mode).not.toMatch(/\n\n\n/);
      // Every other connector's tools are still described.
      expect(off.chat).toContain('**list_tables**');
      expect(off.chat).toContain('**get_metrics_docs**');
    },
  );

  it('leaves out the dbt tool entries and the lineage section without dbt', () => {
    for (const [mode, prompt] of Object.entries(modes(without('dbt')))) {
      expect(prompt, mode).not.toContain(DBT_HEADING);
      expect(prompt, mode).not.toContain('**get_dbt_file**');
      expect(prompt, mode).not.toContain('**get_metrics_docs**');
    }
  });

  it('tells the agent to start with get_model_lineage, not ref() calls, with a dbt manifest', () => {
    for (const [mode, prompt] of Object.entries(modes(ALL))) {
      expect(prompt, mode).toContain('**Start with `get_model_lineage`.**');
      expect(prompt, mode).toContain("Don't follow ref() calls file by file.");
      expect(prompt, mode).not.toContain('4. **Trace upstream:** Follow ref() calls');
    }
  });

  it('keeps the ref() walk, and names neither get_model_lineage nor upstream_only, without a dbt manifest', () => {
    for (const [mode, prompt] of Object.entries(modes(without('dbt-lineage')))) {
      expect(prompt, mode).not.toContain('get_model_lineage');
      expect(prompt, mode).not.toContain('upstream_only');
      expect(prompt, mode).toContain('4. **Trace upstream:** Follow ref() calls');
    }
  });

  it('explains the upstream_only verdict in chat and dashboard mode with a dbt manifest', () => {
    const on = modes(ALL);
    for (const prompt of [on.chat, on.dashboard]) expect(prompt).toContain('- **`upstream_only`** — none of it is in prod marts');
  });

  it('keeps dashboard widgets off an upstream_only verdict', () => {
    const { dashboard } = modes(ALL);
    expect(dashboard).toContain('returns `partial`, `upstream_only` or `unavailable`, respond in chat only');
    expect(dashboard).toContain('off a `partial`/`upstream_only`/`unavailable` verdict');
  });

  it('leaves out the scope check and its handling without an answer surface', () => {
    for (const [mode, prompt] of Object.entries(modes(without('scoping')))) {
      expect(prompt, mode).not.toContain('**check_data_availability**');
      expect(prompt, mode).not.toContain('## Handling a data-availability (scope) check');
      expect(prompt, mode).not.toContain('Scope-check gaps get a conversational answer');
    }
  });

  it('keeps the scope check and the Linear tools, without the request filing, when data requests are off', () => {
    const { chat, dashboard } = modes(without('data-requests'));
    for (const prompt of [chat, dashboard]) {
      expect(prompt).toContain('**list_linear_issues**');
      expect(prompt).toContain('- **check_data_availability**');
      expect(prompt).toContain('This tool is only a **fallback**: reach for it when');
      expect(prompt).not.toContain('create_data_team_request');
      expect(prompt).not.toContain('These two tools work as a pair');
    }
    expect(dashboard).toContain("respond in chat only — explain what exists and what's missing. Do NOT create");
  });

  it('leaves out the non-Snowflake widget sources when no connector can back a widget', () => {
    const { dashboard } = modes(without(...DATA_SOURCE_CONNECTORS));
    expect(dashboard).not.toContain('## NON-SNOWFLAKE DATA SOURCES');
    expect(dashboard).not.toContain('### Non-Snowflake data-source tools');
    expect(dashboard).not.toContain('Route to the right source FIRST');
    expect(dashboard).not.toMatch(/\n\n\n/);
  });

  it('names exactly the connectors with dashboard data sources', () => {
    const withSources = [...ALL_CONNECTOR_TYPES].filter((c) => (getConnector(c).dataSources?.length ?? 0) > 0);
    expect(withSources.sort()).toEqual([...DATA_SOURCE_CONNECTORS].sort());
  });

  it('with nothing configured, describes only the built-in tools', () => {
    const builtIn = new Set<ConnectorType>(['snowflake', 'charts', 'python', 'research', 'web', 'dashboard', 'certification', 'workflow-builder']);
    const { chat, dashboard } = modes(builtIn);
    const listed = (prompt: string) => [...prompt.matchAll(/^- \*\*(\w+)\*\*/gm)].map((m) => m[1]);
    expect(listed(chat.slice(chat.indexOf('## Tools Available')))).toEqual(
      expect.arrayContaining(['list_tables', 'describe_table', 'run_sql', 'generate_chart', 'execute_python', 'review_analysis', 'deep_research', 'memory']),
    );
    for (const type of ALL_CONNECTOR_TYPES) {
      if (builtIn.has(type)) continue;
      for (const tool of toolNames(type)) {
        expect(listed(chat), tool).not.toContain(tool);
        expect(listed(dashboard), tool).not.toContain(tool);
      }
    }
  });

  it('describes the GitHub tools and their repos only with github on and repos listed, and never on the dashboard', () => {
    const withRepos = parseOrgConfigFiles({ orgYaml: 'integrations:\n  github:\n    repos: [acme/web, acme/api]\n    tokenRef: secret:GH\n' });
    const chat = analyticsSystemPrompt(withRepos, ALL);
    expect(chat).toContain('### GitHub Code\n\nThese tools read only these repositories: `acme/web`, `acme/api`.');
    expect(chat).toContain('- **search_github_code**');
    expect(chat).toContain('- **get_github_file**');
    expect(chat).toContain('Questions about dbt models stay with the dbt tools.');
    expect(analyticsSystemPrompt(withRepos, without('dbt'))).not.toContain('stay with the dbt tools');
    expect(dashboardSystemPrompt(withRepos, ALL)).not.toContain('search_github_code');
    // Off, or on with no repos listed (the pack): no section, no tool named.
    for (const prompt of [analyticsSystemPrompt(withRepos, without('github')), modes(ALL).chat]) {
      expect(prompt).not.toContain('### GitHub Code');
      expect(prompt).not.toContain('get_github_file');
      expect(prompt).not.toContain('search_github_code');
      expect(prompt).not.toMatch(/\n\n\n/);
    }
  });
});

describe('connector settings in the prompts', () => {
  const pack = loadPack();
  const other = parseOrgConfigFiles({
    orgYaml: [
      'integrations:',
      '  linear:',
      '    apiKeyRef: secret:LINEAR',
      '    allowedTeamKeys: [ENG, OPS]',
      '  sentry:',
      '    tokenRef: secret:SENTRY',
      '    orgSlug: acme',
      '    projectHints: [web, api]',
      '  front:',
      '    tokenRef: secret:FRONT',
      '    inboxIds: [inb_billing]',
      '    inboxLabel: Billing',
      '  incidentIo:',
      '    apiKeyRef: secret:INCIDENT',
      '',
    ].join('\n'),
  });
  const render = (cfg: PromptConfig) => ({ chat: analyticsSystemPrompt(cfg, ALL), dashboard: dashboardSystemPrompt(cfg, ALL) });

  it('renders the pack\'s inbox and incident default, and no Sentry projects (it has no sentry section)', () => {
    for (const prompt of Object.values(render(pack))) {
      expect(prompt).toContain('### Front Conversations (Support inbox only)');
      expect(prompt).not.toContain('configured inbox');
    }
    const { chat, dashboard } = render(pack);
    expect(chat).toContain('`-transaction.duration` slowest first).\n');
    expect(chat).toContain('`merged` incidents. That default is usually the right one');
    expect(dashboard).toContain('- **Support inbox conversations** →');
    expect(dashboard).toContain('Front Support-inbox conversations (one row per conversation)');
    expect(chat).not.toContain('These tools only read the');
  });

  it('renders another org\'s settings', () => {
    const { chat, dashboard } = render(other);
    expect(chat).toContain('These tools are scoped to the **Billing inbox only**');
    expect(dashboard).toContain('- **Billing inbox conversations** →');
    expect(dashboard).toContain('Front Billing-inbox conversations');
    expect(dashboard).toContain('list_teammates): Front Billing inbox');
    expect(chat).toContain('slowest first). Common projects: web, api.');
    expect(chat).toContain('`merged` incidents. That default is usually the right one');
    expect(chat).toContain("These tools only read the `ENG`, `OPS` teams: other teams' issues and projects are not visible");
    for (const prompt of [chat, dashboard]) expect(prompt).not.toMatch(/Support inbox|Support-inbox|\b213\b|868/);
  });

  it('with nothing configured, names no inbox, project or incident numbers', () => {
    const { chat, dashboard } = render(undefined);
    expect(chat).toContain('### Front Conversations (configured inbox only)');
    expect(chat).toContain('- **list_recent_conversations**: List configured inbox conversations sorted');
    expect(dashboard).toContain('Front inbox conversations (one row per conversation)');
    expect(chat).toContain('`-transaction.duration` slowest first).\n');
    expect(chat).not.toContain('Common projects');
    expect(chat).toContain('`merged` incidents. That default is usually the right one');
    for (const prompt of [chat, dashboard]) {
      expect(prompt).not.toMatch(/Support inbox|Support-inbox|claude-code-server|\b213\b|868/);
      expect(prompt).not.toContain('These tools only read the');
    }
  });

  it('names a single allowed team in the singular', () => {
    const one = parseOrgConfigFiles({ orgYaml: 'integrations:\n  linear:\n    apiKeyRef: secret:L\n    allowedTeamKeys: [ENG]\n' });
    expect(analyticsSystemPrompt(one, ALL)).toContain("These tools only read the `ENG` team: other teams'");
  });

  it('reads allowedTeamKeys ["*"] as every team, like LINEAR_ALLOWED_TEAM_KEYS=*', () => {
    const all = parseOrgConfigFiles({ orgYaml: 'integrations:\n  linear:\n    apiKeyRef: secret:L\n    allowedTeamKeys: ["*"]\n' });
    expect(analyticsSystemPrompt(all, ALL)).not.toContain('These tools only read the');
  });

  it('keeps allowedTeamKeys restricted when "*" is one of several keys', () => {
    const mixed = parseOrgConfigFiles({ orgYaml: 'integrations:\n  linear:\n    apiKeyRef: secret:L\n    allowedTeamKeys: [ENG, "*"]\n' });
    expect(analyticsSystemPrompt(mixed, ALL)).toContain('These tools only read the `ENG`');
  });
});

// check_data_availability reads only the org's default connection, so it refuses in a chat limited to picks that
// leave that one out. That chat's prompt says so, and nothing else in it invites the tool.
describe("a chat limited to picks that leave out the org's default", () => {
  const connection = (id: string, extra: string) => `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} warehouse.\n${extra}    account: a\n    username: u\n    warehouse: w\n    database: EXAMPLE_MARTS\n    schema: MARTS\n    auth: { mode: pat, secretRef: secret:SF }\n`;
  const APP_DB = '  app_db:\n    type: postgres\n    label: App database\n    description: The live app database.\n    host: db.example.com\n    database: app\n    user: reader\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:PG }\n';
  const pack = loadPack();
  const { warehouse: _warehouse, ...org } = pack.org;
  const cfg = { ...pack, org: { ...org, connections: parseOrgConfigFiles({ orgYaml: `connections:\n${connection('finance', '    default: true\n')}${connection('ops', '')}${APP_DB}` }).org.connections } };
  const REFUSED = "`check_data_availability` checks only the org's default connection, which isn't one of the databases this conversation is limited to, so this conversation can't use it: every call is refused.";
  const withoutFiling = new Set([...ALL].filter((c) => c !== 'data-requests'));

  it.each([[['app_db']], [['ops']], [['ops', 'app_db']]])('says it refuses check_data_availability, and invites it nowhere else, with %j picked', (picked) => {
    const limited = withPickedConnections(cfg, picked);
    for (const connectors of [ALL, withoutFiling]) {
      const chat = analyticsSystemPrompt(limited, connectors);
      const section = sources.dataAvailabilityToolsSection(limited, connectors);
      expect(chat).toContain(section);
      expect(section).toContain(REFUSED);
      // Not on the first pick, the default the narrowed config promotes.
      expect(section).not.toMatch(/PostgreSQL|Snowflake|freshness/);
      expect(section.includes('create_data_team_request')).toBe(connectors.has('data-requests'));
      // No fallback step, clarify-first rule, verdict handling or memory re-check names it.
      expect(chat.replace(section, '')).not.toContain('check_data_availability');
      expect(chat).not.toContain('## Handling a data-availability (scope) check');
      expect(chat).not.toContain('**Unfamiliar data (fallback)**');
    }
  });

  it('lists no connection when no pick is an enabled one, as the tools refuse every call', () => {
    const chat = analyticsSystemPrompt(withPickedConnections(cfg, ['gone']), ALL);
    expect(chat).not.toContain('## Connections');
    expect(chat).not.toMatch(/`(finance|ops|app_db)`|PostgreSQL/);
    expect(chat).toContain(REFUSED);
    expect(chat.replace(sources.dataAvailabilityToolsSection(withPickedConnections(cfg, ['gone']), ALL), '')).not.toContain('check_data_availability');
    // Unlimited, the same org lists all three.
    expect(analyticsSystemPrompt(cfg, ALL)).toContain('## Connections');
  });

  // A first pick with its own catalog has it described as the org default's is, and the check runs on it.
  describe('a first pick with its own catalog', () => {
    const answerCatalog = (database: string, schema: string) =>
      `    answerCatalog:\n      answerSurface: { database: ${database}, schemas: [${schema}] }\n      calendarTable: ${database}.${schema}.dim_date\n      joins: [{ from: ${schema}_orders.user_id, to: ${schema}_users.id }]\n`;
    const own = {
      ...pack,
      org: {
        ...org,
        connections: parseOrgConfigFiles({
          orgYaml: `connections:\n${connection('finance', '    default: true\n')}${connection('ops', answerCatalog('OPS', 'REPORTING'))}${APP_DB.replace('    auth:', `${answerCatalog('app', 'marts')}    auth:`)}`,
        }).org.connections,
      },
    };

    it.each([
      [['ops'], 'ops.reporting.*', 'OPS.REPORTING.dim_date', 'REPORTING_orders.user_id → REPORTING_users.id'],
      [['app_db'], 'app.marts.*', 'app.marts.dim_date', 'marts_orders.user_id → marts_users.id'],
    ])('describes its catalog and invites check_data_availability with %j picked', (picked, start, calendar, join) => {
      const chat = analyticsSystemPrompt(withPickedConnections(own, picked), ALL);
      expect(chat).toContain(`Always start by looking in \`${start}\` tables`);
      expect(chat).toContain(`calendar dimension (\`${calendar}\`)`);
      expect(chat).toContain(`### Join Relationships\n\n\`\`\`\n${join}\n\`\`\``);
      // Once: not again in its SQL Dialect section.
      expect(chat).not.toContain('Calendar table:');
      // Not the org default's.
      expect(chat).not.toContain('example_marts.marts.*');
      expect(chat).toContain('- **check_data_availability**: Confirm whether');
      expect(chat).toContain('## Handling a data-availability (scope) check');
      expect(chat).not.toContain(REFUSED);
    });

    // Its health needs the top-level catalog.answerSurface for a default off Snowflake (connectors/scoping.ts): without it the tool isn't in the run's list.
    it('never mentions check_data_availability without the scoping connector, limited or not', () => {
      const off = new Set([...ALL].filter((c) => c !== 'scoping'));
      for (const picked of [['ops'], ['app_db'], undefined]) {
        const cfg = withPickedConnections(own, picked);
        for (const prompt of [analyticsSystemPrompt(cfg, off), dashboardSystemPrompt(cfg, off)]) expect(prompt, String(picked)).not.toContain('check_data_availability');
        expect(analyticsSystemPrompt(cfg, ALL), String(picked)).toContain('check_data_availability');
      }
    });

    it("lists another pick's catalog under its connection, not the first pick's", () => {
      const chat = analyticsSystemPrompt(withPickedConnections(own, ['app_db', 'ops']), ALL);
      expect(chat).toContain('Always start by looking in `ops.reporting.*` tables');
      expect(chat).toContain('Calendar table: `app.marts.dim_date`.');
      expect(chat).not.toContain('Calendar table: `OPS.REPORTING.dim_date`.');
    });
  });

  it('describes it as before with the default picked, or nothing limiting the chat', () => {
    for (const picked of [['finance', 'app_db'], undefined]) {
      const chat = analyticsSystemPrompt(withPickedConnections(cfg, picked), ALL);
      expect(chat).toContain('- **check_data_availability**: Confirm whether');
      expect(chat).toContain('## Handling a data-availability (scope) check');
      expect(chat).toContain('Clarify before a `check_data_availability` scope check');
      expect(chat).toContain('re-run `check_data_availability` to confirm');
      expect(chat).not.toContain(REFUSED);
    }
  });
});
