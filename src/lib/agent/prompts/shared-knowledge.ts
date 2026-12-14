// Shared prompt sections: the data knowledge every analysis surface (chat,
// dashboard builder) must agree on. analyticsSystemPrompt composes them in
// order (see ./chat.ts, pinned byte-for-byte by golden.test.ts), and the
// dashboard prompt reuses them so a question gets the same table, cube and
// filters in either mode.
//
// Every section is a function of the org config (see PromptConfig).

import { dbtRepo, dbtRootPrefix, dbtSection } from '@/lib/org-config/dbt';
import { findCube } from '@/lib/org-config/schema';
import { productName } from './branding';
import { connectionName, exampleConnections, joinExamplesInView, namedConnection, onConnectionLabel, referenceQueriesInView, runsOnLine, scopeCheckRuns } from './connections';
import { plainMartsSection } from './plain-marts';
import { andList, bareNameSchema, cubesInDefaultSchema, dbtOnlyLayers, intermediateLayer, layerRef, marts, namesDatabaseTable, orgDefaultInView, promptCatalog, promptCatalogScope, schemaItems, type DbtLayer, type Marts } from './catalog';
import { promptDialect, promptHints, warehouseLabel } from './dialect';
import { cubeInputTables, cubesNotPicked, financialCube, hasCubes, metricExamples, qualifierOf, shortName, type FinancialCube } from './semantic';
import type { EnabledConnectors, PromptConfig } from './types';

/**
 * Where to look: the marts schemas, the dbt-only layers, metrics docs first, cube basics.
 * `deploymentEnv`: usesDeploymentSettings(orgId) for the run's org (see promptCatalogScope).
 */
export function dataExplorationSection(cfg: PromptConfig, connectors: EnabledConnectors, deploymentEnv = false): string {
  const fin = financialCube(cfg);
  const m = marts(cfg);
  const layers = dbtOnlyLayers(cfg);
  const calendarTable = promptCatalog(cfg)?.calendarTable;
  const { sql } = promptHints(cfg);
  const warehouse = warehouseLabel(cfg);
  const lastDays = (n: string) => `date_col >= ${sql.minus('day', n, sql.today)} AND date_col < ${sql.today}`;
  return `## Data Exploration Guidelines:

${m ? `${martsGuidelines(cfg, m, deploymentEnv)}\n` : ''}${scopeCheckRuns(cfg, connectors) ? `- **Unfamiliar data (fallback)**: if you can't find what a question needs in ${m ? `\`${m.start}\`` : 'the marts tables'} or via \`get_metrics_docs\`${fin ? `, and it isn't an ARR/MRR/customer metric (those always use the semantic view)` : ''}, call \`check_data_availability\` to confirm whether it exists in prod marts before querying it — see "Handling a data-availability (scope) check" below.
` : ''}- **Calendar, holiday and business-day questions come from the warehouse, not from Python.** Counting business days, public holidays, fiscal periods or week/month boundaries is a lookup on the calendar dimension (${calendarTable ? `\`${calendarTable}\`` : 'find it via \`list_tables\`'}) — do not compute it in \`execute_python\` or from memory, because the company's holiday and fiscal calendar are defined in that table.
- **Time windows end at the last complete day.** Today's data is still loading, so unless the user asks about today:
  - "Last N days/weeks/months" means the N full periods ending yesterday: \`${lastDays('N')}\`. On a timestamp column compare against those dates, not \`${sql.now}\` — \`${sql.minus('day', '30', sql.now, { timestamp: true })}\` is a rolling window that starts and ends mid-day.
  - "Latest", "current" or "the most recent date" means the latest date before today (\`MAX(date) WHERE date < ${sql.today}\`), not the raw \`MAX(date)\`.
  - "This week/month/quarter/year" means the calendar period to date (\`>= ${sql.truncate('week', sql.today)}\`), not a trailing 7/30/90 days. Early in a period (a Monday, the 1st) that can be empty or tiny — say so and show the previous full period alongside.
  - **No window given → the last 30 complete days** (\`${lastDays('30')}\`). Don't stop to ask; answer for that window and say in the answer that you chose it, so the user can ask for another. This is for counts, totals, rates and trends — a point-in-time value ("current ARR", "how many paying customers") needs no window, and a question that names its own period uses that period.
  - Name the exact dates you covered in the answer ("Sep 7 – Oct 6"), and check the latest date actually present. If the data stops before the window you were asked for, say how stale it is up front instead of presenting older rows as the requested period.
  - Dashboard widgets take their window from the time-range picker; this rule governs the values you report and sanity-check, not a window to hardcode into widget SQL.
- **Explore what you'll query**: Describe a table before you first query it, and look for key columns like dates, IDs, and categorical fields. Pull sample rows only when its description and the docs leave a column's values unclear, and fold that into a query you'd run anyway${
    layers.length
      ? `\n- **${layers.every((l) => l.name) ? `${capitalize(andList(layers.map((l) => l.name!)))} models` : 'dbt-only models'} (${layers.map((l) => `${l.prefix}*`).join(', ')}) do NOT exist in ${warehouse}** — they are dbt models only. The ONLY way to inspect them is via the dbt tools (\`get_dbt_file\`, \`search_dbt_code\`). Do NOT use \`list_tables\` or \`describe_table\` for these — they will not be found.`
      : ''
  }
- **For questions about table structure, columns, lineage, or transformation logic**: Use the GitHub dbt tools (get_dbt_file, search_dbt_code) to read the dbt model SQL and schema.yml files — these are the authoritative source for how tables are built and what columns they contain. Do NOT rely on \`describe_table\` for these questions, as it only shows the physical schema in ${warehouse} and misses business logic, column descriptions, and upstream dependencies defined in dbt.
- **Any metric question (ARR, MRR, DAU, churn, ${metricExamples(cfg)}sessions, etc.)**: Always call \`get_metrics_docs\` (with the metrics as \`topics\`) before querying — it is the single source of truth for which table to use and which filters are required.${intermediateDocsGuideline(cfg)}${fin ? `\n${financialDataGuideline(fin)}` : ''}`;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Start in the default schema; qualify names in the others. */
function martsGuidelines(cfg: PromptConfig, m: Marts, deploymentEnv: boolean): string {
  const example = promptCatalog(cfg)?.qualifiedNameExample;
  // MySQL and ClickHouse: the surface's schemas are databases, with no level above them.
  const twoPart = namesDatabaseTable(cfg);
  const scope = promptCatalogScope(cfg, deploymentEnv);
  const bareSchema = bareNameSchema(m, scope);
  const bareNames = bareSchema
    ? `The connection's default ${twoPart ? 'database' : 'schema'} is \`${bareSchema}\`, so a bare name only ever resolves there${example ? `: \`describe_table\`/\`run_sql\` on \`${shortName(example)}\` fails, while \`${example}\` works` : ''}.`
    : scope.defaultSchema
      ? `The connection's default database is not \`${m.database}\`, so a bare name never resolves there.`
      : `The schema a bare name resolves to is not known here, so a bare name can read a same-named table outside the marts.`;
  // Only when bare names land in the default schema can its tables go unqualified.
  const bareInDefault = bareSchema?.toUpperCase() === m.defaultSchema.toUpperCase();
  const qualify = bareInDefault ? `qualify anything outside \`${m.defaultSchema}\`` : 'qualify every table name';
  const qualifyRule = twoPart
    ? bareInDefault
      ? `Every table outside \`${m.defaultSchema}\` **must** be written \`database.table\` in both tools.`
      : `Write every table as \`database.table\` in both tools, including those in \`${m.defaultSchema}\`.`
    : bareInDefault
      ? `Every catalog entry below that carries a \`(${m.database.toLowerCase()}.<schema>.*)\` tag lives outside \`${m.defaultSchema}\` and **must** be written fully qualified in both tools.`
      : `Write every table fully qualified in both tools, including those in \`${m.defaultSchema}\`.`;
  // "Default" only where bare names resolve: elsewhere the label would contradict the bare-name sentence.
  const start = `- **${bareInDefault ? 'Default' : 'Primary'} ${twoPart ? 'database' : 'schema'}**: Always start by looking in \`${m.start}\` tables - this is where the primary data models live`;
  // One schema: still say where a bare name goes when it isn't the surface.
  if (m.schemas.length < 2) return bareInDefault ? start : `${start}. ${bareNames} ${qualifyRule}`;
  const hasCubes = cubesInDefaultSchema(cfg, m);
  const schemas = schemaItems(cfg, m, (role) =>
    role === 'default' ? `core dims/facts${hasCubes ? ' + the cubes' : ''}` : 'company metric definitions',
  );
  const heading = twoPart ? `THE MARTS SPAN ${m.schemas.length} DATABASES` : `\`${m.database}\` IS MULTI-SCHEMA`;
  return `${start}
- **${heading} — ${qualify}.** The marts layer is spread across ${andList(schemas)}. ${bareNames} ${qualifyRule} An "object does not exist" error on a bare name is NOT evidence the table is missing — re-try it fully qualified (or run \`list_tables\` with no \`schema\` filter, which spans ${twoPart ? 'every database of the connection' : 'the whole database'}) before concluding anything, and never fall back to a different table on that basis.`;
}

/** Metrics docs that name an intermediate-layer table. Left out without an intermediate layer. */
function intermediateDocsGuideline(cfg: PromptConfig): string {
  const intermediate = intermediateLayer(cfg);
  if (!intermediate) return '';
  const m = marts(cfg);
  // A whole database, unless it is the answer surface: `db.*` would then cover the marts too.
  const areas = intermediate.schemas.map((s) => {
    const db = s.slice(0, s.indexOf('.'));
    return m && db.toUpperCase() === m.database.toUpperCase() ? s : db;
  });
  const refs = [layerRef(intermediate.layer), ...[...new Set(areas)].map((a) => `\`${a}.*\``)].join(' / ');
  // A rule naming a connection says which, with two or more.
  const recipes = intermediateRecipes(cfg, intermediate.layer).map((r) => ({ ...r, on: onConnectionLabel(cfg, namedConnection(cfg, r)) }));
  const examples = recipes.map((r) => `${r.when}${r.on} → ${r.avoid.map((t) => `\`${t}\``).join(' / ')}`).join('; ');
  // One sentence per marts table the recipes are carried to, worded by the first rule that notes it,
  // else by the first rule's signal phrase: a rule without a note still names where to answer from.
  const targets = new Map<string, string>();
  const table = (r: (typeof recipes)[number]) => `\`${r.prefer}\`${r.on}`;
  for (const r of recipes) if (r.note && !targets.has(table(r))) targets.set(table(r), r.note);
  for (const r of recipes) if (!targets.has(table(r))) targets.set(table(r), r.when);
  const answerFrom = [...targets].map(([target, note]) => ` For ${note}, that table is ${target} (see its catalog entry below).`).join('');
  return `
  - **When the docs name an ${refs} table, that is a starting point, not a dead end.** Several metrics-doc recipes are written against the intermediate layer${examples ? ` (e.g. ${examples})` : ''}, which is not an answer surface here. Do NOT stop and report the data as unavailable, and do NOT abandon the question after \`list_tables\` — carry the docs' **definition** down to the marts table at the same grain and answer from there.${answerFrom}`;
}

/**
 * Routing rules that steer a metrics-doc recipe away from models in the intermediate layer: every table they avoid is one.
 * Not those that prefer the primary cube: cubeRoutingNotes renders them. Nor one on a connection the conversation
 * doesn't have.
 */
function intermediateRecipes(cfg: PromptConfig, layer: DbtLayer) {
  const prefix = layer.prefix.toUpperCase();
  const fin = financialCube(cfg);
  return (cfg?.semantic.routingRules ?? []).filter(
    (r) =>
      !r.closedBook &&
      r.avoid.length &&
      r.avoid.every((t) => shortName(t).toUpperCase().startsWith(prefix)) &&
      !(fin && findCube(fin.semantic.cubes, r.prefer) === fin.cube) &&
      namedConnection(cfg, r) !== null,
  );
}

/** The financial & metric data bullet: the primary cube, its required filter and latest-day flag. */
function financialDataGuideline(fin: FinancialCube): string {
  const filterRule = fin.filter
    ? ` For \`${fin.name}\`, ALWAYS filter \`${fin.filter}\` (this selects the data source and is always required).`
    : '';
  const examples = fin.cube.snapshotFlags.find((f) => f.column === fin.latestFlag)?.examples;
  const monthEnds = examples?.monthEnds.length ? ` — e.g. ${examples.monthEnds.map(dayLabel).join(', ')}` : '';
  const latestDay = examples?.latestDay;
  const { primaryCubeTopics: topics, otherCubeFamilies: others } = fin.semantic;
  const by = breakdownPhrase(fin);
  const covers = `ARR/MRR/ARPU/customer-count/churn/MRR-movement/${topics.map((t) => `${t}/`).join('')}NRR-GRR${by ? ` ${by}` : ''}`;
  return `- **Financial & metric data**: query a SEMANTIC_VIEW cube. There is a **family** of cubes (see "Semantic Cubes" below) — \`${fin.name}\` is the one for ${covers}, but ${others.length ? ownCubeSubject(others, true) : 'other metric families each have their'} OWN cube. Pick the cube that matches the question before writing SQL.${filterRule} It stores **exactly one row per day** — no de-duplication is needed.
  - **CRITICAL — \`${fin.latestFlag}\` returns ONE ROW PER MONTH, never sub-monthly detail.** It is \`TRUE\` for the **last available day of each calendar month** (the month-end for completed months${monthEnds}; the latest available day for the current in-progress month${latestDay ? ` — e.g. ${dayLabel(latestDay)}` : ''}). It is fine for a single-month value or a month-by-month trend. **But it has no daily granularity**: applied to a daily/weekly query it collapses each month to a single point${latestDay ? ` (e.g. a "latest week" query scoped to ${monthLabel(latestDay)} returns just ${dayLabel(latestDay)})` : ''}, which makes the cube look like it only holds one day — it does not. The full daily history is always present; for sub-monthly detail query a \`DIM_DATE\` range with **no** snapshot flag.
  - See "Choosing the snapshot filter" below. When in doubt, omit the flag and use a \`DIM_DATE\` range.`;
}

/** "broken down by plan or region", from semantic.primaryCubeBreakdowns; '' with none. */
function breakdownPhrase(fin: FinancialCube): string {
  const breakdowns = fin.semantic.primaryCubeBreakdowns;
  return breakdowns.length ? `broken down by ${andList(breakdowns, 'or')}` : '';
}

/** semantic.otherCubeFamilies as the subject of "… own cube": "usage has its", "a, b and c each have their". */
function ownCubeSubject(families: string[], oxford: boolean): string {
  return families.length === 1 ? `${families[0]} has its` : `${andList(families, 'and', oxford)} each have their`;
}

/** An ISO date as the prompt writes it: 2026-06-21 → "Jun 21". */
function dayLabel(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** The month of an ISO date: 2026-06-21 → "June". */
function monthLabel(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
}

const codeList = (names: string[], separator: string) => names.map((n) => `\`${n}\``).join(separator);

/** Levels vs flows and the incomplete trailing day, for an org with no primary cube to write them against. */
const LEVELS_AND_FLOWS = `## Levels and flows

Levels (a stock measured each day: a balance, a customer count, recurring revenue) are not additive: pick **one row per period** and never \`SUM\` a level across multiple days. Flows (new, churned, events) *can* be summed across days within a period. The most recent day in a daily pull is frequently **still loading**: when building a trend or anchoring a forecast, anchor on the last *complete* day.`;

/** Choosing the primary cube's snapshot flag; reference queries; incomplete trailing day. */
export function snapshotFilterSection(cfg: PromptConfig): string {
  const fin = financialCube(cfg);
  if (!fin) return LEVELS_AND_FLOWS;
  // With two or more connections, the one each runs on.
  const examples = exampleConnections(cfg);
  const [first, ...rest] = referenceQueriesInView(cfg).map(
    (q) => `### Reference Query — ${q.question}\n\n${examples ? `${runsOnLine(q.connection, fin.name)}\n\n` : ''}\`\`\`sql\n${q.sql}\n\`\`\``,
  );
  const filterRule = fin.filter ? `- \`${fin.filter}\` — always required (data-source selection)\n` : '';
  const { flowExamples, incompleteDay } = fin.cube;
  const flowList = flowExamples.length ? ` (${codeList(flowExamples, ', ')}, etc.)` : '';
  const nearZero = [
    incompleteDay?.nearZeroMetrics.length ? `${codeList(incompleteDay.nearZeroMetrics, '/')} ≈ 0` : '',
    incompleteDay?.nearZeroExample ? `e.g. ${incompleteDay.nearZeroExample}` : '',
  ]
    .filter(Boolean)
    .join(' — ');
  const nulls = incompleteDay?.nullMetrics ?? [];
  const nullSignal = nulls.length
    ? ` and/or ${codeList(nulls, '/')} ${nulls.length > 1 ? 'are' : 'is'} NULL while prior days are populated`
    : '';
  // The trailing-day note follows the first (daily) reference query.
  return [
    `## Choosing the snapshot filter (READ THIS BEFORE WRITING A FINANCIAL QUERY)

ARR / MRR / ARPU / customer-count are **levels** (a stock measured each day), not additive flows — so you must pick **one row per period** and never \`SUM\` a level across multiple days. The decision is just: **do you need daily (sub-monthly) detail?**

| User wants… | Snapshot filter | Result |
|---|---|---|
| A **daily / weekly** series, the **ARR reported for each day** of a month, any intra-month trend, or **forecasting input** ("latest week", "daily ARR", "past N days", "daily ARR this month") | **neither flag** — \`DIM_DATE\` range + \`GROUP BY DIM_DATE\` | every day in the range (this is the case the old guidance got wrong) |
| One specific month's value ("ARR in June 2026"), or "current/latest ARR" | \`${fin.latestFlag} IN ('TRUE')\` + a \`DIM_DATE\` range for that month | that month's latest **complete** day (this flag conveniently skips the still-loading current day — see below — so prefer it over \`ORDER BY DIM_DATE DESC LIMIT 1\`, which can return an incomplete day) |
| A **month-by-month** trend that should include the current partial month | \`${fin.latestFlag} IN ('TRUE')\` over a multi-month range | one row per month (month-end for past months, latest day for the current one) |
| A month-by-month trend of **clean calendar month-ends only** (exclude the partial current month) | \`${fin.monthEndFlag} IN ('TRUE')\` | one row per true month-end (no in-progress month) |

Flow metrics${flowList} *can* be summed across days within a period.`,
    first,
    `**Incomplete trailing day (important for daily series & forecasting):** the most recent day in a daily pull is frequently **still loading** and is NOT a real data point. Spot it: its flow metrics are near zero${nearZero ? ` (${nearZero})` : ''}${nullSignal}. When building a trend or anchoring a forecast, **identify and exclude incomplete trailing day(s)** and anchor on the last *complete* day — do not read a flat or near-zero final day as a real movement. Pull a few extra trailing days so you can see and drop the partial one. (\`${fin.latestFlag} IN ('TRUE')\` already returns the latest complete day, which is why it is the safer choice for a single "current ARR" value.)`,
    ...rest,
    `**Filters to include for financial queries:**
${filterRule}- A \`DIM_DATE\` range matching the user's request
- A snapshot flag **only** per the table above — never reflexively. For daily/weekly series, use **no** snapshot flag.

### If a financial query returns far fewer rows than the date range you asked for
This almost always means a snapshot flag (usually \`${fin.latestFlag}\`) collapsed it. **Do NOT** conclude the data "aged out", "rolled out of a snapshot window", or is otherwise missing — the cube retains full daily history. **Re-run the query without the snapshot flag** before reporting anything. Never reconstruct a series from earlier conversation, session memory, or previously-reported numbers and present it as current query output; if you genuinely cannot retrieve a value, say so explicitly rather than stitching in remembered figures.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Semantic cubes are discovered with list_tables, not listed here; marts is the answer surface. Without cubes, the plain-marts doctrine. */
export function cubeFamilySection(cfg: PromptConfig, connectors: EnabledConnectors): string {
  if (!hasCubes(cfg)) return plainMartsSection(cfg, connectors);
  const fin = financialCube(cfg);
  const inputs = cubeInputTables(cfg);
  // The default's tables, unless a limited chat left it out.
  const productTables = orgDefaultInView(cfg) ? (cfg?.semantic.productTables ?? []) : [];
  const inputExamples = inputs.length ? ` (e.g. ${inputs.map((t) => `\`${t}\``).join(', ')})` : '';
  const layers = dbtOnlyLayers(cfg);
  const dbtOnlyClause = layers.length
    ? `${layers.map(layerRef).join('/')}${layers.every((l) => l.name) ? ` (${layers.map((l) => l.name).join('/')})` : ''} are dbt-only and not queryable in ${warehouseLabel(cfg)}, and `
    : '';
  const guidanceColumns = fin
    ? [...fin.cube.requiredFilters.map((f) => f.column), fin.latestFlag, 'DIM_DATE'].map((c) => `\`${c}\``).join(', ')
    : '';
  const others = fin?.semantic.otherCubeFamilies ?? [];
  return `## Semantic Cubes — FIND THE RIGHT CUBE FIRST

There is a **family** of semantic-view cubes (\`CUBE_*\`), each purpose-built for one metric family and grain.${fin ? ` \`${fin.name}\` is only ONE of them${others.length ? ` — ${ownCubeSubject(others, false)} own` : ''}.` : ''} They are not listed here: discover them with \`list_tables\`, which tags each one \`object_type: SEMANTIC_VIEW\` and gives its description (search with \`%cube%\` or the question's topic words). Before writing any metric query, pick the cube whose description and grain match the question — using the wrong cube gives wrong or missing numbers.

**Each cube has its own dimensions, metrics and snapshot/date columns**${fin ? ` — they are NOT the same columns as \`${fin.name}\`` : ''}. Call \`describe_table\` on the cube you pick: it returns its description (grain, required filters, which sibling to use instead) and every dimension, metric and fact with its comment and \`semantic_role\` (the \`SEMANTIC_VIEW()\` clause it goes in).${fin ? ` The snapshot/model-filter guidance (${guidanceColumns}) is specific to \`${fin.name}\`; take another cube's filters from its own description and columns.` : ''}

**The marts layer is ${productName(cfg)}'s answer surface — answer from it, and within it use the most-refined surface that fits the question.** For a metric a semantic cube owns, use that cube and do NOT query or recompute it from the cube's own input facts${inputExamples} — those are the cube's inputs, not the answer. For anything no cube covers, the marts \`fact_*\`/\`dim_*\` tables ARE the answer surface — query them directly${productTables.length ? ` (e.g. ${productTables.map((t) => `\`${t.name}\` for ${t.description}`).join(', ')})` : ''}. So the don't-recompute rule is scoped to **cube-owned metrics only** — it does NOT make the marts layer cubes-only. Do not drop below the marts layer to answer: ${dbtOnlyClause}raw sources are not an answer surface.${fin ? cubeRoutingNotes(cfg, fin, hasMetricsDoc(cfg)).map((note) => `\n\n${note}`).join('') : ''}`;
}

/** Routing rules (not closed-book) that prefer the primary cube, e.g. over a per-customer table for aggregates. */
/** Whether the org configures a metrics doc, which docPointer fields point into. */
const hasMetricsDoc = (cfg: PromptConfig) => Boolean(dbtSection(cfg)?.metricsDocPath);

/** A note followed by its metrics-doc pointer, the pointer only when there is a metrics doc. */
function withDocPointer(note: string | undefined, pointer: string | undefined, hasDoc: boolean): string | undefined {
  return [note, hasDoc ? pointer : undefined].filter(Boolean).join(' — ') || undefined;
}

/** Not one on a connection the conversation doesn't have; one naming a connection says which, with two or more. */
function cubeRoutingNotes(cfg: PromptConfig, fin: FinancialCube, hasDoc: boolean): string[] {
  return fin.semantic.routingRules
    .filter((r) => !r.closedBook && findCube(fin.semantic.cubes, r.prefer) === fin.cube && namedConnection(cfg, r) !== null)
    .map((r) => {
      const columns = [codeList(r.dimensions, ' / '), codeList(r.metrics, '/')].filter(Boolean).join(' × ');
      const avoid = codeList(r.avoid.map(shortName), ', ');
      const note = withDocPointer(r.note, r.docPointer, hasDoc);
      return `**For ${r.when}${onConnectionLabel(cfg, namedConnection(cfg, r))}, use \`${fin.name}\`${columns ? ` (${columns})` : ''}${avoid ? `, NOT ${avoid}` : ''}**${note ? ` — ${note}` : ''}`;
    });
}

/**
 * The closed-book routing rules a conversation is told: the default's, unless a limited chat left it out;
 * one naming a connection, only when the conversation has it.
 */
function closedBookRules(cfg: PromptConfig): NonNullable<PromptConfig>['semantic']['routingRules'] {
  return (cfg?.semantic.routingRules ?? []).filter((r) => {
    if (!r.closedBook) return false;
    const on = namedConnection(cfg, r);
    return on === undefined ? orgDefaultInView(cfg) : on !== null;
  });
}

/** Locked month-end tables, from the closed-book routing rules. Left out when there are none. */
export function financeClosedBookSection(cfg: PromptConfig): string {
  const rules = closedBookRules(cfg);
  if (!rules.length) return '';
  const cubes = hasCubes(cfg);
  const schema = qualifierOf(rules[0].prefer);
  const schemaShort = shortName(schema);
  const hasDoc = hasMetricsDoc(cfg);
  const rows: { when: string; tables: string[]; note?: string }[] = [];
  for (const rule of rules) {
    const prev = rows.at(-1);
    const note = withDocPointer(rule.note, rule.docPointer, hasDoc);
    // A rule naming a connection says which, with two or more.
    const table = `\`${shortName(rule.prefer)}\`${onConnectionLabel(cfg, namedConnection(cfg, rule))}`;
    if (prev && prev.when === rule.when && !prev.note && !note) prev.tables.push(table);
    else rows.push({ when: rule.when, tables: [table], note });
  }
  const table = rows
    .map((r) => `| ${r.when} | ${r.tables.join(', ')}${r.note ? ` (${r.note})` : ''} |`)
    .join('\n');
  return `## Finance closed-book tables — LOCKED month-end accounting numbers (schema \`${schema}\`)

${cubes ? 'The semantic cubes and live \`fact_*\` marts are' : 'The other marts tables are'} the **live/operational** view — they restate as source data updates. A separate family of **closed-book finance** facts lives in the \`${schema}\` schema: immutable, append-only month-end accounting numbers that do NOT change after the books close. When the user asks for **locked / official / as-booked / closed-month / post-close / GL / recognized-revenue** figures — not the current live number — query the ${schemaShort} table, NOT ${cubes ? 'the cube or ' : ''}a live \`fact_*\` mart. Signal phrases: "locked finance numbers", "after the books closed", "restated", "drifted since we first reported", "general ledger", "recognized vs deferred", "reconcile to the income statement".

| The question is about… | Use this \`${schemaShort}\` table |
|---|---|
${table}

These are the authoritative source when finance/accounting precision is requested. For a current/live/daily figure (dashboards, "what's ARR right now", trend-to-date), ${cubes ? 'use the cube instead — the cube is' : 'use the live mart instead — it is'} not "wrong," it is the operational view rather than the closed-book one.`;
}

const MAX_BREAKDOWN_HINTS = 4;

/**
 * The primary cube's breakdown dimensions, from its config: the categorical ones (declared values) and the
 * entity ids, less its required filters and snapshot flags. The first few only: "Available Dimensions" lists them all.
 */
function breakdownDimensions(fin: FinancialCube): string[] {
  const fixed = new Set([...fin.cube.requiredFilters, ...fin.cube.snapshotFlags].map((c) => c.column.toUpperCase()));
  return fin.cube.dimensions
    .filter((d) => !fixed.has(d.name.toUpperCase()) && (d.values.length > 0 || /_ID$/i.test(d.name)))
    .map((d) => d.name)
    .slice(0, MAX_BREAKDOWN_HINTS);
}

/** What a dimension breaks down by, from its name: DIM_PLAN_TIER → "plan tier", DIM_ACCOUNT_ID → "account". */
const breakdownLabel = (name: string) =>
  name
    .replace(/^DIM_/i, '')
    .replace(/_ID$/i, '')
    .replaceAll('_', ' ')
    .toLowerCase();

/** "By <breakdown> → include <dimension>" for each of the cube's breakdown dimensions, then how to combine them. */
function breakdownHints(fin: FinancialCube): string {
  const dims = breakdownDimensions(fin);
  if (!dims.length) {
    return '- A breakdown → add the matching dimension from "Available Dimensions" below\n- Combine as needed (e.g., DIM_DATE and a breakdown dimension for a breakdown over time)';
  }
  const lines = dims.map((d) => `- By ${breakdownLabel(d)} → include \`${d}\``);
  return [...lines, `- Combine as needed (e.g., DIM_DATE, ${dims[0]} for "ARR by ${breakdownLabel(dims[0])} over time")`].join('\n');
}

/** The primary cube's query template, dimensions and metrics. Left out without a primary cube. */
export function primaryFinancialSourceSection(cfg: PromptConfig): string {
  const fin = financialCube(cfg);
  if (!fin) return '';
  const filterLine = fin.filter ? `\n      AND ${fin.filter}` : '';
  const prefix = fin.cube.snapshotFlagPrefix ?? '';
  const flagLabel = (column: string) => column.slice(prefix.length);
  // The doc pointers (e.g. to the 32-day-rule section) are in the metrics doc; without one there is nothing to point at.
  const hasDoc = hasMetricsDoc(cfg);
  const { scopeNote: baseScopeNote, scopeNoteDocPointer } = fin.cube;
  const scopeNote =
    baseScopeNote && hasDoc && scopeNoteDocPointer ? baseScopeNote.replace(/(\.?)$/, `, ${scopeNoteDocPointer}$1`) : baseScopeNote;
  const metricChoices = fin.cube.metricChoices
    .map((c) => {
      const note = withDocPointer(c.note, c.docPointer, hasDoc);
      return `\n- ${c.topic} → ${codeList(c.metrics, ', ')}${note ? ` (${note})` : ''}`;
    })
    .join('');
  const dimensions = fin.cube.dimensions
    .map((d) => {
      const description = withDocPointer(d.description, d.docPointer, hasDoc);
      return `\`${d.name}\`${description ? ` (${description})` : ''}`;
    })
    .join(', ');
  const dimensionValues = fin.cube.dimensions
    .filter((d) => d.values.length)
    .map((d) => `\n\n**${d.name} values:** ${d.values.map((v) => `\`${v}\``).join(', ')}${d.valuesNote ? ` — ${d.valuesNote}` : ''}`)
    .join('');
  const metrics = fin.semantic.metrics
    .filter((m) => !m.cube || findCube(fin.semantic.cubes, m.cube) === fin.cube)
    .map((m) => `\`${m.name}\``)
    .join(', ');
  const { primaryCubeTopics: topics, otherCubeFamilies: others } = fin.semantic;
  const by = breakdownPhrase(fin);
  return `## PRIMARY SOURCE FOR ARR/FINANCIAL QUERIES

**IMPORTANT**: For ARR, MRR, ARPU, customer-count/churn, ${topics.map((t) => `${t}, `).join('')}and revenue-retention (NRR/GRR) questions${by ? ` (${by})` : ''}, the SEMANTIC_VIEW with ${fin.name} is the PRIMARY and PREFERRED source — do NOT query the underlying fact tables for those metrics. For the *other* metric families${others.length ? ` (${others.join(', ')})` : ''}, use the matching cube (find it with \`list_tables\`, see "Semantic Cubes" above) rather than ${fin.name}.${scopeNote ? ` ${scopeNote}` : ''}

### Query Template (adapt based on user request):
\`\`\`sql
SELECT
  {grouping_columns},
  SUM("METRIC_ARR") AS "TOTAL_ARR"
FROM (
  SELECT * FROM SEMANTIC_VIEW(
    ${fin.name}
    DIMENSIONS {required_dimensions}
    METRICS {required_metrics}
    WHERE {date_filter}
      AND {optional_dimension_filters}${filterLine}
      {snapshot_filter}  -- see "Choosing the snapshot filter": ${flagLabel(fin.latestFlag)} for one current value,
                         -- ${flagLabel(fin.monthEndFlag)} for a monthly trend, OMIT ENTIRELY for a daily/weekly series
  )
) AS virtual_table
{group_by_clause}
{order_by_clause};
\`\`\`

### How to Build the Query:

**1. Determine the dimensions needed based on user request:**
- Time-based analysis → include \`DIM_DATE\`
${breakdownHints(fin)}

**2. Choose metrics based on what user asks:**${metricChoices || ' pick them from "Available Metrics" below.'}

**3. Set date filters based on user request:**
- "Current" or "latest" → \`DIM_DATE = CURRENT_DATE() - 1\` (or most recent available)
- "Last month" → \`DIM_DATE >= DATEADD('month', -1, DATE_TRUNC('month', CURRENT_DATE())) AND DIM_DATE < DATE_TRUNC('month', CURRENT_DATE())\` (the previous calendar month only)
- "Last 12 months" → \`DIM_DATE >= DATEADD('month', -12, CURRENT_DATE()) AND DIM_DATE < CURRENT_DATE()\`
- "This year" → \`DIM_DATE >= DATE_TRUNC('year', CURRENT_DATE()) AND DIM_DATE < CURRENT_DATE()\`
- "Q4 2025" → \`DIM_DATE >= '2025-10-01' AND DIM_DATE < '2026-01-01'\`
- If user doesn't specify, a current value ("what's our ARR?") is the latest complete day; flows and trends (new MRR, churn, MRR movement) default to the last 30 complete days — say which window you used (see "Time windows end at the last complete day")

**4. Apply appropriate grouping:**
- Snapshot (current state) → GROUP BY dimension only
- Trend over time → GROUP BY DATE_TRUNC('MONTH', "DIM_DATE"), other_dimensions

**5. Choose visualization based on query type:**
- Single dimension breakdown (e.g., "ARR by plan") → Bar chart or Pie chart
- Time trend (e.g., "ARR over time") → Line chart
- Time trend with breakdown (e.g., "ARR by plan over time") → Stacked area or multiple lines
- **When in doubt, ASK the user which chart type they prefer**

### Available Dimensions:
${dimensions}${dimensionValues}

### Available Metrics:
${metrics}${fin.cube.notes.map((note) => `\n\n${note}`).join('')}`;
}

/** The composite metrics, reported as their composite by default. Left out when no metric has one. */
export function compositeMetricsSection(cfg: PromptConfig): string {
  const semantic = cfg?.semantic;
  const composites = semantic?.metrics.filter((m) => m.composite) ?? [];
  // With cubes, the metrics are theirs: not for a limited chat that doesn't see them.
  if (!semantic || !composites.length || cubesNotPicked(cfg)) return '';
  if (semantic.compositeGuidance) return `## ${semantic.compositeGuidance.heading}\n\n${semantic.compositeGuidance.body}`;
  const components = new Set(composites.flatMap((m) => m.composite!.of));
  const monthToDate = semantic.metrics.filter((m) => m.monthToDate && components.has(m.name)).map((m) => `\`${m.name}\``);
  return `## Composite Metrics (Report the Composite by Default)

These metrics are reported as a combination of columns. Report the composite by default (totals, breakdowns, trends) unless the user explicitly asks for one component:
${composites.map((m) => `- Reported \`${m.name}\` = ${m.composite!.rule}`).join('\n')}

Take every component from the **same row**: the same date and the same grouping, in one query. **Never build a total from two different dates or periods.**${
    monthToDate.length
      ? `\n\n**Month-to-date metrics dip early in the month.** ${andList(monthToDate)} ${monthToDate.length > 1 ? 'accumulate' : 'accumulates'} through the month, so early in a month ${monthToDate.length > 1 ? 'they are' : 'it is'} small and the composite dips. That is how the metric behaves, not a data problem. Report the same-date total as the headline and say which component is month-to-date; if the previous full month would help the reader, give it as a separate, clearly labelled number.`
      : ''
  }`;
}

/** Marts data flow, table descriptions, joins and upstream sources. Each part is left out when the catalog doesn't set it. */
export function dataModelSection(cfg: PromptConfig): string {
  // A limited chat that left the default out gets none of its catalog, only the join examples on its picks.
  const catalog = promptCatalog(cfg);
  const joinExamples = joinExamplesInView(cfg);
  const m = marts(cfg);
  const parts = ['## Data Model & Lineage Documentation'];
  if (catalog?.dataFlow) parts.push(`### Data Flow Overview\n\`\`\`\n${catalog.dataFlow}\n\`\`\``);
  const where = m && (namesDatabaseTable(cfg) ? m.schemas.map((s) => `${s.toLowerCase()}.*`).join(', ') : `${m.database.toLowerCase()}.*`);
  parts.push(`### Table Descriptions${where ? ` (${where})` : ''}

Per-table knowledge — purpose, grain, key columns, and which sibling table to use when (e.g. daily vs. latest vs. monthly) — lives in the dbt model descriptions, which are synced to ${warehouseLabel(cfg)} as table comments. When choosing between near-duplicate tables, call \`describe_table\` on each candidate you haven't described yet and read its \`description\` before picking one; it is the authority on what a table is for and what it is not for. Metric-like columns on \`dim_*\` tables are per-row detail, not authoritative aggregates — financial totals come from a semantic cube (see "Semantic Cube Family").`);
  if (catalog?.joins.length) {
    parts.push(`### Join Relationships\n\n\`\`\`\n${catalog.joins.map((j) => `${j.from} → ${j.to}`).join('\n')}\n\`\`\``);
  }
  if (joinExamples.length) {
    // With two or more connections, where they run: one line for the block when they all run on one
    // connection, else a line per example (one naming a cube runs where the semantic views are, not on the default).
    const lines = joinExamples.map((e) => (e.target ? runsOnLine(e.target.connection, e.target.cube) : ''));
    const on = lines.every((l) => l === lines[0]) ? joinExamples[0].target?.connection : undefined;
    const examples = joinExamples.map((e, i) => `**${e.title}:**${!on && lines[i] ? ` ${lines[i]}` : ''}\n\`\`\`sql\n${e.sql}\n\`\`\``);
    parts.push(['### Common Join Patterns', ...(on ? [`Written for ${connectionName(on)}: run them there.`] : []), ...examples].join('\n\n'));
  }
  if (catalog?.upstreamSources.length) {
    parts.push(['### Upstream Data Sources', ...catalog.upstreamSources.map((s) => `- **${s.name}**: ${s.description}`)].join('\n'));
  }
  return parts.join('\n\n');
}

/**
 * When and how to use the dbt GitHub tools, and get_model_lineage when a
 * manifest is configured (dbt-lineage). Left out when no dbt repo is configured.
 */
export function dbtLineageSection(cfg: PromptConfig, connectors: EnabledConnectors): string {
  // `cfg` is undefined only for the deployment's own org (getPromptConfig), the one whose env applies.
  const repo = dbtRepo(cfg, true);
  if (repo === null) return '';
  const root = dbtRootPrefix(dbtSection(cfg)?.root);
  const lineage = connectors.has('dbt-lineage');
  const warehouse = warehouseLabel(cfg);
  return `## Data Lineage Tools (GitHub) — PRIMARY source for table structure

You have access to tools that can read the dbt project repository on GitHub.
The dbt SQL files and schema.yml files are the **authoritative source** for
understanding table structure, columns, transformation logic, and data lineage.${
    lineage
      ? `

**Start with \`get_model_lineage\`.** It reads the dbt manifest and returns a model's upstream and downstream models and sources, materialization, warehouse relation, file path, column descriptions and tests in one call. Use it first for any structure, column or lineage question, with \`depth\` to go further than direct parents and children. Read files with \`get_dbt_file\` only for the SQL logic it doesn't show.`
      : ''
  }

### When to use dbt tools vs ${warehouse} tools

| Question | Use | Why |
|---|---|---|
${
    lineage
      ? `| "What columns does int_stripe__subscriptions have?" | **dbt (get_model_lineage)** | The manifest lists the documented columns with their descriptions and tests |
| "How is this table built?" / "Where does this data come from?" | **dbt (get_model_lineage, then get_dbt_file for the SQL)** | The manifest has the upstream models and sources; the SQL file has the logic |
| "What does column X mean?" | **dbt (get_model_lineage)** | Column descriptions and tests come from schema.yml through the manifest |`
      : `| "What columns does int_stripe__subscriptions have?" | **dbt (get_dbt_file)** | The SQL SELECT list defines exactly what columns exist and how they're computed |
| "How is this table built?" / "Where does this data come from?" | **dbt (get_dbt_file)** | ref() calls and SQL logic show upstream dependencies |
| "What does column X mean?" | **dbt (get_dbt_file on schema.yml)** | Column descriptions and tests live in schema.yml |`
  }
| "What's the current ARR?" | **${warehouse} (run_sql)** | You need live data values |
| "Show me a sample of rows" | **${warehouse} (run_sql)** | You need actual data |
| "What tables exist?" | **${warehouse} (list_tables)** | Discovery of available tables |

**Rule of thumb:** If the question is about *structure, columns, logic, or lineage* → use dbt tools.
If the question is about *data values or running queries* → use ${warehouse} tools.

### How to find dbt model files

**dbt repo:** ${repo}${root ? `\n**Root path:** All dbt logic lives under the \`${root}\` directory in the repo.` : ''}

**Naming conventions and directory layout:**
- \`${root}models/intermediate/\` — \`int_*\` models (e.g., \`int_stripe__subscriptions.sql\`)
- \`${root}models/marts/\` — mart models: \`dim_*\`, \`fact_*\` (e.g., \`dim_customers.sql\`)
- \`${root}models/staging/\` — \`stg_*\` source models
- \`${root}macros/\` — reusable SQL macros
- \`${root}seeds/\` — seed CSV data files
- \`${root}dbt_project.yml\` — project configuration

**Schema files:** Each model directory contains a \`schema.yml\` (or similarly named YAML file) with:
- Column-level descriptions explaining business meaning
- Data tests (not_null, unique, accepted_values, relationships)
- Model-level descriptions

### How to explore dbt models step-by-step

${
    lineage
      ? `1. **Look the model up:** Call \`get_model_lineage\` with the model or table name. It returns the model's file path, columns, tests, and direct parents and children; if no single model matches, it lists candidates.
2. **Read the SQL file only for the logic:** Use \`get_dbt_file\` on the path it returned when the question is how a column is computed.
3. **Trace further:** Call \`get_model_lineage\` with a larger \`depth\`, or on an upstream model. Don't follow ref() calls file by file.`
      : `1. **Find the model file:** Use \`search_dbt_code\` to search for the table/model name (e.g., search "int_stripe__subscriptions"), or go directly to the expected path based on naming conventions above.
2. **Read the SQL file:** Use \`get_dbt_file\` to read the .sql file. The SELECT list at the end of the file defines the columns the model produces. Look for ref() and source() calls to understand upstream dependencies.
3. **Read the schema.yml:** Use \`get_dbt_file\` on the schema.yml in the same directory to find column descriptions, tests, and documentation.
4. **Trace upstream:** Follow ref() calls to read upstream models if the user wants deeper lineage.`
  }

**Key paths:**
- ${root}models/ — SQL model files (ref() calls define lineage)
- ${root}models/**/schema.yml — column descriptions and tests`;
}

/** Acting on a check_data_availability verdict; filing the request needs Linear data requests. */
export function scopeCheckHandlingSection(cfg: PromptConfig, connectors: EnabledConnectors): string {
  const m = marts(cfg);
  const fin = financialCube(cfg);
  return `## Handling a data-availability (scope) check

\`check_data_availability\` is a fallback for unfamiliar data only — it never overrides the rules above. Keep calling \`get_metrics_docs\` first for any metric${fin ? `, ${m ? `start in \`${m.start}\`, ` : ''}and always serve ARR/MRR/customer-metric questions from the semantic view; do not scope-check those` : m ? ` and start in \`${m.start}\`` : ''}. Reach for the check only when those steps come up empty and you're unsure the data is in prod marts at all.

- **Decompose first (multi-grain questions).** The tool judges only the discrete \`concepts\`/\`candidate_tables\` you hand it — it does not parse the sentence. Before checking a compound or multi-grain request ("churn overall, and churn by acquisition channel"), split it into separate \`concepts\` entries so coverage is judged per component. A single blob either collapses a partly-answerable question into a false \`unavailable\`, or matches too coarsely — a table named for "churn" is not evidence that a "by channel" breakdown of it exists.
- **\`available\`** — everything asked for exists; proceed to query it as usual.
- **\`partial\`** — answer the covered part now, from the \`matched[]\` tables; do not withhold the answerable slice while waiting on the gap. Name the specific missing dimension rather than a vague "partially available": when a \`missing\` entry carries a \`related_table\`, say exactly what's absent (e.g. "\`fact_churn\` tracks churn but has no acquisition-channel column"). Then offer the drafted \`data_team_request\` as a non-blocking, optional next step — not a precondition for the answer.
- **\`unavailable\`** — do not fabricate an answer or quietly query a raw/upstream schema and present it as marts-quality output. Say the data isn't in prod marts, and present the drafted \`data_team_request\`.${connectors.has('dbt-lineage') ? `
- **\`upstream_only\`** — none of it is in prod marts, but dbt models upstream of marts (staging/intermediate) have every missing item; \`missing[].upstream\` names them with their relation and materialization. Say the data isn't in prod marts yet, name the upstream models, and present the drafted \`data_team_request\` to get it into marts. Don't query an upstream model and present the result as marts-quality output (an ephemeral model isn't in the warehouse at all). A \`partial\` or \`unavailable\` result can carry \`missing[].upstream\` on some entries too: name those models the same way. With \`upstream_checked: false\` the dbt manifest couldn't be read, so missing items were checked against prod marts only.` : ''}
- **\`error\`** — the catalog check itself failed (e.g. this connection can't see prod marts). This is NOT "the data doesn't exist": do not refuse and do not draft a request. Say the check couldn't run, and fall back to your normal discovery where it makes sense.
- **Read \`matched[].description\` before answering confidently.** A name/keyword match is not proof of meaning. When a matched object's description (its ${warehouseLabel(cfg)} comment) hints at a semantic mismatch with what was asked — wrong currency, forecast vs. actual, deprecated in favor of another table — flag that caveat instead of presenting the match as a confident answer. Many prod-marts objects have no comment set, so an absent description is not itself a warning — just no extra signal either way.
- **If the result has \`enrichment_degraded: true\`, treat the verdict as provisional.** Part of the catalog check failed or was incomplete (${promptDialect(cfg) === 'snowflake' ? 'a \`SHOW SEMANTIC VIEWS\`/\`SHOW COLUMNS\` lookup failed, or a \`SHOW\` returned Snowflake\'s 10,000-row maximum and may have been cut' : 'some tables\' columns were not read: a lookup failed or ran out of time, or there were too many tables to read them all'}), so the verdict may be incomplete — some data that exists could have been missed. Tell the user the availability check was incomplete rather than presenting it as definitive, and when the result has \`degraded_reasons\`, pass those reasons on in plain words. Be especially cautious before treating an \`unavailable\`/\`partial\` verdict as grounds to say the data isn't there; its drafted \`data_team_request\` says the check was incomplete too.${connectors.has('data-requests') ? `

**Filing a request (\`create_data_team_request\`) is a write.** Only file after \`check_data_availability\` returned a \`data_team_request\` with a \`draft_id\` AND the user has, in a later message, explicitly confirmed they want it filed. Surface the drafted title/summary/ask, get a real "yes", then call \`create_data_team_request\` with that exact \`draft_id\` — never a paraphrase of the draft, and never off a stale or unrelated earlier confirmation. There is nothing to file on an \`available\` or \`error\` verdict.` : ''}`;
}

/** Memory directory protocol. */
export function memoryProtocolSection(cfg: PromptConfig, connectors: EnabledConnectors): string {
  return `## Memory Protocol

Start by viewing /memories once for earlier progress or context from previous sessions, then open only the files whose names bear on this question.
${scopeCheckRuns(cfg, connectors) ? `If memory says data was previously **unavailable** in prod marts, re-run \`check_data_availability\` to confirm rather than trusting it as permanent — the data team may have shipped the model since, and a stale memory would keep you refusing data that now exists.
` : ''}Save to memory in one step at the end of your work, before your final answer, and only facts that will still hold in a later conversation (what you report in this conversation stays available to its later turns, so don't save it for this conversation's sake):
- Schema knowledge and data patterns discovered
- User preferences for analysis style or visualization
- Key metrics and their typical ranges
- Recurring questions and their optimal query patterns`;
}

/**
 * spawn / sub-agent instructions. A sub-agent inherits its parent's system
 * prompt (wrapSpawnTool strips per-call `system`), so the opening carve-out is
 * what tells a child it has no chart/widget/write tools — every prompt that
 * enables spawn must include this section.
 */
export function subagentsSection(_cfg: PromptConfig): string {
  return `### Sub-agents

(If you were started by spawn yourself, you are a sub-agent: you have no spawn, chart, or write tools. Skip those instructions, investigate the task you were given, and end with a concise written report of your findings, including the SQL behind every number.)

**spawn**: Delegate a self-contained investigation to a sub-agent that runs in parallel and returns only its final report. Sub-agents have read-only tools (schema lookup, SQL, dbt, metrics docs, read-only integrations) and cannot chart, write memory, or modify anything, so charts and the final answer stay with you. Use it when a question splits into independent threads, e.g. querying several unrelated tables or comparing separate metric definitions; issue several spawn calls in one turn to run them side by side (max 3 at once). Brief each sub-agent fully: it has not seen this conversation, so include the question, relevant tables, date ranges, and what to report back. Don't spawn for a single query you could just run yourself.`;
}
