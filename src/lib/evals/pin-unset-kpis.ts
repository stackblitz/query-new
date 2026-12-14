import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, stringify } from 'yaml';
import type { SqlDialect } from '../warehouse/types';
import { isReferenceQuery, parseEvalsYaml } from './case-schema';

// A save that moves the org's default connection pins saved SQL with no
// connection to the outgoing default. An evals.yaml KPI whose
// referenceSql names no connection ran there too, so it is pinned the same way:
// otherwise it would grade the next run against another database.

type Raw = { cases?: { expect?: { kpis?: Record<string, unknown>[] } }[] };

/**
 * `evalsYaml` with `connection: <connectionId>` added to every KPI that has
 * referenceSql and no connection, when that SQL is a reference query in
 * `dialect`, the connection's. Another such KPI never graded there (its adapter
 * refuses the SQL) and is left to follow the default: pinned, every later save
 * would check it in `dialect` and refuse the file over it. The file's text is kept as written, comments
 * included: the key goes on the line after referenceSql, or at the end of a
 * flow mapping. Where that doesn't read back as the same cases plus the key,
 * the file is re-rendered from its parse (keeping comments), else from its
 * value. Unchanged when no KPI needs it, or when the file doesn't parse here
 * (already invalid, or saved by a newer build): which KPIs follow the default isn't known.
 */
export function pinUnsetEvalKpis(evalsYaml: string, connectionId: string, dialect: SqlDialect): string {
  if (!parseEvalsYaml(evalsYaml).ok) return evalsYaml;
  const lines = new LineCounter();
  const doc = parseDocument(evalsYaml, { lineCounter: lines });
  const raw = (doc.toJS() ?? {}) as Raw;
  const targets = (raw.cases ?? []).flatMap((c, i) =>
    (c.expect?.kpis ?? []).flatMap((k, j) => (typeof k.referenceSql === 'string' && k.connection === undefined && isReferenceQuery(k.referenceSql, dialect) ? [['cases', i, 'expect', 'kpis', j] as const] : [])),
  );
  if (targets.length === 0) return evalsYaml;

  const expected = structuredClone(raw);
  for (const [, i, , , j] of targets) expected.cases![i].expect!.kpis![j].connection = connectionId;
  // Quoted when YAML would read the id as another type (`null`, `true`).
  const value = stringify(connectionId).trimEnd();

  const candidates = [
    () => spliced(evalsYaml, doc, lines, targets, value),
    () => {
      const copy = parseDocument(evalsYaml);
      for (const path of targets) copy.setIn([...path, 'connection'], connectionId);
      return copy.toString({ lineWidth: 0 });
    },
    () => stringify(expected, { lineWidth: 0 }),
  ];
  for (const candidate of candidates) {
    let text: string | null;
    try {
      text = candidate();
    } catch {
      continue;
    }
    if (text !== null && readsAs(text, expected)) return text;
  }
  return evalsYaml;
}

/** The node at `path`, through aliases (`kpis: [*k]`), so the anchored node is spliced. */
function nodeAt(doc: ReturnType<typeof parseDocument>, path: readonly (string | number)[]): unknown {
  let node: unknown = doc.contents;
  for (const key of path) {
    if (isAlias(node)) node = node.resolve(doc);
    if (!isMap(node) && !isSeq(node)) return undefined;
    node = node.get(key, true);
  }
  return isAlias(node) ? node.resolve(doc) : node;
}

/** The text with the key inserted at each target KPI; null when one isn't a mapping written in place. */
function spliced(text: string, doc: ReturnType<typeof parseDocument>, lines: LineCounter, targets: readonly (readonly (string | number)[])[], value: string): string | null {
  const edits: { at: number; insert: string }[] = [];
  const seen = new Set<unknown>();
  for (const path of targets) {
    const kpi = nodeAt(doc, path);
    if (!isMap(kpi) || !kpi.range) return null;
    // An anchored KPI reached again through an alias: already pinned.
    if (seen.has(kpi)) continue;
    seen.add(kpi);
    if (kpi.flow) {
      // Before the closing brace, after any trailing comma.
      const close = text.lastIndexOf('}', kpi.range[1] - 1);
      if (close < kpi.range[0]) return null;
      const body = text.slice(kpi.range[0], close).trimEnd();
      edits.push({ at: kpi.range[0] + body.length, insert: `${body.endsWith(',') ? '' : ','} connection: ${value}` });
      continue;
    }
    const pair = kpi.items.find((p) => isScalar(p.key) && p.key.value === 'referenceSql');
    const keyRange = isScalar(pair?.key) ? pair.key.range : undefined;
    const valueRange = (pair?.value as { range?: [number, number, number] } | null | undefined)?.range;
    if (!keyRange || !valueRange) return null;
    // On the line after the value (a block scalar's range already ends on a newline).
    const end = valueRange[1];
    const eol = end > 0 && text[end - 1] === '\n' ? end - 1 : text.indexOf('\n', end);
    const indent = ' '.repeat(lines.linePos(keyRange[0]).col - 1);
    // In the file's line ending, so a CRLF file stays CRLF.
    if (eol === -1) edits.push({ at: text.length, insert: `${text.includes('\r\n') ? '\r\n' : '\n'}${indent}connection: ${value}` });
    else edits.push({ at: eol + 1, insert: `${indent}connection: ${value}${text[eol - 1] === '\r' ? '\r\n' : '\n'}` });
  }
  // From the end, so earlier offsets still hold.
  edits.sort((a, b) => b.at - a.at);
  return edits.reduce((out, e) => out.slice(0, e.at) + e.insert + out.slice(e.at), text);
}

function readsAs(text: string, expected: Raw): boolean {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return false;
  try {
    return isDeepStrictEqual(doc.toJS() ?? {}, expected) && parseEvalsYaml(text).ok;
  } catch {
    return false;
  }
}
