import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import * as schema from '@/lib/db/schema';

// Ratchet for scoping by org. Every query on a table with org_id must
// filter by it (or, for an insert, set it). This lists the ones that don't,
// counted per file and table, against __snapshots__/org-scope-baseline.json:
// a new unscoped query fails here; scoping or moving one changes the counts,
// and `npx vitest run src/lib/orgs/org-scope.test.ts -u` records them.
// Counts, not lines, so unrelated edits don't touch the file.
//
// Scoped means: an insert sets orgId; a select, update or delete has orgId in
// its .where(...) (org_id anywhere in a raw SQL template). A query that must
// not be scoped (it spans orgs on purpose) says why on the comment line above
// the statement, or on the statement's own lines: `// org-scope: <reason>`. Joins aren't counted: a joined table is
// reached through a row that is scoped itself.

const ROOT = path.resolve(__dirname, '../../..');
const BASELINE = path.join(__dirname, '__snapshots__', 'org-scope-baseline.json');

// Drizzle export -> SQL name, for every table with an org_id column.
const TABLES: Record<string, string> = Object.fromEntries(
  Object.entries(schema)
    .filter(([, value]) => is(value, PgTable) && 'orgId' in getTableColumns(value as PgTable))
    .map(([name, value]) => [name, getTableName(value as PgTable)]),
);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return name === '__snapshots__' || name === '__golden__' ? [] : sourceFiles(file);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [file] : [];
  });
}

/**
 * The query from `start` to the end of its expression: a ';', a ',' or a
 * closing bracket at depth 0. Comments are dropped, so an apostrophe in one
 * can't swallow the code after it.
 */
function statementAt(src: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  let out = '';
  for (let i = start; i < src.length && out.length < 4000; i++) {
    const c = src[i];
    if (quote) {
      out += c;
      if (c === '\\') out += src[++i] ?? '';
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      i = end < 0 ? src.length : end - 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      if (depth === 0) break;
      depth--;
    } else if ((c === ';' || c === ',') && depth === 0) break;
    out += c;
  }
  return out;
}

/** The part of a statement that filters: from .where( up to .returning( if any. */
function filterPart(statement: string): string {
  const where = statement.indexOf('.where(');
  if (where < 0) return '';
  const returning = statement.indexOf('.returning(', where);
  return statement.slice(where, returning < 0 ? undefined : returning);
}

/** The sql\`...\` template around a raw reference. */
function templateAround(src: string, at: number): string {
  const open = src.lastIndexOf('`', at);
  const close = src.indexOf('`', at);
  return src.slice(open < 0 ? 0 : open, close < 0 ? src.length : close);
}

/**
 * Exempt with `// org-scope: <reason>`: on a comment line directly above the
 * statement (above its first line, for a chained query split over lines), or
 * on any line of the statement up to the matched call.
 */
function exempt(src: string, at: number): boolean {
  const lines = src.slice(0, at).split('\n');
  const marker = /\/\/ org-scope: \S/;
  // The matched line, then up through the chain: lines starting with '.' or comment lines.
  let i = lines.length - 1;
  const lineEnd = src.indexOf('\n', at);
  lines[i] += src.slice(at, lineEnd < 0 ? undefined : lineEnd);
  if (marker.test(lines[i])) return true;
  while (i > 0 && /^\s*(\.|\/\/)/.test(lines[i])) {
    i--;
    if (marker.test(lines[i])) return true;
  }
  // The comment line directly above the statement's first line.
  return i > 0 && /^\s*\/\/ org-scope: \S/.test(lines[i - 1]);
}

/**
 * A raw query's marker sits above the line its template opens on: the last
 * backtick before it, when an odd number of them precede it (inside a template).
 */
function rawExempt(src: string, at: number): boolean {
  if (exempt(src, at)) return true;
  const open = src.lastIndexOf('`', at);
  const insideTemplate = open >= 0 && (src.slice(0, at).split('`').length - 1) % 2 === 1;
  return insideTemplate && exempt(src, open);
}

interface Site { file: string; table: string; line: number }

const SCHEMA_MODULE = path.join(ROOT, 'src/lib/db/schema');
const TABLE_EXPORTS = Object.keys(schema).filter((name) => is(schema[name as keyof typeof schema], PgTable));

/** Whether an import specifier in `rel` names src/lib/db/schema. */
function isSchemaModule(rel: string, specifier: string): boolean {
  const target = specifier.startsWith('@/')
    ? path.join(ROOT, 'src', specifier.slice(2))
    : specifier.startsWith('.') ? path.resolve(ROOT, path.dirname(rel), specifier) : null;
  return target !== null && target.replace(/\.[cm]?[jt]sx?$/, '') === SCHEMA_MODULE;
}

/**
 * The names a file reaches the schema's tables by, local name ->
 * export: each export by its own name, as before, plus an alias
 * (`import { a as b }`, `const { a: b } = await import(...)`) and a
 * namespace (`import * as s`, `const s = await import(...)`: `s.a`).
 * Imports from src/lib/db/schema only; a positional
 * `const [..] = await Promise.all([import(...)])` isn't followed.
 */
function schemaNames(rel: string, src: string): Map<string, string> {
  const names = new Map(TABLE_EXPORTS.map((name) => [name, name]));
  const namespace = (local: string) => {
    for (const name of TABLE_EXPORTS) names.set(`${local}.${name}`, name);
  };
  const alias = (exported: string, local: string) => {
    if (TABLE_EXPORTS.includes(exported)) names.set(local, exported);
  };
  const noComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const m of src.matchAll(/\bimport\s+([^;'"`]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const clause = noComments(m[1]).trim();
    if (!isSchemaModule(rel, m[2]) || /^type\s/.test(clause)) continue;
    const ns = /\*\s*as\s+([\w$]+)/.exec(clause);
    if (ns) namespace(ns[1]);
    for (const spec of /\{([^}]*)\}/.exec(clause)?.[1].split(',') ?? []) {
      const s = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(spec.trim());
      if (s) alias(s[1], s[2] ?? s[1]);
    }
  }
  for (const m of src.matchAll(/\b(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*await\s+import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (!isSchemaModule(rel, m[2])) continue;
    if (!m[1].startsWith('{')) {
      namespace(m[1]);
      continue;
    }
    for (const spec of noComments(m[1].slice(1, -1)).split(',')) {
      const s = /^([\w$]+)(?:\s*:\s*([\w$]+))?$/.exec(spec.trim());
      if (s) alias(s[1], s[2] ?? s[1]);
    }
  }
  return names;
}

/** A regex alternation of the local names that reach one of `exports`. */
function localNames(names: Map<string, string>, exports: Record<string, unknown>): string {
  return [...names].filter(([, exported]) => exported in exports).map(([local]) => local.replace(/[.$]/g, (c) => `\\${c}`)).join('|');
}

function unscopedSitesIn(rel: string, src: string): Site[] {
  const names = schemaNames(rel, src);
  const locals = localNames(names, TABLES);
  const sqlNames = Object.values(TABLES).join('|');
  const drizzle = new RegExp(`\\.(from|update|delete|insert)\\(\\s*(${locals})\\s*\\)`, 'g');
  const interpolated = new RegExp(`\\b(?:FROM|INTO|UPDATE)\\s+\\$\\{(${locals})\\}`, 'gi');
  const literal = new RegExp(`\\b(?:FROM|INTO|UPDATE)\\s+"?app"?\\."?(${sqlNames})\\b"?`, 'gi');
  const sites: Site[] = [];
  const lineOf = (i: number) => src.slice(0, i).split('\n').length;
  for (const m of src.matchAll(drizzle)) {
    const statement = statementAt(src, m.index!);
    const scoped = m[1] === 'insert' ? /orgId/.test(statement) : /orgId/.test(filterPart(statement));
    if (!scoped && !exempt(src, m.index!)) sites.push({ file: rel, table: TABLES[names.get(m[2])!], line: lineOf(m.index!) });
  }
  for (const m of src.matchAll(interpolated)) {
    if (!/org_?[iI]d/.test(templateAround(src, m.index!)) && !rawExempt(src, m.index!)) {
      sites.push({ file: rel, table: TABLES[names.get(m[1])!], line: lineOf(m.index!) });
    }
  }
  for (const m of src.matchAll(literal)) {
    if (!/org_?[iI]d/.test(templateAround(src, m.index!)) && !rawExempt(src, m.index!)) {
      sites.push({ file: rel, table: m[1].toLowerCase(), line: lineOf(m.index!) });
    }
  }
  return sites;
}

function unscopedSites(): Site[] {
  return sourceFiles(path.join(ROOT, 'src')).flatMap((file) => unscopedSitesIn(path.relative(ROOT, file), readFileSync(file, 'utf8')));
}

function countByFile(sites: Site[]): Record<string, Record<string, number>> {
  const counts: Record<string, Record<string, number>> = {};
  for (const s of [...sites].sort((a, b) => a.file.localeCompare(b.file) || a.table.localeCompare(b.table))) {
    (counts[s.file] ??= {})[s.table] = (counts[s.file][s.table] ?? 0) + 1;
  }
  return counts;
}

describe('queries on tables with org_id', () => {
  const sites = unscopedSites();
  const counts = countByFile(sites);

  it('knows the tables with org_id', () => {
    expect(Object.values(TABLES)).toEqual(expect.arrayContaining(['sessions', 'labels', 'org_config_versions', 'org_memberships']));
  });

  it('adds no query that skips the org filter', () => {
    const baseline: Record<string, Record<string, number>> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
    const grown = sites.filter((s) => (counts[s.file][s.table] ?? 0) > (baseline[s.file]?.[s.table] ?? 0));
    expect(
      grown.map((s) => `${s.file}:${s.line} (${s.table})`),
      'These queries read or write a table with org_id without filtering by org (or, for an insert, setting it). ' +
        'Filter by resolveOrgId(user) from src/lib/orgs/context.ts, or, if one spans orgs on purpose, ' +
        'say why with a `// org-scope: <reason>` comment on the line above.',
    ).toEqual([]);
  });

  it('matches the recorded counts (rerun with -u after scoping or moving queries)', async () => {
    await expect(JSON.stringify(counts, null, 2) + '\n').toMatchFileSnapshot(BASELINE);
  });
});

// Child tables: no org_id of their own, reached through a parent
// that has one, directly or through another child (dashboard_widgets ->
// dashboards, artifacts -> sessions, deck_slides -> decks). The check above
// can't see them, so a query by a child's own id alone reads any org's row.
// Drizzle export -> the keys (properties) pointing at its parent, from the
// schema's foreign keys.
const CHILD_KEYS: Record<string, string[]> = (() => {
  const tables = Object.entries(schema).filter(([, value]) => is(value, PgTable)) as [string, PgTable][];
  const reached = new Set(tables.filter(([name]) => name in TABLES).map(([, table]) => table));
  const parents = (table: PgTable) => getTableConfig(table).foreignKeys.map((fk) => fk.reference()).filter((ref) => reached.has(ref.foreignTable));
  for (let grown = true; grown; ) {
    grown = false;
    for (const [, table] of tables) {
      if (reached.has(table) || parents(table).length === 0) continue;
      reached.add(table);
      grown = true;
    }
  }
  // Keys only once every child is known: a key to a parent reached later in
  // the walk would otherwise be missed, and a query filtered by it flagged.
  const keys: Record<string, string[]> = {};
  for (const [name, table] of tables) {
    if (name in TABLES || !reached.has(table)) continue;
    const columns = Object.entries(getTableColumns(table));
    keys[name] = parents(table).flatMap((ref) => ref.columns.map((column) => columns.find(([, c]) => c === column)![0]));
  }
  return keys;
})();

// Prompt loaders: files named *prompt* under src/lib (dashboard-prompt.ts,
// certification-prompt.ts, paper/prompt.ts, ...). What they read goes into the
// model's context, and the id they read by can come from a run's context
// rather than a route that checked it. Reads only in these (writes are checked
// everywhere, below): elsewhere a child is mostly
// read by id after its parent was checked a few lines above (a route by its
// params, a tool through widgetOnDashboard), which a text scan can't tell from
// an unchecked read, so the whole tree would need a baseline of mostly false
// positives. Drizzle queries only (no loader runs raw SQL), and only the ones
// written in these files, not in helpers they call.
const PROMPT_LOADER = /^src\/lib\/.*prompt[^/]*\.tsx?$/;

function childReadsIn(rel: string, src: string, calls = 'from|update|delete'): Site[] {
  const names = schemaNames(rel, src);
  const drizzle = new RegExp(`\\.(${calls})\\(\\s*(${localNames(names, CHILD_KEYS)})\\s*\\)`, 'g');
  const sites: Site[] = [];
  for (const m of src.matchAll(drizzle)) {
    const table = names.get(m[2])!;
    const filter = filterPart(statementAt(src, m.index!));
    // Through its parent: the parent's key (by the name the query used), or org_id on a joined parent.
    const throughParent = /orgId/.test(filter) || CHILD_KEYS[table].some((key) => filter.includes(`${m[2]}.${key}`));
    if (!throughParent && !exempt(src, m.index!)) {
      sites.push({ file: rel, table, line: src.slice(0, m.index!).split('\n').length });
    }
  }
  return sites;
}

function childReadsByIdAlone(): Site[] {
  return sourceFiles(path.join(ROOT, 'src'))
    .map((file) => path.relative(ROOT, file).split(path.sep).join('/'))
    .filter((rel) => PROMPT_LOADER.test(rel))
    .flatMap((rel) => childReadsIn(rel, readFileSync(path.join(ROOT, rel), 'utf8')));
}

describe('prompt loaders reading tables without org_id', () => {
  it('knows the child tables and their parent keys', () => {
    expect(CHILD_KEYS.dashboardWidgets).toContain('dashboardId');
    expect(CHILD_KEYS.artifacts).toContain('sessionId');
    expect(CHILD_KEYS.deckSlides).toContain('deckId');
    // A grandchild: artifact_reactions -> artifacts -> sessions.
    expect(CHILD_KEYS.artifactReactions).toContain('artifactId');
  });

  it('scans the prompt loaders', () => {
    const loaders = sourceFiles(path.join(ROOT, 'src')).map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((f) => PROMPT_LOADER.test(f));
    expect(loaders).toEqual(expect.arrayContaining(['src/lib/agent/dashboard-prompt.ts', 'src/lib/agent/certification-prompt.ts', 'src/lib/paper/prompt.ts']));
  });

  it('reads a child row only through its parent', () => {
    expect(
      childReadsByIdAlone().map((s) => `${s.file}:${s.line} (${s.table})`),
      'These prompt loaders read a table without org_id by its own id alone, so any org\'s row can reach the prompt. ' +
        "Filter by its parent's key (the parent the run already checked) or join the parent and filter by its orgId; " +
        'if one must not be, say why with a `// org-scope: <reason>` comment on the line above.',
    ).toEqual([]);
  });
});

// Writes are checked everywhere, not only in prompt loaders. Unlike
// a read, a write's filter is the whole of its scope: an update or delete of a
// child row by its own id alone changes any org's row if the id is ever wrong,
// and nothing in the statement shows which parent it was meant for. So it
// names the parent too (the key the row was just read by), even when a read a
// few lines up already checked it; one that can't says why with
// `// org-scope: <reason>`. Drizzle updates and deletes, and raw SQL ones (below).
function childWritesByIdAlone(): Site[] {
  return sourceFiles(path.join(ROOT, 'src'))
    .map((file) => path.relative(ROOT, file).split(path.sep).join('/'))
    .flatMap((rel) => {
      const src = readFileSync(path.join(ROOT, rel), 'utf8');
      return [...(PROMPT_LOADER.test(rel) ? [] : childReadsIn(rel, src, 'update|delete')), ...childRawWritesIn(rel, src)];
    });
}

// A raw UPDATE or DELETE FROM a child table, by its SQL name
// (app.scheduled_query_runs) or its Drizzle export (${scheduledQueryRuns}),
// names its parent too: a parent key's column (scheduled_query_id) or its
// property (${scheduledQueryRuns.scheduledQueryId}), or org_id of a joined
// parent, anywhere in its template, like the raw check above.
// Child table SQL name -> its parent keys' column names.
const CHILD_COLUMNS: Record<string, string[]> = Object.fromEntries(
  Object.entries(CHILD_KEYS).map(([name, keys]) => {
    const table = schema[name as keyof typeof schema] as PgTable;
    const columns = getTableColumns(table);
    return [getTableName(table), keys.map((key) => columns[key].name)];
  }),
);

function childRawWritesIn(rel: string, src: string): Site[] {
  const names = schemaNames(rel, src);
  const interpolated = new RegExp(`\\b(?:UPDATE|DELETE\\s+FROM)\\s+\\$\\{(${localNames(names, CHILD_KEYS)})\\}`, 'gi');
  const literal = new RegExp(`\\b(?:UPDATE|DELETE\\s+FROM)\\s+"?app"?\\."?(${Object.keys(CHILD_COLUMNS).join('|')})\\b"?`, 'gi');
  const sites: Site[] = [];
  const check = (at: number, table: string) => {
    const name = getTableName(schema[table as keyof typeof schema] as PgTable);
    const template = templateAround(src, at);
    const throughParent = /org_?[iI]d/.test(template)
      || CHILD_COLUMNS[name].some((column) => new RegExp(`\\b${column}\\b`).test(template))
      || CHILD_KEYS[table].some((key) => new RegExp(`\\.${key}\\}`).test(template));
    if (!throughParent && !rawExempt(src, at)) sites.push({ file: rel, table, line: src.slice(0, at).split('\n').length });
  };
  for (const m of src.matchAll(interpolated)) check(m.index!, names.get(m[1])!);
  for (const m of src.matchAll(literal)) {
    const name = m[1].toLowerCase();
    check(m.index!, Object.keys(CHILD_KEYS).find((key) => getTableName(schema[key as keyof typeof schema] as PgTable) === name)!);
  }
  return sites;
}

describe('writes to tables without org_id', () => {
  it('writes a child row only through its parent', () => {
    expect(
      childWritesByIdAlone().map((s) => `${s.file}:${s.line} (${s.table})`),
      'These update or delete a table without org_id by its own id alone, so a wrong id changes any org\'s row. ' +
        "Filter by its parent's key too (the parent the row was read through) or join the parent and filter by its orgId; " +
        'if one must not be, say why with a `// org-scope: <reason>` comment on the line above.',
    ).toEqual([]);
  });

  it("flags an update or delete by a child's id alone, not one through its parent or with a reason", () => {
    const src = [
      "import { dashboardWidgets, dashboardCertificationReviews as reviews } from '@/lib/db/schema';",
      'await db.update(dashboardWidgets).set({ config }).where(eq(dashboardWidgets.id, widgetId));',
      'await db.update(dashboardWidgets).set({ config }).where(and(eq(dashboardWidgets.id, widgetId), eq(dashboardWidgets.dashboardId, dashboardId)));',
      'await db.delete(reviews).where(eq(reviews.id, reviewId));',
      '// org-scope: every org\'s reviews of a deleted account.',
      'await db.delete(reviews).where(eq(reviews.requestedBy, userId));',
      'await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));',
    ].join('\n');
    expect(childReadsIn('src/lib/example.ts', src, 'update|delete').map((s) => [s.table, s.line])).toEqual([['dashboardWidgets', 2], ['dashboardCertificationReviews', 4]]);
  });

  it('flags a raw UPDATE or DELETE by a child\'s id alone, not one through its parent or with a reason', () => {
    const src = [
      "import { scheduledQueryRuns as runs, dashboardWidgets } from '@/lib/db/schema';",
      'await db.execute(sql`UPDATE app.scheduled_query_runs SET started_at = NOW() WHERE id = ${id}`);',
      'await db.execute(sql`UPDATE app.scheduled_query_runs SET started_at = NOW() WHERE id = ${id} AND check_id = ${checkId}`);',
      'await db.execute(sql`DELETE FROM "app"."dashboard_widgets" WHERE id = ${id}`);',
      'await db.execute(sql`DELETE FROM ${dashboardWidgets} WHERE id = ${id}`);',
      'await db.execute(sql`DELETE FROM ${dashboardWidgets} WHERE id = ${id} AND ${dashboardWidgets.dashboardId} = ${dashboardId}`);',
      'await db.execute(sql`UPDATE ${runs} SET status = \'failed\' WHERE id = ${id}`);',
      'await db.execute(sql`UPDATE app.dashboard_widgets AS w SET x = 1 FROM app.dashboards AS d WHERE w.id = ${id} AND d.org_id = ${orgId}`);',
      '// org-scope: the sweep fails stuck runs in every org.',
      'await db.execute(sql`',
      '  UPDATE app.scheduled_query_runs SET status = \'failed\' WHERE status = \'running\'`);',
      'await db.execute(sql`SELECT * FROM app.scheduled_query_runs WHERE id = ${id}`);',
    ].join('\n');
    expect(childRawWritesIn('src/lib/example.ts', src).map((s) => [s.table, s.line])).toEqual([
      ['dashboardWidgets', 5],
      ['scheduledQueryRuns', 7],
      ['scheduledQueryRuns', 2],
      ['dashboardWidgets', 4],
    ]);
  });
});

// A table imported under another name, or through a namespace, is
// checked like one imported by its own name.
describe('tables reached by another name', () => {
  const file = 'src/lib/example.ts';
  const lines = (...l: string[]) => l.join('\n');

  it('checks a query on an aliased or namespaced table like a direct one', () => {
    const src = lines(
      "import { sessions as sessionsTable, runs as runsTable } from '@/lib/db/schema';",
      "import * as schema from './db/schema';",
      'await db.select().from(sessionsTable).where(eq(sessionsTable.id, id));',
      'await db.select().from(sessionsTable).where(and(eq(sessionsTable.id, id), eq(sessionsTable.orgId, orgId)));',
      'await db.update(runsTable).set({ status }).where(eq(runsTable.id, id));',
      'await db.insert(schema.labels).values({ name });',
      'await db.insert(schema.labels).values({ name, orgId });',
      'await db.execute(sql`DELETE FROM ${schema.dashboards} WHERE id = ${id}`);',
    );
    expect(unscopedSitesIn(file, src)).toEqual([
      { file, table: 'sessions', line: 3 },
      { file, table: 'runs', line: 5 },
      { file, table: 'labels', line: 6 },
      { file, table: 'dashboards', line: 8 },
    ]);
  });

  it('follows a lazy import of the schema, and imports across lines', () => {
    const src = lines(
      "const { sessions: s } = await import('@/lib/db/schema');",
      "const db_schema = await import('../lib/db/schema');",
      'import {',
      '  decks as decksTable, // a comment',
      "} from '@/lib/db/schema';",
      'await db.delete(s).where(eq(s.id, id));',
      'await db.select().from(db_schema.papers).where(eq(db_schema.papers.id, id));',
      'await db.select().from(decksTable).where(eq(decksTable.id, id));',
    );
    expect(unscopedSitesIn(file, src).map((s) => [s.table, s.line])).toEqual([['sessions', 6], ['papers', 7], ['decks', 8]]);
  });

  it("leaves another module's table, and a type-only import, alone", () => {
    const src = lines(
      "import { sessions as storySessions } from '@/lib/story/schema';",
      "import type { runs as RunsTable } from '@/lib/db/schema';",
      'await db.select().from(storySessions).where(eq(storySessions.id, id));',
      'await db.select().from(RunsTable).where(eq(RunsTable.id, id));',
    );
    expect(unscopedSitesIn(file, src)).toEqual([]);
  });

  it("checks a prompt loader's aliased child table through its parent key by that name", () => {
    const src = lines(
      "import { artifacts as artifactsTable } from '@/lib/db/schema';",
      "import * as schema from '@/lib/db/schema';",
      'await db.select().from(artifactsTable).where(eq(artifactsTable.id, id));',
      'await db.select().from(artifactsTable).where(and(eq(artifactsTable.id, id), eq(artifactsTable.sessionId, sessionId)));',
      'await db.select().from(schema.deckSlides).where(eq(schema.deckSlides.id, id));',
      'await db.select().from(schema.deckSlides).where(and(eq(schema.deckSlides.id, id), eq(schema.deckSlides.deckId, deckId)));',
    );
    expect(childReadsIn('src/lib/agent/example-prompt.ts', src).map((s) => [s.table, s.line])).toEqual([['artifacts', 3], ['deckSlides', 5]]);
  });
});
