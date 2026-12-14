import { describe, expect, it } from 'vitest';
import { ResultTooLargeError } from './errors';
import { isQueryInputError, queryErrorCode, QueryRefusedError } from './query-errors';

/** A failure as adapters/snowflake's connection.ts / queries.ts wrap it: the SDK's error is the cause. */
const failed = (sqlState?: string, code: string | number | undefined = '002003') =>
  new Error('Query execution failed: x', { cause: Object.assign(new Error('x'), { sqlState, code }) });

describe('isQueryInputError', () => {
  it('counts a refused query as the SQL\'s fault', () => {
    expect(isQueryInputError(new QueryRefusedError())).toBe(true);
  });

  it("counts a result past its byte budget as the SQL's fault: it asks for less", () => {
    expect(isQueryInputError(new ResultTooLargeError(16 * 1024 * 1024))).toBe(true);
  });

  it.each([
    ['a compilation error', '42000'],
    ['an object that does not exist or is not authorised', '42S02'],
    ['a division by zero', '22012'],
  ])('counts %s as the SQL\'s fault', (_name, sqlState) => {
    expect(isQueryInputError(failed(sqlState))).toBe(true);
  });

  // Snowflake: "002003 (02000): SQL compilation error: Schema 'ANALYTICS.TYPO' does not exist or not authorized."
  it.each([
    ['a database or schema that does not exist (002003)', '02000', '002003'],
    ['an object that does not exist or cannot be operated on (002043)', '02000', 2043],
    ['an unsupported feature', '0A000', '000002'],
  ])('counts %s as the SQL\'s fault', (_name, sqlState, code) => {
    expect(isQueryInputError(failed(sqlState, code))).toBe(true);
  });

  it('counts any other 02000 as not the SQL\'s fault', () => {
    expect(isQueryInputError(failed('02000', '000000'))).toBe(false);
  });

  it.each([
    ['a statement timeout', '57014'],
    ['a lost connection', '08003'],
  ])('counts %s as the warehouse\'s fault', (_name, sqlState) => {
    expect(isQueryInputError(failed(sqlState))).toBe(false);
  });

  it('counts a failure without a SQL state, such as a network error, as the warehouse\'s fault', () => {
    expect(isQueryInputError(failed())).toBe(false);
  });

  it('counts a value that is not an error as the warehouse\'s fault', () => {
    expect(isQueryInputError('boom')).toBe(false);
  });

  // What a route shows an editor is decided on the engine's own error.
  it.each([
    ['without a code', new Error('Query execution failed: x', { cause: Object.assign(new Error('x'), { sqlState: '42000' }) })],
    ["with mysql2's code (ER_PARSE_ERROR)", failed('42000', 'ER_PARSE_ERROR')],
    ['as a plain object, not an Error', { sqlState: '42000', code: '000904' }],
  ])('counts a class 42 SQL state %s as not the SQL\'s fault', (_name, error) => {
    expect(isQueryInputError(error)).toBe(false);
  });

  it("counts the SDK's code as a number or as digits", () => {
    expect(isQueryInputError(failed('42000', 904))).toBe(true);
    expect(isQueryInputError(failed('42000', '000904'))).toBe(true);
  });
});

describe('queryErrorCode', () => {
  it('names a refused query', () => {
    expect(queryErrorCode(new QueryRefusedError())).toBe('refused');
  });

  it('names a result past its byte budget', () => {
    expect(queryErrorCode(new ResultTooLargeError(1024))).toBe('result-too-large');
  });

  it("gives the SDK error's SQLSTATE when it has one", () => {
    expect(queryErrorCode(failed('22018', 100038))).toBe('SQLSTATE 22018');
  });

  it("gives the cause's code when there is no SQLSTATE", () => {
    expect(queryErrorCode(failed(undefined, 'ECONNRESET'))).toBe('code ECONNRESET');
  });

  it('says there is no code for a failure without a cause', () => {
    expect(queryErrorCode(new Error('Query execution failed: x'))).toBe('no code');
  });
});
