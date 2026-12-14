// A spreadsheet runs a cell starting with one of these as a formula.
const FORMULA_START = /^[=+\-@\t\r]/;

// A plain decimal number, as an exact NUMBER arrives as text (an integer past
// 2^53 or a decimal no double holds; Snowflake's fetchAsString, or
// Postgres' bigint and numeric). Excel, Sheets and LibreOffice read it as a
// number, never a formula: nothing but digits follows the sign. No leading
// "+", whitespace or line break.
const PLAIN_NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/;

/**
 * `text` (the CSV text of `value`) prefixed with `'` when a spreadsheet would
 * read it as a formula. Numbers keep their text, so a negative number stays a
 * number, and so does a string that is only a plain decimal number ("-42",
 * "-9007199254740993"); a string such as "-1+2" or "-A1" is guarded.
 */
export function guardFormula(value: unknown, text: string): string {
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return text;
  return FORMULA_START.test(text) && !PLAIN_NUMBER.test(text) ? `'${text}` : text;
}
