// Relative: the eval harness's config loads this without the @ alias (evals-config-load.test.ts).
import { QueryTimeoutError, ResultTooLargeError } from './errors';

/** runQuery's refusal of SQL that is not one read-only statement; nothing ran. */
export class QueryRefusedError extends Error {
  constructor() {
    super('Only SELECT queries are allowed');
    this.name = 'QueryRefusedError';
  }
}

/**
 * A query refused because its org has reached a warehouse limit
 * (warehouse-limits.ts); nothing ran. `message` is shown as written.
 */
export class WarehouseLimitError extends Error {
  constructor(
    readonly refused: 'warehouseQueriesPerHour' | 'warehouseQuerySecondsPerDay' | 'warehouseQuerySecondsPerMonth',
    message: string,
  ) {
    super(message);
    this.name = 'WarehouseLimitError';
  }
}

/** error_code of a query refused by a warehouse limit. */
export const REFUSED_BY_LIMIT = 'refused-by-limit';

/** Snowflake's codes for an object the SQL names that doesn't exist or isn't authorised. */
const MISSING_OBJECT_CODES = new Set([2003, 2043]);

/**
 * Whether a failed query is the SQL's fault rather than the warehouse's or the
 * network's: refused by runQuery, a result past its byte budget
 * (ResultTooLargeError), or failed by Snowflake with SQLSTATE class 42
 * (syntax error or access rule violation: compilation errors, unknown or
 * unauthorised objects), 22 (data exception: division by zero, a bad cast) or
 * 0A (a feature the statement uses that Snowflake doesn't support), or with
 * 02000 for a database, schema or stage that doesn't exist (002003, 002043;
 * a missing table is 42S02). The SDK's error is the cause of our wrapper
 * (adapters/snowflake: connection.ts, queries.ts), and carries Snowflake's numeric code too: an
 * error without one (another engine's, like mysql2's ER_* code, or one of
 * unknown shape) is not counted.
 */
export function isQueryInputError(error: unknown): boolean {
  if (error instanceof QueryRefusedError || error instanceof ResultTooLargeError) return true;
  const { sqlState, code } = sdkCause(error);
  const snowflakeCode = typeof code === 'number' || (typeof code === 'string' && /^\d+$/.test(code));
  if (!snowflakeCode || typeof sqlState !== 'string') return false;
  return /^(22|42|0A)/.test(sqlState) || (sqlState === '02000' && MISSING_OBJECT_CODES.has(Number(code)));
}

/**
 * What a failed query can be logged as: the refusal, 'timeout' for one stopped
 * by its deadline or signal and 'result-too-large' for one past its byte budget
 * (as the adapters' errorCode), or the SDK error's
 * SQLSTATE or code. Never the message, which can quote the SQL's literals.
 */
export function queryErrorCode(error: unknown): string {
  if (error instanceof QueryRefusedError) return 'refused';
  if (error instanceof WarehouseLimitError) return REFUSED_BY_LIMIT;
  if (error instanceof QueryTimeoutError) return 'timeout';
  if (error instanceof ResultTooLargeError) return 'result-too-large';
  const { sqlState, code } = sdkCause(error);
  if (typeof sqlState === 'string') return `SQLSTATE ${sqlState}`;
  if (typeof code === 'string' || typeof code === 'number') return `code ${code}`;
  return 'no code';
}

/** At most this many characters of a failed query's code are stored. */
export const MAX_LOGGED_ERROR_CODE_LENGTH = 64;

/**
 * A failed query's code as stored (query history, connection health). The
 * engine's code is read from its driver's error or its API's answer, which a
 * server can fill with anything. It is a SQLSTATE or a short code name, so only
 * those characters are kept, and at most MAX_LOGGED_ERROR_CODE_LENGTH of them.
 */
export function storedErrorCode(code: string): string {
  return code.replace(/[^A-Za-z0-9 _.:-]/g, '').slice(0, MAX_LOGGED_ERROR_CODE_LENGTH).trim() || 'no code';
}

function sdkCause(error: unknown): { sqlState?: unknown; code?: unknown } {
  const cause = error instanceof Error ? error.cause : undefined;
  return typeof cause === 'object' && cause !== null ? cause : {};
}
