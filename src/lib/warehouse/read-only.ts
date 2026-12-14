import { Parser as BigQueryParser } from 'node-sql-parser/build/bigquery';
import { Parser as MariaDbParser } from 'node-sql-parser/build/mariadb';
import { Parser as MySqlParser } from 'node-sql-parser/build/mysql';
import { Parser as PostgresParser } from 'node-sql-parser/build/postgresql';
import { Parser as RedshiftParser } from 'node-sql-parser/build/redshift';
import { Parser as SnowflakeParser } from 'node-sql-parser/build/snowflake';
// Relative: src/lib/evals/case-schema.ts imports this, and vitest.eval.config.ts loads it before "@/" exists.
import { QueryRefusedError } from './query-errors';
import type { Dialect, Grammar } from './dialects';
import { asciiUpper, isBlank, leadingWord, scanSqlWithVariants, withDialectSpaces, type IdentifierChars, type ScanResult } from './sql-lexer';

// The read-only check for every engine, the app's Snowflake path included.
// Defence in depth only: each adapter's
// server-side layers (grants, read-only transactions, BigQuery's dry run,
// ClickHouse's readonly=1) are the boundary. Four layers, all of which must pass:
// 1. the dialect's lexer, under every reading it allows (sql-lexer.ts), finds
//    exactly one statement;
// 2. it starts with an allowed word and holds no blocked keyword or construct;
// 3. it calls no function on the dialect's denylist (side effects, file or
//    network reads, SQL from a string);
// 4. where node-sql-parser has the dialect's grammar, every parsed statement
//    is a SELECT without INTO. SQL the grammar can't parse is left to 1-3.

/** A refusal with the reason, so the agent can fix its SQL. Still a QueryRefusedError, so query logging and input-error classification treat it as today. */
export class SqlRefusedError extends QueryRefusedError {
  constructor(readonly reason: string) {
    super();
    this.name = 'SqlRefusedError';
    this.message = `Only one read-only statement is allowed: ${reason}`;
  }
}

export type ReadOnlyVerdict = { ok: true; scan: ScanResult } | { ok: false; reason: string };

// Imported eagerly: each build is ~200-300 KB and they load in ~40 ms together.
const PARSERS: Record<Grammar, { astify: (sql: string, opt: { database: string }) => unknown }> = {
  postgresql: new PostgresParser(),
  redshift: new RedshiftParser(),
  bigquery: new BigQueryParser(),
  mysql: new MySqlParser(),
  mariadb: new MariaDbParser(),
  snowflake: new SnowflakeParser(),
};

// Statements the grammars don't cover (or that aren't SELECTs to them); layers 1-3 still apply.
const PARSER_SKIP = new Set(['SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'SUMMARIZE', 'FROM', 'PIVOT', 'UNPIVOT', 'TABLE', 'VALUES', 'EXISTS']);

const keywordPatterns = new WeakMap<Dialect, RegExp>();
const functionPatterns = new WeakMap<Dialect, RegExp | null>();
const numberPatterns = new WeakMap<Dialect, RegExp>();
const tableSourcePatterns = new WeakMap<IdentifierChars, { token: RegExp; operandEnd: RegExp; word: RegExp }>();

/**
 * A blocked keyword as a whole word: not part of a name in the dialect (éupdate
 * is one name to Postgres) or a path (t.update, v:delete). A keyword the dialect also has as a read-only function
 * (keywordFunctions: MySQL's INSERT(...)) is allowed directly before `(`;
 * any other keyword is refused there too (DuckDB's COPY(SELECT 1) TO ...).
 */
function keywordPattern(dialect: Dialect): RegExp {
  let pattern = keywordPatterns.get(dialect);
  if (!pattern) {
    const functions = new Set(dialect.keywordFunctions ?? []);
    const plain = dialect.blockedKeywords.filter((k) => !functions.has(k));
    const part = dialect.lex.identifier.part;
    const alternatives = [`(${plain.join('|')})(?![${part}])`];
    if (functions.size > 0) alternatives.push(`(${[...functions].join('|')})(?![${part}(])`);
    pattern = new RegExp(`(^|[^${part}.:])(?:${alternatives.join('|')})`, 'u');
    keywordPatterns.set(dialect, pattern);
  }
  return pattern;
}

// A number literal that is not part of a name or a path: in 1.INTO and 1INTO
// (read as 1 INTO by Redshift's lexer) the keyword starts a new token, while
// é1INTO is one name. Each number becomes ` 0 ` for the keyword check only.
function keywordText(statement: string, dialect: Dialect): string {
  let pattern = numberPatterns.get(dialect);
  if (!pattern) {
    pattern = new RegExp(`(?<![${dialect.lex.identifier.part}.])\\d+(?:\\.\\d*)?(?:E[+-]?\\d+)?`, 'gu');
    numberPatterns.set(dialect, pattern);
  }
  return statement.replace(pattern, ' 0 ');
}

// Words after which the next item is a table (DuckDB reads a string or a
// file-like name there as a file or URL), and words that end a FROM list.
// Only reserved words end it: DuckDB takes `sample` and `values` as names, and
// the list goes on after a join's USING (...) or a TABLESAMPLE clause
// (FROM a JOIN b USING (id), 'x.csv' reads the file). VALUES ends the list only
// where it starts a query, as in FROM (VALUES ...).
const TABLE_POSITION = new Set(['FROM', 'JOIN', 'PIVOT', 'UNPIVOT', 'SUMMARIZE', 'DESCRIBE', 'DESC', 'SHOW', 'TABLE']);
const KEEPS_TABLE_POSITION = new Set(['LATERAL', 'ONLY']);
const ENDS_FROM_LIST = new Set([
  'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'SELECT', 'UNION', 'INTERSECT', 'EXCEPT',
]);
// A quoted name with one of these is a path, not a table name we'd expect ('x.csv', s3://...),
// unless the dialect has its own rule (Dialect.quotedTablePath).
const PATH_LIKE = /[./:\\]/;
// A string with any prefix our dialects' engines read as part of it: E'' and U&''
// (DuckDB reads FROM E'x.csv' as the file), N'', X'', B'', r'' / rb'' / br'', and
// MySQL's _charset''. The lexer leaves the prefix in the code, so it must not read
// as a word: a word ends the table position.
// A number is one token as DuckDB lexes it (1., 1.e5, 1_000, 1.5_5, 1e1_0), so
// its dot is no name's dot and its tail is no word: 1e5FROM and 1_000JOIN are a
// number and then FROM / JOIN. DuckDB has no 0x literal (0x1F is 0 AS x1F).
// A name is one token by the dialect's own rule (ä, tä1, a\u2028where are names
// to DuckDB), and a space is no token (ä\u200b.where is ä.where).
// A token a `.` after which starts a field or a qualified name (operandEnd): a
// name, a quoted name, a string ('a'.x is a field to DuckDB), or a closing
// bracket ((u).where).
function tableSourcePattern(names: IdentifierChars) {
  let patterns = tableSourcePatterns.get(names);
  if (!patterns) {
    patterns = {
      token: new RegExp(
        [
          "(?:[EBXNRebxnr]|[Rr][Bb]|[Bb][Rr]|[Uu]&|_[A-Za-z0-9_$]+)?''",
          '"(?:[^"]|"")*"',
          '`(?:[^`]|``)*`',
          '\\d+(?:_\\d+)*(?:\\.(?:\\d+(?:_\\d+)*)?)?(?:[Ee][+-]?\\d+(?:_\\d+)*)?',
          `[${names.start}][${names.part}]*`,
          `[^${names.space}]`,
        ].join('|'),
        'gu',
      ),
      operandEnd: new RegExp(`^[${names.start}"\`]|''$|^[)\\]}]$`, 'u'),
      word: new RegExp(`^[${names.start}]`, 'u'),
    };
    tableSourcePatterns.set(names, patterns);
  }
  return patterns;
}

/**
 * A string, or a quoted name that looks like a path, in a table position:
 * after FROM, JOIN, a comma in a FROM list, PIVOT, UNPIVOT, SUMMARIZE,
 * DESCRIBE, SHOW or TABLE, at any depth and behind any parentheses, and after
 * a prefix alias (DuckDB's FROM src: 'x.csv'). Works on ScanResult.named, so
 * strings are `''` and quoted names are spelled out.
 *
 * Each bracket level has its own FROM-list flag. A `(` in a FROM-list item
 * (FROM (t, u)) continues that list; any other bracket, and `[` / `{` always
 * (ON a IN ['x', 'y']), opens a level that is no FROM list until its own FROM
 * or JOIN.
 */
function literalTableSource(named: string, names: IdentifierChars, pathLike: RegExp): string | null {
  const patterns = tableSourcePattern(names);
  const fromList: boolean[] = [false];
  let expectTable = false;
  // The table position is a FROM-list item (FROM, JOIN, a list comma), not PIVOT t or SUMMARIZE t.
  let listItem = false;
  let afterTableName = false;
  let afterDot = false;
  let afterOperand = false;
  for (const token of named.matchAll(patterns.token)) {
    const text = token[0];
    // A word after a dot is a name (u.where, t.from), never a keyword; so is ſelect.
    const word = patterns.word.test(text) ? asciiUpper(text) : null;
    const wasAfterName: boolean = afterTableName;
    const wasAfterDot: boolean = afterDot;
    const wasAfterOperand: boolean = afterOperand;
    afterTableName = false;
    afterDot = false;
    afterOperand = patterns.operandEnd.test(text);
    if (text.endsWith("''")) {
      if (expectTable) return "it reads a string as a table (a file or URL); query a table, or ask for the file to be loaded";
      expectTable = false;
    } else if (text.startsWith('"') || text.startsWith('`')) {
      if (expectTable && pathLike.test(text.slice(1, -1))) return `it reads ${text} as a table (a file or URL); query a table by its name`;
      afterTableName = expectTable;
      expectTable = false;
    } else if (text === '(') {
      fromList.push(expectTable && listItem);
    } else if (text === '[' || text === '{') {
      fromList.push(false);
      expectTable = false;
    } else if (text === ')' || text === ']' || text === '}') {
      if (fromList.length > 1) fromList.pop();
      expectTable = false;
    } else if (text === ',') {
      expectTable = listItem = fromList[fromList.length - 1];
    } else if (text === '.') {
      expectTable = wasAfterName;
      afterDot = wasAfterOperand;
    } else if (text === ':' && wasAfterName && named[token.index + 1] !== ':' && named[token.index - 1] !== ':') {
      // A prefix alias: src: 'x.csv' reads the file as src.
      expectTable = true;
    } else if (word && !wasAfterDot && TABLE_POSITION.has(word)) {
      if (word === 'FROM' || word === 'JOIN') fromList[fromList.length - 1] = true;
      expectTable = true;
      listItem = word === 'FROM' || word === 'JOIN';
    } else if (word && !wasAfterDot && KEEPS_TABLE_POSITION.has(word)) {
      // LATERAL (...) and ONLY t keep the table position.
    } else {
      if (word && !wasAfterDot && (ENDS_FROM_LIST.has(word) || (word === 'VALUES' && expectTable))) {
        fromList[fromList.length - 1] = false;
      }
      afterTableName = expectTable && word !== null;
      expectTable = false;
    }
  }
  return null;
}

// A blocked name, then any of the dialect's spaces (DuckDB's U+200B, BigQuery's \b), then `(`.
function functionPattern(dialect: Dialect): RegExp | null {
  if (!functionPatterns.has(dialect)) {
    const names = dialect.lex.identifier;
    functionPatterns.set(
      dialect,
      dialect.blockedFunctions.length > 0
        ? new RegExp(withDialectSpaces(`(?:^|[^${names.part}])(${dialect.blockedFunctions.join('|')})\\s*\\(`, names), 'iu')
        : null,
    );
  }
  return functionPatterns.get(dialect)!;
}

function isReadOnlyAst(node: unknown): boolean {
  const n = node as { type?: string; into?: { position?: string | null } } | null;
  if (!n || n.type !== 'select') return false;
  return !n.into?.position;
}

/** Whether `sql` is one read-only statement in `dialect`, and if not, why. */
export function checkReadOnlySql(sql: string, dialect: Dialect, { quiet = false }: { quiet?: boolean } = {}): ReadOnlyVerdict {
  const scanned = scanSqlWithVariants(sql, dialect.lex, dialect.lexVariants);
  if (!scanned.ok) return { ok: false, reason: scanned.reason };
  const { scan, readings } = scanned;

  const blank = dialect.trimmedStatements ? (s: string) => s.trim() === '' : (s: string) => isBlank(s, dialect.lex.identifier);
  const statements = scan.masked.split(';').filter((s) => !blank(s));
  if (statements.length === 0) return { ok: false, reason: 'it is empty' };
  if (statements.length > 1) return { ok: false, reason: 'it holds more than one statement' };

  const statement = statements[0].toUpperCase();
  const first = leadingWord(statements[0], dialect.lex.identifier);
  if (first && dialect.trimmedStatements && !asciiUpper(statements[0].trim()).startsWith(first)) {
    return { ok: false, reason: `it has something before ${first}; start the statement with ${first}, without a parenthesis or a zero-width space before it` };
  }
  if (!first || !dialect.allowedStarts.includes(first)) {
    return { ok: false, reason: `it starts with ${first ?? 'something other than a keyword'}; it must start with ${dialect.allowedStarts.join(', ')}` };
  }

  const text = (dialect.allowedKeywordUses ?? []).reduce((t, use) => t.replace(use, (word) => ' '.repeat(word.length)), keywordText(statement, dialect));
  const keyword = keywordPattern(dialect).exec(text);
  if (keyword) return { ok: false, reason: `it uses ${keyword[2] ?? keyword[3]}` };
  for (const pattern of dialect.blockedPatterns) {
    const match = pattern.exec(statement);
    if (match) return { ok: false, reason: `it uses ${match[0].replace(/\s+/g, ' ')}` };
  }
  // Readings share the masked text but can differ in what a quoted name is
  // (MySQL "get_lock"(...) under ANSI_QUOTES): every reading must pass.
  for (const reading of readings) {
    const fn = functionPattern(dialect)?.exec(reading.unquoted);
    if (fn) return { ok: false, reason: `it calls ${fn[1]}(), which is not allowed` };
    const named = reading.named.toUpperCase();
    for (const pattern of dialect.blockedNamePatterns ?? []) {
      const match = pattern.exec(named);
      if (match) return { ok: false, reason: `it uses ${match[0].replace(/\s+/g, ' ')}` };
    }
    const source = dialect.literalTableSources ? literalTableSource(reading.named, dialect.lex.identifier, dialect.quotedTablePath ?? PATH_LIKE) : null;
    if (source) return { ok: false, reason: source };
  }

  if (dialect.grammar && !PARSER_SKIP.has(first)) {
    try {
      const ast = PARSERS[dialect.grammar].astify(dialect.parserText?.(sql, scan) ?? scan.parseable, { database: dialect.grammar });
      const list = Array.isArray(ast) ? ast : [ast];
      if (list.length !== 1 || !list.every(isReadOnlyAst)) return { ok: false, reason: 'it is not a SELECT' };
    } catch {
      // No SQL or parser message in the log: either can quote the query's literals.
      if (!quiet) console.warn(`[checkReadOnlySql] ${dialect.name}: the parser can't read this statement; checked by layers 1-3 only`);
    }
  }

  return { ok: true, scan };
}

/** The scan of `sql` when it is one read-only statement; throws SqlRefusedError otherwise. */
export function assertReadOnlySql(sql: string, dialect: Dialect): ScanResult {
  const verdict = checkReadOnlySql(sql, dialect);
  if (!verdict.ok) throw new SqlRefusedError(verdict.reason);
  return verdict.scan;
}
