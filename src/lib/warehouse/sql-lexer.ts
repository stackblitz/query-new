// Lexes just enough SQL to tell code from literals and comments, for any
// dialect in dialects.ts. The read-only guard (read-only.ts) and the row-limit
// helper (row-limit.ts) read the masked text, so a ';' or a keyword inside a
// string or comment is never mistaken for code, and code is never mistaken
// for a string. That second direction is the dangerous one: the guard must
// never hide text the engine will run. The previous Snowflake guard
// had its own lexer; reusing it here was unsafe.
//
// Where an engine's lexing depends on a server setting (backslash escapes in
// Postgres and MySQL strings, nested comments, dollar quoting), the dialect
// lists both readings as variants, and scanSqlForDialect refuses SQL whose
// statements differ between them: the SQL then means one thing to us and
// possibly another to the engine.

/**
 * The characters of an unquoted name in a dialect, as regex character-class
 * bodies for the `u` flag, so the checks know where a name ends (ä.where,
 * éLIMIT, é$x$ are names to engines that take non-ASCII in them).
 */
export interface IdentifierChars {
  /** Characters a name can start with. */
  start: string;
  /** Characters a name can go on with. */
  part: string;
  /**
   * Characters the engine's lexer skips as whitespace. Never JS `\s`: it lacks
   * U+200B (a space to DuckDB and ClickHouse) and \b (BigQuery), and has U+00A0
   * (a name character to Postgres and MySQL).
   */
  space: string;
  /**
   * Spaces the engine may instead read as name characters (unchecked). The
   * guard reads them as spaces, so a keyword or call after one is refused; the
   * row cap can't read a cap either way, so it wraps a query with one in its code.
   */
  uncertainSpace?: string;
}

export interface LexRules {
  identifier: IdentifierChars;
  /** Characters that open a string literal (closed by the same character; doubling it escapes it). */
  stringQuotes: string;
  /** Characters that open a quoted identifier. */
  identQuotes: string;
  /** A backslash escapes the next character inside string literals. */
  backslashInStrings: boolean;
  /** A backslash escapes the next character inside quoted identifiers. */
  backslashInIdents: boolean;
  /** `#` starts a line comment (MySQL, BigQuery, ClickHouse). */
  hashComments: boolean;
  /**
   * `#` starts one only before an ASCII space or `!` (ClickHouse's Lexer.cpp: `#x`,
   * `#\t` and a final `#` are syntax errors there, so they stay code here).
   */
  hashNeedsSpaceOrBang?: boolean;
  /** `//` starts a line comment (ClickHouse). */
  slashSlashComments?: boolean;
  /**
   * `--` starts a comment only before an ASCII space or control character, or
   * at the end (MySQL: my_isspace/my_iscntrl on the next byte, so a Unicode
   * space such as U+00A0 does not start one).
   */
  dashDashNeedsSpace: boolean;
  /** A backslash at the end of a `--` comment continues it onto the next line (Spark's SIMPLE_COMMENT). */
  backslashContinuesLineComment?: boolean;
  /** Block comments nest (Postgres). */
  nestedBlockComments: boolean;
  /** `$$...$$` and `$tag$...$tag$` are string literals. */
  dollarQuotes: boolean;
  /**
   * `$$...$$` only, no tags (Snowflake). `$$` glued to a name is code (A$$B), but
   * after a number or a $-variable (1$$, $1$$) Snowflake still opens a string:
   * refused, as a comment or quote we'd read there would really be inside one.
   */
  bareDollarQuotes?: boolean;
  /** `E'...'` honours backslash escapes whatever backslashInStrings says (Postgres). */
  eStrings: boolean;
  /** `r'...'` raw strings (BigQuery, Databricks): a backslash is not an escape. */
  rawStrings: boolean;
  /** `'''...'''` and `"""..."""` (BigQuery). */
  tripleQuotes: boolean;
  /**
   * `‘...’` is a string literal and `“...”` a quoted identifier, closed by the
   * first ’ or ” with no escapes (ClickHouse's Lexer.cpp, quotedStringWithUnicodeQuotes).
   */
  unicodeQuotes?: boolean;
  /**
   * MySQL runs the text of `/*! ... *\/` (and MariaDB `/*M! ... *\/`) as SQL, and
   * reads `/*+ ... *\/` as optimizer hints that can lift the statement's time
   * limit (MAX_EXECUTION_TIME) or set session variables (SET_VAR): refuse all three.
   */
  executableComments: boolean;
  /**
   * `/*+ ... *\/` is a hint the parser reads as code, its arguments expressions
   * (Spark's HENT_START, so REPARTITION(reflect(...)) would run): refuse it.
   */
  hintBlocks?: boolean;
  /** `?` is a bind placeholder: the parseable text swaps it for NULL, which the parser has grammar for. */
  questionBinds: boolean;
  /**
   * `U&"..."` identifiers spell names with escapes (Postgres), so a blocked
   * function could hide behind one (U&"set_c\006Fnfig"): refuse them.
   */
  unicodeIdents: boolean;
}

export interface ScanResult {
  /** The SQL with every literal emptied (its quotes kept) and every comment replaced by a space. */
  masked: string;
  /**
   * As `masked`, but a quoted identifier keeps its name (characters other than
   * letters, digits, _ and $ as _), so a function called by a quoted name
   * (`"pg_advisory_lock"(1)`) is still seen. Strings stay emptied.
   */
  unquoted: string;
  /**
   * As `masked`, but a quoted identifier keeps its quotes and its name as
   * written (`"x.csv"`, `` `s3://b/x` ``), for checks on what a name spells.
   * Every string is `''`, whatever its quote: a `"..."` string (BigQuery,
   * Databricks, MySQL) must not read as a quoted name there.
   */
  named: string;
  /** The SQL for the parser: literals as written, comments as a space, `?` binds as NULL when the dialect uses them. */
  parseable: string;
  /** Index in the SQL just past its last code that is not whitespace or ';'. */
  codeEnd: number;
  /** [masked index, SQL index] pairs where the two stop lining up (after each literal or comment); see sourceIndex. */
  offsets: [number, number][];
}

/** The index in the SQL of the character at `maskedIndex` in scan.masked; exact for code (not inside a literal or comment). */
export function sourceIndex(scan: ScanResult, maskedIndex: number): number {
  let base: [number, number] = [0, 0];
  for (const pair of scan.offsets) {
    if (pair[0] > maskedIndex) break;
    base = pair;
  }
  return base[1] + (maskedIndex - base[0]);
}

// Line breaks some engines end a line comment at but we don't: refuse rather
// than guess where code resumes (the \r of a CRLF line ending is fine). NUL
// ends one in MySQL and MariaDB (sql_lex.cc MY_LEX_COMMENT).
const ODD_LINE_BREAK = /[\0\r\v\f\u0085\u2028\u2029]/;
// MySQL's -- comment test: an ASCII space or control byte. DEL (0x7f) is
// refused instead: whether the server's ctype calls it a control character
// isn't something to guess on either side.
const MYSQL_DASH_DASH_SPACE = /[\x00-\x20]/;
// Postgres dollar-quote tags (scan.l dolq_start/dolq_cont) take any byte \200-\377.
const DOLLAR_QUOTE_OPEN = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

const partPatterns = new WeakMap<IdentifierChars, RegExp>();
const leadingWordPatterns = new WeakMap<IdentifierChars, RegExp>();
const leadingEmptyPatterns = new WeakMap<IdentifierChars, RegExp>();
const spacePatterns = new WeakMap<IdentifierChars, RegExp>();

/** `source` with each `\s` read as one of the dialect's spaces (`chars.space`). Not for a `\s` inside a class. */
export function withDialectSpaces(source: string, chars: IdentifierChars): string {
  return source.replace(/\\s/g, () => `[${chars.space}]`);
}

/** Whether `text` is all spaces in the dialect (an empty statement between two `;`). */
export function isBlank(text: string, chars: IdentifierChars): boolean {
  let pattern = spacePatterns.get(chars);
  if (!pattern) {
    pattern = new RegExp(`^[${chars.space}]*$`, 'u');
    spacePatterns.set(chars, pattern);
  }
  return pattern.test(text);
}

const uncertainSpacePatterns = new WeakMap<IdentifierChars, RegExp>();

/** Whether `text` has a space the engine may read as a name character (IdentifierChars.uncertainSpace). */
export function hasUncertainSpace(text: string, chars: IdentifierChars): boolean {
  if (!chars.uncertainSpace) return false;
  let pattern = uncertainSpacePatterns.get(chars);
  if (!pattern) {
    pattern = new RegExp(`[${chars.uncertainSpace}]`, 'u');
    uncertainSpacePatterns.set(chars, pattern);
  }
  return pattern.test(text);
}

/**
 * Whether the character just before `at` can be part of a name, so that in é$x$
 * or éE'...' (Postgres) the $ and the E don't open a literal. A whole code
 * point: an astral letter is two UTF-16 units.
 */
function namePartBefore(sql: string, at: number, chars: IdentifierChars): boolean {
  const last = [...sql.slice(Math.max(0, at - 2), at)].pop();
  if (last === undefined) return false;
  let pattern = partPatterns.get(chars);
  if (!pattern) {
    pattern = new RegExp(`^[${chars.part}]$`, 'u');
    partPatterns.set(chars, pattern);
  }
  return pattern.test(last);
}

/**
 * Letters a-z as A-Z and nothing else. Engines match keywords in ASCII, so
 * ſelect and lımıt are names; toUpperCase would make them SELECT and LIMIT.
 */
export function asciiUpper(text: string): string {
  return text.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
}

/** The first name in `code` after any opening brackets, as asciiUpper spells it (SELECTé is no SELECT). */
export function leadingWord(code: string, chars: IdentifierChars): string | undefined {
  let pattern = leadingWordPatterns.get(chars);
  if (!pattern) {
    pattern = new RegExp(`^[(${chars.space}]*([${chars.start}][${chars.part}]*)`, 'u');
    leadingWordPatterns.set(chars, pattern);
  }
  const word = pattern.exec(code)?.[1];
  return word === undefined ? undefined : asciiUpper(word);
}

/** Length of the empty statements (spaces and `;`) that open the masked `code`: `;SELECT 1` runs as SELECT 1. */
export function leadingEmptyStatements(code: string, chars: IdentifierChars): number {
  let pattern = leadingEmptyPatterns.get(chars);
  if (!pattern) {
    pattern = new RegExp(`^[${chars.space};]*`, 'u');
    leadingEmptyPatterns.set(chars, pattern);
  }
  return pattern.exec(code)![0].length;
}

/** Index just past the closing `quote` of a literal opened at `start`, or -1 if unterminated. */
function literalEnd(sql: string, start: number, quote: string, backslash: boolean): number {
  let j = start + 1;
  for (;;) {
    if (j >= sql.length) return -1;
    const ch = sql[j];
    if (backslash && ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === quote) {
      if (sql[j + 1] === quote) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j++;
  }
}

/** Index just past a triple-quoted literal opened at `start`, or -1. */
function tripleEnd(sql: string, start: number, quote: string, backslash: boolean): number {
  const close = quote.repeat(3);
  let j = start + 3;
  while (j < sql.length) {
    if (backslash && sql[j] === '\\') {
      j += 2;
      continue;
    }
    if (sql.startsWith(close, j)) return j + 3;
    j++;
  }
  return -1;
}

/**
 * Lexes `sql` under one set of rules. Null when a literal or comment is
 * unterminated, a line comment holds a line break we can't place, or the SQL
 * uses a construct we refuse to guess about (MySQL executable comments, a
 * backslash before the closing quote of a raw string).
 */
export function scanSql(sql: string, rules: LexRules): ScanResult | null {
  let masked = '';
  let unquoted = '';
  let named = '';
  let parseable = '';
  let codeEnd = 0;
  let i = 0;
  const offsets: [number, number][] = [];
  const emitCode = (text: string) => {
    masked += text;
    unquoted += text;
    named += text;
    parseable += text;
  };
  // `asQuote`: the ASCII quote `named` spells a quoted name with, for one opened by a non-ASCII quote.
  const emitLiteral = (end: number, mask: string, identifierName?: string, asQuote?: string) => {
    masked += mask;
    unquoted += identifierName === undefined ? mask : identifierName.replace(/[^A-Za-z0-9_$]/g, '_');
    named += identifierName === undefined ? "''" : `${asQuote ?? sql[i]}${identifierName}${asQuote ?? sql[end - 1]}`;
    parseable += sql.slice(i, end);
    i = end;
    codeEnd = i;
    offsets.push([masked.length, i]);
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comments.
    if (rules.dashDashNeedsSpace && ch === '-' && next === '-' && sql[i + 2] === '\x7f') return null;
    const dashDash = ch === '-' && next === '-' && (!rules.dashDashNeedsSpace || i + 2 >= sql.length || MYSQL_DASH_DASH_SPACE.test(sql[i + 2]));
    const hash = rules.hashComments && ch === '#' && (!rules.hashNeedsSpaceOrBang || next === ' ' || next === '!');
    if (dashDash || hash || (rules.slashSlashComments && ch === '/' && next === '/')) {
      const newline = sql.indexOf('\n', i);
      const stop = newline === -1 ? sql.length : newline;
      const body = sql.slice(i, newline !== -1 && sql[stop - 1] === '\r' ? stop - 1 : stop);
      if (ODD_LINE_BREAK.test(body)) return null;
      // Where a trailing backslash may carry the comment onto the next line, we can't place where code resumes.
      if (rules.backslashContinuesLineComment && dashDash && newline !== -1 && body.endsWith('\\')) return null;
      emitCode(' ');
      i = stop;
      offsets.push([masked.length, i]);
      continue;
    }

    // Block comments.
    if (ch === '/' && next === '*') {
      if (rules.executableComments && (sql[i + 2] === '!' || sql[i + 2] === '+' || (sql[i + 2] === 'M' && sql[i + 3] === '!'))) return null;
      if (rules.hintBlocks && sql[i + 2] === '+') return null;
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--;
          j += 2;
        } else if (rules.nestedBlockComments && sql[j] === '/' && sql[j + 1] === '*') {
          depth++;
          j += 2;
        } else {
          j++;
        }
      }
      if (depth > 0) return null;
      emitCode(' ');
      i = j;
      offsets.push([masked.length, i]);
      continue;
    }

    // Dollar-quoted strings: $$...$$ or $tag$...$tag$, not glued to an identifier
    // (a$b$ is one identifier) and not a $1 placeholder.
    if (rules.dollarQuotes && ch === '$' && !namePartBefore(sql, i, rules.identifier)) {
      const open = DOLLAR_QUOTE_OPEN.exec(sql.slice(i));
      if (open) {
        const close = sql.indexOf(open[0], i + open[0].length);
        if (close === -1) return null;
        emitLiteral(close + open[0].length, "''");
        continue;
      }
    }

    if (rules.bareDollarQuotes && ch === '$' && next === '$') {
      if (namePartBefore(sql, i, rules.identifier)) {
        let w = i;
        while (w > 0 && namePartBefore(sql, w, rules.identifier)) w--;
        if (!new RegExp(`^[${rules.identifier.start}]`, 'u').test(sql.slice(w))) return null;
        // Consume the name once so each following dollar pair cannot repeat the backscan.
        let j = i;
        while (j < sql.length && namePartBefore(sql, j + 1, rules.identifier)) j++;
        emitCode(sql.slice(i, j));
        i = j;
        codeEnd = i;
        continue;
      } else {
        const close = sql.indexOf('$$', i + 2);
        if (close === -1) return null;
        emitLiteral(close + 2, "''");
        continue;
      }
    }

    // Prefixed strings: E'...' (always escapes) and r'...' / rb'...' (never escape).
    if (/[A-Za-z]/.test(ch) && !namePartBefore(sql, i, rules.identifier)) {
      const prefix = /^([A-Za-z]{1,2})(['"])/.exec(sql.slice(i, i + 3));
      if (prefix) {
        const letters = prefix[1].toLowerCase();
        const quote = prefix[2];
        const quoteAt = i + prefix[1].length;
        if (rules.eStrings && letters === 'e' && quote === "'") {
          emitCode(sql.slice(i, quoteAt));
          i = quoteAt;
          const end = literalEnd(sql, i, quote, true);
          if (end === -1) return null;
          emitLiteral(end, "''");
          continue;
        }
        if (rules.rawStrings && (letters === 'r' || letters === 'rb' || letters === 'br') && rules.stringQuotes.includes(quote)) {
          emitCode(sql.slice(i, quoteAt));
          i = quoteAt;
          const triple = rules.tripleQuotes && sql.startsWith(quote.repeat(3), i);
          const end = triple ? tripleEnd(sql, i, quote, false) : literalEnd(sql, i, quote, false);
          if (end === -1) return null;
          // Some engines keep \' inside a raw string (Python rules); refuse rather than guess.
          const body = sql.slice(i, end);
          if (body.includes(`\\${quote}`)) return null;
          emitLiteral(end, "''");
          continue;
        }
      }
    }

    // Triple-quoted strings.
    if (rules.tripleQuotes && rules.stringQuotes.includes(ch) && sql.startsWith(ch.repeat(3), i)) {
      const end = tripleEnd(sql, i, ch, rules.backslashInStrings);
      if (end === -1) return null;
      emitLiteral(end, "''");
      continue;
    }

    // ClickHouse's ‘...’ strings and “...” names, masked as their ASCII forms so the checks read them as such.
    if (rules.unicodeQuotes && (ch === '\u2018' || ch === '\u201c')) {
      const isString = ch === '\u2018';
      const close = sql.indexOf(isString ? '\u2019' : '\u201d', i + 1);
      if (close === -1) return null;
      if (isString) emitLiteral(close + 1, "''");
      else emitLiteral(close + 1, '""', sql.slice(i + 1, close).replace(/"/g, '""'), '"');
      continue;
    }

    // Plain string literals and quoted identifiers.
    if (rules.stringQuotes.includes(ch) || rules.identQuotes.includes(ch)) {
      const isString = rules.stringQuotes.includes(ch);
      const end = literalEnd(sql, i, ch, isString ? rules.backslashInStrings : rules.backslashInIdents);
      if (end === -1) return null;
      if (!isString) {
        // An escape can spell a blocked function's name (`fil\x65`, U&"lo_\0069mport"); refuse rather than decode.
        if (rules.backslashInIdents && sql.slice(i + 1, end - 1).includes('\\')) return null;
        if (rules.unicodeIdents && /u&$/i.test(sql.slice(Math.max(0, i - 2), i))) return null;
      }
      emitLiteral(end, ch + ch, isString ? undefined : sql.slice(i + 1, end - 1));
      continue;
    }

    masked += ch;
    unquoted += ch;
    named += ch;
    parseable += rules.questionBinds && ch === '?' ? 'NULL' : ch;
    i++;
    // Keep an uncertain space right after code: to the engine it may end a name
    // (t\u200b). One after a ';', space or comment ends no name and stays out.
    if (ch !== ';' && (!isBlank(ch, rules.identifier) || (hasUncertainSpace(ch, rules.identifier) && codeEnd === i - 1))) codeEnd = i;
  }
  return { masked, unquoted, named, parseable, codeEnd, offsets };
}

/** `readings` holds every reading's scan (they share `masked`; quoted names can differ, e.g. MySQL "..." under ANSI_QUOTES). */
export type DialectScan = { ok: true; scan: ScanResult; readings: ScanResult[] } | { ok: false; reason: string };

/**
 * Lexes `sql` under every reading the dialect allows (base rules plus each
 * variant) and returns the first scan when all agree on the code. Refuses
 * unterminated literals and comments, and SQL whose statements differ between
 * readings (for example a \' that may or may not end a string).
 */
export function scanSqlWithVariants(sql: string, base: LexRules, variants: Partial<LexRules>[]): DialectScan {
  const readings = variants.length > 0 ? variants.map((v) => ({ ...base, ...v })) : [base];
  let first: ScanResult | null = null;
  const scans: ScanResult[] = [];
  for (const rules of readings) {
    const scan = scanSql(sql, rules);
    if (!scan) {
      return { ok: false, reason: 'it has an unterminated string, identifier or comment, or a construct that is not allowed (MySQL /*! */ comments and /*+ */ hints, Databricks /*+ */ hints, a backslash before the closing quote of a raw string, a backslash in a quoted identifier, a U&"..." identifier, a -- comment ending in a backslash on Databricks)' };
    }
    if (first && scan.masked !== first.masked) {
      return { ok: false, reason: 'its strings or comments could be read two ways (for example a backslash before a quote); write the literal without a backslash-escaped quote' };
    }
    first ??= scan;
    scans.push(scan);
  }
  return { ok: true, scan: first!, readings: scans };
}
