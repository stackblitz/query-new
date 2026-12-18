import { semanticViewsAsSubqueries } from './semantic-view';
import { withDialectSpaces, type IdentifierChars, type LexRules, type ScanResult } from './sql-lexer';
import type { SqlDialect } from './types';

// What the read-only guard (read-only.ts), the row-limit helper (row-limit.ts)
// and literal quoting need to know about each SQL dialect. Each rule records
// what we know for certain; where an engine's lexing depends on a server
// setting, `lexVariants` lists every reading and the guard refuses SQL whose
// statements differ between them (sql-lexer.ts).

/** node-sql-parser grammars that parse a dialect well enough to check statement types. */
export type Grammar = 'postgresql' | 'redshift' | 'bigquery' | 'mysql' | 'mariadb' | 'snowflake';

/** sql-formatter's name for the dialect (the SQL panels format with it, W.11). */
export type FormatterLanguage = 'postgresql' | 'redshift' | 'bigquery' | 'spark' | 'clickhouse' | 'duckdb' | 'sqlite' | 'mysql' | 'mariadb' | 'snowflake';

export interface RowLimitSyntax {
  /** `SELECT TOP n` (Redshift). */
  top?: boolean;
  /** `FETCH FIRST|NEXT n ROWS ONLY` (Postgres). */
  fetchFirst?: boolean;
  /** `LIMIT offset, count` (MySQL, ClickHouse). */
  limitComma?: boolean;
  /** `LIMIT n BY expr` caps each group, not the result (ClickHouse). */
  limitBy?: boolean;
  /**
   * A trailing LIMIT after UNION/INTERSECT/EXCEPT caps the last branch only, so a
   * set operation is wrapped (ClickHouse: SELECT ... UNION ALL SELECT ... LIMIT 101
   * returns more than 101 rows). Postgres, Redshift, DuckDB, BigQuery, Databricks
   * and MySQL/MariaDB apply it to the whole result.
   */
  limitBindsLastSetBranch?: boolean;
  /** Statements that take no LIMIT of their own but can be queried as a subquery, so a cap wraps them (DuckDB PIVOT). */
  wrapStarts?: readonly string[];
  /** Statements other than queries that take a trailing `LIMIT n`, or keep their own (Snowflake SHOW). Never wrapped. */
  appendStarts?: readonly string[];
  /**
   * With keepOwnCap, the largest LIMIT a statement of these starts takes. Above it nothing is appended: Snowflake
   * takes no SHOW LIMIT past 10,000, and without one a SHOW of more rows fails (SHOW TABLES, VIEWS, SCHEMAS, ...)
   * or returns the first 10,000 (SHOW OBJECTS, COLUMNS, SEMANTIC VIEWS, ...), as app.executeQuery always sent it.
   * The adapter still stops reading at the cap.
   */
  appendLimitMax?: Readonly<Record<string, number>>;
  /**
   * With keepOwnCap, the appendStarts statements a LIMIT is appended to, by their opening words (`SHOW TERSE TABLES`).
   * The others take no LIMIT clause, or don't need one, and are sent as written: the adapter stops reading at the cap.
   * Unset, every appendStarts statement gets one.
   */
  appendLimitStarts?: readonly string[];
  /**
   * LIMIT, FETCH, TOP and EXCEPT aren't reserved words (Snowflake: `SELECT limit FROM t` is a column), so each is
   * read as a clause only where a cap or a query follows: LIMIT / FETCH [FIRST|NEXT] before a number, a bind,
   * a $variable, NULL or '', TOP before a number, EXCEPT before SELECT, ALL, WITH or `(`.
   */
  unreservedCapWords?: boolean;
  /**
   * A cap of the query's own, of any kind (a larger number, a bind, LIMIT NULL), is left as written: the
   * adapter stops reading at the cap itself (Snowflake streams its result). Nothing is lowered or wrapped;
   * a wrap would lose duplicate column names, and Snowflake drops a subquery's ORDER BY.
   */
  keepOwnCap?: boolean;
}

export interface Dialect {
  name: SqlDialect;
  label: string;
  formatter: FormatterLanguage;
  lex: LexRules;
  lexVariants: Partial<LexRules>[];
  /** Words a read-only statement may start with, after any opening parentheses. */
  allowedStarts: readonly string[];
  /**
   * Statements are told apart as JS trim() does (a statement of a zero-width space is one), and the first
   * word must open the trimmed statement: no opening parenthesis or other character before it. Snowflake's
   * app guard always did, and what the engine makes of a non-ASCII character there isn't documented.
   */
  trimmedStatements?: boolean;
  /** The SQL node-sql-parser checks in place of ScanResult.parseable, where the grammar lacks a construct (Snowflake SEMANTIC_VIEW); null for parseable. */
  parserText?(sql: string, scan: ScanResult): string | null;
  /** Words refused anywhere in the code (outside literals and comments). */
  blockedKeywords: readonly string[];
  /** Where a blocked keyword is read-only syntax: global regexes, each matching only the keyword, on the uppercase masked statement. */
  allowedKeywordUses?: readonly RegExp[];
  /** Blocked keywords that are also read-only functions in this dialect (MySQL's INSERT(...)): allowed directly before `(`. */
  keywordFunctions?: readonly string[];
  /** Multi-word constructs refused anywhere in the code (uppercase, matched against the masked SQL). */
  blockedPatterns: readonly RegExp[];
  /** As blockedPatterns, but matched against ScanResult.named (uppercase), where quoted identifiers keep their names. */
  blockedNamePatterns?: readonly RegExp[];
  /** A string, or a quoted name that looks like a path, in a table position reads a file or URL (DuckDB replacement scans): refuse it. */
  literalTableSources?: boolean;
  /**
   * With literalTableSources: a quoted name in a table position that matches this
   * is a path, not a table name. Default: any of . / : \ (DuckDB reads "x.csv",
   * "s3://..." and "C:\x" as files).
   */
  quotedTablePath?: RegExp;
  /** Functions refused anywhere, quoted or schema-qualified names included: regex sources matched before `(`, where `\s` is a space in the dialect. */
  blockedFunctions: readonly string[];
  /** A grammar that parses the dialect; null where none does (Databricks, ClickHouse, DuckDB). */
  grammar: Grammar | null;
  rowLimit: RowLimitSyntax;
  quoteIdentifier(name: string): string;
  /** A string literal for `value`. Throws where the engine's reading of a backslash depends on a setting: bind such values. */
  stringLiteral(value: string): string;
}

/** Code points `first` to `last` as a class range for the `u` flag. */
function codeRange(first: number, last: number): string {
  const hex = (code: number) => `\\u{${code.toString(16).toUpperCase()}}`;
  return first === last ? hex(first) : `${hex(first)}-${hex(last)}`;
}

/** Code points from U+0080 up, less the `excluded` [first, last] ranges (in order), as class ranges for the `u` flag. */
function nonAsciiExcept(excluded: [number, number][]): string {
  let from = 0x80;
  let out = '';
  for (const [first, last] of excluded) {
    if (first > from) out += codeRange(from, first - 1);
    from = last + 1;
  }
  return out + codeRange(from, 0x10ffff);
}

/** `ranges` as class ranges for the `u` flag. */
function codeRanges(ranges: [number, number][]): string {
  return ranges.map(([first, last]) => codeRange(first, last)).join('');
}

// Unquoted names, and the whitespace each engine's lexer skips. Postgres takes
// any non-ASCII character in a name (checked on 16, U+00A0 and U+200B included);
// its spaces are scan.l's [ \t\n\r\f\v] (\v from 17; 16 rejects it).
const ASCII_SPACE = ' \\t\\n\\r\\f\\v';
const POSTGRES_NAMES: IdentifierChars = {
  start: `A-Za-z_${nonAsciiExcept([])}`,
  part: `A-Za-z0-9_$${nonAsciiExcept([])}`,
  space: ASCII_SPACE,
};
// DuckDB's scanner does too, but its parser first turns these into blanks
// (Parser::StripUnicodeSpaces; checked on 1.4.5). U+0085, U+1680, U+2028 and
// U+2029 stay in names, though JS \s counts them as spaces.
const DUCKDB_SPACES: [number, number][] = [[0xa0, 0xa0], [0x2000, 0x200b], [0x202f, 0x202f], [0x205f, 0x2060], [0x3000, 0x3000], [0xfeff, 0xfeff]];
const DUCKDB_NAME_CHARS = nonAsciiExcept(DUCKDB_SPACES);
const DUCKDB_NAMES: IdentifierChars = {
  start: `A-Za-z_${DUCKDB_NAME_CHARS}`,
  part: `A-Za-z0-9_$${DUCKDB_NAME_CHARS}`,
  space: `${ASCII_SPACE}${codeRanges(DUCKDB_SPACES)}`,
};
// Redshift documents any multibyte UTF-8 character in a name (Postgres 16 reads
// LIMIT\u200b1 as one name). Not checkable here, so a Unicode space or zero-width
// space still ends one, and counts as a space: a keyword after it is refused, and
// so is a blocked function before `(`. The row cap wraps SQL with one instead.
const REDSHIFT_SPACES: [number, number][] = [
  [0x85, 0x85], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200b], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x2060],
  [0x3000, 0x3000], [0xfeff, 0xfeff],
];
const REDSHIFT_NAME_CHARS = nonAsciiExcept(REDSHIFT_SPACES);
const REDSHIFT_NAMES: IdentifierChars = {
  start: `A-Za-z_${REDSHIFT_NAME_CHARS}`,
  part: `A-Za-z0-9_$${REDSHIFT_NAME_CHARS}`,
  space: `${ASCII_SPACE}${codeRanges(REDSHIFT_SPACES)}`,
  uncertainSpace: codeRanges(REDSHIFT_SPACES),
};
// MySQL and MariaDB: [0-9a-zA-Z$_] and U+0080..U+FFFF, and a name may start with
// a digit. Spaces: the ASCII ones the charset's ctype marks (my_isspace).
const MYSQL_NAMES: IdentifierChars = { start: '0-9A-Za-z$_\\u{80}-\\u{FFFF}', part: '0-9A-Za-z$_\\u{80}-\\u{FFFF}', space: ASCII_SPACE };
// GoogleSQL's unquoted_identifier, [A-Z_][A-Z_0-9]*: ASCII only, no $. Spaces:
// googlesql.tm's whitespace_character, \b included; not U+1680, U+180E, U+200B or U+FEFF.
const BIGQUERY_NAMES: IdentifierChars = {
  start: 'A-Za-z_',
  part: 'A-Za-z0-9_',
  space: `${ASCII_SPACE}\\x08${codeRanges([[0xa0, 0xa0], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]])}`,
};
// Spark's IDENTIFIER: (UNICODE_LETTER | DIGIT | '_')+ with UNICODE_LETTER = \p{L}
// since 4.0 (ASCII letters before); no $. Spaces: SqlBaseLexer.g4's WS.
const DATABRICKS_NAMES: IdentifierChars = {
  start: '\\p{L}0-9_',
  part: '\\p{L}0-9_',
  space: `${ASCII_SPACE}${codeRanges([[0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2028], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]])}`,
};
// ClickHouse's bare words: ASCII letters, digits, _ and $; any other non-ASCII
// character is a space (skipWhitespacesUTF8 in StringUtils.h, zero-width ones
// included) or a lexer error.
const CLICKHOUSE_NAMES: IdentifierChars = {
  start: 'A-Za-z_$',
  part: 'A-Za-z0-9_$',
  space: `${ASCII_SPACE}${codeRanges([
    [0x85, 0x85], [0xa0, 0xa0], [0x180e, 0x180e], [0x2000, 0x200d], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x2060],
    [0x3000, 0x3000], [0xfeff, 0xfeff],
  ])}`,
};

// Snowflake documents unquoted names as ASCII letters, digits, _ and $. What it
// makes of any other character outside quotes (a name character or a space) isn't
// documented, so every non-ASCII one is an uncertain space, as on Redshift.
const SNOWFLAKE_NON_ASCII = codeRange(0x80, 0x10ffff);
const SNOWFLAKE_NAMES: IdentifierChars = {
  start: 'A-Za-z_',
  part: 'A-Za-z0-9_$',
  space: `${ASCII_SPACE}${SNOWFLAKE_NON_ASCII}`,
  uncertainSpace: SNOWFLAKE_NON_ASCII,
};

/**
 * `source` matched only as whole words in a dialect: not inside or against a
 * name (éFOR UPDATE is a name and then UPDATE). Its `\s` is a space in the dialect.
 * One ending in `\(` has no boundary after it: a name may follow (AS PROCEDURE(x INT)).
 */
function wholeWords(source: string, names: IdentifierChars): RegExp {
  const end = source.endsWith('\\(') ? '' : `(?![${names.part}])`;
  return new RegExp(`(?<![${names.part}])(?:${withDialectSpaces(source, names)})${end}`, 'u');
}

const BASE_LEX: Omit<LexRules, 'identifier'> = {
  stringQuotes: "'",
  identQuotes: '"',
  backslashInStrings: false,
  backslashInIdents: false,
  hashComments: false,
  dashDashNeedsSpace: false,
  nestedBlockComments: false,
  dollarQuotes: false,
  eStrings: false,
  rawStrings: false,
  tripleQuotes: false,
  executableComments: false,
  questionBinds: false,
  unicodeIdents: false,
};

/** Every combination of the given yes/no features. */
function eitherWay(...features: (keyof LexRules)[]): Partial<LexRules>[] {
  return features.reduce<Partial<LexRules>[]>(
    (acc, feature) => acc.flatMap((v) => [{ ...v, [feature]: false }, { ...v, [feature]: true }]),
    [{}],
  );
}

// Statements with side effects that read-only SQL never needs. INTO covers
// SELECT INTO (a new table in Postgres and Redshift) and MySQL's INTO OUTFILE.
const COMMON_BLOCKED = [
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'INTO', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE', 'RENAME',
  'GRANT', 'REVOKE', 'EXECUTE', 'CALL', 'COPY',
] as const;

const ROW_LOCKS = 'FOR\\s+(?:NO\\s+KEY\\s+UPDATE|UPDATE|KEY\\s+SHARE|SHARE)';

// Postgres functions that change state, take session locks, read server files,
// open other connections or run SQL from a string.
const POSTGRES_FUNCTIONS = [
  'pg_(?:try_)?advisory_\\w+', 'set_config', 'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf',
  'pg_rotate_logfile', 'pg_switch_(?:wal|xlog)', 'pg_create_restore_point', 'pg_promote', 'pg_logical_emit_message',
  'pg_notify', 'pg_read_(?:binary_)?file', 'pg_ls_\\w+', 'pg_stat_file', 'pg_file_\\w+', 'lo_\\w+', 'dblink\\w*',
  'setval', 'nextval', 'query_to_xml\\w*', 'cursor_to_xml\\w*', 'pg_import_system_collations',
  'pg_replication_origin_\\w+', 'pg_create_\\w*replication_slot', 'pg_drop_replication_slot',
  'pg_(?:start|stop)_backup', 'pg_backup_(?:start|stop)', 'pg_stat_\\w*reset\\w*', 'pg_wal_replay_\\w+',
  'pg_replication_slot_advance', 'pg_log_backend_memory_contexts',
  // These text-search helpers execute a text argument as SQL, hidden from the guard inside a literal.
  'ts_stat', 'ts_rewrite',
  // tablefunc runs its text argument (crosstab) or SQL built from raw names (connectby) through SPI.
  'crosstab[234]?', 'crosstab_hash', 'connectby',
];

// The `(?:try_)?` form of each: Spark has a try_ variant of many functions (try_reflect, try_secret).
const DATABRICKS_FUNCTIONS = [
  'read_\\w+', 'reflect', 'java_method', 'http_request', 'secret', 'list_secrets', 'ai_\\w+', 'vector_search',
  // Builds a name from a string, so the denylist can't see what it calls: IDENTIFIER('secret')('scope', 'key').
  'identifier',
];

// Sequence writes and replication waits (both engines take the same SQL; MariaDB has sequences).
const MYSQL_FUNCTIONS = [
  'load_file', 'get_lock', 'release_lock', 'release_all_locks', 'benchmark', 'master_pos_wait', 'source_pos_wait',
  'master_gtid_wait', 'wait_for_executed_gtid_set', 'wait_until_sql_thread_after_gtids', 'nextval', 'setval',
  'sys_exec', 'sys_eval',
];

function doubleQuoted(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function backtickDoubled(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

function backtickEscaped(name: string): string {
  return `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
}

function quotedDoubling(value: string, dialect: string): string {
  if (value.includes('\\')) {
    throw new Error(`A ${dialect} string literal can't hold a backslash safely (its meaning depends on a server setting); bind the value as a parameter`);
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function backslashEscaped(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;
}

const postgres: Dialect = {
  name: 'postgres',
  label: 'PostgreSQL',
  formatter: 'postgresql',
  lex: { ...BASE_LEX, identifier: POSTGRES_NAMES, nestedBlockComments: true, dollarQuotes: true, eStrings: true, unicodeIdents: true },
  // standard_conforming_strings decides whether a backslash escapes in '...'.
  lexVariants: eitherWay('backslashInStrings'),
  allowedStarts: ['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'EXPLAIN'],
  blockedKeywords: [...COMMON_BLOCKED, 'REFRESH', 'VACUUM', 'ANALYZE', 'LOCK', 'NOTIFY', 'LISTEN'],
  blockedPatterns: [wholeWords(ROW_LOCKS, POSTGRES_NAMES)],
  blockedFunctions: POSTGRES_FUNCTIONS,
  grammar: 'postgresql',
  rowLimit: { fetchFirst: true },
  quoteIdentifier: doubleQuoted,
  // E'...' always reads backslash escapes, whatever standard_conforming_strings says.
  stringLiteral: (value) =>
    value.includes('\\') ? `E'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : `'${value.replace(/'/g, "''")}'`,
};

const redshift: Dialect = {
  ...postgres,
  name: 'redshift',
  label: 'Amazon Redshift',
  formatter: 'redshift',
  lex: { ...BASE_LEX, identifier: REDSHIFT_NAMES },
  // Not documented clearly enough to rely on either way.
  lexVariants: eitherWay('backslashInStrings', 'nestedBlockComments', 'dollarQuotes'),
  allowedStarts: ['SELECT', 'WITH', 'SHOW', 'EXPLAIN'],
  blockedKeywords: [...COMMON_BLOCKED, 'UNLOAD', 'REFRESH', 'VACUUM', 'ANALYZE', 'LOCK'],
  blockedPatterns: [wholeWords(ROW_LOCKS, REDSHIFT_NAMES)],
  // WLM priority changes for this or other sessions' queries.
  blockedFunctions: [...POSTGRES_FUNCTIONS, 'change_\\w+_priority'],
  grammar: 'redshift',
  rowLimit: { top: true },
  stringLiteral: (value) => quotedDoubling(value, 'Redshift'),
};

const sqlite: Dialect = {
  name: 'sqlite',
  label: 'SQLite',
  formatter: 'sqlite',
  lex: { ...BASE_LEX, identifier: POSTGRES_NAMES, identQuotes: '"`', questionBinds: true },
  lexVariants: [],
  allowedStarts: ['SELECT', 'WITH'],
  blockedKeywords: [...COMMON_BLOCKED, 'PRAGMA', 'ATTACH', 'DETACH', 'VACUUM', 'REINDEX', 'ANALYZE'],
  blockedPatterns: [],
  blockedFunctions: ['load_extension', 'readfile', 'writefile', 'sqlite_.*offset'],
  grammar: null,
  rowLimit: { limitComma: true },
  quoteIdentifier: doubleQuoted,
  stringLiteral: (value) => `'${value.replace(/'/g, "''")}'`,
};

const duckdb: Dialect = {
  name: 'duckdb',
  label: 'DuckDB',
  formatter: 'duckdb',
  lex: { ...BASE_LEX, identifier: DUCKDB_NAMES },
  lexVariants: eitherWay('backslashInStrings', 'nestedBlockComments', 'dollarQuotes'),
  allowedStarts: ['SELECT', 'WITH', 'FROM', 'VALUES', 'TABLE', 'SHOW', 'DESCRIBE', 'DESC', 'SUMMARIZE', 'EXPLAIN', 'PIVOT', 'UNPIVOT'],
  // ANALYZE: EXPLAIN ANALYZE runs its statement.
  blockedKeywords: [...COMMON_BLOCKED, 'ANALYZE', 'ATTACH', 'DETACH', 'INSTALL', 'LOAD', 'PRAGMA', 'EXPORT', 'IMPORT', 'CHECKPOINT'],
  blockedPatterns: [],
  literalTableSources: true,
  // Reads of files and URLs, other databases, the environment, secrets and
  // settings, sequence writes, MotherDuck admin calls, and SQL from a string.
  blockedFunctions: [
    'read_\\w+', 'parquet_\\w+', 'glob', 'sniff_csv', 'st_read\\w*', 'iceberg_\\w+', 'delta_scan', 'query', 'query_table',
    'json_execute_serialized_sql', 'getenv', 'sqlite_\\w+', 'postgres_\\w+', 'mysql_\\w+', 'load_\\w+',
    'duckdb_secrets', 'which_secret', 'duckdb_settings', 'current_setting', 'nextval', 'md_\\w+',
  ],
  grammar: null,
  // DuckDB 1.4.5 runs each of these as a subquery; EXPLAIN it can't.
  rowLimit: { wrapStarts: ['PIVOT', 'UNPIVOT', 'SUMMARIZE', 'SHOW', 'DESCRIBE', 'DESC'] },
  quoteIdentifier: doubleQuoted,
  stringLiteral: (value) => quotedDoubling(value, 'DuckDB'),
};

const bigquery: Dialect = {
  name: 'bigquery',
  label: 'BigQuery',
  formatter: 'bigquery',
  lex: {
    ...BASE_LEX,
    identifier: BIGQUERY_NAMES,
    stringQuotes: '\'"',
    identQuotes: '`',
    backslashInStrings: true,
    hashComments: true,
    rawStrings: true,
    tripleQuotes: true,
    questionBinds: true,
  },
  lexVariants: eitherWay('backslashInIdents'),
  allowedStarts: ['SELECT', 'WITH'],
  // EXPORT: pipe syntax can end a query in |> EXPORT DATA.
  blockedKeywords: [...COMMON_BLOCKED, 'EXPORT'],
  blockedPatterns: [],
  // Federated reads of Cloud SQL and other sources outside the chosen datasets;
  // BigQuery ML and AI functions (paid model calls maximumBytesBilled doesn't cap).
  blockedFunctions: ['external_query', '(?:ML|AI)\\s*\\.\\s*\\w+'],
  // One backtick name holds a whole table path, `proj.dataset.table`, and a
  // domain-scoped project has a ':' (`example.com:proj.d.t`). No table name has
  // a / or \, and every URL (gs://, https://) has a /.
  quotedTablePath: /[/\\]/,
  grammar: 'bigquery',
  rowLimit: {},
  quoteIdentifier: backtickEscaped,
  stringLiteral: backslashEscaped,
};

const databricks: Dialect = {
  name: 'databricks',
  label: 'Databricks SQL',
  formatter: 'spark',
  lex: { ...BASE_LEX, identifier: DATABRICKS_NAMES, stringQuotes: '\'"', identQuotes: '`', rawStrings: true, questionBinds: true, backslashContinuesLineComment: true, hintBlocks: true },
  // spark.sql.parser.escapedStringLiterals decides whether a backslash escapes.
  lexVariants: eitherWay('backslashInStrings', 'nestedBlockComments'),
  allowedStarts: ['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'],
  blockedKeywords: [...COMMON_BLOCKED, 'OPTIMIZE', 'VACUUM', 'REFRESH', 'RESTORE'],
  blockedPatterns: [],
  // A file format, bare or quoted, before a quoted path reads files directly (csv.`s3://...`), like read_files;
  // since Spark 4.0 the path can be unquoted when it is letters and then :// (csv.file:///x).
  blockedNamePatterns: [
    new RegExp(
      withDialectSpaces(
        `(?<![${DATABRICKS_NAMES.part}.\`])\`?(?:CSV|JSON|PARQUET|ORC|TEXT|BINARYFILE|AVRO|DELTA|XML|JDBC|LIBSVM|IMAGE)\`?\\s*\\.\\s*(?:\`|\\p{L}+://)`,
        DATABRICKS_NAMES,
      ),
      'u',
    ),
  ],
  // Reads of cloud storage and streams, secrets, JVM reflection, outbound HTTP, paid model calls.
  blockedFunctions: [`(?:try_)?(?:${DATABRICKS_FUNCTIONS.join('|')})`],
  grammar: null,
  rowLimit: {},
  quoteIdentifier: backtickDoubled,
  // Spark joins adjacent literals ('a''b' is 'ab'), and backslash handling is a setting: bind anything with ' or \.
  stringLiteral: (value) => {
    if (value.includes("'") || value.includes('\\')) {
      throw new Error("A Databricks string literal can't hold ' or \\ safely; bind the value as a parameter");
    }
    return `'${value}'`;
  },
};

const clickhouse: Dialect = {
  name: 'clickhouse',
  label: 'ClickHouse',
  formatter: 'clickhouse',
  lex: { ...BASE_LEX, identifier: CLICKHOUSE_NAMES, identQuotes: '"`', backslashInStrings: true, hashComments: true, hashNeedsSpaceOrBang: true, slashSlashComments: true, unicodeQuotes: true },
  // Heredoc strings ($tag$...$tag$) and nested comments vary by version.
  lexVariants: eitherWay('backslashInIdents', 'nestedBlockComments', 'dollarQuotes'),
  allowedStarts: ['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'EXISTS'],
  blockedKeywords: [...COMMON_BLOCKED, 'OPTIMIZE', 'KILL', 'ATTACH', 'DETACH'],
  // merge(db, regex) and truncate(x) are read-only functions.
  keywordFunctions: ['MERGE', 'TRUNCATE'],
  blockedPatterns: [],
  // Table functions that read files or URLs, reach other servers (s3 and its
  // aliases and variants: s3Cluster, s3Queue, oss, cosn), or run SQL from a
  // string (eval). url and urlCluster by name: URLHierarchy, URLHash and the
  // other URL* scalar functions only parse a string.
  blockedFunctions: [
    'url', 'urlCluster', 'file', 'fileCluster', 'filesystem', 'remote', 'remoteSecure', 's3\\w*', 'oss', 'cosn',
    'gcs\\w*', 'azure\\w*', 'hdfs\\w*', 'mysql', 'postgresql', 'mongodb', 'redis', 'jdbc', 'odbc', 'sqlite',
    'bigquery', 'elasticsearch', 'eval', 'input', 'executable', 'cluster', 'clusterAllReplicas', 'deltaLake\\w*',
    'iceberg\\w*', 'hudi\\w*', 'paimon\\w*', 'arrowFlight\\w*', 'ytsaurus\\w*', 'prometheus\\w*',
  ],
  grammar: null,
  rowLimit: { limitComma: true, limitBy: true, limitBindsLastSetBranch: true },
  quoteIdentifier: backtickEscaped,
  stringLiteral: backslashEscaped,
};

const mysql: Dialect = {
  name: 'mysql',
  label: 'MySQL',
  formatter: 'mysql',
  lex: {
    ...BASE_LEX,
    identifier: MYSQL_NAMES,
    stringQuotes: '\'"',
    identQuotes: '`',
    hashComments: true,
    dashDashNeedsSpace: true,
    executableComments: true,
    questionBinds: true,
  },
  // NO_BACKSLASH_ESCAPES decides whether a backslash escapes; ANSI_QUOTES whether
  // "..." is a string or an identifier ("get_lock"(...)): the guard checks every reading.
  lexVariants: eitherWay('backslashInStrings').flatMap((v) => [v, { ...v, stringQuotes: "'", identQuotes: '`"' }]),
  allowedStarts: ['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'],
  blockedKeywords: [...COMMON_BLOCKED, 'REPLACE', 'LOAD', 'HANDLER', 'OPTIMIZE', 'LOCK', 'UNLOCK'],
  keywordFunctions: ['INSERT', 'REPLACE', 'TRUNCATE'],
  blockedPatterns: [ROW_LOCKS, 'LOCK\\s+IN\\s+SHARE\\s+MODE', 'NEXT\\s+VALUE\\s+FOR'].map((source) => wholeWords(source, MYSQL_NAMES)),
  // Server file reads, named locks, CPU burn, replication waits, sequence writes, common UDF shells.
  blockedFunctions: MYSQL_FUNCTIONS,
  grammar: 'mysql',
  rowLimit: { limitComma: true },
  quoteIdentifier: backtickDoubled,
  stringLiteral: (value) => quotedDoubling(value, 'MySQL'),
};

const mariadb: Dialect = { ...mysql, name: 'mariadb', label: 'MariaDB', formatter: 'mariadb', grammar: 'mariadb' };

// The SHOW commands that list a scope's objects: their syntax ends in `[ STARTS WITH '<name>' ] [ LIMIT <rows> [ FROM
// '<name>' ] ]`. Most (TABLES and its kinds, VIEWS, SEMANTIC DIMENSIONS, FACTS and METRICS, SCHEMAS, DATABASES, STREAMS,
// TASKS, ALERTS, DBT PROJECTS) fail past 10,000 rows without a LIMIT, so a cap's LIMIT keeps them working; OBJECTS and
// SEMANTIC VIEWS return at most 10,000 rows either way.
// Every other SHOW is sent as written: COLUMNS, PARAMETERS, FUNCTIONS, PRIMARY KEYS, ... have no LIMIT
// clause, and GRANTS' optional one has no 10,000-row bound to stay under, so it needs none.
const SNOWFLAKE_SHOW_LIMITED = [
  'OBJECTS',
  'TABLES',
  'HYBRID TABLES',
  'ICEBERG TABLES',
  'DYNAMIC TABLES',
  'EXTERNAL TABLES',
  'EVENT TABLES',
  'INTERACTIVE TABLES',
  'VIEWS',
  'SEMANTIC VIEWS',
  'SEMANTIC DIMENSIONS',
  'SEMANTIC FACTS',
  'SEMANTIC METRICS',
  'SCHEMAS',
  'DATABASES',
  'STREAMS',
  'TASKS',
  'ALERTS',
  'USERS',
  'ROLES',
  'DBT PROJECTS',
].flatMap((what) => [`SHOW ${what}`, `SHOW TERSE ${what}`]);

// The rules of the guard and lexer the app's Snowflake path ran until
// This guard refuses with a reason and is stricter in places
// (marked); snowflake-dialect.test.ts holds it to refusing everything that one
// refused (its verdicts are frozen in __golden__/snowflake-previous-guard.json).
// Backslash escapes in '...' always; // comments; $...$ strings without tags;
// a block comment ends at the first */ (no nesting).
const SNOWFLAKE_LEX: LexRules = { ...BASE_LEX, identifier: SNOWFLAKE_NAMES, backslashInStrings: true, slashSlashComments: true, bareDollarQuotes: true, questionBinds: true };

// SELECT * RENAME (a AS b) / * EXCLUDE (c) RENAME a AS b: RENAME right after a
// select-list * or t.*, before ( or one `name AS name`. Any other RENAME is refused.
const SNOWFLAKE_NAME = `(?:[${SNOWFLAKE_NAMES.start}][${SNOWFLAKE_NAMES.part}]*|"")`;
const SELECT_STAR_RENAME = new RegExp(
  withDialectSpaces(
    `(?<=(?:(?<![${SNOWFLAKE_NAMES.part}])(?:SELECT|DISTINCT|ALL|TOP\\s+\\d+)|,|\\.)\\s*\\*\\s*(?:EXCLUDE\\s*\\([^()]*\\)\\s*)?)RENAME` +
      `(?=\\s*\\(|\\s+${SNOWFLAKE_NAME}\\s+AS\\s+${SNOWFLAKE_NAME}(?![${SNOWFLAKE_NAMES.part}]))`,
    SNOWFLAKE_NAMES,
  ),
  'gu',
);

const snowflake: Dialect = {
  name: 'snowflake',
  label: 'Snowflake',
  formatter: 'snowflake',
  lex: SNOWFLAKE_LEX,
  lexVariants: [],
  allowedStarts: ['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'],
  trimmedStatements: true,
  // PUT, GET and REMOVE move stage files; UNDROP restores a dropped object.
  blockedKeywords: [...COMMON_BLOCKED, 'PUT', 'GET', 'REMOVE', 'UNDROP'],
  allowedKeywordUses: [SELECT_STAR_RENAME],
  // GET(arr, 0), INSERT('abc', 1, 1, 'z') and TRUNCATE(x, 2) are read-only functions.
  keywordFunctions: ['GET', 'INSERT', 'TRUNCATE'],
  // The ->> flow operator chains whole statements (USE ROLE, SET, DML) into one
  // call; WITH ... AS PROCEDURE runs an anonymous procedure.
  blockedPatterns: [/->>/, wholeWords('AS\\s+PROCEDURE\\s*\\(', SNOWFLAKE_NAMES)],
  // Stricter: SYSTEM$ functions (some cancel queries, abort sessions, send email or
  // hold a warehouse, SYSTEM$WAIT) and IDENTIFIER('...'), a name built from a string.
  blockedFunctions: ['system\\$\\w+', 'identifier'],
  grammar: 'snowflake',
  parserText: (sql, scan) => semanticViewsAsSubqueries(sql, scan, SNOWFLAKE_LEX),
  // EXPLAIN's LIMIT caps the explained query. DESCRIBE has no LIMIT clause, and of SHOW only SNOWFLAKE_SHOW_LIMITED gets one.
  rowLimit: {
    top: true,
    fetchFirst: true,
    appendStarts: ['SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'],
    appendLimitStarts: ['EXPLAIN', ...SNOWFLAKE_SHOW_LIMITED],
    appendLimitMax: { SHOW: 10_000 },
    unreservedCapWords: true,
    keepOwnCap: true,
  },
  quoteIdentifier: doubleQuoted,
  // A backslash escapes in '...': doubled, so a value ending in \' can't close the literal early.
  stringLiteral: (value) => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`,
};

const upper = (name: string) => name.toUpperCase();
const lower = (name: string) => name.toLowerCase();
const asWritten = (name: string) => name;

// How each engine folds an unquoted name: Snowflake upper-cases,
// Postgres and Redshift lower-case, Databricks (Unity Catalog) stores names
// lower-case. BigQuery, ClickHouse and MySQL/MariaDB (lower_case_table_names=0)
// compare table names case-sensitively and DuckDB keeps the case a table was
// created with, so the name stays as written.
const FOLD_UNQUOTED: Record<SqlDialect, (name: string) => string> = {
  snowflake: upper,
  postgres: lower,
  redshift: lower,
  databricks: lower,
  bigquery: asWritten,
  clickhouse: asWritten,
  duckdb: asWritten,
  sqlite: asWritten,
  mysql: asWritten,
  mariadb: asWritten,
};

/** `name`, written unquoted, as the `dialect`'s engine names it. */
export function foldUnquotedName(dialect: SqlDialect, name: string): string {
  return FOLD_UNQUOTED[dialect](name);
}

export const DIALECTS: Record<SqlDialect, Dialect> = { postgres, redshift, duckdb, sqlite, bigquery, databricks, clickhouse, mysql, mariadb, snowflake };

export function getDialect(name: SqlDialect): Dialect {
  return DIALECTS[name];
}
