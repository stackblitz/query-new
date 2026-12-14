import { isIP, type LookupFunction } from 'node:net';
import pg from 'pg';
import Cursor from 'pg-cursor';
import { guardedSocket, hostGuard as defaultHostGuard, HostRefusedError, TENANT_HOST_POLICY, type HostGuard, type HostPolicy } from '@/lib/net/host-policy';
import { explicitPgPassword } from '@/lib/net/pg-connection-host';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { beforeDeadline, CheckList, DeadlineError, filterTables, redactSecrets } from '../checks';
import { ObjectNameError, QueryTimeoutError, ResultTooLargeError } from '../errors';
import { DIALECTS } from '../dialects';
import { dateOnly, decimalToJson, dedupeColumnNames, int64ToJson, toJsonSafe } from '../normalize';
import { assertReadOnlySql } from '../read-only';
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
import { postgresConnection, type PostgresSettings } from '../settings/postgres';
import { postgresForm } from '../forms/postgres';
import { postgresSetupGuide } from '../guides/postgres';

// PostgreSQL, and everything that speaks it: Supabase, Neon, RDS, Aurora,
// Cloud SQL, AlloyDB (W.14). The layers below were verified on
// PGlite (Postgres 18.7) through the real pg driver:
// 1. grants are the boundary (setupGuide, and test() checks them);
// 2. every call runs inside BEGIN READ ONLY with SET LOCAL statement_timeout,
//    and ends in ROLLBACK;
// 3. the query goes through pg-cursor, i.e. the extended protocol, so the
//    server itself refuses a second statement (42601);
// 4. the Postgres read-only guard runs before anything reaches the server.
//
// Redshift and MotherDuck speak the same wire protocol:
// the pieces marked "Shared" are exported for their adapters.

// ---------------------------------------------------------------------------
// Settings: in ../settings/postgres.ts, which org config loads without this driver.

export { PostgresSettingsSchema, type PostgresSettings } from '../settings/postgres';

// ---------------------------------------------------------------------------
// Shared: connection config

export type PgSslMode = 'disable' | 'require' | 'verify-full';

export interface PgConnectionParams {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: { mode: PgSslMode; ca?: string };
  connectTimeoutMs: number;
  /** The host policy's lookup (HostGuard.lookup): the socket connects only to addresses it passed. */
  lookup?: LookupFunction;
}

/** pg.Client's constructor, swappable so tests can stand in for the server. */
export type PgClientFactory = (config: pg.ClientConfig) => pg.Client;

export const defaultPgClientFactory: PgClientFactory = (config) => new pg.Client(config);

/**
 * Shared. The pg.Client config for a connection: TLS by mode, our
 * application_name (so a DBA can find our sessions in pg_stat_activity), and
 * the per-client type parsers (never the global pg.types, which every other
 * pg user in the process shares). The password is explicit even when empty,
 * so pg never sends this server's PGPASSWORD or ~/.pgpass to the configured host.
 * The user and database are required for the same reason: pg would fill an
 * empty one from PGUSER / PGDATABASE or the OS user.
 */
export function pgClientConfig(params: PgConnectionParams): pg.ClientConfig {
  if (!params.user) throw new Error('No user: the connection settings name none.');
  if (!params.database) throw new Error('No database: the connection settings name none.');
  return {
    host: params.host,
    port: params.port,
    database: params.database,
    user: params.user,
    password: explicitPgPassword(params.password),
    application_name: 'query.new',
    connectionTimeoutMillis: params.connectTimeoutMs,
    ssl: pgSsl(params.host, params.ssl),
    types: PG_JSON_TYPES,
    // pg connects with stream.connect(port, host), which takes no lookup; TLS still checks the certificate against `host`.
    ...(params.lookup && { stream: () => guardedSocket(params.lookup!) }),
  };
}

function pgSsl(host: string, ssl: PgConnectionParams['ssl']): pg.ClientConfig['ssl'] {
  if (ssl.mode === 'disable') return false;
  if (ssl.mode === 'require') return { rejectUnauthorized: false };
  // SNI takes a name, never an IP (Node warns); the certificate is still checked against `host` either way.
  return { rejectUnauthorized: true, ...(ssl.ca && { ca: ssl.ca }), ...(!isIP(host) && { servername: host }) };
}

/** Shared. A connected client, or the driver's error after closing the half-open one. */
export async function connectPgClient(config: pg.ClientConfig, createClient: PgClientFactory = defaultPgClientFactory): Promise<pg.Client> {
  const client = createClient(config);
  // An error on an idle connection (server restart, network drop) is emitted, and would crash the process without a listener.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }
  return client;
}

// ---------------------------------------------------------------------------
// Shared: result types

const INFINITY = /^-?infinity$/;
const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** timestamp: '2024-01-15 23:30:00.123456' → '2024-01-15T23:30:00.123456'; infinity and BC dates as the server wrote them. */
export function pgTimestampToJson(text: string): string {
  return /^\d{4}-\d\d-\d\d \d/.test(text) && !text.endsWith(' BC') ? text.replace(' ', 'T') : text;
}

/**
 * timestamptz: the server writes it in the session's TimeZone
 * ('2024-01-16 08:30:00.5+09'); this is the same instant in UTC with a Z,
 * the fraction kept to the microsecond (a Date would drop it below the
 * millisecond). Computed by hand so the host's zone never matters. Infinity,
 * BC and years outside 100-9999 stay as the server wrote them.
 */
export function pgTimestamptzToJson(text: string): string {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(\.\d+)?([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?$/.exec(text);
  if (!m) return text;
  const [, y, mo, d, h, mi, s, frac = '', sign, oh, om = '0', os = '0'] = m;
  const offsetMs = (Number(oh) * 3600 + Number(om) * 60 + Number(os)) * 1000 * (sign === '-' ? -1 : 1);
  // Date.UTC reads years 0-99 as 1900-1999.
  if (Number(y) < 100) return text;
  const utc = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offsetMs);
  const year = utc.getUTCFullYear();
  if (year < 100 || year > 9999) return text;
  return `${pad(year, 4)}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}T${pad(utc.getUTCHours())}:${pad(utc.getUTCMinutes())}:${pad(utc.getUTCSeconds())}${frac}Z`;
}

type TextParser = (text: string) => unknown;

const SCALAR_PARSERS: Record<number, TextParser> = {
  20: (text) => int64ToJson(text), // int8
  1700: (text) => decimalToJson(text), // numeric: NaN and ±Infinity stay strings
  // date: the text as it is. pg's default makes a local-midnight Date, the day before east of UTC.
  1082: (text) => (INFINITY.test(text) ? text : dateOnly(text)),
  1114: pgTimestampToJson, // timestamp
  1184: pgTimestamptzToJson, // timestamptz
  1186: (text) => text, // interval: '1 day 02:03:04', not pg's PostgresInterval object
  114: (text) => pgJsonToJson(text), // json
  3802: (text) => pgJsonToJson(text), // jsonb
};

const JSON_NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * json and jsonb with each number kept exact, as for int8 and numeric: a number
 * when it converts exactly, else its text (JSON.parse alone would round
 * 12345678901234567891 to 12345678901234567000). Inexact number literals are
 * quoted before parsing, which works on any runtime; JSON.parse's source-text
 * reviver would do it only where it exists. An exponent form stays a number:
 * decimalToJson reads plain decimals only.
 */
export function pgJsonToJson(text: string): unknown {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      // Skip the string, escapes included.
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      JSON_NUMBER.lastIndex = i;
      const literal = JSON_NUMBER.exec(text)?.[0];
      if (!literal) continue;
      if (!/[eE]/.test(literal) && typeof decimalToJson(literal) === 'string') {
        out += `${text.slice(from, i)}"${literal}"`;
        from = i + literal.length;
      }
      i += literal.length - 1;
    }
  }
  return JSON.parse(out + text.slice(from));
}

// Array type → element type. pg's own text[] parser splits the array (quotes, NULLs, nesting); the element parser maps each value.
const ARRAY_ELEMENTS: Record<number, number> = { 1016: 20, 1231: 1700, 1182: 1082, 1115: 1114, 1185: 1184, 1187: 1186, 199: 114, 3807: 3802 };
// text[]; pg-types' TypeId enum lists scalar types only.
const TEXT_ARRAY = 1009 as Parameters<typeof pg.types.getTypeParser>[0];

function mapArray(value: unknown, parse: TextParser): unknown {
  if (Array.isArray(value)) return value.map((v) => mapArray(v, parse));
  return typeof value === 'string' ? parse(value) : value;
}

function jsonTypeParser(oid: number): TextParser | undefined {
  const scalar = SCALAR_PARSERS[oid];
  if (scalar) return scalar;
  const element = ARRAY_ELEMENTS[oid];
  if (element === undefined) return undefined;
  const splitArray = pg.types.getTypeParser(TEXT_ARRAY, 'text') as TextParser;
  return (text) => mapArray(splitArray(text), SCALAR_PARSERS[element]);
}

/**
 * Shared. Per-client type parsers that keep values exact and JSON-safe:
 * int8, numeric and the numbers inside json/jsonb as numbers only when
 * exact, dates as 'YYYY-MM-DD',
 * timestamps as ISO text, intervals as text, arrays of these mapped per
 * element. Everything else is pg's default; rows still go through toJsonSafe.
 */
export const PG_JSON_TYPES: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    (format !== 'binary' && jsonTypeParser(oid)) || pg.types.getTypeParser(oid, format)) as pg.CustomTypesConfig['getTypeParser'],
};

// ---------------------------------------------------------------------------
// Shared: errors

// Shared by every adapter (errors.ts); exported here too, as before.
export { QueryTimeoutError };

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** The driver's code (a SQLSTATE, or a Node code like ECONNREFUSED) from the error or its causes. */
export function pgDriverCode(error: unknown): string | undefined {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
  }
  return undefined;
}

/** Shared. What a failed query is logged as: never the message, which can quote the SQL's literals. */
export function pgErrorCode(error: unknown): string {
  if (error instanceof QueryRefusedError) return 'refused';
  if (error instanceof QueryTimeoutError) return 'timeout';
  if (error instanceof ResultTooLargeError) return 'result-too-large';
  const code = pgDriverCode(error);
  if (code === undefined) return 'no code';
  return SQLSTATE.test(code) ? `SQLSTATE ${code}` : `code ${code}`;
}

/**
 * Shared. Whether the SQL is at fault: refused by the guard, a result past
 * its byte budget (ResultTooLargeError), SQLSTATE class 42
 * (syntax, unknown or forbidden objects), 22 (bad data: division by zero,
 * a bad cast), 21 (a scalar subquery returning more than one row) or 0A (a
 * construct the engine doesn't support, e.g. a set-returning function in
 * CASE), or 25006 (it tried to write in our read-only transaction).
 * Timeouts (57014), connection (08) and sign-in (28) errors are not.
 */
export function isPgInputError(error: unknown): boolean {
  if (error instanceof QueryRefusedError || error instanceof ResultTooLargeError) return true;
  if (error instanceof QueryTimeoutError) return false;
  const code = pgDriverCode(error);
  return code !== undefined && SQLSTATE.test(code) && (/^(42|22|21|0A)/.test(code) || code === '25006');
}

/** A driver error as ours: redacted message (plus the server's hint), the original as `cause`; 57014 as a timeout. */
function wrapQueryError(error: unknown, secrets: readonly string[], timeoutMs: number): Error {
  if (error instanceof QueryRefusedError || error instanceof QueryTimeoutError || error instanceof ResultTooLargeError) return error;
  if (pgDriverCode(error) === '57014') return new QueryTimeoutError('timeout', timeoutMs, { cause: error });
  const e = error as { message?: unknown; hint?: unknown };
  const hint = typeof e.hint === 'string' && e.hint ? ` (hint: ${e.hint})` : '';
  return new Error(redactSecrets(`Query execution failed: ${String(e.message ?? error)}${hint}`, secrets), { cause: error });
}

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Shared. A failed sign-in in plain words. Built from our settings and the
 * error's code, so no secret can appear; the default case quotes the
 * driver's message, redacted.
 */
export function describePgConnectError(
  error: unknown,
  target: { host: string; port: number; database: string; user: string },
  timeoutMs: number,
  secrets: readonly string[],
): string {
  if (error instanceof HostRefusedError) return error.message;
  const where = `${target.host}:${target.port}`;
  const message = error instanceof Error ? error.message : String(error);
  const code = pgDriverCode(error);
  const noAnswer = `No answer from ${where} within ${formatSeconds(timeoutMs)}. Check the host, the port, and that the server's firewall allows this server's IP address.`;
  if (error instanceof DeadlineError || /timeout expired|connection timeout/i.test(message)) return noAnswer;
  if (code && TLS_CODES.has(code)) {
    return code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      ? `The server's TLS certificate isn't for "${target.host}". Connect with the host name on the certificate.`
      : `The server's TLS certificate couldn't be verified (${code}). Add its CA certificate as ssl.caRef, or set ssl.mode to "require" to encrypt without verifying.`;
  }
  switch (code) {
    case '28P01':
      return `Password authentication failed for user "${target.user}".`;
    case '28000':
      return /encryption/i.test(message)
        ? `The server requires TLS for user "${target.user}" from this address: set ssl.mode to "require" or "verify-full".`
        : `The server refused user "${target.user}": the role doesn't exist or can't log in, or pg_hba.conf has no entry allowing it from this server.`;
    case '3D000':
      return `Database "${target.database}" doesn't exist on ${where}.`;
    case '53300':
      return `${where} has no free connections (too many clients). Try again, or raise max_connections.`;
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
      return `${where} closed the connection during sign-in. Check ssl.mode, and that this server's IP address is allowed.`;
  }
  if (/does not support SSL/i.test(message)) return `${where} doesn't accept TLS connections: set ssl.mode to "disable", or enable TLS on the server.`;
  return redactSecrets(`Could not sign in: ${message}`, secrets);
}

// ---------------------------------------------------------------------------
// Shared: read-only transactions with a client-side guard

export interface PgSessionOptions {
  /** Cancels the query running on backend `pid`, from another connection. */
  cancelBackend: (pid: number) => Promise<void>;
  /** How long past the statement_timeout the client waits before cancelling itself (the server may be unreachable). */
  graceMs?: number;
  /** For redaction of driver messages. */
  secrets?: readonly string[];
}

const DEFAULT_GRACE_MS = 2_000;
const CANCEL_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 5_000;

const PG_TIME_UNITS_MS: Record<string, number> = { us: 0.001, ms: 1, s: 1_000, min: 60_000, h: 3_600_000, d: 86_400_000 };

/** SHOW statement_timeout's text ('0', '30s', '5min', '60000') in ms; undefined for anything else. */
export function pgTimeoutMs(text: unknown): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*$/.exec(String(text));
  return match ? Math.ceil(Number(match[1]) * PG_TIME_UNITS_MS[match[2] ?? 'ms']) : undefined;
}

/** SHOW statement_timeout's answer in ms, 0 for none; null when it can't be read. */
function shownStatementTimeout(result: pg.QueryResult | undefined): number | null {
  return pgTimeoutMs((result?.rows[0] as { statement_timeout?: unknown } | undefined)?.statement_timeout) ?? null;
}

/**
 * The session's statement_timeout before any call sets its own: what the
 * role, the database or the server has, so the customer's. In ms, 0
 * for none; null when it can't be read.
 */
export async function readStatementTimeout(client: pg.Client): Promise<number | null> {
  return shownStatementTimeout(await readPgWithinDefaultBudget(client, () => client.query('SHOW statement_timeout')));
}

/**
 * A call's statement_timeout: what is left of its limit, but never above the
 * customer's own (`session`, readStatementTimeout). Undefined when theirs
 * couldn't be read: then the call sets none, and theirs holds.
 */
export function statementTimeoutFor(remaining: number, session: number | null): number | undefined {
  if (session === null) return undefined;
  return session > 0 ? Math.min(remaining, session) : remaining;
}

/**
 * Shared. One connected client, each call in its own
 * `BEGIN READ ONLY; SET LOCAL statement_timeout = n` transaction, rolled back.
 * n is never above the backend's own statement_timeout (a lower one the
 * customer set on the role or database), read inside each transaction
 * (statementTimeoutFor). SET LOCAL (not SET) so it holds behind PgBouncer or
 * Supavisor transaction pooling, where the next transaction can land on
 * another backend. That is also why the customer's is read every time: an
 * ALTER ROLE ... SET reaches only backends started after it, so a pool's
 * backends can disagree. DateStyle
 * and IntervalStyle are pinned too: the type parsers read ISO output, and a
 * role or database can default to another style ('15/01/2024').
 *
 * Calls run one after another: pg queues statements in the order they are
 * sent, so two concurrent calls (the agent runs tools in parallel) would
 * otherwise interleave, and the second query would run after the first
 * call's ROLLBACK, outside any read-only transaction. A call's time limit
 * and signal hold while it waits for its turn too: it rejects then, and
 * leaves the queue without sending anything. Its statement_timeout is
 * whatever is left of the limit when its turn comes.
 *
 * If the server hasn't answered by the timeout plus a grace period, or the
 * signal aborts, the call rejects with QueryTimeoutError at once; in the
 * background the session cancels the query with pg_cancel_backend from a
 * second connection, then destroys its own connection (it may be wedged
 * mid-protocol). The backend pid is read
 * inside the transaction, so behind a transaction pooler it is the backend
 * actually running the query, not whichever one served the sign-in.
 */
export class PgSession {
  private closed = false;
  private readonly graceMs: number;
  /** The end of the last queued call: the next one starts after it, whatever its outcome. */
  private tail: Promise<unknown> = Promise.resolve();
  /** Calls queued or running. */
  private inFlight = 0;
  /** The backend's own statement_timeout, as the last call read it. */
  private sessionTimeoutMs?: number | null;

  constructor(
    readonly client: pg.Client,
    private readonly options: PgSessionOptions,
  ) {
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    client.on('error', () => {
      this.closed = true;
    });
    client.on('end', () => {
      this.closed = true;
    });
  }

  get secrets(): readonly string[] {
    return this.options.secrets ?? [];
  }

  /** The statement_timeout a call limited to `ms` runs under: the session's own when lower. What a 57014 is reported as. */
  serverLimitMs(ms: number): number {
    return statementTimeoutFor(ms, this.sessionTimeoutMs ?? null) ?? ms;
  }

  async transaction<T>(timeoutMs: number, signal: AbortSignal | undefined, body: (client: pg.Client) => Promise<T>): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    // statement_timeout = 0 means no limit, so never round down to it.
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    const deadline = performance.now() + ms;
    // A call with nothing ahead of it gets its whole timeout, not one less across a millisecond tick.
    const queued = this.inFlight++ > 0;

    let stopped = false;
    let started = false;
    let pid: number | undefined;
    const client = this.client;
    const work = this.tail.then(async (): Promise<T> => {
      // Stopped while waiting for its turn: it leaves the queue unsent.
      if (stopped) return undefined as T;
      started = true;
      const remaining = queued ? Math.ceil(deadline - performance.now()) : ms;
      if (remaining < 1) throw new QueryTimeoutError('timeout', ms);
      if (this.closed) throw new Error('This connection is closed; open a new one.');
      let result: T;
      try {
        // Our own fixed SQL, so the simple protocol's multiple statements are fine here.
        // SHOW inside the transaction: behind a transaction pooler, only then is it the backend that runs the call.
        const opened = (await readPgWithinDefaultBudget(client, () =>
          client.query('BEGIN READ ONLY; SET LOCAL DateStyle = ISO; SET LOCAL IntervalStyle = postgres; SHOW statement_timeout; SELECT pg_backend_pid() AS pid'),
        )) as unknown as pg.QueryResult[];
        pid = Number(opened.at(-1)?.rows[0]?.pid);
        this.sessionTimeoutMs = shownStatementTimeout(opened.at(-2));
        const timeout = statementTimeoutFor(remaining, this.sessionTimeoutMs);
        if (timeout !== undefined) await readPgWithinDefaultBudget(client, () => client.query(`SET LOCAL statement_timeout = ${timeout}`));
        result = await body(client);
      } catch (error) {
        await readPgWithinDefaultBudget(client, () => client.query('ROLLBACK')).catch(() => {});
        throw error;
      }
      await readPgWithinDefaultBudget(client, () => client.query('ROLLBACK'));
      return result;
    });
    // The next call starts once this one's work has ended, or once it was cancelled: the connection is closed then.
    let releaseTail!: () => void;
    this.tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
      work.then(() => resolve(), () => resolve());
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_, reject) => {
      const stop = (reason: 'timeout' | 'aborted') => {
        if (stopped) return;
        stopped = true;
        // Reject first: work that finishes while the cancel is under way must not win the race.
        reject(new QueryTimeoutError(reason, ms));
        if (started) {
          void this.abandon(pid);
          releaseTail();
        }
      };
      timer = setTimeout(() => stop('timeout'), Math.max(0, deadline - performance.now()) + this.graceMs);
      onAbort = () => stop('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    // Once the guard has fired, the work fails with the connection; that failure is expected.
    work.catch(() => {}).finally(() => this.inFlight--);
    try {
      return await Promise.race([work, guard]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private async abandon(pid: number | undefined): Promise<void> {
    this.closed = true;
    if (pid !== undefined && Number.isInteger(pid)) {
      await beforeDeadline(this.options.cancelBackend(pid), Date.now() + CANCEL_TIMEOUT_MS).catch(() => {});
    }
    this.destroy();
  }

  private destroy(): void {
    destroyPgClient(this.client);
  }

  /** False once the session has ended: dropped by the server, abandoned after a timeout, or closed. */
  get open(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    if (this.closed) {
      this.destroy();
      return;
    }
    this.closed = true;
    await beforeDeadline(this.client.end(), Date.now() + CLOSE_TIMEOUT_MS).catch(() => this.destroy());
  }
}

/** Drops the socket without waiting for the server: end() alone waits for a reply a wedged server never sends. */
function destroyPgClient(client: pg.Client): void {
  client.end().catch(() => {});
  (client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream?.destroy?.();
}

/**
 * pg_cancel_backend(pid) from a short-lived second connection with the same
 * settings. The connection lives at most `timeoutMs`: this runs when the
 * server may be wedged, and an unanswered cancel would otherwise keep it open.
 */
export function pgCancelBackend(
  config: pg.ClientConfig,
  createClient: PgClientFactory = defaultPgClientFactory,
  timeoutMs = CANCEL_TIMEOUT_MS,
): (pid: number) => Promise<void> {
  return async (pid) => {
    const deadline = Date.now() + timeoutMs;
    const client = await connectPgClient({ ...config, connectionTimeoutMillis: timeoutMs }, createClient);
    try {
      await beforeDeadline(client.query('SELECT pg_cancel_backend($1)', [pid]), deadline);
    } finally {
      await beforeDeadline(client.end(), deadline).catch(() => destroyPgClient(client));
    }
  };
}

/**
 * Shared. `read()`, with what the server sends on `client`'s socket meanwhile
 * counted against `budget` (readWithinBudget). pg reads a whole message
 * before it parses a row, and a server can announce one of any length, so
 * the count is on the wire. Past the budget the socket is dropped: the
 * session ends, and the caller's next call opens a new one. A connected
 * pg.Client always has the socket; a test's stand-in may not, and reads uncounted.
 */
export function readPgWithinBudget<T>(client: pg.Client, budget: ResultBudget, read: () => Promise<T>): Promise<T> {
  const socket = (client as unknown as { connection?: { stream?: ByteSource } }).connection?.stream;
  return socket ? readWithinBudget(socket, budget, () => destroyPgClient(client), read) : read();
}

/**
 * Shared. readPgWithinBudget with the default budget (DEFAULT_RESULT_MAX_BYTES),
 * for what the adapter sends itself: the session's setup, introspection, the
 * connection test. A server of the tenant's answers those as it likes too.
 */
export function readPgWithinDefaultBudget<T>(client: pg.Client, read: () => Promise<T>): Promise<T> {
  return readPgWithinBudget(client, new ResultBudget(), read);
}

/**
 * Shared. Runs `sql` through pg-cursor and reads at most `maxRows` + 1 rows:
 * no SQL rewrite (an appended LIMIT is a syntax error after the query's own),
 * and rows past the cap are never sent. The cursor is closed before anything
 * else runs on the client: pg queues every other query behind an open cursor.
 * Rows are read as arrays and keyed by dedupeColumnNames, so `SELECT a.id,
 * b.id` keeps both values (pg's name-keyed rows keep only the last). At most
 * `budget`'s bytes are read (readPgWithinBudget).
 */
export async function readCapped(
  client: pg.Client,
  sql: string,
  values: unknown[] | undefined,
  maxRows: number,
  budget = new ResultBudget(),
): Promise<{ columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }> {
  const cursor = client.query(new Cursor<unknown[]>(sql, values, { types: PG_JSON_TYPES, rowMode: 'array' }));
  const { rows, fields } = await readPgWithinBudget(
    client,
    budget,
    () =>
      new Promise<{ rows: unknown[][]; fields: { name: string }[] }>((resolve, reject) => {
        cursor.read(maxRows + 1, (error, read, result) => (error ? reject(error) : resolve({ rows: read, fields: result?.fields ?? [] })));
      }),
  );
  // Not after an error: pg-cursor has already ended the portal then.
  await cursor.close();
  const columns = dedupeColumnNames(fields.map((f) => f.name));
  return {
    columns,
    rows: rows.slice(0, maxRows).map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]]))),
    truncated: rows.length > maxRows,
  };
}

// ---------------------------------------------------------------------------
// Introspection (verified queries; the has_*_privilege filters keep the
// catalogs from leaking names and comments of objects the role can't read)

const KIND_SQL = `CASE c.relkind WHEN 'r' THEN 'TABLE' WHEN 'p' THEN 'TABLE' WHEN 'v' THEN 'VIEW'
                      WHEN 'm' THEN 'MATERIALIZED_VIEW' WHEN 'f' THEN 'FOREIGN_TABLE' END`;

const LIST_TABLES_SQL = `SELECT n.nspname AS schema, c.relname AS name,
       ${KIND_SQL} AS kind,
       CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END AS row_estimate,
       obj_description(c.oid, 'pg_class') AS description
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition
  AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp_)'
  AND has_schema_privilege(n.oid, 'USAGE')
  AND (has_table_privilege(c.oid, 'SELECT') OR has_any_column_privilege(c.oid, 'SELECT'))
  AND n.nspname = ANY($1)
ORDER BY 1, 2`;

// Every schema the role has USAGE on, whether configured or not, with the relations listTables would list in it.
// pg_catalog only ever holds the connected database's schemas.
const LIST_SCHEMAS_SQL = `SELECT n.nspname AS schema,
       count(c.oid)::int AS table_count
FROM pg_catalog.pg_namespace n
LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid
  AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition
  AND (has_table_privilege(c.oid, 'SELECT') OR has_any_column_privilege(c.oid, 'SELECT'))
WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp_)'
  AND has_schema_privilege(n.oid, 'USAGE')
GROUP BY n.nspname
ORDER BY 1`;

const DESCRIBE_TABLE_SQL = `SELECT ${KIND_SQL} AS kind, obj_description(c.oid, 'pg_class') AS description
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m','f')
  AND has_schema_privilege(n.oid, 'USAGE')
  AND (has_table_privilege(c.oid, 'SELECT') OR has_any_column_privilege(c.oid, 'SELECT'))`;

const DESCRIBE_COLUMNS_SQL = `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
       NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default_value,
       col_description(a.attrelid, a.attnum) AS comment
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m','f')
  AND a.attnum > 0 AND NOT a.attisdropped
  AND has_schema_privilege(n.oid, 'USAGE')
  AND (has_table_privilege(c.oid, 'SELECT') OR has_column_privilege(c.oid, a.attnum, 'SELECT'))
ORDER BY a.attnum`;

const TABLE_KINDS = new Set<TableKind>(['TABLE', 'VIEW', 'MATERIALIZED_VIEW', 'FOREIGN_TABLE']);

function tableKind(value: unknown): TableKind {
  return TABLE_KINDS.has(value as TableKind) ? (value as TableKind) : 'OTHER';
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Bounds list_tables and describe_table, which take no timeout of their own. */
const INTROSPECTION_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// The client

/** Params for Postgres: positional ($1, $2, ...) only. */
function positionalParams(params: QueryParams | undefined): unknown[] | undefined {
  if (params === undefined) return undefined;
  if (!Array.isArray(params)) {
    throw new Error('Postgres takes positional parameters ($1, $2, ...) as an array, not named ones');
  }
  return params;
}

class PostgresClient implements WarehouseClient {
  constructor(
    private readonly session: PgSession,
    private readonly schemas: readonly string[],
    private readonly database: string,
  ) {}

  errorCode(error: unknown): string {
    return pgErrorCode(error);
  }

  async runQuery(sql: string, { maxRows, maxBytes, timeoutMs, params, signal }: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach the server.
    assertReadOnlySql(sql, DIALECTS.postgres);
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    const budget = new ResultBudget(maxBytes);
    const values = positionalParams(params);
    const started = Date.now();
    try {
      const { columns, rows, truncated } = await this.session.transaction(timeoutMs, signal, (client) => readCapped(client, sql, values, maxRows, budget));
      return {
        columns,
        rows: rows.map((row) => toJsonSafe(row) as Record<string, JsonValue>),
        truncated,
        usage: { durationMs: Date.now() - started },
      };
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.serverLimitMs(Math.ceil(timeoutMs)));
    }
  }

  async listTables(filter: ListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<TableInfo[]> {
    const schemas = filter.schemas ? this.schemas.filter((s) => filter.schemas!.includes(s)) : [...this.schemas];
    if (schemas.length === 0) return [];
    const result = await this.introspect((client) => client.query(LIST_TABLES_SQL, [schemas]), deadline);
    const tables = result.rows.map(
      (row): TableInfo => ({
        schema: String(row.schema),
        name: String(row.name),
        kind: tableKind(row.kind),
        rowEstimate: typeof row.row_estimate === 'number' ? row.row_estimate : null,
        description: textOrNull(row.description),
      }),
    );
    return filterTables(tables, filter.pattern);
  }

  async listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList> {
    const result = await this.introspect((client) => client.query(LIST_SCHEMAS_SQL), deadline);
    return { schemas: result.rows.map((row) => ({ name: String(row.schema), tableCount: Number(row.table_count) })), complete: true };
  }

  async describeTable(table: TableRef, deadline?: IntrospectionDeadline): Promise<TableDescription> {
    const ref = { schema: table.schema, name: table.name };
    const notFound = () => new ObjectNameError(`Table ${table.schema}.${table.name} not found (or not visible to this user)`);
    if (!this.schemas.includes(table.schema)) throw notFound();
    const [info, columns] = await this.introspect((client) =>
      Promise.all([client.query(DESCRIBE_TABLE_SQL, [ref.schema, ref.name]), client.query(DESCRIBE_COLUMNS_SQL, [ref.schema, ref.name])]),
      deadline,
    );
    if (columns.rows.length === 0) throw notFound();
    return {
      table: ref,
      kind: tableKind(info.rows[0]?.kind),
      description: textOrNull(info.rows[0]?.description),
      columns: columns.rows.map((row) => ({
        name: String(row.name),
        type: String(row.type),
        nullable: row.nullable === true,
        defaultValue: textOrNull(row.default_value),
        comment: textOrNull(row.comment),
      })),
    };
  }

  private async introspect<T>(body: (client: pg.Client) => Promise<T>, { timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS }): Promise<T> {
    try {
      return await this.session.transaction(timeoutMs, signal, (client) => readPgWithinDefaultBudget(client, () => body(client)));
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.serverLimitMs(Math.ceil(timeoutMs)));
    }
  }

  /** The onboarding drafter's catalog over listTables and describeTable: the configured schemas of settings.database. */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot> {
    return introspectionSnapshot(this, { engine: 'postgres', database: this.database }, options);
  }

  isOpen(): boolean {
    return this.session.open;
  }

  close(): Promise<void> {
    return this.session.close();
  }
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
  { id: 'schemas', label: 'Schemas' },
  { id: 'readOnly', label: 'Read-only role' },
] as const;

const SESSION_SQL = `SELECT 1 AS ok, current_user AS "user", current_database() AS database, version() AS version,
       current_setting('default_transaction_read_only') AS default_read_only, current_setting('TimeZone') AS time_zone`;

const SCHEMAS_SQL = `SELECT n.nspname AS schema FROM pg_catalog.pg_namespace n
WHERE n.nspname = ANY($1) AND has_schema_privilege(n.oid, 'USAGE')`;

const ROLE_SQL = `SELECT r.rolsuper AS superuser, r.rolcreaterole AS create_role, r.rolcreatedb AS create_db,
       has_database_privilege(current_database(), 'CREATE') AS db_create,
       has_database_privilege(current_database(), 'TEMP') AS db_temp
FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;

// Column-level INSERT or UPDATE writes too; a table-level REVOKE removes those as well.
const WRITABLE_TABLES_SQL = `SELECT n.nspname AS schema, c.relname AS name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ANY($1) AND c.relkind IN ('r','p','v','m','f')
  AND has_schema_privilege(n.oid, 'USAGE')
  AND (has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege(c.oid, 'INSERT, UPDATE'))
ORDER BY 1, 2`;

const SCHEMA_CREATE_SQL = `SELECT n.nspname AS schema FROM pg_catalog.pg_namespace n
WHERE n.nspname = ANY($1) AND has_schema_privilege(n.oid, 'CREATE')
ORDER BY 1`;

/**
 * The tables in `schemas` the current user can write to, and the schemas it
 * can create objects in. Postgres only: Redshift's has_table_privilege takes
 * one privilege per call and it has no has_any_column_privilege, so
 * redshift.ts has its own queries.
 */
export async function findPgWritePrivileges(
  client: pg.Client,
  schemas: readonly string[],
): Promise<{ writableTables: { schema: string; name: string }[]; createSchemas: string[] }> {
  const tables = await client.query(WRITABLE_TABLES_SQL, [schemas]);
  const create = await client.query(SCHEMA_CREATE_SQL, [schemas]);
  return {
    writableTables: tables.rows.map((r) => ({ schema: String(r.schema), name: String(r.name) })),
    createSchemas: create.rows.map((r) => String(r.schema)),
  };
}

function listSome(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

const q = (name: string) => DIALECTS.postgres.quoteIdentifier(name);

async function testConnection(
  settings: PostgresSettings,
  secrets: Record<string, string>,
  timeoutMs: number,
  createClient: PgClientFactory,
  hosts: PgHostAccess,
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

  const connectTimeoutMs = Math.max(1, Math.min(DEFAULT_CONNECT_TIMEOUT_MS, deadline - Date.now()));
  const connecting = openSession(settings, secrets, connectTimeoutMs, createClient, hosts);
  let session: PgSession;
  try {
    session = await beforeDeadline(connecting, deadline);
  } catch (error) {
    // A sign-in that completes after the deadline is closed, not leaked.
    if (error instanceof DeadlineError) connecting.then((late) => late.close()).catch(() => {});
    checks.set('connect', 'fail', describePgConnectError(error, settings, connectTimeoutMs, secretValues));
    return checks.result();
  }
  const where = `${settings.host}:${settings.port}/${settings.database}`;
  const run = <T>(body: (client: pg.Client) => Promise<T>) =>
    beforeDeadline(session.transaction(Math.max(1, deadline - Date.now()), undefined, (client) => readPgWithinDefaultBudget(client, () => body(client))), deadline);

  try {
    let row: Record<string, unknown>;
    try {
      [row] = (await run((client) => client.query(SESSION_SQL))).rows;
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      checks.set('connect', 'pass', `Signed in to ${where} as ${settings.user}.`);
      checks.set('query', 'fail', `SELECT 1 failed: ${redact(error instanceof Error ? error.message : String(error))}`);
      return checks.result();
    }
    const user = String(row.user);
    checks.set('connect', 'pass', `Signed in to ${where} as ${settings.user}.`);
    const version = /^\S+ [\d.]+/.exec(String(row.version))?.[0] ?? String(row.version);
    checks.set('query', 'pass', `SELECT 1 ran as ${user} on ${String(row.database)}: ${version}, time zone ${String(row.time_zone)}.`);

    const visible = new Set((await run((client) => client.query(SCHEMAS_SQL, [settings.schemas]))).rows.map((r) => String(r.schema)));
    const missing = settings.schemas.filter((s) => !visible.has(s));
    if (missing.length === 0) {
      checks.set('schemas', 'pass', `${user} can use ${listSome(settings.schemas)}.`);
    } else {
      checks.set('schemas', 'fail', `Missing, or ${user} has no USAGE on: ${listSome(missing)}. Names are case-sensitive.`, {
        fix: missing.map((s) => `GRANT USAGE ON SCHEMA ${q(s)} TO ${q(user)};`).join('\n'),
      });
    }

    const { role, writes } = await run(async (client) => ({
      role: (await client.query(ROLE_SQL)).rows[0] as Record<string, unknown> | undefined,
      writes: await findPgWritePrivileges(client, settings.schemas),
    }));
    const problems: string[] = [];
    const fix: string[] = [];
    const roleFlags = [
      role?.superuser === true && ['is a superuser', 'NOSUPERUSER'],
      role?.create_role === true && ['can create roles', 'NOCREATEROLE'],
      role?.create_db === true && ['can create databases', 'NOCREATEDB'],
    ].filter((f): f is string[] => Array.isArray(f));
    if (roleFlags.length > 0) {
      problems.push(...roleFlags.map(([what]) => what));
      fix.push(`ALTER ROLE ${q(user)} ${roleFlags.map(([, flag]) => flag).join(' ')};`);
    }
    if (writes.writableTables.length > 0) {
      const names = writes.writableTables.map((t) => `${t.schema}.${t.name}`);
      problems.push(`can write to ${names.length} table${names.length === 1 ? '' : 's'} (${listSome(names)})`);
      for (const schema of new Set(writes.writableTables.map((t) => t.schema))) {
        fix.push(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA ${q(schema)} FROM ${q(user)};`);
      }
      fix.push('-- A grant through another role or PUBLIC is revoked there; a table the user owns needs another owner.');
    }
    if (writes.createSchemas.length > 0) {
      problems.push(`can create objects in schema ${listSome(writes.createSchemas)}`);
      for (const schema of writes.createSchemas) fix.push(`REVOKE CREATE ON SCHEMA ${q(schema)} FROM ${q(user)};`);
      // Before Postgres 15, PUBLIC has CREATE on schema public.
      if (writes.createSchemas.includes('public')) fix.push('REVOKE CREATE ON SCHEMA public FROM PUBLIC;');
    }
    const database = q(String(row.database));
    if (role?.db_create === true) {
      problems.push('can create schemas in the database');
      fix.push(`REVOKE CREATE ON DATABASE ${database} FROM ${q(user)};`);
    }
    const notes =
      row.default_read_only === 'on'
        ? []
        : [
            `default_transaction_read_only is off for ${user}. Every query here runs in a read-only transaction anyway; to make the role read-only in any client, run: ALTER ROLE ${q(user)} SET default_transaction_read_only = on;`,
          ];
    if (role?.db_temp === true) {
      // Every role has TEMP through PUBLIC by default: not a failure (see the note).
      notes.push(
        `${user} can create temporary tables (TEMP on ${database}, which every role has through PUBLIC by default). Queries from here can't: the read-only guard refuses CREATE and SELECT INTO before they reach the server, and every query runs in a read-only transaction, which refuses them too. Revoking TEMP from PUBLIC isn't needed, and would stop other roles' temporary-table work.`,
      );
    }
    if (problems.length > 0) {
      checks.set('readOnly', 'fail', `${user} ${problems.join('; ')}. Use a role with only CONNECT, USAGE and SELECT.`, { notes, fix: fix.join('\n') });
    } else {
      checks.set('readOnly', 'pass', `${user} can't change data in ${listSome(settings.schemas)} or create objects.`, { notes });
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

export interface PostgresAdapterOptions {
  /** Stand-in for pg.Client (tests). */
  createClient?: PgClientFactory;
  /** Past the statement_timeout, how long before the client cancels the query itself. */
  timeoutGraceMs?: number;
  /** Resolves and checks hosts against the host policy (tests swap the resolver). */
  hostGuard?: HostGuard;
}

/** Shared. The host policy for one connection, and the guard that enforces it. */
export interface PgHostAccess {
  guard: HostGuard;
  policy: HostPolicy;
}

/**
 * Shared. Refuses `host` before any socket opens, and returns the lookup the
 * socket resolves it with at connect time (so a DNS answer that changed since
 * is checked again).
 */
export async function checkPgHost(host: string, hosts: PgHostAccess): Promise<LookupFunction> {
  await hosts.guard.check(host, hosts.policy);
  return hosts.guard.lookup(hosts.policy);
}

export function pgHostAccess(guard: HostGuard | undefined, policy: HostPolicy | undefined): PgHostAccess {
  return { guard: guard ?? defaultHostGuard, policy: policy ?? TENANT_HOST_POLICY };
}

function connectionParams(settings: PostgresSettings, secrets: Record<string, string>, connectTimeoutMs: number): PgConnectionParams {
  if (!secrets.password) throw new Error(`No password: the secret "${settings.auth.secretRef}" is empty or could not be read.`);
  // Without it, verify-full would check against the system CAs and fail on the certificate, not the missing secret.
  if (settings.ssl.caRef && !secrets.ca) throw new Error(`No CA certificate: the secret "${settings.ssl.caRef}" is empty or could not be read.`);
  return {
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    password: secrets.password,
    ssl: { mode: settings.ssl.mode, ca: secrets.ca },
    connectTimeoutMs,
  };
}

async function openSession(
  settings: PostgresSettings,
  secrets: Record<string, string>,
  connectTimeoutMs: number,
  createClient: PgClientFactory,
  hosts: PgHostAccess,
  graceMs?: number,
): Promise<PgSession> {
  const params = connectionParams(settings, secrets, connectTimeoutMs);
  const config = pgClientConfig({ ...params, lookup: await checkPgHost(settings.host, hosts) });
  const client = await connectPgClient(config, createClient);
  return new PgSession(client, {
    cancelBackend: pgCancelBackend(config, createClient),
    graceMs,
    secrets: [secrets.password, secrets.ca].filter((s): s is string => Boolean(s)),
  });
}

export function createPostgresAdapter(options: PostgresAdapterOptions = {}): WarehouseAdapter<PostgresSettings> {
  const createClient = options.createClient ?? defaultPgClientFactory;
  return {
    type: 'postgres',
    label: 'PostgreSQL',
    dialect: 'postgres',
    settingsSchema: postgresConnection.settingsSchema,
    secretRefs: postgresConnection.secretRefs,
    host: postgresConnection.host,
    async connect(settings, secrets, connectOptions = {}) {
      const connectTimeoutMs = connectOptions.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const secretValues = [secrets.password, secrets.ca].filter((s): s is string => Boolean(s));
      const hosts = pgHostAccess(options.hostGuard, connectOptions.hostPolicy);
      let session: PgSession;
      try {
        session = await openSession(settings, secrets, connectTimeoutMs, createClient, hosts, options.timeoutGraceMs);
      } catch (error) {
        throw new Error(describePgConnectError(error, settings, connectTimeoutMs, secretValues), { cause: error });
      }
      return new PostgresClient(session, settings.schemas, settings.database);
    },
    test: (settings, secrets, testOptions = {}) =>
      testConnection(settings, secrets, testOptions.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, createClient, pgHostAccess(options.hostGuard, testOptions.hostPolicy)),
    errorCode: pgErrorCode,
    isInputError: isPgInputError,
    form: postgresForm,
    setupGuide: postgresSetupGuide,
    // pg-cursor reads maxRows + 1 rows, inside BEGIN READ ONLY.
    capabilities: { semanticViews: false, dryRun: false, serverRowLimit: true, readOnlySession: true, bytesUsage: false },
    binds: ['dollar'],
  };
}

export const postgresAdapter = createPostgresAdapter();
