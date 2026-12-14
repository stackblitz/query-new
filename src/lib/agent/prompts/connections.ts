// The org's connections in the prompt (W.9; hints from W.2).
// Two or more: a Connections section listing each with its engine, description
// and answer surface, the rules for routing and combining across them, and each
// engine's dialect hints. One connection of another engine than Snowflake: that
// engine's hints, since the rest of the prompt teaches the default's SQL only in
// places. One Snowflake connection, or none stored: nothing, so those prompts are
// byte-identical (golden.test.ts). A conversation limited to the connections
// picked in the composer renders from the org as it sees it (withPickedConnections):
// only those, and the section says the org has others.
//
// Example SQL: with two or more connections, each reference query
// and the catalog's join examples say which connection they are written for,
// where they render, and each connection's entry here lists them. A limited
// conversation is placed by the org's own connections and told only the ones on
// its picks.
//
// A connection's own catalog: a connection other than the org's default
// lists its answer surface under "Answers from", then its calendar table and join
// keys. The default's catalog is the top-level one the rest of the prompt describes; in a
// conversation that left the org's default out, the first pick's own, when it has one.
//
// Semantic views: a Snowflake connection's hints teach the
// SEMANTIC_VIEW syntax only where a cube is (cubeConnection: the one it names, else
// the default when Snowflake, else the only Snowflake connection; with none
// determined, every Snowflake connection, as before).

import { orgConnections } from '@/lib/org-config/connections';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { renderDialectHints } from '@/lib/warehouse/dialect-hints';
import { orgBeforePicks, pickedDefaultCatalog, pickedFromCount, pickedWithoutOrgDefault, runConnectionList, type RunConnection } from '@/lib/warehouse/run-connections';
import { cubeConnection, financialCube, hasCubes, semanticViewConnection, semanticViewsOn, shortName, type Cube } from './semantic';
import type { EnabledConnectors, PromptConfig } from './types';

/**
 * Whether check_data_availability can run in the conversation `cfg` renders for. Not in one limited to picks that
 * leave out the org's default, the only connection it reads: it refuses there, so the prompt says so instead of
 * inviting it, and doesn't describe it on the first pick, the default the narrowed config promotes. Unless
 * that pick has its own catalog: the check runs on it there. Nor in any run whose org hasn't the scoping
 * connector on (its health: an answer surface it can check): the tool isn't in the run's list.
 */
export function scopeCheckRuns(cfg: PromptConfig, connectors: EnabledConnectors): boolean {
  if (!connectors.has('scoping')) return false;
  return !pickedWithoutOrgDefault(cfg?.org) || pickedDefaultCatalog(cfg?.org) !== undefined;
}

function hints(cfg: PromptConfig, connection: RunConnection): string {
  return renderDialectHints(connection.dialect, { semanticViews: semanticViewsOn(cfg, connection) });
}

function scope(connection: RunConnection): string[] {
  const parts = connection.scope.length > 0 ? [`Answers from: ${connection.scope.map((s) => `\`${s}\``).join(', ')}.`] : [];
  // The adapter's jobs set no default dataset, so `dataset.table` would resolve in the billing project.
  if (connection.type === 'bigquery') parts.push('Name every table in full, `` `project.dataset.table` ``: queries run with no default dataset.');
  return parts;
}

/** `connection`'s calendar table and join keys from its own catalog; none for the org's default, whose catalog is the top-level one. */
function catalogParts(cfg: PromptConfig, connection: RunConnection): string[] {
  const own = cfg ? orgConnections(orgBeforePicks(cfg.org)) : [];
  if (own.find((c) => c.default)?.id === connection.id) return [];
  // The conversation's default when it left the org's out: the rest of the prompt describes its catalog.
  if (pickedDefaultCatalog(cfg?.org)?.id === connection.id) return [];
  const catalog = own.find((c) => c.id === connection.id)?.catalog;
  if (!catalog) return [];
  return [
    ...(catalog.calendarTable ? [`Calendar table: \`${catalog.calendarTable}\`.`] : []),
    ...(catalog.joins.length > 0 ? [`Join keys: ${catalog.joins.map((j) => `\`${j.from}\` → \`${j.to}\``).join(', ')}.`] : []),
  ];
}

/**
 * The connection each kind of example SQL is written for, with two or more connections; undefined with fewer.
 * Until the catalog records a connection (W.6): the catalog's join examples are the
 * default's, the connection its table names resolve against (org-config/catalog.ts), except those naming a cube or
 * a Snowflake connection's database (joinExampleTargets). The reference queries are on
 * the primary cube, a Snowflake semantic view, on its connection (cubeConnection): with none named, several Snowflake
 * connections and none the default, no connection is named (`referenceQueries` undefined). In a conversation limited
 * to picks, each is the org's own, and undefined when not picked: the narrowed view's promoted default isn't where they
 * run.
 */
export function exampleConnections(cfg: PromptConfig): { joinExamples: RunConnection | undefined; referenceQueries: RunConnection | undefined } | undefined {
  const connections = runConnectionList(cfg?.org);
  if (connections.length < 2 || !cfg) return undefined;
  const all = runConnectionList(orgBeforePicks(cfg.org));
  const primary = cfg.semantic.cubes.find((c) => c.primary);
  return {
    joinExamples: inView(connections, all.find((c) => c.default)),
    referenceQueries: inView(connections, primary ? cubeConnection(primary, all) : semanticViewConnection(all)),
  };
}

/** The org's `connection` as `connections` (a conversation's runConnectionList) has it; undefined when it hasn't. */
function inView(connections: readonly RunConnection[], connection: RunConnection | null | undefined): RunConnection | undefined {
  return connection ? connections.find((c) => c.id === connection.id) : undefined;
}

/** Where `cube`'s semantic view is, as the conversation `cfg` sees it (exampleConnections' `referenceQueries` for the primary). */
function cubeConnectionInView(cfg: NonNullable<PromptConfig>, cube: Cube): RunConnection | undefined {
  return inView(runConnectionList(cfg.org), cubeConnection(cube, runConnectionList(orgBeforePicks(cfg.org))));
}

/**
 * Where a semantic.yaml routing rule or reference query that names a connection applies, as the
 * conversation `cfg` sees it: undefined when it names none, so each section places it as before; the connection when
 * the conversation has it; null when it hasn't (not picked, disabled or removed since), so it applies nowhere here.
 */
export function namedConnection(cfg: PromptConfig, entry: { connection?: string }): RunConnection | null | undefined {
  if (entry.connection === undefined) return undefined;
  return runConnectionList(cfg?.org).find((c) => c.id === entry.connection) ?? null;
}

/** " on `id` (engine)" for an entry namedConnection places, with two or more connections; '' otherwise, so one connection reads as before. */
export function onConnectionLabel(cfg: PromptConfig, connection: RunConnection | null | undefined): string {
  return connection && runConnectionList(cfg?.org).length > 1 ? ` on ${connectionName(connection)}` : '';
}

/**
 * The primary cube's reference queries a conversation is shown, in order, each with the connection it runs on when the
 * prompts name connections (exampleConnections): the one it names, else the cube's. One naming a connection
 * the conversation doesn't have is left out.
 */
export function referenceQueriesInView(cfg: PromptConfig): { question: string; sql: string; connection: RunConnection | undefined }[] {
  const fin = financialCube(cfg);
  if (!fin) return [];
  const examples = exampleConnections(cfg);
  return fin.semantic.referenceQueries.flatMap(({ question, sql, ...entry }) => {
    const on = namedConnection(cfg, entry);
    return on === null ? [] : [{ question, sql, connection: examples ? (on ?? examples.referenceQueries) : undefined }];
  });
}

/** A connection as an example's label names it: `id` (engine). */
export function connectionName(connection: RunConnection): string {
  return `\`${connection.id}\` (${DIALECTS[connection.dialect].label})`;
}

/** Where a catalog join example runs, with two or more connections. */
export interface JoinExampleTarget {
  title: string;
  /** Undefined: no connection could be determined, so it is labelled with none (or, with `cube`, by its semantic view). */
  connection: RunConnection | undefined;
  /** The cube its SQL names, unqualified: a Snowflake semantic view, so it runs where the reference queries do. */
  cube?: string;
}

/**
 * Each catalog join example's target, in catalog order, with two or more connections; undefined with fewer. One that
 * names a cube can only run where its semantic view is (cubeConnection). One whose three-part
 * names (`database.schema.table`) name a Snowflake connection's database runs there; when several connections have
 * that database, or it names several connections' databases, on none. The others on the default.
 */
export function joinExampleTargets(cfg: PromptConfig): JoinExampleTarget[] | undefined {
  const on = exampleConnections(cfg);
  if (!on || !cfg) return undefined;
  const cubes = hasCubes(cfg) ? cfg.semantic.cubes : [];
  return (cfg.org.catalog?.joinExamples ?? []).map(({ title, sql: written }) => {
    const sql = withoutCommentsOrStrings(written);
    // Unquoted Snowflake identifiers are case-insensitive.
    const words = new Set(sql.toUpperCase().match(/[A-Z0-9_]+/g) ?? []);
    const cube = cubes.find((c) => words.has(shortName(c.name).toUpperCase()));
    if (cube) return { title, connection: cubeConnectionInView(cfg, cube), cube: shortName(cube.name) };
    const named = connectionsNamed(cfg, sql);
    return { title, connection: named.length === 0 ? on.joinExamples : named.length === 1 ? named[0] : undefined };
  });
}

/** `cfg`'s connections (runConnectionList) whose Snowflake database `sql`'s three-part names name; `sql` without comments or strings. */
function connectionsNamed(cfg: NonNullable<PromptConfig>, sql: string): RunConnection[] {
  const databases = snowflakeDatabases(cfg.org);
  const named = namedDatabases(sql);
  return runConnectionList(cfg.org).filter((c) => named.has(databases.get(c.id) ?? ''));
}

/** Each of `org`'s Snowflake connections' database, by id, as it resolves. */
function snowflakeDatabases(org: NonNullable<PromptConfig>['org']): Map<string, string> {
  return new Map(orgConnections(org).flatMap((c) => (c.type === 'snowflake' ? [[c.id, identifier(c.settings.database)] as const] : [])));
}

/**
 * Whether `sql` (without comments or strings) names a database of `org`'s connections, and the picks (`cfg`'s) hold
 * every one it names: a join on a database two connections share is kept when a pick has it, one reading another
 * connection's database as well only when that one is picked too.
 */
function databasesPicked(cfg: NonNullable<PromptConfig>, org: NonNullable<PromptConfig>['org'], sql: string): boolean {
  const held = (on: NonNullable<PromptConfig>['org']) => {
    const databases = snowflakeDatabases(on);
    return new Set(connectionsNamed({ ...cfg, org: on }, sql).map((c) => databases.get(c.id)));
  };
  const picked = held(cfg.org);
  const named = [...held(org)];
  return named.length > 0 && named.every((d) => picked.has(d));
}

/**
 * The catalog's join examples a conversation is told, in catalog order, each with its target when they name
 * connections (two or more, joinExampleTargets). In one limited to picks (withPickedConnections), only those the org's
 * own connections place on a pick, or with a cube's semantic view on none when the conversation has cubes, or on none
 * for naming several connections' databases when the picks hold every one of them, labelled as the picks place it:
 * the narrowed view would place the others on its promoted default, and one placed on no connection may
 * read a database two connections share, or another connection's database as well.
 */
export function joinExamplesInView(cfg: PromptConfig): { title: string; sql: string; target: JoinExampleTarget | undefined }[] {
  const examples = cfg?.org.catalog.joinExamples ?? [];
  const org = cfg && orgBeforePicks(cfg.org);
  if (!cfg || !org || org === cfg.org) {
    const targets = joinExampleTargets(cfg);
    return examples.map((e, i) => ({ ...e, target: targets?.[i] }));
  }
  const picks = runConnectionList(cfg.org);
  const targets = joinExampleTargets({ ...cfg, org }) ?? [];
  const narrowed = joinExampleTargets(cfg) ?? [];
  return examples.flatMap((e, i) => {
    const target = targets[i];
    if (!target) return [];
    const several = !target.connection && target.cube === undefined;
    const seen = target.connection
      ? picks.some((c) => c.id === target.connection!.id)
      : several
        ? databasesPicked(cfg, org, withoutCommentsOrStrings(e.sql))
        : hasCubes(cfg);
    // One pick reads like a single-connection org: no line saying where. Several databases named: the picks may hold them.
    return seen ? [{ ...e, target: picks.length > 1 ? (several ? narrowed[i] : target) : undefined }] : [];
  });
}

// A double-quoted identifier (kept: it can hold `--` or a quote), a comment or a string literal. Comments and strings
// can mention names the query doesn't read.
const COMMENT_OR_STRING = /"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\\]|\\[\s\S]|'')*'/g;

function withoutCommentsOrStrings(sql: string): string {
  return sql.replace(COMMENT_OR_STRING, (m) => (m.startsWith('"') ? m : ' '));
}

// One part of a name: double-quoted, or unquoted.
const PART = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
// `database.schema.table`: its database is the first part.
const THREE_PART_NAME = new RegExp(String.raw`(${PART})\s*\.\s*${PART}\s*\.\s*${PART}`, 'g');

/** A Snowflake identifier as it resolves: a quoted one verbatim, an unquoted one upper-cased (case-insensitive). */
function identifier(name: string): string {
  return /^"(?:[^"]|"")+"$/.test(name) ? name.slice(1, -1).replaceAll('""', '"') : name.toUpperCase();
}

function namedDatabases(sql: string): Set<string> {
  return new Set([...sql.matchAll(THREE_PART_NAME)].map((m) => identifier(m[1])));
}

/** An example's line saying where it runs: on `connection`, else on the one with `cube`'s semantic view; '' for neither. */
export function runsOnLine(connection: RunConnection | undefined, cube?: string): string {
  if (connection) return `Run it on ${connectionName(connection)}.`;
  return cube ? `Snowflake SQL: run it on the connection with the \`${cube}\` semantic view.` : '';
}

/** The example SQL written for `connection`, by the headings it renders under; '' for none. */
function examplesFor(cfg: PromptConfig, connection: RunConnection): string {
  const targets = joinExamplesInView(cfg).flatMap((e) => (e.target ? [e.target] : []));
  const joins = targets.filter((t) => t.connection?.id === connection.id);
  const names = [
    ...referenceQueriesInView(cfg).flatMap((q) => (q.connection?.id === connection.id ? [`Reference Query — ${q.question}`] : [])),
    ...(joins.length === 0 ? [] : joins.length === targets.length ? ['Common Join Patterns'] : [`Common Join Patterns — ${joins.map((t) => t.title).join(', ')}`]),
  ];
  return names.length > 0 ? `\n\nExample SQL written for it: ${names.join('; ')}.` : '';
}

function entry(cfg: PromptConfig, connection: RunConnection): string {
  const engine = DIALECTS[connection.dialect].label;
  const parts = [`- **\`${connection.id}\`**: ${connection.label} (${engine}${connection.default ? ', the default' : ''}).`];
  if (connection.description) parts.push(connection.description.trim());
  return [...parts, ...scope(connection), ...catalogParts(cfg, connection)].join(' ');
}

/** `examples`: a prompt that renders the reference queries and join examples (snapshotFilterSection, dataModelSection). */
export function connectionsSection(cfg: PromptConfig, { examples = false }: { examples?: boolean } = {}): string {
  const connections = runConnectionList(cfg?.org);
  if (connections.length === 1 && connections[0].type !== 'snowflake') {
    const [only] = connections;
    return `## SQL Dialect

The database is ${DIALECTS[only.dialect].label}: write every query in its dialect.${[...scope(only), ...catalogParts(cfg, only)].map((s) => ` ${s}`).join('')}

${hints(cfg, only)}`;
  }
  if (connections.length < 2) return '';
  const orgTotal = pickedFromCount(cfg?.org);
  const intro = orgTotal === undefined
    ? `This org has ${connections.length} databases.`
    : `This conversation is limited to ${connections.length} of the org's ${orgTotal} databases, picked by the user in the composer's Sources; the tools refuse the others.`;
  return `## Connections

${intro} \`describe_table\` and \`run_sql\` name the one they run on in \`connection\`; \`list_tables\` searches them all unless you name one, and its rows say where each table lives. Every result says which connection it came from.

${connections.map((c) => entry(cfg, c)).join('\n')}

**Rules:**
- One statement runs on one connection. There are no cross-database joins: a query never names another connection's tables.
- To combine sources, aggregate each side to a shared grain (day, week, customer id) in its own database, then combine the small results in a codemode script or in Python. Say in the answer which numbers came from which database.
- If a combination needs a row-level match at scale, say so, and suggest modelling it in the warehouse instead.
- Prefer the modelled warehouse over a live app database, unless the question is about current state. A connection's description can say otherwise.
- Write each query in its connection's dialect:

${connections.map((c) => `### \`${c.id}\`\n\n${hints(cfg, c)}${examples ? examplesFor(cfg, c) : ''}`).join('\n\n')}`;
}
