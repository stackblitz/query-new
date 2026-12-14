// The semantic layer (semantic.yaml) as the prompt sections use it. Sections
// that describe an org's cubes, metrics and routing render only from these,
// and are left out when the config has no such content.

import type { OrgConfig } from '@/lib/org-config/schema';
import { orgBeforePicks, runConnectionList, type RunConnection } from '@/lib/warehouse/run-connections';
import { hasSnowflakeConnection } from './dialect';
import type { PromptConfig } from './types';

type Semantic = OrgConfig['semantic'];
export type Cube = Semantic['cubes'][number];

/**
 * The connection with the semantic views of cubes that name none, among `connections` (runConnectionList): the
 * default when it is Snowflake, else the only Snowflake connection; with several and none the default, undefined.
 */
export function semanticViewConnection(connections: readonly RunConnection[]): RunConnection | undefined {
  const byDefault = connections.find((c) => c.default);
  const snowflakes = connections.filter((c) => c.type === 'snowflake');
  return byDefault?.type === 'snowflake' ? byDefault : snowflakes.length === 1 ? snowflakes[0] : undefined;
}

/**
 * The connection `cube`'s semantic view is on, among `connections` (an org's runConnectionList): the one it names,
 * else semanticViewConnection's. Undefined when it names none and none is determined, so it may be on any
 * Snowflake connection; null when it names one `connections` doesn't have (disabled since), so it is on none of them.
 */
export function cubeConnection(cube: Pick<Cube, 'connection'>, connections: readonly RunConnection[]): RunConnection | null | undefined {
  if (cube.connection === undefined) return semanticViewConnection(connections);
  return connections.find((c) => c.id === cube.connection) ?? null;
}

/**
 * Whether the prompts' cubes (promptCubes) may be on `connection`, one of `cfg`'s: a Snowflake connection one of them
 * is on, or any Snowflake connection when one's isn't determined. Only there do its hints teach SEMANTIC_VIEW.
 */
export function semanticViewsOn(cfg: PromptConfig, connection: Pick<RunConnection, 'id' | 'type'>): boolean {
  if (!cfg || connection.type !== 'snowflake') return false;
  const connections = runConnectionList(orgBeforePicks(cfg.org));
  return promptCubes(cfg).some((cube) => {
    const on = cubeConnection(cube, connections);
    return on === undefined || on?.id === connection.id;
  });
}

/**
 * The cubes the prompts describe: semantic views live in Snowflake, so none without a Snowflake connection. In a
 * conversation limited to picks (withPickedConnections), none when the org's connection with one of them
 * (cubeConnection) isn't picked, or, with none determined, when a Snowflake connection it may be on isn't:
 * the narrowed view would put it on another Snowflake pick.
 */
function promptCubes(cfg: PromptConfig): Cube[] {
  if (!cfg || !hasSnowflakeConnection(cfg)) return [];
  const org = orgBeforePicks(cfg.org);
  if (org === cfg.org) return cfg.semantic.cubes;
  const connections = runConnectionList(org);
  const picks = runConnectionList(cfg.org);
  const picked = (c: RunConnection) => picks.some((p) => p.id === c.id);
  const snowflakes = connections.filter((c) => c.type === 'snowflake');
  return cfg.semantic.cubes.every((cube) => {
    const on = cubeConnection(cube, connections);
    return on === undefined ? snowflakes.every(picked) : on !== null && picked(on);
  })
    ? cfg.semantic.cubes
    : [];
}

/** Unqualified name, as the prompts write it in SEMANTIC_VIEW(): ANALYTICS.MARTS.CUBE_X → CUBE_X. */
export function shortName(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1);
}

/** Qualifier of a name: ANALYTICS.FINANCE.fact_x → ANALYTICS.FINANCE. */
export function qualifierOf(name: string): string {
  return name.slice(0, Math.max(name.lastIndexOf('.'), 0));
}

/** A required filter as SQL: `COL IN ('a', 'b')`. The prompts and the dashboard lint both write it this way. */
export function requiredFilterSql(filter: { column: string; values: string[] }): string {
  return `${filter.column} IN (${filter.values.map((v) => `'${v.replaceAll("'", "''")}'`).join(', ')})`;
}

/** The primary cube, with what its financial-query guidance needs. */
export interface FinancialCube {
  cube: Cube;
  /** Unqualified cube name. */
  name: string;
  /** The cube's required filters as a SQL predicate; '' when it has none. */
  filter: string;
  /** The snapshot flag that keeps the latest available day of each month. */
  latestFlag: string;
  /** The snapshot flag that keeps true calendar month-ends only. */
  monthEndFlag: string;
  semantic: Semantic;
}

/**
 * The primary cube, or `undefined` when there is none or it doesn't declare both
 * snapshot flag roles: the financial-query guidance is written around them.
 */
export function financialCube(cfg: PromptConfig): FinancialCube | undefined {
  const cube = promptCubes(cfg).find((c) => c.primary);
  const flag = (selects: string) => cube?.snapshotFlags.find((f) => f.selects === selects)?.column;
  const latestFlag = flag('latest-day-of-month');
  const monthEndFlag = flag('month-end');
  if (!cfg || !cube || !latestFlag || !monthEndFlag) return undefined;
  const filter = cube.requiredFilters.map(requiredFilterSql).join(' AND ');
  return { cube, name: shortName(cube.name), filter, latestFlag, monthEndFlag, semantic: cfg.semantic };
}

/** Tables a cube is built from, which must not be queried for a metric the cube owns: every cube's inputTables. */
export function cubeInputTables(cfg: PromptConfig): string[] {
  return [...new Set(promptCubes(cfg).flatMap((c) => c.inputTables))];
}

/** semantic.metricExamples as the start of a comma list, for the prompts' examples of a metric question: `tokens, `; '' with none. */
export function metricExamples(cfg: PromptConfig): string {
  return (cfg?.semantic.metricExamples ?? []).map((w) => `${w}, `).join('');
}

/** The certified company-metric cube, preferred over every other source. */
export function preferredCube(cfg: PromptConfig): Cube | undefined {
  return promptCubes(cfg).find((c) => c.preferred);
}

/** Whether the org declares any cube. Without one the prompts give the plain-marts doctrine (./plain-marts.ts) instead of the cube doctrine. */
export function hasCubes(cfg: PromptConfig): boolean {
  return promptCubes(cfg).length > 0;
}

/** Whether the org has cubes a conversation limited to picks doesn't see (promptCubes), so neither does it see their metrics. */
export function cubesNotPicked(cfg: PromptConfig): boolean {
  return cfg !== undefined && !hasCubes(cfg) && hasCubes({ ...cfg, org: orgBeforePicks(cfg.org) });
}
