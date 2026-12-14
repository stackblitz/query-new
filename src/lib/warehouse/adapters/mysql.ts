import net, { type LookupFunction } from 'node:net';
import { createConnection, type ConnectionOptions, type FieldPacket } from 'mysql2/promise';
import { hostGuard as defaultHostGuard, HostRefusedError, TENANT_HOST_POLICY, type HostGuard, type HostPolicy } from '@/lib/net/host-policy';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { beforeDeadline, CheckList, DeadlineError, filterTables, redactSecrets } from '../checks';
import { ObjectNameError, QueryTimeoutError, ResultTooLargeError } from '../errors';
import { DIALECTS, type Dialect } from '../dialects';
import { decimalToJson, dedupeColumnNames, int64ToJson, toJsonSafe } from '../normalize';
import { assertReadOnlySql } from '../read-only';
import { applyRowLimit } from '../row-limit';
import { readWithinBudget, ResultBudget, type ByteSource } from '../result-size';
import type {
  CatalogSnapshot,
  CatalogSnapshotOptions,
  ConnectionTestResult,
  JsonValue,
  IntrospectionDeadline,
  ListTablesFilter,
  QueryParams,
  QueryResult,
  RunQueryOptions,
  TableDescription,
  SchemaList,
  TableInfo,
  TableKind,
  TableRef,
  WarehouseAdapter,
  WarehouseClient,
} from '../types';
import { introspectionSnapshot } from '../snapshot';
import { mysqlConnection, type MysqlSettings, type MysqlFlavor } from '../settings/mysql';
import { mysqlForm } from '../forms/mysql';
import { mysqlAccountPart, mysqlSetupGuide } from '../guides/mysql';

// MySQL and MariaDB, and what speaks them: Aurora MySQL, RDS, Cloud SQL,
// PlanetScale (W.17). One adapter; the settings' flavor picks the
// dialect and the time-limit variable. Layers, outermost first:
// 1. grants are the boundary (setupGuide; test() reads SHOW GRANTS);
// 2. every call runs in START TRANSACTION READ ONLY with a per-call time limit
//    (max_execution_time on MySQL, max_statement_time on MariaDB), and ends in
//    ROLLBACK; a client-side guard runs KILL QUERY past the limit;
// 3. multipleStatements stays off, so the server rejects a second statement;
// 4. the MySQL/MariaDB read-only guard runs before anything reaches the server.
// Nothing here has run against a real server yet (no server on the build
// machine): mysql.db.test.ts is the suite to run in CI.

// ---------------------------------------------------------------------------
// Settings: in ../settings/mysql.ts, which org config loads without this driver.

export { MysqlSettingsSchema, type MysqlSettings, type MysqlFlavor } from '../settings/mysql';

// ---------------------------------------------------------------------------
// Connection

/** A statement, optionally with rows as arrays (mysql2's rowsAsArray), so same-named columns all survive. */
export type MysqlStatement = string | { sql: string; rowsAsArray?: boolean };

/** The part of mysql2's promise Connection the adapter uses, so tests can stand in for it. */
export interface MysqlConnection {
  readonly threadId: number | null;
  query(statement: MysqlStatement): Promise<[unknown, FieldPacket[] | undefined]>;
  execute(statement: MysqlStatement, values: unknown[]): Promise<[unknown, FieldPacket[] | undefined]>;
  end(): Promise<void>;
  destroy(): void;
  on(event: 'error' | 'end', listener: (...args: unknown[]) => void): unknown;
}

/** mysql2's createConnection (promise API), swappable for tests. */
export type MysqlConnectionFactory = (options: ConnectionOptions) => Promise<MysqlConnection>;

export const defaultMysqlConnectionFactory: MysqlConnectionFactory = (options) =>
  createConnection(options) as unknown as Promise<MysqlConnection>;

export interface MysqlConnectionParams {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: { mode: MysqlSettings['ssl']['mode']; ca?: string };
  connectTimeoutMs: number;
  /** The host policy's lookup (HostGuard.lookup): the socket connects only to addresses it passed. */
  lookup?: LookupFunction;
}

/**
 * mysql2's options. Values stay exact: big integers and decimals as strings
 * (normalised per column below), dates as the server's text, never a JS Date
 * in the host's zone, JSON as its text (parsed once, below: mysql2's own parse
 * would make a JSON string scalar indistinguishable from JSON text and round
 * big integers). multipleStatements off is mysql2's default, kept explicit:
 * the server then refuses text with two statements.
 */
export function mysqlConnectionOptions(params: MysqlConnectionParams): ConnectionOptions {
  return {
    host: params.host,
    port: params.port,
    user: params.user,
    password: params.password,
    database: params.database,
    ssl: mysqlSsl(params.ssl),
    multipleStatements: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    jsonStrings: true,
    decimalNumbers: false,
    timezone: 'Z',
    charset: 'utf8mb4',
    connectTimeout: params.connectTimeoutMs,
    // execute() keeps each statement prepared on the server; bound it, as servers cap prepared statements (max_prepared_stmt_count).
    maxPreparedStatements: 16,
    connectAttributes: { program_name: 'query.new' },
    // mysql2 dials with net.connect(port, host), which takes no lookup; TLS still takes its servername from `host`.
    // Its socket defaults (no delay, keep-alive) apply only to a socket it dials itself, so they are set here.
    ...(params.lookup && { stream: () => net.connect({ host: params.host, port: params.port, lookup: params.lookup, noDelay: true, keepAlive: true }) }),
  };
}

function mysqlSsl(ssl: MysqlConnectionParams['ssl']): ConnectionOptions['ssl'] {
  if (ssl.mode === 'disable') return undefined;
  if (ssl.mode === 'require') return { rejectUnauthorized: false };
  // mysql2 checks the host name only with verifyIdentity; rejectUnauthorized alone accepts any valid certificate.
  return { rejectUnauthorized: true, verifyIdentity: true, ...(ssl.ca && { ca: ssl.ca }) };
}

/** A connected mysql2 connection with an error listener (an idle connection's error would otherwise crash the process). */
async function connectMysql(options: ConnectionOptions, connect: MysqlConnectionFactory): Promise<MysqlConnection> {
  const connection = await connect(options);
  connection.on('error', () => {});
  return connection;
}

// ---------------------------------------------------------------------------
// Result types

/** MySQL protocol column types (mysql2's Types). */
const T = {
  DECIMAL: 0, TIMESTAMP: 7, LONGLONG: 8, DATE: 10, TIME: 11, DATETIME: 12, YEAR: 13, NEWDATE: 14, BIT: 16,
  VECTOR: 242, JSON: 245, NEWDECIMAL: 246,
} as const;

const DATETIME_TEXT = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)$/;

/**
 * DATETIME and TIMESTAMP text ('2024-01-15 23:30:00.123456') as ISO. DATETIME
 * has no zone, so none is added. TIMESTAMP is stored in UTC and written in the
 * session's time_zone, which each call sets to '+00:00': it gets a Z. Zero
 * dates ('0000-00-00 00:00:00') stay as the server wrote them.
 */
export function mysqlDatetimeToJson(text: string, utc: boolean): string {
  const m = DATETIME_TEXT.exec(text);
  if (!m || m[1] === '0000-00-00') return text;
  return `${m[1]}T${m[2]}${utc ? 'Z' : ''}`;
}

/** BIT(n) arrives as big-endian bytes: a number when it is a safe integer, else its exact decimal string. */
function bitToJson(bytes: Uint8Array): number | string {
  let n = BigInt(0);
  for (const byte of bytes) n = n * BigInt(256) + BigInt(byte);
  return int64ToJson(n);
}

const JSON_NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * JSON text with each number a double can't hold exactly (an integer past
 * 2^53, more decimal digits than a double keeps) written as a string of its
 * digits, the BIGINT and DECIMAL rule. Exponent forms are left as numbers.
 * Not a validator: JSON.parse still rejects text that isn't JSON.
 */
function quoteInexactNumbers(text: string): string {
  let out = '';
  let copied = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      JSON_NUMBER.lastIndex = i;
      const token = JSON_NUMBER.exec(text)?.[0];
      if (!token) continue;
      if (!/[eE]/.test(token) && typeof decimalToJson(token) === 'string') {
        out += `${text.slice(copied, i)}"${token}"`;
        copied = i + token.length;
      }
      i += token.length - 1;
    }
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/** JSON text parsed once, numbers exact (above); text that isn't JSON stays text. */
export function parseJsonText(text: string): JsonValue {
  try {
    return toJsonSafe(JSON.parse(quoteInexactNumbers(text)));
  } catch {
    return text;
  }
}

/**
 * One value as JSON, by its column's protocol type: BIGINT and DECIMAL as
 * numbers only when exact, DATE as 'YYYY-MM-DD', DATETIME/TIMESTAMP as ISO
 * (above), TIME as text ('838:59:59'), YEAR as a number, BIT as a number (or
 * exact string past 2^53), JSON parsed from its text, numbers exact (MariaDB's
 * JSON is LONGTEXT, parsed when the server marks it json), binary strings and BLOBs as base64. GEOMETRY is
 * what mysql2 makes of it ({ x, y } for a point, arrays of points for lines
 * and polygons; the SRID is dropped).
 */
export function mysqlValueToJson(value: unknown, field: Pick<FieldPacket, 'columnType' | 'extendedFormat'>): JsonValue {
  if (value === null || value === undefined) return null;
  if (field.extendedFormat === 'json' && typeof value === 'string') return parseJsonText(value);
  switch (field.columnType) {
    case T.LONGLONG:
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' ? int64ToJson(value) : toJsonSafe(value);
    case T.DECIMAL:
    case T.NEWDECIMAL:
      return typeof value === 'string' || typeof value === 'number' ? decimalToJson(value) : toJsonSafe(value);
    case T.DATETIME:
    case T.TIMESTAMP:
      return typeof value === 'string' ? mysqlDatetimeToJson(value, field.columnType === T.TIMESTAMP) : toJsonSafe(value);
    case T.DATE:
    case T.NEWDATE:
    case T.TIME:
      return typeof value === 'string' ? value : toJsonSafe(value);
    case T.YEAR:
      return Number(value);
    case T.BIT:
      return value instanceof Uint8Array ? bitToJson(value) : toJsonSafe(value);
    case T.JSON:
      return typeof value === 'string' ? parseJsonText(value) : toJsonSafe(value);
    case T.VECTOR:
      return ArrayBuffer.isView(value) ? Array.from(value as unknown as ArrayLike<number>) : toJsonSafe(value);
  }
  return toJsonSafe(value);
}

/** mysql2's rows as arrays (rowsAsArray) as JSON-safe rows keyed by `columns` (deduped names), positionally. */
export function normalizeMysqlRows(rows: unknown[][], fields: FieldPacket[], columns: string[]): Record<string, JsonValue>[] {
  return rows.map((row) => {
    const out: Record<string, JsonValue> = {};
    fields.forEach((field, i) => {
      out[columns[i]] = mysqlValueToJson(row[i], field);
    });
    return out;
  });
}

// ---------------------------------------------------------------------------
// Errors

// Shared by every adapter (errors.ts); exported here too, as before.
export { QueryTimeoutError };

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

interface DriverInfo {
  errno?: number;
  sqlState?: string;
  code?: string;
}

/** The driver's errno, sqlState and code, from the error or its causes. */
export function mysqlDriverInfo(error: unknown): DriverInfo {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const { errno, sqlState, code } = e as { errno?: unknown; sqlState?: unknown; code?: unknown };
    // Node's own errors carry a negative errno (ECONNREFUSED is -61); only the server's positive codes count.
    const info: DriverInfo = {
      ...(typeof errno === 'number' && errno > 0 && { errno }),
      ...(typeof sqlState === 'string' && /^[0-9A-Z]{5}$/.test(sqlState) && { sqlState }),
      ...(typeof code === 'string' && code !== '' && { code }),
    };
    if (info.errno !== undefined || info.sqlState !== undefined || info.code !== undefined) return info;
  }
  return {};
}

/** MySQL's max_execution_time (ER_QUERY_TIMEOUT) and MariaDB's max_statement_time (ER_STATEMENT_TIMEOUT). */
const TIMEOUT_ERRNOS = new Set([3024, 1969]);
// No such table, unknown column, table or column access denied, a write in our read-only transaction.
const INPUT_ERRNOS = new Set([1146, 1054, 1142, 1143, 1792]);
// Sign-in (access denied, unknown database), connection lost or refused (client codes 2003, 2005, 2013), and a query killed by someone else.
// Also the account's limits and grants, which are SQLSTATE 42000 but not the SQL's: a database it may not use (1044),
// too many connections (1203), a per-hour resource (1226).
const NOT_INPUT_ERRNOS = new Set([1045, 1049, 2003, 2005, 2013, 1317, 1044, 1203, 1226]);
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'PROTOCOL_CONNECTION_LOST']);

/**
 * What a failed query is logged as: never the message, which can quote the
 * SQL's literals. A SQLSTATE where it says something; HY000 is MySQL's
 * catch-all (a timeout is HY000 too), so then the server's errno, and for
 * client-side failures mysql2's code (ECONNREFUSED, PROTOCOL_CONNECTION_LOST).
 */
export function mysqlErrorCode(error: unknown): string {
  if (error instanceof QueryRefusedError) return 'refused';
  if (error instanceof QueryTimeoutError) return 'timeout';
  if (error instanceof ResultTooLargeError) return 'result-too-large';
  const { errno, sqlState, code } = mysqlDriverInfo(error);
  if (errno !== undefined && TIMEOUT_ERRNOS.has(errno)) return 'timeout';
  if (sqlState && sqlState !== 'HY000') return `SQLSTATE ${sqlState}`;
  if (errno !== undefined) return `errno ${errno}`;
  if (code) return `code ${code}`;
  return 'no code';
}

/**
 * Whether the SQL is at fault: refused by the guard, a result past its byte
 * budget (ResultTooLargeError), an unknown or forbidden
 * table or column, a write in the read-only transaction (1792), or SQLSTATE
 * class 42 (syntax, access) or 22 (bad data) from the server. Timeouts, sign-in,
 * the account's limits, the network and server trouble are not.
 */
export function isMysqlInputError(error: unknown): boolean {
  if (error instanceof QueryRefusedError || error instanceof ResultTooLargeError) return true;
  if (error instanceof QueryTimeoutError) return false;
  const { errno, sqlState, code } = mysqlDriverInfo(error);
  if (errno !== undefined) {
    if (INPUT_ERRNOS.has(errno)) return true;
    if (TIMEOUT_ERRNOS.has(errno) || NOT_INPUT_ERRNOS.has(errno)) return false;
  }
  if (code && NETWORK_CODES.has(code)) return false;
  // The server's errno with it: a SQL state alone is another engine's error, or one of unknown shape.
  return errno !== undefined && sqlState !== undefined && /^(42|22)/.test(sqlState);
}

/** A driver error as ours: redacted message, the original as `cause`; the server's own time limit as a timeout. */
function wrapQueryError(error: unknown, secrets: readonly string[], timeoutMs: number): Error {
  if (error instanceof QueryRefusedError || error instanceof QueryTimeoutError || error instanceof ResultTooLargeError) return error;
  const { errno } = mysqlDriverInfo(error);
  if (errno !== undefined && TIMEOUT_ERRNOS.has(errno)) return new QueryTimeoutError('timeout', timeoutMs, { cause: error });
  const message = error instanceof Error ? error.message : String(error);
  return new Error(redactSecrets(`Query execution failed: ${message}`, secrets), { cause: error });
}

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * A failed sign-in in plain words, built from our settings and the error's
 * codes so no secret can appear; the default case quotes the driver's
 * message, redacted.
 */
export function describeMysqlConnectError(
  error: unknown,
  target: { host: string; port: number; database: string; user: string },
  timeoutMs: number,
  secrets: readonly string[],
): string {
  if (error instanceof HostRefusedError) return error.message;
  const where = `${target.host}:${target.port}`;
  const message = error instanceof Error ? error.message : String(error);
  const { errno, code } = mysqlDriverInfo(error);
  const noAnswer = `No answer from ${where} within ${formatSeconds(timeoutMs)}. Check the host, the port, and that the server's firewall allows this server's IP address.`;
  if (error instanceof DeadlineError) return noAnswer;
  if (code && TLS_CODES.has(code)) {
    return code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      ? `The server's TLS certificate isn't for "${target.host}". Connect with the host name on the certificate.`
      : `The server's TLS certificate couldn't be verified (${code}). Add its CA certificate as ssl.caRef, or set ssl.mode to "require" to encrypt without verifying.`;
  }
  switch (errno) {
    case 1045:
      return `Access denied for user "${target.user}": the password is wrong, or the user may not sign in from this server's IP address (check its host part, e.g. '${target.user}'@'%').`;
    case 1049:
      return `Database "${target.database}" doesn't exist on ${where}.`;
    case 1044:
      return `User "${target.user}" has no access to database "${target.database}". Grant it SELECT there (see the setup guide).`;
    case 1130:
      return `${where} doesn't allow sign-ins from this server's IP address. Add a user whose host part matches it.`;
    case 1040:
      return `${where} has no free connections (too many connections). Try again, or raise max_connections.`;
    case 3159:
      return `The server requires TLS (require_secure_transport): set ssl.mode to "require" or "verify-full".`;
    case 2003:
      return `${where} refused the connection. Check the host and the port, and that the server accepts TCP connections.`;
  }
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Couldn't resolve host "${target.host}". Check the host name.`;
    case 'ECONNREFUSED':
      return `${where} refused the connection. Check the host and the port, and that the server accepts TCP connections.`;
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return noAnswer;
    case 'ECONNRESET':
    case 'PROTOCOL_CONNECTION_LOST':
      return `${where} closed the connection during sign-in. Check ssl.mode, and that this server's IP address is allowed.`;
    case 'HANDSHAKE_NO_SSL_SUPPORT':
      return `${where} doesn't accept TLS connections: set ssl.mode to "disable", or enable TLS on the server.`;
  }
  return redactSecrets(`Could not sign in: ${message}`, secrets);
}

// ---------------------------------------------------------------------------
// Read-only transactions with a client-side guard

export interface MysqlSessionOptions {
  flavor: MysqlFlavor;
  /** Runs KILL QUERY for connection `threadId`, from another connection. */
  killQuery: (threadId: number) => Promise<void>;
  /** How long past the server's time limit the client waits before killing the query itself. */
  graceMs?: number;
  /** For redaction of driver messages. */
  secrets?: readonly string[];
}

const DEFAULT_GRACE_MS = 2_000;
const KILL_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 5_000;
// setTimeout fires at once past 2^31 - 1 ms; MariaDB's max_statement_time stops at a year anyway.
const MAX_TIMEOUT_MS = 2_000_000_000;

/**
 * The statement that sets a call's time limit, and the session time zone that
 * TIMESTAMP text is written in. MySQL's max_execution_time is in ms and
 * applies to SELECT only; MariaDB's max_statement_time is in seconds
 * (fractions allowed) and applies to every statement. Our own fixed SQL.
 * No `ms`: the time zone alone, and the session's own limit holds.
 */
export function timeLimitSql(flavor: MysqlFlavor, ms: number | undefined): string {
  if (ms === undefined) return "SET SESSION time_zone = '+00:00'";
  return flavor === 'mariadb'
    ? `SET SESSION max_statement_time = ${ms / 1000}, time_zone = '+00:00'`
    : `SET SESSION max_execution_time = ${ms}, time_zone = '+00:00'`;
}

/** Reads the session's own time limit (sessionTimeLimitMs), as `limit`. */
export function sessionTimeLimitSql(flavor: MysqlFlavor): string {
  return flavor === 'mariadb' ? 'SELECT @@SESSION.max_statement_time AS `limit`' : 'SELECT @@SESSION.max_execution_time AS `limit`';
}

/** sessionTimeLimitSql's answer in ms (0: no limit); null for anything else. */
export function sessionTimeLimitMs(flavor: MysqlFlavor, value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.ceil(flavor === 'mariadb' ? n * 1000 : n);
}

/**
 * One connection, each call in its own `START TRANSACTION READ ONLY` with the
 * time limit set, rolled back. The limit is never above the session's own (the
 * server's global, or a lower one the customer set), read once before the
 * first call's SET SESSION, which outlasts the call. Unreadable:
 * no limit is set, and theirs holds. Calls run one after another: a connection runs
 * one statement at a time, and two interleaved calls would put the second
 * call's query inside the first one's transaction, or after its ROLLBACK
 * with no read-only transaction at all. A call's time limit starts when its
 * turn comes.
 *
 * If the server hasn't answered by the limit plus a grace period (an optimizer
 * hint can lift max_execution_time, and it never covers SHOW), or the signal
 * aborts, the call rejects with QueryTimeoutError at once (an answer that
 * lands afterwards is dropped), and the session runs KILL QUERY from a second
 * connection, then destroys its own connection. Behind a proxy that
 * multiplexes connections (ProxySQL, Vitess), the handshake's thread id may
 * not be the backend's: the destroy still frees the client.
 */
export class MysqlSession {
  private closed = false;
  private readonly graceMs: number;
  /** The end of the last queued call: the next one starts after it, whatever its outcome. */
  private tail: Promise<unknown> = Promise.resolve();
  /** sessionTimeLimitMs's, once the first call has read it. */
  private sessionLimitMs?: number | null;

  constructor(
    readonly connection: MysqlConnection,
    private readonly options: MysqlSessionOptions,
  ) {
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    connection.on('error', () => {
      this.closed = true;
    });
    connection.on('end', () => {
      this.closed = true;
    });
    // A socket destroyed under the driver (readMysqlWithinBudget) emits neither.
    mysqlSocket(connection)?.once('close', () => {
      this.closed = true;
    });
  }

  get secrets(): readonly string[] {
    return this.options.secrets ?? [];
  }

  /** The time limit a call limited to `ms` runs under: the session's own when lower. What a server timeout is reported as. */
  serverLimitMs(ms: number): number {
    const limit = this.sessionLimitMs;
    return limit ? Math.min(ms, limit) : ms;
  }

  transaction<T>(timeoutMs: number, signal: AbortSignal | undefined, body: (connection: MysqlConnection) => Promise<T>): Promise<T> {
    // A zero limit means none to both servers, so never round down to it.
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return Promise.reject(new Error(`Invalid timeout: ${timeoutMs}`));
    const turn = this.tail.then(() => this.runTransaction(Math.min(Math.ceil(timeoutMs), MAX_TIMEOUT_MS), signal, body));
    this.tail = turn.catch(() => {});
    return turn;
  }

  private async runTransaction<T>(ms: number, signal: AbortSignal | undefined, body: (connection: MysqlConnection) => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    if (this.closed) throw new Error('This connection is closed; open a new one.');

    const connection = this.connection;
    const work = (async () => {
      let result: T;
      try {
        if (this.sessionLimitMs === undefined) {
          const [rows] = await readMysqlWithinDefaultBudget(connection, () => connection.query(sessionTimeLimitSql(this.options.flavor)));
          this.sessionLimitMs = sessionTimeLimitMs(this.options.flavor, (rows as { limit?: unknown }[] | undefined)?.[0]?.limit);
        }
        const limit = this.sessionLimitMs;
        await readMysqlWithinDefaultBudget(connection, () => connection.query('START TRANSACTION READ ONLY'));
        await readMysqlWithinDefaultBudget(connection, () => connection.query(timeLimitSql(this.options.flavor, limit === null ? undefined : limit > 0 ? Math.min(ms, limit) : ms)));
        result = await body(connection);
      } catch (error) {
        await readMysqlWithinDefaultBudget(connection, () => connection.query('ROLLBACK')).catch(() => {});
        throw error;
      }
      await readMysqlWithinDefaultBudget(connection, () => connection.query('ROLLBACK'));
      return result;
    })();

    let stopped: QueryTimeoutError | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_, reject) => {
      const stop = (reason: 'timeout' | 'aborted') => {
        if (stopped) return;
        stopped = new QueryTimeoutError(reason, ms);
        this.closed = true;
        // Settle now: the KILL round-trip mustn't give a late answer the time to win the race.
        reject(stopped);
        void this.abandon();
      };
      timer = setTimeout(() => stop('timeout'), ms + this.graceMs);
      onAbort = () => stop('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    // Once the guard has fired, the work fails with the connection; that failure is expected.
    work.catch(() => {});
    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (stopped) throw stopped;
      throw error;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  /** KILL QUERY (bounded), then drop the connection; never rejects. */
  private async abandon(): Promise<void> {
    const threadId = this.connection.threadId;
    if (typeof threadId === 'number' && Number.isInteger(threadId) && threadId > 0) {
      await beforeDeadline(this.options.killQuery(threadId), Date.now() + KILL_TIMEOUT_MS).catch(() => {});
    }
    this.connection.destroy();
  }

  /** False once the session has ended: dropped by the server, abandoned after a timeout, or closed. */
  get open(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    if (this.closed) {
      this.connection.destroy();
      return;
    }
    this.closed = true;
    // end() waits for the server's reply to QUIT, which a wedged server never sends.
    await beforeDeadline(this.connection.end(), Date.now() + CLOSE_TIMEOUT_MS).catch(() => this.connection.destroy());
  }
}

type MysqlSocket = ByteSource & { destroy(): void; once(event: 'close', listener: () => void): unknown };

/** The socket under mysql2's promise connection, on its core connection; a test's stand-in may have none. */
function mysqlSocket(connection: MysqlConnection): MysqlSocket | undefined {
  return (connection as unknown as { connection?: { stream?: MysqlSocket } }).connection?.stream;
}

/**
 * `read()`, with what the server sends on `connection`'s socket meanwhile
 * counted against `budget` (readWithinBudget): mysql2 reads a whole packet,
 * and a row of several packets, before it parses the row, so the count is on
 * the wire. Past the budget the socket itself is destroyed, as destroyPgClient
 * does for pg: mysql2's destroy() only half-closes it (stream.end()), and the
 * driver goes on reading and buffering whatever the server still sends. The
 * session ends, and the caller's next call opens a new one. A test's stand-in
 * may have no socket, and reads uncounted.
 */
function readMysqlWithinBudget<T>(connection: MysqlConnection, budget: ResultBudget, read: () => Promise<T>): Promise<T> {
  const socket = mysqlSocket(connection);
  const stop = () => {
    connection.destroy();
    socket?.destroy();
  };
  return socket ? readWithinBudget(socket, budget, stop, read) : read();
}

/**
 * readMysqlWithinBudget with the default budget (DEFAULT_RESULT_MAX_BYTES), for
 * what the adapter sends itself: the session's setup, introspection, the
 * connection test. A server of the tenant's answers those as it likes too.
 */
function readMysqlWithinDefaultBudget<T>(connection: MysqlConnection, read: () => Promise<T>): Promise<T> {
  return readMysqlWithinBudget(connection, new ResultBudget(), read);
}

/**
 * KILL QUERY from a short-lived second connection with the same settings: the
 * same user may kill its own queries. The KILL and the goodbye share one
 * deadline; past it the connection is destroyed, so a wedged server can't keep
 * it open.
 */
export function mysqlKillQuery(options: ConnectionOptions, connect: MysqlConnectionFactory): (threadId: number) => Promise<void> {
  return async (threadId) => {
    if (!Number.isInteger(threadId) || threadId < 1) throw new Error(`Invalid thread id: ${threadId}`);
    const deadline = Date.now() + KILL_TIMEOUT_MS;
    const connection = await connectMysql({ ...options, connectTimeout: KILL_TIMEOUT_MS }, connect);
    try {
      await beforeDeadline(connection.query(`KILL QUERY ${threadId}`), deadline);
      await beforeDeadline(connection.end(), deadline);
    } catch (error) {
      connection.destroy();
      throw error;
    }
  };
}

// ---------------------------------------------------------------------------
// Introspection (information_schema shows only what the user has some privilege on)

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');

const listTablesSql = (databases: number) => `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, TABLE_TYPE AS table_type,
       TABLE_ROWS AS table_rows, TABLE_COMMENT AS table_comment
FROM information_schema.TABLES
WHERE TABLE_SCHEMA IN (${placeholders(databases)})
ORDER BY 1, 2`;

// In MySQL a database is a schema: every database the user can see on the server, but the server's own.
// TABLES shows the same tables listTables does.
const LIST_SCHEMAS_SQL = `SELECT s.SCHEMA_NAME AS name, COUNT(t.TABLE_NAME) AS table_count
FROM information_schema.SCHEMATA s
LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME
WHERE s.SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
GROUP BY s.SCHEMA_NAME
ORDER BY 1`;

const DESCRIBE_TABLE_SQL = `SELECT TABLE_TYPE AS table_type, TABLE_COMMENT AS table_comment
FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`;

const DESCRIBE_COLUMNS_SQL = `SELECT COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type, IS_NULLABLE AS is_nullable,
       COLUMN_DEFAULT AS column_default, COLUMN_COMMENT AS column_comment
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
ORDER BY ORDINAL_POSITION`;

function tableKind(type: unknown): TableKind {
  if (type === 'BASE TABLE') return 'TABLE';
  if (type === 'VIEW') return 'VIEW';
  return 'OTHER';
}

/** information_schema text; some servers send it as binary. */
function textOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return null;
}

/** '' means no comment, and MySQL gives every view the comment 'VIEW'. */
function tableComment(comment: unknown, kind: TableKind): string | null {
  const text = textOf(comment);
  return !text || (kind === 'VIEW' && text === 'VIEW') ? null : text;
}

/** TABLE_ROWS: InnoDB's estimate (BIGINT UNSIGNED, so a string here), NULL for views. */
function rowEstimate(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Bounds list_tables and describe_table, which take no timeout of their own. */
const INTROSPECTION_TIMEOUT_MS = 30_000;

function rowsOf(result: [unknown, FieldPacket[] | undefined]): Record<string, unknown>[] {
  return Array.isArray(result[0]) ? (result[0] as Record<string, unknown>[]) : [];
}

// ---------------------------------------------------------------------------
// The client

/**
 * Params for MySQL: positional `?`, bound server-side through execute(). Not
 * query() with values: mysql2 would escape them into the text with
 * backslashes, which NO_BACKSLASH_ESCAPES reads differently.
 */
function positionalParams(params: QueryParams | undefined): unknown[] | undefined {
  if (params === undefined) return undefined;
  if (!Array.isArray(params)) {
    throw new Error('MySQL takes positional parameters (?) as an array, not named ones');
  }
  if (params.some(Array.isArray)) {
    throw new Error('MySQL has no array parameters: write IN (?, ?, ...) with one parameter per value');
  }
  return params;
}

class MysqlClient implements WarehouseClient {
  constructor(
    private readonly session: MysqlSession,
    private readonly databases: readonly string[],
    private readonly dialect: Dialect,
  ) {}

  errorCode(error: unknown): string {
    return mysqlErrorCode(error);
  }

  async runQuery(sql: string, { maxRows, maxBytes, timeoutMs, params, signal }: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach the server.
    const scan = assertReadOnlySql(sql, this.dialect);
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    const budget = new ResultBudget(maxBytes);
    const values = positionalParams(params);
    // A LIMIT rather than reading a stream and stopping: mysql2 can only stop a result set early by dropping the connection.
    const capped = applyRowLimit(sql, scan, this.dialect, maxRows + 1).sql;
    const started = Date.now();
    try {
      const { columns, rows, truncated } = await this.session.transaction(timeoutMs, signal, async (connection) => {
        const statement = { sql: capped, rowsAsArray: true };
        const result = await readMysqlWithinBudget(connection, budget, () => (values ? connection.execute(statement, values) : connection.query(statement)));
        const fields = result[1] ?? [];
        const all = Array.isArray(result[0]) ? (result[0] as unknown[][]) : [];
        const columns = dedupeColumnNames(fields.map((f) => f.name));
        return {
          columns,
          rows: normalizeMysqlRows(all.slice(0, maxRows), fields, columns),
          // The LIMIT is maxRows + 1: a row past maxRows means there were more.
          truncated: all.length > maxRows,
        };
      });
      return { columns, rows, truncated, usage: { durationMs: Date.now() - started } };
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.serverLimitMs(Math.min(Math.ceil(timeoutMs), MAX_TIMEOUT_MS)));
    }
  }

  async listTables(filter: ListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<TableInfo[]> {
    const databases = filter.schemas ? this.databases.filter((d) => filter.schemas!.includes(d)) : [...this.databases];
    if (databases.length === 0) return [];
    const rows = rowsOf(await this.introspect((c) => c.execute(listTablesSql(databases.length), databases), deadline));
    const tables = rows.map((row): TableInfo => {
      const kind = tableKind(textOf(row.table_type));
      return {
        schema: String(textOf(row.table_schema)),
        name: String(textOf(row.table_name)),
        kind,
        rowEstimate: kind === 'VIEW' ? null : rowEstimate(row.table_rows),
        description: tableComment(row.table_comment, kind),
      };
    });
    return filterTables(tables, filter.pattern);
  }

  async listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList> {
    const rows = rowsOf(await this.introspect((c) => c.query(LIST_SCHEMAS_SQL), deadline));
    return { schemas: rows.map((row) => ({ name: String(textOf(row.name)), tableCount: Number(row.table_count) })), complete: true };
  }

  async describeTable(table: TableRef, deadline?: IntrospectionDeadline): Promise<TableDescription> {
    const ref = { schema: table.schema, name: table.name };
    const notFound = () => new ObjectNameError(`Table ${table.schema}.${table.name} not found (or not visible to this user)`);
    if (!this.databases.includes(table.schema)) throw notFound();
    const [info, columns] = await this.introspect(async (c) => [
      rowsOf(await c.execute(DESCRIBE_TABLE_SQL, [ref.schema, ref.name])),
      rowsOf(await c.execute(DESCRIBE_COLUMNS_SQL, [ref.schema, ref.name])),
    ], deadline);
    if (columns.length === 0) throw notFound();
    const kind = tableKind(textOf(info[0]?.table_type));
    return {
      table: ref,
      kind,
      description: tableComment(info[0]?.table_comment, kind),
      columns: columns.map((row) => ({
        name: String(textOf(row.column_name)),
        type: String(textOf(row.column_type)),
        nullable: textOf(row.is_nullable) === 'YES',
        defaultValue: this.columnDefault(row.column_default),
        comment: textOf(row.column_comment) || null,
      })),
    };
  }

  /** MariaDB writes a missing default as the text 'NULL' (a string default is quoted: 'NULL' with quotes). */
  private columnDefault(value: unknown): string | null {
    const text = textOf(value);
    return this.dialect.name === 'mariadb' && text === 'NULL' ? null : text;
  }

  private async introspect<T>(body: (connection: MysqlConnection) => Promise<T>, { timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS }): Promise<T> {
    try {
      return await this.session.transaction(timeoutMs, signal, (connection) => readMysqlWithinDefaultBudget(connection, () => body(connection)));
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.serverLimitMs(Math.min(Math.ceil(timeoutMs), MAX_TIMEOUT_MS)));
    }
  }

  /** The onboarding drafter's catalog over listTables and describeTable, named for the first configured database, the default for unqualified names: in MySQL a database is a schema, and a table's name is database.table (the draft names them so). */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot> {
    return introspectionSnapshot(this, { engine: 'mysql', database: this.databases[0], defaultSchema: this.databases[0] }, options);
  }

  isOpen(): boolean {
    return this.session.open;
  }

  close(): Promise<void> {
    return this.session.close();
  }
}

// ---------------------------------------------------------------------------
// Grants

/** Privileges a read-only user may hold. */
const READ_PRIVILEGES = new Set(['SELECT', 'SHOW VIEW', 'USAGE', 'SHOW DATABASES']);

export type GrantLine =
  | { kind: 'privileges'; privileges: string[]; object: string; grantOption: boolean }
  | { kind: 'roles'; roles: string }
  | { kind: 'other' };

/** `text` with quoted names and parenthesised lists blanked out (same length), so keywords are found only in the code. */
function maskQuoted(text: string): string {
  let out = '';
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i + 1] === quote) {
        out += '__';
        i++;
      } else {
        if (ch === quote) quote = null;
        out += '_';
      }
    } else if (ch === '`' || ch === "'" || ch === '"') {
      quote = ch;
      out += '_';
    } else if (ch === '(') {
      depth++;
      out += '_';
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      out += '_';
    } else {
      out += depth > 0 ? '_' : ch;
    }
  }
  return out;
}

/**
 * One line of SHOW GRANTS: `GRANT <privileges> ON <object> TO <user> [WITH
 * GRANT OPTION]`, or a role grant `GRANT <roles> TO <user>`. Column lists
 * (`SELECT (a)`) are dropped. MariaDB lines can end with the password hash:
 * only the privileges and the object are kept, never the rest of the line.
 */
export function parseGrantLine(line: string): GrantLine {
  const masked = maskQuoted(line);
  const head = /^\s*GRANT\s+/i.exec(masked);
  if (!head) return { kind: 'other' };
  const on = /\sON\s/i.exec(masked);
  const to = /\sTO\s/i.exec(masked.slice((on?.index ?? 0) + (on ? on[0].length : 0)));
  if (!to) return { kind: 'other' };
  if (!on) return { kind: 'roles', roles: line.slice(head[0].length, to.index).trim() };
  const toIndex = on.index + on[0].length + to.index;
  const privilegeText = line.slice(head[0].length, on.index);
  const privilegeMask = masked.slice(head[0].length, on.index);
  const privileges: string[] = [];
  let start = 0;
  for (let i = 0; i <= privilegeMask.length; i++) {
    if (i === privilegeMask.length || privilegeMask[i] === ',') {
      // Drop a column list: SELECT (`a`, `b`).
      const raw = privilegeText.slice(start, i);
      const name = raw.replace(/\([\s\S]*$/, '').trim().replace(/\s+/g, ' ').toUpperCase();
      if (name) privileges.push(name === 'ALL' ? 'ALL PRIVILEGES' : name);
      start = i + 1;
    }
  }
  const rest = masked.slice(toIndex);
  return {
    kind: 'privileges',
    privileges,
    object: line.slice(on.index + on[0].length, toIndex).trim(),
    grantOption: /\bWITH\s+GRANT\s+OPTION\b/i.test(rest),
  };
}

export interface GrantProblem {
  privileges: string[];
  object: string;
}

/** The privileges beyond read access in SHOW GRANTS lines, and any granted roles. */
export function findGrantProblems(lines: readonly string[]): { problems: GrantProblem[]; roles: string[]; unread: number } {
  const problems: GrantProblem[] = [];
  const roles: string[] = [];
  let unread = 0;
  for (const line of lines) {
    // Partial revokes only take privileges away.
    if (/^\s*REVOKE\s/i.test(line)) continue;
    const grant = parseGrantLine(line);
    if (grant.kind === 'roles') roles.push(grant.roles);
    else if (grant.kind === 'other') unread++;
    else {
      const extra = grant.privileges.filter((p) => !READ_PRIVILEGES.has(p));
      if (grant.grantOption) extra.push('GRANT OPTION');
      if (extra.length > 0) problems.push({ privileges: extra, object: grant.object });
    }
  }
  return { problems, roles, unread };
}

// Role lists as SHOW GRANTS writes them: `r`@`%`, `r2`@`%` (MySQL) or `r` (MariaDB).
const QUOTED_NAME = '`(?:[^`]|``)+`';
const ROLE_LIST = new RegExp(`^${QUOTED_NAME}(?:@${QUOTED_NAME})?(?:\\s*,\\s*${QUOTED_NAME}(?:@${QUOTED_NAME})?)*$`);
const ROLE_NAME = new RegExp(`${QUOTED_NAME}(?:@${QUOTED_NAME})?`, 'g');

/** The roles in a role list, or null when it isn't one we can read. */
function roleNames(list: string): string[] | null {
  return ROLE_LIST.test(list) ? (list.match(ROLE_NAME) ?? []) : null;
}

// ---------------------------------------------------------------------------
// Test connection

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_TEST_TIMEOUT_MS = 30_000;
const MAX_LISTED = 5;

const CHECKS = [
  { id: 'secret', label: 'Secret' },
  { id: 'connect', label: 'Sign in' },
  { id: 'query', label: 'Run a query' },
  { id: 'databases', label: 'Databases' },
  { id: 'readOnly', label: 'Read-only user' },
] as const;

const SESSION_SQL = 'SELECT VERSION() AS version, CURRENT_USER() AS user, DATABASE() AS db, @@sql_mode AS sql_mode';

const databasesSql = (n: number) => `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN (${placeholders(n)})`;

const ER_UNKNOWN_SYSTEM_VARIABLE = 1193;

// Every reading of the SQL must pass the guard (dialects.ts lexVariants), so its verdict holds whatever sql_mode says.
const SQL_MODE_NOTES: Record<string, string> = {
  NO_BACKSLASH_ESCAPES:
    'sql_mode has NO_BACKSLASH_ESCAPES. Handled: the read-only check reads the SQL both with and without backslash escapes and refuses it unless both readings pass, and parameters are bound by the server.',
  ANSI_QUOTES:
    'sql_mode has ANSI_QUOTES. Handled: the read-only check reads "..." both as a string and as a quoted name (so "get_lock"(...) is refused like `get_lock`(...)) and refuses the SQL unless both readings pass, and parameters are bound by the server.',
};

function listSome(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

const qi = (name: string) => DIALECTS.mysql.quoteIdentifier(name);

/** CURRENT_USER() ('qn_reader@%') as an account name for GRANT and REVOKE: 'qn_reader'@'%'. */
function accountName(currentUser: string): string {
  const at = currentUser.lastIndexOf('@');
  return at < 0 ? mysqlAccountPart(currentUser) : `${mysqlAccountPart(currentUser.slice(0, at))}@${mysqlAccountPart(currentUser.slice(at + 1))}`;
}

const recommendedGrants = (databases: readonly string[], account: string) =>
  databases.map((d) => `GRANT SELECT, SHOW VIEW ON ${qi(d)}.* TO ${account};`);

/** The first column of each row: SHOW GRANTS names it "Grants for user@host". */
function firstColumn(rows: Record<string, unknown>[]): string[] {
  return rows.map((row) => textOf(Object.values(row)[0]) ?? '').filter(Boolean);
}

const PRIVILEGE_NOTES: Record<string, string> = {
  FILE: 'FILE lets SELECT ... INTO OUTFILE write files on the database server and LOAD_FILE() read them.',
  PROCESS: "PROCESS shows the full SQL of every other session's running statements (SHOW PROCESSLIST), literals included: data outside the configured databases.",
  'ALL PRIVILEGES': 'ALL PRIVILEGES includes every write and administrative privilege.',
};

async function testConnection(
  settings: MysqlSettings,
  secrets: Record<string, string>,
  timeoutMs: number,
  connect: MysqlConnectionFactory,
  hosts: MysqlHostAccess,
): Promise<ConnectionTestResult> {
  const checks = new CheckList(CHECKS);
  const deadline = Date.now() + timeoutMs;
  const timedOut = `Timed out: the test stops after ${formatSeconds(timeoutMs)}.`;

  const password = secrets.password;
  if (!password) {
    checks.set('secret', 'fail', `The secret "${settings.auth.secretRef}" is empty or could not be read.`);
    return checks.result();
  }
  if (settings.ssl.caRef && !secrets.ca) {
    checks.set('secret', 'fail', `The secret "${settings.ssl.caRef}" (the CA certificate) is empty or could not be read.`);
    return checks.result();
  }
  checks.set('secret', 'pass', `Read ${[settings.auth.secretRef, settings.ssl.caRef].filter(Boolean).join(' and ')}.`);
  const secretValues = [password, secrets.ca].filter((s): s is string => Boolean(s));
  const redact = (text: string) => redactSecrets(text, secretValues);
  const target = { ...settings, database: settings.databases[0] };

  const connectTimeoutMs = Math.max(1, Math.min(DEFAULT_CONNECT_TIMEOUT_MS, deadline - Date.now()));
  const connecting = openSession(settings, secrets, connectTimeoutMs, connect, hosts);
  let session: MysqlSession;
  try {
    session = await beforeDeadline(connecting, deadline);
  } catch (error) {
    // A sign-in that completes after the deadline is closed, not leaked.
    if (error instanceof DeadlineError) connecting.then((late) => late.close()).catch(() => {});
    checks.set('connect', 'fail', describeMysqlConnectError(error, target, connectTimeoutMs, secretValues));
    return checks.result();
  }
  const where = `${settings.host}:${settings.port}/${settings.databases[0]}`;
  const run = <T>(body: (connection: MysqlConnection) => Promise<T>) =>
    beforeDeadline(session.transaction(Math.max(1, deadline - Date.now()), undefined, (connection) => readMysqlWithinDefaultBudget(connection, () => body(connection))), deadline);

  try {
    checks.set('connect', 'pass', `Signed in to ${where} as ${settings.user}.`);
    let row: Record<string, unknown> | undefined;
    try {
      row = rowsOf(await run((c) => c.query(SESSION_SQL)))[0];
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // The time-limit variable is the first thing that differs between the two servers.
      const wrongFlavor = mysqlDriverInfo(error).errno === ER_UNKNOWN_SYSTEM_VARIABLE && /max_execution_time|max_statement_time/.test(message);
      checks.set(
        'query',
        'fail',
        wrongFlavor
          ? `The server doesn't know ${settings.flavor === 'mariadb' ? 'max_statement_time: is it MySQL? Set flavor to "mysql".' : 'max_execution_time: is it MariaDB? Set flavor to "mariadb".'}`
          : `The test query failed: ${redact(message)}`,
      );
      return checks.result();
    }
    const currentUser = String(textOf(row?.user) ?? settings.user);
    const account = accountName(currentUser);
    const version = String(textOf(row?.version) ?? 'unknown version');
    const sqlMode = String(textOf(row?.sql_mode) ?? '');
    const queryNotes: string[] = [];
    if (/MariaDB/i.test(version) !== (settings.flavor === 'mariadb')) {
      queryNotes.push(`The server reports version ${version}, but flavor is "${settings.flavor}".`);
    }
    for (const [mode, note] of Object.entries(SQL_MODE_NOTES)) {
      if (sqlMode.split(',').includes(mode)) queryNotes.push(note);
    }
    checks.set('query', 'pass', `Ran as ${currentUser} on ${String(textOf(row?.db) ?? settings.databases[0])}: ${version}.`, { notes: queryNotes });

    const visible = new Set(
      rowsOf(await run((c) => c.execute(databasesSql(settings.databases.length), [...settings.databases]))).map((r) => String(textOf(r.name))),
    );
    const missing = settings.databases.filter((d) => !visible.has(d));
    if (missing.length === 0) {
      checks.set('databases', 'pass', `${currentUser} can see ${listSome(settings.databases)}.`);
    } else {
      checks.set('databases', 'fail', `Missing, or ${currentUser} has no privileges on: ${listSome(missing)}. Names are case-sensitive on most servers.`, {
        fix: recommendedGrants(missing, account).join('\n'),
      });
    }

    const grants = await run(async (c) => {
      const own = firstColumn(rowsOf(await c.query('SHOW GRANTS FOR CURRENT_USER()')));
      // A role's privileges aren't in the user's own lines: read them per role the user
      // holds, so a privilege can be traced to the role it comes through.
      const fromRoles: { via: string; lines: string[] }[] = [];
      const roleNotes: string[] = [];
      const unreadableRole = 'A granted role could not be read; check its privileges by hand.';
      const seen = new Set<string>();
      for (const list of findGrantProblems(own).roles) {
        const held = roleNames(list);
        if (!held) roleNotes.push(unreadableRole);
        for (const via of held ?? []) {
          if (settings.flavor === 'mysql') {
            fromRoles.push({ via, lines: firstColumn(rowsOf(await c.query(`SHOW GRANTS FOR CURRENT_USER() USING ${via}`))) });
            continue;
          }
          // MariaDB lists a role's own role grants without their privileges: follow them, filed under the role the user holds.
          const pending = [via];
          for (let role = pending.shift(); role !== undefined; role = pending.shift()) {
            if (seen.has(role)) continue;
            seen.add(role);
            const lines = firstColumn(rowsOf(await c.query(`SHOW GRANTS FOR ${role}`)));
            fromRoles.push({ via, lines });
            for (const nested of findGrantProblems(lines).roles) {
              const names = roleNames(nested);
              if (names) pending.push(...names);
              else roleNotes.push(unreadableRole);
            }
          }
        }
      }
      return { own, fromRoles, roleNotes };
    });
    const own = findGrantProblems(grants.own);
    const ownHas = (object: string, privilege: string) => own.problems.some((p) => p.object === object && p.privileges.includes(privilege));
    // MySQL's USING output repeats the user's own privileges: only the rest come through the role.
    const viaRoles = grants.fromRoles.flatMap(({ via, lines }) =>
      findGrantProblems(lines)
        .problems.map((p) => ({ ...p, via, privileges: p.privileges.filter((privilege) => !ownHas(p.object, privilege)) }))
        .filter((p) => p.privileges.length > 0),
    );
    const problems: (GrantProblem & { via?: string })[] = [...own.problems, ...viaRoles];
    const unread = [grants.own, ...grants.fromRoles.map((r) => r.lines)].reduce((n, lines) => n + findGrantProblems(lines).unread, 0);
    const notes = [...grants.roleNotes, ...(unread > 0 ? [`${unread} line${unread === 1 ? '' : 's'} of SHOW GRANTS could not be read.`] : [])];
    if (problems.length > 0) {
      const all = problems.flatMap((p) => p.privileges);
      notes.push(...Object.entries(PRIVILEGE_NOTES).filter(([p]) => all.includes(p)).map(([, note]) => note));
      const fix = own.problems.flatMap(({ privileges, object }) => {
        const revoke = privileges.filter((p) => p !== 'GRANT OPTION');
        return [
          ...(revoke.length > 0 ? [`REVOKE ${revoke.includes('ALL PRIVILEGES') ? 'ALL PRIVILEGES' : revoke.join(', ')} ON ${object} FROM ${account};`] : []),
          ...(privileges.includes('GRANT OPTION') ? [`REVOKE GRANT OPTION ON ${object} FROM ${account};`] : []),
        ];
      });
      // REVOKE <privilege> FROM the user can't take away what a role gives it: revoke the role.
      const roles = [...new Set(viaRoles.map((p) => p.via))];
      fix.push(...roles.map((role) => `REVOKE ${role} FROM ${account};`));
      if (roles.length > 0) {
        notes.push(
          `Privileges that come through a role are fixed by revoking the role from ${currentUser}. Revoking them from the role instead also changes every other account that holds it.`,
        );
      }
      fix.push('-- Then grant read access only:', ...recommendedGrants(settings.databases, account));
      const described = problems.map((p) => `${p.privileges.join(', ')} on ${p.object}${p.via ? ` (through role ${p.via})` : ''}`);
      checks.set('readOnly', 'fail', `${currentUser} has more than read access: ${listSome(described)}. Use a user with only SELECT and SHOW VIEW.`, {
        notes,
        fix: fix.join('\n'),
      });
    } else if (notes.length > 0) {
      // A role or line we couldn't read may hold any privilege.
      checks.set('readOnly', 'unknown', `${currentUser} holds only read privileges in the grants that could be read.`, { notes });
    } else {
      checks.set('readOnly', 'pass', `${currentUser} holds only read privileges (SELECT, SHOW VIEW).`);
    }
  } catch (error) {
    const step = checks.firstUnset();
    if (step) checks.set(step, 'fail', error instanceof DeadlineError ? timedOut : redact(error instanceof Error ? error.message : String(error)));
  } finally {
    await session.close().catch(() => {});
  }
  return checks.result();
}

// ---------------------------------------------------------------------------
// The adapter

export interface MysqlAdapterOptions {
  /** Stand-in for mysql2's createConnection (tests). */
  connect?: MysqlConnectionFactory;
  /** Past the server's time limit, how long before the client kills the query itself. */
  timeoutGraceMs?: number;
  /** Resolves and checks hosts against the host policy (tests swap the resolver). */
  hostGuard?: HostGuard;
}

interface MysqlHostAccess {
  guard: HostGuard;
  policy: HostPolicy;
}

function connectionParams(settings: MysqlSettings, secrets: Record<string, string>, connectTimeoutMs: number): MysqlConnectionParams {
  if (!secrets.password) throw new Error(`No password: the secret "${settings.auth.secretRef}" is empty or could not be read.`);
  return {
    host: settings.host,
    port: settings.port,
    database: settings.databases[0],
    user: settings.user,
    password: secrets.password,
    ssl: { mode: settings.ssl.mode, ca: secrets.ca },
    connectTimeoutMs,
  };
}

async function openSession(
  settings: MysqlSettings,
  secrets: Record<string, string>,
  connectTimeoutMs: number,
  connect: MysqlConnectionFactory,
  hosts: MysqlHostAccess,
  graceMs?: number,
): Promise<MysqlSession> {
  const params = connectionParams(settings, secrets, connectTimeoutMs);
  await hosts.guard.check(settings.host, hosts.policy);
  const options = mysqlConnectionOptions({ ...params, lookup: hosts.guard.lookup(hosts.policy) });
  const connection = await connectMysql(options, connect);
  return new MysqlSession(connection, {
    flavor: settings.flavor,
    killQuery: mysqlKillQuery(options, connect),
    graceMs,
    secrets: [secrets.password, secrets.ca].filter((s): s is string => Boolean(s)),
  });
}

export function createMysqlAdapter(options: MysqlAdapterOptions = {}): WarehouseAdapter<MysqlSettings> {
  const connect = options.connect ?? defaultMysqlConnectionFactory;
  const hostAccess = (policy: HostPolicy | undefined): MysqlHostAccess => ({ guard: options.hostGuard ?? defaultHostGuard, policy: policy ?? TENANT_HOST_POLICY });
  return {
    type: 'mysql',
    label: 'MySQL / MariaDB',
    // The adapter-level default; each connection's flavor picks DIALECTS.mysql or DIALECTS.mariadb.
    dialect: 'mysql',
    settingsSchema: mysqlConnection.settingsSchema,
    secretRefs: mysqlConnection.secretRefs,
    host: mysqlConnection.host,
    async connect(settings, secrets, connectOptions = {}) {
      const connectTimeoutMs = connectOptions.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const secretValues = [secrets.password, secrets.ca].filter((s): s is string => Boolean(s));
      let session: MysqlSession;
      try {
        session = await openSession(settings, secrets, connectTimeoutMs, connect, hostAccess(connectOptions.hostPolicy), options.timeoutGraceMs);
      } catch (error) {
        const target = { ...settings, database: settings.databases[0] };
        throw new Error(describeMysqlConnectError(error, target, connectTimeoutMs, secretValues), { cause: error });
      }
      return new MysqlClient(session, settings.databases, DIALECTS[settings.flavor]);
    },
    test: (settings, secrets, testOptions = {}) => testConnection(settings, secrets, testOptions.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, connect, hostAccess(testOptions.hostPolicy)),
    errorCode: mysqlErrorCode,
    isInputError: isMysqlInputError,
    form: mysqlForm,
    setupGuide: mysqlSetupGuide,
    // START TRANSACTION READ ONLY, and a LIMIT in the SQL.
    capabilities: { semanticViews: false, dryRun: false, serverRowLimit: false, readOnlySession: true, bytesUsage: false },
    binds: ['question'],
  };
}

export const mysqlAdapter = createMysqlAdapter();
