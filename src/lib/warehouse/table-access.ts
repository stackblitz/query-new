import type { ProfileRole } from '@/lib/db/schema';
import { orgConnections } from '@/lib/org-config/connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import type { OrgYaml, TABLE_ACCESS_ROLES } from '@/lib/org-config/schema';
import { parseTablePattern, type TablePatternPart } from '@/lib/org-config/table-access-pattern';
import { connectionDialect } from './dialect-hints';
import { DIALECTS, foldUnquotedName, type Dialect } from './dialects';
import { QueryRefusedError } from './query-errors';
import { hasUncertainSpace, leadingWord, scanSqlWithVariants } from './sql-lexer';
import type { SqlDialect } from './types';

// Table access by role: org config's tableAccess rules say which
// tables each org role may read, and every query run for someone (withQueryLog,
// query-log.ts) is checked against them before it reaches the database. Like
// the read-only guard (read-only.ts) this is defence in depth: the warehouse
// role's grants stay the boundary, as the app runs every query as one service
// user.
//
// The tables a query reads are found with the dialect's lexer
// (scanSqlWithVariants) rather than a regex over the raw text, so a comment, a
// string or a quoted name can't hide or fake one: every name in a table position
// (after FROM, JOIN, a comma in a FROM list, TABLE, PIVOT / UNPIVOT / SUMMARIZE,
// DESCRIBE, SEMANTIC_VIEW( and ClickHouse's IN) is read as a dotted chain of
// names, CTE names in their scope excepted. A FROM list ends for sure only at a
// clause no operand can start; after any other clause word a comma reopens it
// (FromList), so a column named like a clause word can't hide a table. For a role a rule restricts, a query
// whose tables can't all be told fails closed: a table named by a string or a
// variable (TABLE('...'), a stage), a function that reads a table by a name the
// check can't follow (RESULT_SCAN, TO_QUERY, table_to_xml, merge, ...), SQL the
// lexer can't read, or a name whose database or schema the connection doesn't
// settle while a rule could deny it.

/** An org role a rule can name: PROFILE_ROLES (src/lib/db/schema.ts). */
type TableAccessRole = (typeof TABLE_ACCESS_ROLES)[number];
// The two lists must agree: a role only one of them has would be unrestrictable or unknown.
const sameRoles: [TableAccessRole, ProfileRole] extends [ProfileRole, TableAccessRole] ? true : never = true;
void sameRoles;

export interface TableAccessRule {
  roles: readonly ProfileRole[];
  /** Unset: every connection. */
  connections?: readonly string[];
  allow?: readonly string[];
  deny: readonly string[];
}

/** A refusal by tableAccess, with the table and role. A QueryRefusedError, so query logging and input-error classification treat it as the read-only guard's. */
export class TableAccessRefusedError extends QueryRefusedError {
  constructor(readonly reason: string) {
    super();
    this.name = 'TableAccessRefusedError';
    this.message = `Table access refused: ${reason}`;
  }
}

/** Where a connection resolves a name that leaves out its database or schema. */
export interface ConnectionNames {
  id: string;
  dialect: SqlDialect;
  /** The database (catalog, project) of a name without one: '' when it isn't known; null where the engine names nothing above the schema (MySQL, ClickHouse). */
  database: string | null;
  /** The schema (dataset; MySQL and ClickHouse: database) of a bare name: '' when it isn't known. */
  schema: string;
}

/** A table a query reads: its name parts as the engine names them (unquoted ones folded), and as written. */
export interface TableRef {
  parts: string[];
  text: string;
  /** Read as a table only because a comma follows this word, which may be a column in a join condition rather than the clause it reads as (FromList). */
  after?: string;
}

export type TableRefScan = { ok: true; refs: TableRef[] } | { ok: false; reason: string };

// ── Finding the tables ──────────────────────────────────────────

type NameToken = { kind: 'name'; value: string; text: string; quoted: boolean; word: string | null };
type Token = NameToken | { kind: 'string' } | { kind: 'number' } | { kind: 'punct'; value: string };

const tokenPatterns = new WeakMap<Dialect, { token: RegExp; word: RegExp }>();

function tokenPattern(dialect: Dialect) {
  let patterns = tokenPatterns.get(dialect);
  if (!patterns) {
    const { start, part, space } = dialect.lex.identifier;
    // BigQuery takes unquoted dashes in a path (my-project.dataset.table).
    const word = dialect.name === 'bigquery' ? `[${start}][${part}]*(?:-[${part}]+)*` : `[${start}][${part}]*`;
    patterns = {
      // ScanResult.named spells every string '' and keeps quoted names with their quotes.
      // A number is one token as the engines lex it (1.e5, DuckDB's 1_000), so 1_000FROM is a number and then FROM.
      token: new RegExp(['"(?:[^"]|"")*"', '`(?:[^`]|``)*`', "''", word, '\\d+(?:_\\d+)*(?:\\.(?:\\d+(?:_\\d+)*)?)?(?:[Ee][+-]?\\d+(?:_\\d+)*)?', `[^${space}]`].join('|'), 'gu'),
      word: new RegExp(`^(?:${word})$`, 'u'),
    };
    tokenPatterns.set(dialect, patterns);
  }
  return patterns;
}

function tokenize(named: string, dialect: Dialect): Token[] {
  const { token, word } = tokenPattern(dialect);
  const tokens: Token[] = [];
  for (const [text] of named.matchAll(token)) {
    const quote = text[0];
    if ((quote === '"' || quote === '`') && text.length > 1) {
      tokens.push({ kind: 'name', value: text.slice(1, -1).replaceAll(quote + quote, quote), text, quoted: true, word: null });
    } else if (text === "''") {
      tokens.push({ kind: 'string' });
    } else if (word.test(text)) {
      tokens.push({ kind: 'name', value: foldUnquotedName(dialect.name, text), text, quoted: false, word: text.replace(/[a-z]/g, (c) => c.toUpperCase()) });
    } else if (/^\d/.test(text)) {
      tokens.push({ kind: 'number' });
    } else {
      tokens.push({ kind: 'punct', value: text });
    }
  }
  return tokens;
}

const isPunct = (token: Token | undefined, value: string) => token?.kind === 'punct' && token.value === value;
const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const isOpener = (token: Token | undefined) => token?.kind === 'punct' && OPENERS.has(token.value);
const isCloser = (token: Token | undefined) => token?.kind === 'punct' && CLOSERS.has(token.value);
const wordOf = (token: Token | undefined) => (token?.kind === 'name' ? token.word : null);

/** Index of the bracket that closes the one opened at `open`; -1 when none does. */
function closingBracket(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isOpener(tokens[i])) depth++;
    else if (isCloser(tokens[i]) && --depth === 0) return i;
  }
  return -1;
}

/** Index of the bracket that closes the level `at` is in; tokens.length at the top level. */
function levelEnd(tokens: Token[], at: number): number {
  let depth = 0;
  for (let i = at; i < tokens.length; i++) {
    if (isOpener(tokens[i])) depth++;
    else if (isCloser(tokens[i]) && --depth < 0) return i;
  }
  return tokens.length;
}

interface Cte {
  name: NameToken;
  /** Names after this index see the CTE: after its body, after its name in WITH RECURSIVE, or after its UNION ALL in Snowflake's implicit recursion. */
  from: number;
  /** ...and before this one: the end of the bracket level its WITH is in. */
  to: number;
}

/** The CTEs of every WITH list: name [(columns)] AS [NOT] [MATERIALIZED] (body), comma-separated. */
function cteDeclarations(tokens: Token[], dialect: Dialect): Cte[] {
  const ctes: Cte[] = [];
  tokens.forEach((token, w) => {
    if (wordOf(token) !== 'WITH' || isPunct(tokens[w - 1], '.')) return;
    let j = w + 1;
    const recursive = wordOf(tokens[j]) === 'RECURSIVE';
    if (recursive) j++;
    const to = levelEnd(tokens, w);
    for (;;) {
      const name = tokens[j];
      if (name?.kind !== 'name') return;
      let k = j + 1;
      const columns = isPunct(tokens[k], '(');
      if (columns) {
        const close = closingBracket(tokens, k);
        if (close < 0) return;
        k = close + 1;
      }
      if (wordOf(tokens[k]) !== 'AS') return;
      k++;
      if (wordOf(tokens[k]) === 'NOT') k++;
      if (wordOf(tokens[k]) === 'MATERIALIZED') k++;
      if (!isPunct(tokens[k], '(')) return;
      const bodyEnd = closingBracket(tokens, k);
      if (bodyEnd < 0) return;
      // Snowflake: a CTE is recursive without RECURSIVE, and then has a column list and anchor UNION ALL recursive
      // clause. Only the recursive clause sees it: a name in the anchor or a plain body is still the table. With more
      // set operators which branches are the anchor can't be told, so the CTE keeps its plain scope there.
      const implicit = !recursive && columns && dialect.name === 'snowflake' ? recursiveClauseStart(tokens, k, bodyEnd) : -1;
      ctes.push({ name, from: recursive ? j : implicit >= 0 ? implicit : bodyEnd, to });
      if (!isPunct(tokens[bodyEnd + 1], ',')) return;
      j = bodyEnd + 2;
    }
  });
  return ctes;
}

const SET_OPERATORS = new Set(['UNION', 'INTERSECT', 'EXCEPT', 'MINUS']);

/** Index of the UNION ALL directly inside the brackets at open..close when it is their only set operator; else -1. */
function recursiveClauseStart(tokens: Token[], open: number, close: number): number {
  let depth = 0;
  const operators: number[] = [];
  for (let i = open + 1; i < close; i++) {
    if (isOpener(tokens[i])) depth++;
    else if (isCloser(tokens[i])) depth--;
    else if (depth === 0 && SET_OPERATORS.has(wordOf(tokens[i]) ?? '')) operators.push(i);
  }
  if (operators.length !== 1) return -1;
  const [at] = operators;
  // UNION ALL BY NAME is another operator: not the documented recursive form.
  return wordOf(tokens[at]) === 'UNION' && wordOf(tokens[at + 1]) === 'ALL' && wordOf(tokens[at + 2]) !== 'BY' ? at : -1;
}

// Words that end a FROM list at their bracket level (endsFromList, clauseEnd).
const ENDS_FROM_LIST = new Set([
  'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'SELECT', 'UNION', 'INTERSECT',
  'EXCEPT', 'MINUS', 'PREWHERE', 'CONNECT', 'START', 'SORT', 'DISTRIBUTE', 'CLUSTER',
]);
// ...followed by BY, a clause no operand can be: no operator is BY.
const BY_CLAUSES = new Set(['GROUP', 'ORDER', 'SORT', 'DISTRIBUTE', 'CLUSTER']);
// Words a set operation's SELECT or VALUES comes right after: UNION ALL SELECT, UNION ALL BY NAME SELECT.
const SET_OPERATION_WORDS = new Set([...SET_OPERATORS, 'ALL', 'DISTINCT', 'NAME', 'CORRESPONDING']);

type CommaTest = (tokens: Token[], at: number) => boolean;
/**
 * Where a bracket level is in a FROM list. While it is open a comma adds a table. Once a clause word ends it, a comma
 * adds one again unless that clause takes the comma (`comma`, given the index of the word or of the comma):
 * - A clause no FROM list holds, which no operand can be either (GROUP BY, LIMIT 5, SETTINGS k = v, a set operation's
 *   SELECT), is `certain`: the list is over. It takes the commas its clause has (GROUP BY a, b; LIMIT 5, 10; SETTINGS
 *   k = 1, j = 2), and a later uncertain word doesn't undo it.
 * - Any other ending word takes no comma: its clause has none (WHERE, START WITH, OFFSET, UNION), or it may be a
 *   column in a join condition next to an operator isOperand doesn't know (ON a.t AT TIME ZONE start ISNULL, t). A
 *   comma after it shows the list went on, so the name after it is read as a table. Valid SQL has no such comma, so
 *   this refuses nothing that runs; what can't be read there as a table name refuses (couldntVerify).
 * - VALUES rows take a comma before a row; anything else at their level after them resumes `rows`.
 */
type FromList = { state: 'none' | 'open' } | EndedList;
type EndedList = { state: 'ended'; word: string; certain: boolean; comma: CommaTest; rows?: FromList };
const NO_LIST: FromList = { state: 'none' };
const OPEN_LIST: FromList = { state: 'open' };
const anyComma: CommaTest = () => true;
const noComma: CommaTest = () => false;
// MySQL's names may start with a digit, so its lexer pattern reads 5 as one: a name of only digits is a number.
const isNumber = (token: Token | undefined) => token?.kind === 'number' || (token?.kind === 'name' && !token.quoted && /^\d+$/.test(token.text));
const signedNumberAt = (tokens: Token[], j: number) => isNumber(tokens[j]) || ((isPunct(tokens[j], '-') || isPunct(tokens[j], '+')) && isNumber(tokens[j + 1]));
// LIMIT 5, 10; ClickHouse's LIMIT -10, -5.
const numberComma: CommaTest = (tokens, at) => signedNumberAt(tokens, at + 1);
// ClickHouse's SETTINGS k = 1, j = 2.
const settingComma: CommaTest = (tokens, at) => tokens[at + 1]?.kind === 'name' && isPunct(tokens[at + 2], '=');
// WINDOW w AS (...), v AS (...).
const windowComma: CommaTest = (tokens, at) => tokens[at + 1]?.kind === 'name' && wordOf(tokens[at + 2]) === 'AS' && isPunct(tokens[at + 3], '(');
// VALUES (1), (2); MySQL's VALUES ROW(1), ROW(2).
const rowComma: CommaTest = (tokens, at) => isPunct(tokens[at + 1], '(') || (wordOf(tokens[at + 1]) === 'ROW' && isPunct(tokens[at + 2], '('));
const couldntVerify = (word: string) =>
  `couldn't verify table access for this query: a comma after ${word} may add a table to a FROM list (${word} may be a column in a join condition), and what follows it isn't a table name. Rewrite it with explicit JOINs`;
// What can follow a table's alias in a FROM list.
const ALIAS_FOLLOWERS = new Set([
  'ON', 'USING', 'AS', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'NATURAL', 'ASOF', 'ANY', 'ALL', 'GLOBAL',
  'SEMI', 'ANTI', 'POSITIONAL', 'STRAIGHT_JOIN', 'LATERAL', 'PASTE', 'ARRAY', 'TABLESAMPLE', 'SAMPLE',
]);
// A list-ending word right after one of these words is an operand, a column in an expression: ON settings = b.x,
// AND start > 0, INTERVAL start DAY, USING start. No clause starts there. So is one right after punctuation (afterOperator).
const OPERAND_AFTER = new Set([
  'ON', 'USING', 'AND', 'OR', 'XOR', 'NOT', 'BETWEEN', 'LIKE', 'ILIKE', 'RLIKE', 'REGEXP', 'GLOB', 'SIMILAR', 'TO', 'ESCAPE', 'CASE',
  'WHEN', 'THEN', 'ELSE', 'FROM', 'INTERVAL', 'MOD', 'DIV',
]);
// Dialects where ? is an operator (ClickHouse's ternary, Postgres's jsonb ?), not a bind that ends an operand.
const QUESTION_OPERATOR = new Set<SqlDialect>(['clickhouse', 'postgres']);
// ...and so is one right before these: no clause word but SELECT and LIMIT is followed by one (start IS NULL,
// settings['k'] = 1, SELECT -x, ClickHouse's LIMIT -1). Not a single : (LIMIT :1, a bind); :: is a cast.
const OPERAND_BEFORE = new Set(['AND', 'OR', 'XOR', 'IS', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'RLIKE', 'REGEXP', 'GLOB', 'SIMILAR']);
const OPERATORS_AFTER = new Set(['=', '<', '>', '!', '+', '-', '*', '/', '%', '|', '&', '^', '[']);
const CLAUSES_BEFORE_SIGN = new Set(['SELECT', 'LIMIT']);
// FROM (and ClickHouse's IN) inside these calls is syntax, not a table: EXTRACT(YEAR FROM d), POSITION('a' IN s).
const FROM_KEYWORD_FUNCTIONS = new Set(['EXTRACT', 'TRIM', 'SUBSTRING', 'SUBSTR', 'POSITION', 'OVERLAY', 'DATE_PART']);
// A table position goes on past these: FROM LATERAL (...), FROM ONLY t.
const KEEPS_POSITION = new Set(['LATERAL', 'ONLY']);
// ...and past these after a leading DESCRIBE: DESCRIBE TABLE EXTENDED t, DESCRIBE SEMANTIC VIEW v.
const DESCRIBE_KEEPS = new Set(['VIEW', 'EXTENDED', 'FORMATTED', 'DETAIL', 'HISTORY', 'QUERY', 'SEMANTIC', 'MATERIALIZED', 'DYNAMIC', 'EXTERNAL', 'ICEBERG', 'HYBRID']);
// Words in a table position that start no table but a query or clause, handled as anywhere else: FROM (VALUES ...),
// FROM (SELECT ...), FROM (WITH ...), DuckDB's FROM (FROM t).
const NOT_TABLES = new Set(['VALUES', 'SELECT', 'WITH', 'FROM', 'JOIN', 'STRAIGHT_JOIN']);
// Statement-level PIVOT t / UNPIVOT t / SUMMARIZE t (DuckDB); followed by ( they are clauses or wrap a query.
const STATEMENT_TABLE_WORDS = new Set(['PIVOT', 'UNPIVOT', 'SUMMARIZE']);

// Functions that read a table (or a query's result) named by an argument the check can't follow.
const TABLE_BY_NAME_FUNCTIONS: Partial<Record<SqlDialect, RegExp>> = {
  // RESULT_SCAN reads any earlier query's result, another user's included: the app runs as one service user.
  snowflake: /^(?:RESULT_SCAN|TO_QUERY|IDENTIFIER)$/,
  databricks: /^(?:TRY_)?(?:TABLE_CHANGES|IDENTIFIER)$/,
  postgres: /^(?:TABLE|SCHEMA|DATABASE|QUERY|CURSOR)_TO_XML\w*$/,
  redshift: /^(?:TABLE|SCHEMA|DATABASE|QUERY|CURSOR)_TO_XML\w*$/,
  clickhouse: /^(?:MERGE|LOOP|DICTIONARY|DICTGET\w*|DICT_GET\w*|JOINGET\w*|MERGETREE\w*|REMOTE\w*|CLUSTER\w*|VIEWIFPERMITTED)$/,
  duckdb: /^(?:QUERY|QUERY_TABLE)$/,
};

interface Position {
  keyword: string;
  /** After a comma that reopened a FROM list ended by this word (FromList). */
  unsure?: string;
  /** After a leading DESCRIBE (or ClickHouse's EXISTS): goes on past TABLE and DESCRIBE_KEEPS. */
  describe?: true;
  /** A FROM-list item: a ( continues the position, and opens a FROM list. */
  list: boolean;
  /** Anything but a name ends it quietly (ClickHouse's x IN (1, 2), TABLE(FLATTEN(...))). */
  optional: boolean;
}

/**
 * Every table `sql` reads in `dialect` (once per name as the engine names
 * it), or why they can't all be told, under every lexer reading of the dialect
 * (MySQL's "..." as a name or a string). SHOW reads only metadata: none.
 */
export function accessedTables(sql: string, dialect: Dialect): TableRefScan {
  const scanned = scanSqlWithVariants(sql, dialect.lex, dialect.lexVariants);
  if (!scanned.ok) return { ok: false, reason: `the SQL can't be read: ${scanned.reason}` };
  const first = leadingWord(scanned.scan.masked, dialect.lex.identifier);
  if (first === 'SHOW') return { ok: true, refs: [] };
  if (hasUncertainSpace(scanned.scan.masked, dialect.lex.identifier)) {
    return { ok: false, reason: `it has a non-ASCII character outside quotes, which ${dialect.label} may read as part of a name: quote that name` };
  }
  const seen = new Map<string, TableRef>();
  for (const reading of scanned.readings) {
    const found = tablesIn(tokenize(reading.named, dialect), dialect, first);
    if (!found.ok) return found;
    for (const ref of found.refs) seen.set(JSON.stringify(ref.parts), ref);
  }
  return { ok: true, refs: [...seen.values()] };
}

function tablesIn(tokens: Token[], dialect: Dialect, first: string | undefined): TableRefScan {
  const refs: TableRef[] = [];
  const ctes = cteDeclarations(tokens, dialect);
  const byName = TABLE_BY_NAME_FUNCTIONS[dialect.name];
  const levels: { list: FromList; call: string | null }[] = [{ list: NO_LIST, call: null }];
  const level = () => levels[levels.length - 1];
  const unresolvable = (reason: string): TableRefScan => ({ ok: false, reason });
  // DESCRIBE t, ClickHouse's EXISTS t: the first name after the statement's first word is a table.
  let describing = first === 'DESCRIBE' || first === 'DESC' || (first === 'EXISTS' && dialect.name === 'clickhouse');
  let position: Position | null = null;
  let prevWord: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const inPosition = position !== null;
    // A word next to a dot is a name (t.from, qualify.id), never a keyword; a quoted name is never one.
    const word = isPunct(tokens[i - 1], '.') || isPunct(tokens[i + 1], '.') ? null : wordOf(token);

    // Tested by the name as written, quoted or not: Postgres folds "table_to_xml" to the same built-in.
    if (token.kind === 'name' && byName?.test(token.value.toUpperCase()) && isPunct(tokens[i + 1], '(')) {
      return unresolvable(`it calls ${token.text}(), which reads a table by a name the check can't follow`);
    }
    if (describing && word === first) {
      describing = false;
      position = { keyword: first!, describe: true, list: false, optional: true };
      prevWord = word;
      continue;
    }

    if (position) {
      const at: Position = position;
      position = null;
      if (isPunct(token, '(')) {
        if (at.keyword === 'TABLE') {
          // TABLE(<string | variable | bind>) names its table at run time; TABLE(fn(...)) wraps a table function.
          const arg = tokens[i + 1];
          if (arg?.kind === 'string' || (arg?.kind === 'punct' && '$:?@'.includes(arg.value))) {
            return unresolvable('it names a table with TABLE() and a string or variable: name the table itself');
          }
          levels.push({ list: NO_LIST, call: 'TABLE' });
          position = { keyword: 'TABLE(', list: false, optional: true };
        } else {
          levels.push({ list: at.list ? OPEN_LIST : NO_LIST, call: null });
          // FROM ((a JOIN b)), FROM (SELECT ...): the position goes on inside.
          if (at.list) position = at;
        }
        prevWord = null;
        continue;
      }
      if (word && (KEEPS_POSITION.has(word) || (at.describe && (word === 'TABLE' || DESCRIBE_KEEPS.has(word))))) {
        position = at;
        prevWord = word;
        continue;
      }
      if (word === 'TABLE') {
        position = { keyword: 'TABLE', list: false, optional: false };
        prevWord = word;
        continue;
      }
      if (token.kind === 'name' && word && STATEMENT_TABLE_WORDS.has(word)) {
        // DuckDB's FROM (PIVOT t ...): t is read below. The word may also be a table's own name: read as one too.
        refs.push({ parts: [token.value], text: token.text });
      } else if (token.kind === 'name' && !(word && NOT_TABLES.has(word))) {
        const { parts, text, next } = chainAt(tokens, i, dialect);
        // A table function by a bare name (FLATTEN, generate_series, UNNEST) reads no table; a qualified one is
        // checked as one (INFORMATION_SCHEMA.QUERY_HISTORY()).
        if (!isPunct(tokens[next], '(') || parts.length > 1) {
          // pg_catalog.table_to_xml(...): a qualified call to one of them is read here, not as a table.
          if (isPunct(tokens[next], '(') && byName?.test(parts[parts.length - 1].toUpperCase())) {
            return unresolvable(`it calls ${text}(), which reads a table by a name the check can't follow`);
          }
          if (parts.some((p) => /[/:\\]/.test(p))) return unresolvable(`it reads ${text}, a path rather than a table name`);
          if (dialect.name === 'bigquery' && parts.some((p) => p.includes('*'))) return unresolvable(`it reads ${text}, a wildcard table: name each table`);
          const bare = parts.length === 1;
          const dual = bare && !token.quoted && (dialect.name === 'mysql' || dialect.name === 'mariadb') && token.word === 'DUAL';
          if (!dual && !(bare && shadowed(ctes, i, token, dialect))) refs.push(at.unsure ? { parts, text, after: at.unsure } : { parts, text });
        }
        prevWord = null;
        i = next - 1;
        continue;
      }
      // FROM (SELECT ...), FROM (WITH ...): the bracket holds a query, not a FROM list.
      if (word && NOT_TABLES.has(word) && at.list && isPunct(tokens[i - 1], '(')) level().list = NO_LIST;
      if (!at.optional && !word && !isCloser(token)) {
        if (at.unsure) return unresolvable(couldntVerify(at.unsure));
        if (token.kind === 'string') return unresolvable(`it reads a string after ${at.keyword} as a table`);
        if (isPunct(token, '@')) return unresolvable(`it reads a stage after ${at.keyword}: query a table`);
        if (token.kind === 'punct' && '$:?'.includes(token.value)) return unresolvable(`it names a table with a variable or bind after ${at.keyword}`);
        return unresolvable(`it reads something other than a table name after ${at.keyword}`);
      }
      // Anything else ends the position, and counts as itself below.
    }

    const here = level();
    // Past VALUES rows: FROM VALUES (1), (2) AS v, t. Not MySQL's VALUES ROW(1): elsewhere ROW is an alias (VALUES (1) row, t).
    const mysqlRow = word === 'ROW' && (dialect.name === 'mysql' || dialect.name === 'mariadb') && isPunct(tokens[i + 1], '(');
    if (here.list.state === 'ended' && here.list.rows && !isOpener(token) && !isCloser(token) && !isPunct(token, ',') && !mysqlRow) {
      here.list = here.list.rows;
    }
    if (isOpener(token)) {
      const call = wordOf(tokens[i - 1]);
      levels.push({ list: NO_LIST, call });
      if (isPunct(token, '(') && call === 'SEMANTIC_VIEW') position = { keyword: 'SEMANTIC_VIEW(', list: false, optional: false };
    } else if (isCloser(token)) {
      if (levels.length > 1) levels.pop();
    } else if (isPunct(token, ',')) {
      const list = here.list;
      if (list.state === 'open') {
        position = { keyword: 'a comma in a FROM list', list: true, optional: false };
      } else if (list.state === 'ended' && !list.comma(tokens, i)) {
        here.list = OPEN_LIST;
        position = { keyword: `a comma after ${list.word}`, unsure: list.word, list: true, optional: false };
      }
    } else if (isPunct(token, ';')) {
      here.list = NO_LIST;
    } else if (dialect.name === 'bigquery' && isPunct(token, '|') && isPunct(tokens[i + 1], '>')) {
      // A pipe operator (|> SELECT a, b) ends the query before it: no expression has |>.
      if (here.list.state !== 'none') here.list = { state: 'ended', word: '|>', certain: true, comma: anyComma };
    } else if (word === 'FROM') {
      // Not IS [NOT] DISTINCT FROM; SELECT DISTINCT FROM t (Postgres takes an empty select list) is a table.
      const isDistinctFrom = prevWord === 'DISTINCT' && ['IS', 'NOT'].includes(wordOf(tokens[i - 2]) ?? '');
      if (!FROM_KEYWORD_FUNCTIONS.has(level().call ?? '') && !isDistinctFrom) {
        here.list = OPEN_LIST;
        position = { keyword: 'FROM', list: true, optional: false };
      }
    } else if (word === 'JOIN' || word === 'STRAIGHT_JOIN') {
      // ClickHouse's ARRAY JOIN arr unnests a column, and the arrays it lists are no FROM list. Not FROM a AS array JOIN t,
      // nor an array that may be an operand (ON a.k = array JOIN t): read as a plain JOIN, it only adds a table to check.
      if (dialect.name === 'clickhouse' && prevWord === 'ARRAY' && wordOf(tokens[i - 2]) !== 'AS' && !isOperand(tokens, i - 1, dialect)) {
        here.list = { state: 'ended', word: 'ARRAY JOIN', certain: true, comma: anyComma };
      } else {
        here.list = OPEN_LIST;
        position = { keyword: word, list: true, optional: false };
      }
    } else if (word === 'TABLE') {
      position = { keyword: 'TABLE', list: false, optional: false };
    } else if (word && STATEMENT_TABLE_WORDS.has(word) && !isPunct(tokens[i + 1], '(')) {
      position = { keyword: word, list: false, optional: false };
    } else if (word === 'IN' && dialect.name === 'clickhouse' && !FROM_KEYWORD_FUNCTIONS.has(level().call ?? '')) {
      // ClickHouse reads x IN t as x IN (SELECT * FROM t).
      position = { keyword: 'IN', list: false, optional: true };
    } else if (word === 'VALUES') {
      // FROM VALUES (1), (2) AS v (Snowflake, DuckDB) is a FROM item; UNION ALL VALUES (1), (2) a query. Elsewhere VALUES
      // may be a column (Postgres): it ends nothing.
      const list = here.list;
      if (list.state !== 'none' && (inPosition || SET_OPERATION_WORDS.has(prevWord ?? ''))) {
        here.list = { state: 'ended', word, certain: true, comma: rowComma, rows: inPosition ? OPEN_LIST : list };
      }
    } else if (word === 'BY' && here.list.state === 'ended' && here.list.word === 'LIMIT' && isNumber(tokens[i - 1])) {
      // ClickHouse's LIMIT n [OFFSET m] BY a, b.
      here.list = { ...here.list, comma: anyComma };
    } else if (word) {
      const ended = clauseEnd(word, tokens, i, prevWord, dialect);
      const list = here.list;
      if (ended && (list.state === 'open' || (list.state === 'ended' && (ended.certain || !list.certain)))) here.list = ended;
    }
    prevWord = word;
  }
  return { ok: true, refs };
}

/**
 * Whether a word ends the FROM list it is in. Not GROUP or ORDER without BY, nor BigQuery's UNNEST(...) WITH OFFSET.
 * Nor a word followed by what follows a table's alias: Postgres takes FROM a qualify, b, as most of these words are
 * reserved only in some engines. Read as an alias, the list goes on, so a table after it is still found. A word right
 * after AS is always an alias: FROM a AS start TABLESAMPLE ..., b. Nor ClickHouse's SAMPLE k OFFSET m: FROM a SAMPLE 0.1
 * OFFSET 0.5, b. ClickHouse's SETTINGS k = v, ... ends one too: its parser takes no unquoted SETTINGS as an alias without AS.
 * Nor a word that is an operand (isOperand): FROM a JOIN b ON settings = b.x, c. A true here may still be wrong for an
 * operand next to an operator isOperand doesn't know: clauseEnd says how sure it is, and FromList what a comma then does.
 */
function endsFromList(word: string, tokens: Token[], at: number, prevWord: string | null, dialect: Dialect): boolean {
  const ends = ENDS_FROM_LIST.has(word) || (word === 'SETTINGS' && dialect.name === 'clickhouse');
  if (!ends || prevWord === 'AS') return false;
  const next = tokens[at + 1];
  // No operand is followed by BY. MySQL's index hint USE INDEX FOR ORDER BY (i) is part of a FROM item, not a clause.
  if (BY_CLAUSES.has(word)) return wordOf(next) === 'BY' && prevWord !== 'FOR';
  // A set operation's SELECT, whatever its list starts with: UNION ALL SELECT (1), 2; UNION SELECT ALL 1, 2.
  if (word === 'SELECT' && certainSelect(prevWord, dialect)) return true;
  if (isOperand(tokens, at, dialect)) return false;
  if (word === 'OFFSET' && (prevWord === 'WITH' || followsSample(tokens, at))) return false;
  const nextWord = wordOf(next);
  return !(isPunct(next, ',') || isPunct(next, '(') || (nextWord !== null && ALIAS_FOLLOWERS.has(nextWord)));
}

/**
 * How the word at `at` ends a FROM list (FromList), or null when it doesn't (endsFromList). Certain only for a clause no
 * operand can start: a word before BY, a SELECT after a set operator (DuckDB reserves it, and takes FROM t SELECT a, b),
 * LIMIT before a number, WINDOW w AS (, SETTINGS k =. Each then takes only the commas its clause has.
 */
function clauseEnd(word: string, tokens: Token[], at: number, prevWord: string | null, dialect: Dialect): EndedList | null {
  if (!endsFromList(word, tokens, at, prevWord, dialect)) return null;
  const ended = (certain: boolean, comma: CommaTest): EndedList => ({ state: 'ended', word, certain, comma: certain ? comma : noComma });
  if (BY_CLAUSES.has(word)) return ended(true, anyComma);
  if (word === 'SELECT') return ended(certainSelect(prevWord, dialect), anyComma);
  if (word === 'LIMIT') return ended(signedNumberAt(tokens, at + 1), numberComma);
  if (word === 'WINDOW') return ended(windowComma(tokens, at), windowComma);
  if (word === 'SETTINGS') return ended(settingComma(tokens, at), settingComma);
  return ended(false, noComma);
}

/** Whether a SELECT after `prevWord` starts a query for sure: DuckDB reserves it, and takes FROM t SELECT a, b. */
const certainSelect = (prevWord: string | null, dialect: Dialect) => dialect.name === 'duckdb' || SET_OPERATION_WORDS.has(prevWord ?? '');

/** Whether the word at `at` is an operand in an expression (see OPERAND_AFTER): a true only keeps a FROM list open. */
function isOperand(tokens: Token[], at: number, dialect: Dialect): boolean {
  const prev = tokens[at - 1];
  const next = tokens[at + 1];
  if (afterOperator(tokens, at, dialect) || OPERAND_AFTER.has(wordOf(prev) ?? '')) return true;
  if (CLAUSES_BEFORE_SIGN.has(wordOf(tokens[at]) ?? '')) return false;
  const nextOperator = next?.kind === 'punct' && (OPERATORS_AFTER.has(next.value) || (next.value === ':' && isPunct(tokens[at + 2], ':')));
  return nextOperator || OPERAND_BEFORE.has(wordOf(next) ?? '');
}

/**
 * Whether punctuation that can't end an operand is right before `at`. Every operator counts, listed or not (a.v:offset,
 * b ? settings : 0), so only what ends an operand or a statement is let through: a bracket, ;, BigQuery's |>, and ?
 * where it is a bind.
 */
function afterOperator(tokens: Token[], at: number, dialect: Dialect): boolean {
  const prev = tokens[at - 1];
  if (prev?.kind !== 'punct' || OPENERS.has(prev.value) || CLOSERS.has(prev.value) || prev.value === ';') return false;
  if (prev.value === '>' && isPunct(tokens[at - 2], '|')) return false;
  return prev.value !== '?' || QUESTION_OPERATOR.has(dialect.name);
}

/**
 * Whether a SAMPLE comes anywhere before `at` at its bracket level: the OFFSET at `at` may then be the sample's
 * (SAMPLE 1/10 OFFSET 1/2), whatever the ratio is written as, a hex 0x1 the lexer reads as 0 and a name x1 included.
 * Not only the nearest word: a true here only keeps a FROM list open, so it adds tables to check and never drops one.
 */
function followsSample(tokens: Token[], at: number): boolean {
  let depth = 0;
  for (let j = at - 1; j >= 0; j--) {
    const token = tokens[j];
    if (isCloser(token)) depth++;
    else if (isOpener(token) && --depth < 0) return false;
    else if (depth === 0 && wordOf(token) === 'SAMPLE' && !isPunct(tokens[j - 1], '.')) return true;
  }
  return false;
}

/** The dotted name at `start`: its parts (an empty one for Snowflake's db..t), as written, and the index after it. */
function chainAt(tokens: Token[], start: number, dialect: Dialect): { parts: string[]; text: string; next: number } {
  const parts: string[] = [];
  const texts: string[] = [];
  const add = (token: NameToken) => {
    // BigQuery reads a quoted path as its parts: `project.dataset.table`.
    parts.push(...(token.quoted && dialect.name === 'bigquery' ? token.value.split('.') : [token.value]));
    texts.push(token.text);
  };
  add(tokens[start] as NameToken);
  let j = start + 1;
  while (isPunct(tokens[j], '.')) {
    const next = tokens[j + 1];
    if (next?.kind === 'name') {
      add(next);
      j += 2;
    } else if (isPunct(next, '.')) {
      parts.push('');
      texts.push('');
      j += 1;
    } else {
      break;
    }
  }
  return { parts, text: texts.join('.'), next: j };
}

/** Whether the bare name at `at` is a CTE in scope there. Compared as the engine names both; DuckDB's in any case. */
function shadowed(ctes: Cte[], at: number, name: NameToken, dialect: Dialect): boolean {
  const same = dialect.name === 'duckdb' ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase() : (a: string, b: string) => a === b;
  return ctes.some((cte) => at > cte.from && at < cte.to && same(cte.name.value, name.value));
}

// ── Matching the rules ──────────────────────────────────────────

const patternCache = new Map<string, TablePatternPart[] | null>();

function patternParts(pattern: string): TablePatternPart[] | null {
  if (!patternCache.has(pattern)) patternCache.set(pattern, parseTablePattern(pattern));
  return patternCache.get(pattern)!;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether a pattern part matches a resolved name part. null: a level the engine
 * doesn't have (MySQL, ClickHouse), matched by any deny part and an allow part
 * only when it is *, so REPORTING.*.* allows nothing there. '' (unknown): a deny
 * part could be it, an allow part only when it is *. Deny parts match in any case, so they refuse
 * more; allow parts as the engine resolves an unquoted name (foldUnquotedName),
 * a "quoted" one exactly, DuckDB's in any case.
 */
function partMatches(part: TablePatternPart, value: string | null, mode: 'allow' | 'deny', dialect: SqlDialect): boolean {
  if (value === null || value === '') return mode === 'deny' || (!part.quoted && part.text === '*');
  const text = part.quoted || mode === 'deny' ? part.text : foldUnquotedName(dialect, part.text);
  const source = part.quoted ? escapeRegExp(text) : text.split('*').map(escapeRegExp).join('.*');
  return new RegExp(`^${source}$`, mode === 'deny' || dialect === 'duckdb' ? 'iu' : 'u').test(value);
}

function matches(pattern: string, resolved: (string | null)[], mode: 'allow' | 'deny', dialect: SqlDialect): boolean {
  const parts = patternParts(pattern);
  // A pattern saving refuses never matches: an allow list then refuses, a deny list doesn't widen.
  return parts !== null && parts.every((part, i) => partMatches(part, resolved[i], mode, dialect));
}

/** `parts` as database, schema, table, the connection's defaults filling a name that leaves them out; null past three parts. */
export function resolveTable(parts: string[], connection: ConnectionNames): (string | null)[] | null {
  if (parts.length === 3) return parts;
  if (parts.length === 2) return [connection.database, ...parts];
  if (parts.length === 1) return [connection.database, connection.schema, parts[0]];
  return null;
}

function describeResolved(resolved: (string | null)[]): string {
  return resolved
    .filter((p): p is string => p !== null)
    .map((p) => p || '?')
    .join('.');
}

/** The rules, the role (null: no role in the org, so every rule applies) and the connection a check reads. */
export interface TableAccessPolicy {
  rules: readonly TableAccessRule[];
  role: ProfileRole | null;
  connection: ConnectionNames;
}

type Verdict = { ok: true } | { ok: false; reason: string };

/** The rules for the role on the connection: rules for other roles and connections don't apply. */
function applicableRules({ rules, role, connection }: TableAccessPolicy): TableAccessRule[] {
  return rules.filter((r) => (role === null || r.roles.includes(role)) && (!r.connections || r.connections.includes(connection.id)));
}

const whoOf = (role: ProfileRole | null) => (role ? `the ${role} role` : 'a query run for no one with a role in this org (every rule applies)');

/** What keeps the role from `resolved`: the first deny pattern it matches, or the allow list of a rule it is outside of. */
function ruleRefusal(resolved: (string | null)[], applicable: readonly TableAccessRule[], dialect: SqlDialect): { denied: string } | { allowed: string } | null {
  for (const rule of applicable) {
    const denied = rule.deny.find((p) => matches(p, resolved, 'deny', dialect));
    if (denied) return { denied };
    if (rule.allow && !rule.allow.some((p) => matches(p, resolved, 'allow', dialect))) return { allowed: rule.allow.join(', ') };
  }
  return null;
}

/**
 * Whether `sql` may run on `connection` for someone with `role` (null: no role in the org, so every
 * rule applies), and if not, why: the table, the role and the rule. Rules for other roles and connections don't apply;
 * with none that apply the SQL isn't read.
 */
export function tableAccessVerdict(sql: string, policy: TableAccessPolicy): Verdict {
  const { role, connection } = policy;
  const applicable = applicableRules(policy);
  if (applicable.length === 0) return { ok: true };
  const who = whoOf(role);
  const on = `connection "${connection.id}"`;
  const scan = accessedTables(sql, DIALECTS[connection.dialect]);
  if (!scan.ok) return { ok: false, reason: `${who} may read only some tables on ${on}, and the tables this query reads can't all be told: ${scan.reason}` };
  for (const ref of scan.refs) {
    const first = resolveTable(ref.parts, connection);
    if (!first) return { ok: false, reason: `${who} may read only some tables on ${on}, and ${ref.text} has more than three name parts` };
    // Snowflake's default SEARCH_PATH ($current, $public) reads a bare name from PUBLIC when the current schema
    // has no such table: which one it is can't be told here, so both must pass.
    const viaPublic = connection.dialect === 'snowflake' && ref.parts.length === 1 && connection.schema !== '' && connection.schema !== 'PUBLIC';
    const candidates = viaPublic ? [first, [connection.database, 'PUBLIC', ref.parts[0]]] : [first];
    for (const resolved of candidates) {
      const unknown = resolved.includes('');
      const name = describeResolved(resolved);
      const searchPath = resolved === first ? '' : `, where Snowflake's search path finds ${ref.text} when ${describeResolved(first)} doesn't exist: name it in full`;
      const qualify = `${on} sets no default database or schema to tell which table ${ref.text} is: name it in full, as DATABASE.SCHEMA.TABLE`;
      const after = ref.after
        ? ` (${ref.text} is read as a table because it follows a comma after ${ref.after}, which may be a column in a join condition rather than a clause: if it isn't a table, rewrite the query with explicit JOINs)`
        : '';
      const refusal = ruleRefusal(resolved, applicable, connection.dialect);
      if (refusal && 'denied' in refusal) {
        const { denied } = refusal;
        return { ok: false, reason: (unknown ? `${who} may not read tables matching ${denied}, and ${qualify}` : `${who} may not read ${name} on ${on} (tableAccess denies ${denied})${searchPath}`) + after };
      }
      if (refusal) {
        const { allowed } = refusal;
        return {
          ok: false,
          reason: (unknown ? `${who} may read only tables matching ${allowed}, and ${qualify}` : `${who} may not read ${name} on ${on}${searchPath}: it may read only tables matching ${allowed}`) + after,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Whether the role may see the table `table` names exactly, as a listing gives it or describe_table resolved it
 * (no catalog: the connection's database), by the rules tableAccessVerdict reads SQL with. For metadata, which names no
 * table in SQL: list_tables leaves a refused table out, describe_table refuses it.
 */
export function tableNameVerdict(table: { catalog?: string; schema: string; name: string }, policy: TableAccessPolicy): Verdict {
  const { role, connection } = policy;
  const applicable = applicableRules(policy);
  if (applicable.length === 0) return { ok: true };
  const resolved = [connection.database === null ? null : (table.catalog ?? connection.database), table.schema, table.name];
  const refusal = ruleRefusal(resolved, applicable, connection.dialect);
  if (!refusal) return { ok: true };
  const name = describeResolved(resolved);
  const on = `connection "${connection.id}"`;
  return {
    ok: false,
    reason: 'denied' in refusal ? `${whoOf(role)} may not read ${name} on ${on} (tableAccess denies ${refusal.denied})` : `${whoOf(role)} may not read ${name} on ${on}: it may read only tables matching ${refusal.allowed}`,
  };
}

// ── The org's policy ────────────────────────────────────────────

/**
 * Where connection `id` of `org` (null: the default) resolves a name that leaves out its database or
 * schema. With no connection stored, the SNOWFLAKE_* env connection, "warehouse" (W.8), in the deployment's org
 * (`deploymentEnv`): its session starts in its database, and in PUBLIC without a schema. Engines whose adapter sets
 * no session schema (Postgres and Redshift take the role's search_path, BigQuery has no default dataset) leave it
 * unknown (''), as the catalog scope does (catalog.ts).
 */
export function connectionNames(org: Partial<Pick<OrgYaml, 'connections' | 'warehouse'>>, deploymentEnv: boolean, id: string | null): ConnectionNames {
  const list = orgConnections(org);
  if (list.length === 0) {
    const database = (deploymentEnv && process.env.SNOWFLAKE_DATABASE?.trim()) || '';
    const schema = database ? process.env.SNOWFLAKE_SCHEMA?.trim() || 'PUBLIC' : '';
    return { id: id ?? LEGACY_WAREHOUSE_CONNECTION_ID, dialect: 'snowflake', database: database.toUpperCase(), schema: schema.toUpperCase() };
  }
  const connection = id ? list.find((c) => c.id === id) : list.find((c) => c.default);
  // Not configured: the query can't connect either, and nothing about its names is known.
  if (!connection) return { id: id ?? '', dialect: 'snowflake', database: '', schema: '' };
  const dialect = connectionDialect(connection.type, connection.type === 'mysql' ? connection.settings : undefined);
  const fold = (name: string | undefined) => (name ? foldUnquotedName(dialect, name) : '');
  const names = (database: string | null, schema: string | undefined): ConnectionNames => ({
    id: connection.id,
    dialect,
    database: database === null ? null : fold(database),
    schema: fold(schema),
  });
  switch (connection.type) {
    case 'snowflake':
      return names(connection.settings.database, connection.settings.schema);
    case 'databricks':
      // Statements run in the catalog and its first schema (adapters/databricks.ts target()).
      return names(connection.settings.catalog, connection.settings.schemas?.[0]);
    case 'bigquery':
      return names(connection.settings.projectId, undefined);
    case 'postgres':
    case 'redshift':
      return names(connection.settings.database, undefined);
    case 'spreadsheet':
      return names(null, 'main');
    case 'motherduck':
      // attach_mode=single: the session is in the connection's database, schema main.
      return names(connection.settings.database, 'main');
    case 'mysql':
    case 'clickhouse':
      // Sessions start in the first database (catalog.ts engineDefaults); nothing is named above it.
      return names(null, connection.settings.databases?.[0]);
  }
}

/**
 * The tableAccess policy for the user of `log` (QueryLogContext: the user whose action the query is) on its connection
 * (null: the org's default); null without rules, after one cached config read. A stored tableAccess section that
 * doesn't validate throws TableAccessRefusedError: a policy that can't be read must not lift.
 */
export async function tableAccessPolicy(log: { orgId: string; userId: string | null; connectionId: string | null }): Promise<TableAccessPolicy | null> {
  // Imported lazily, as catalog.ts does, so importing this module doesn't open the DB/LISTEN client.
  const [{ getOrgSection }, { OrgConfigError }] = await Promise.all([import('@/lib/org-config/current'), import('@/lib/org-config/loader')]);
  let rules: readonly TableAccessRule[];
  try {
    rules = (await getOrgSection(log.orgId, 'tableAccess'))?.rules ?? [];
  } catch (error) {
    if (error instanceof OrgConfigError) {
      throw new TableAccessRefusedError("org config's tableAccess section doesn't validate, so no query runs until an org admin fixes it");
    }
    throw error;
  }
  if (rules.length === 0) return null;
  const [{ getOrgRoleOfProfile }, { usesDeploymentSettings }, connections, warehouse] = await Promise.all([
    import('@/lib/admin'),
    import('@/lib/orgs/platform'),
    getOrgSection(log.orgId, 'connections'),
    getOrgSection(log.orgId, 'warehouse'),
  ]);
  const role = log.userId ? await getOrgRoleOfProfile(log.userId, log.orgId) : null;
  const connection = connectionNames({ connections, warehouse }, usesDeploymentSettings(log.orgId), log.connectionId);
  return { rules, role, connection };
}

/** Throws TableAccessRefusedError when tableAccessPolicy keeps the user of `log` from a table `sql` reads (or can't be read). */
export async function assertTableAccess(log: { orgId: string; userId: string | null; connectionId: string | null }, sql: string): Promise<void> {
  const policy = await tableAccessPolicy(log);
  if (!policy) return;
  const verdict = tableAccessVerdict(sql, policy);
  if (!verdict.ok) throw new TableAccessRefusedError(verdict.reason);
}
