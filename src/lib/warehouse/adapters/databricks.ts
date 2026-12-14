import { hostGuard as defaultHostGuard, HostRefusedError, TENANT_HOST_POLICY, type HostGuard, type HostPolicy } from '@/lib/net/host-policy';
import { BodyTooLargeError, pinnedFetch } from '@/lib/net/pinned-fetch';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { beforeDeadline, CheckList, DeadlineError, filterTables, redactSecrets } from '../checks';
import { DIALECTS } from '../dialects';
import { ListingTooLargeError, ObjectNameError, QueryTimeoutError as SharedQueryTimeoutError, ResultTooLargeError } from '../errors';
import { decimalToJson, dedupeColumnNames, int64ToJson, toJsonSafe } from '../normalize';
import { assertReadOnlySql } from '../read-only';
import { readTextWithinBudget, ResultBudget } from '../result-size';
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
import { databricksConnection, type DatabricksSettings, warehouseIdFromHttpPath } from '../settings/databricks';
import { databricksForm } from '../forms/databricks';
import { databricksSetupGuide, formatDuration, minimalGrants, RECOMMENDED_STATEMENT_TIMEOUT_S } from '../guides/databricks';

// Databricks SQL through the SQL Statement Execution REST API
// (docs.databricks.com/api/workspace/statementexecution), with a fetch pinned
// to the host policy's checked addresses (pinnedFetch): no driver (W.5). @databricks/sql 3.x needs Node 22.23+/24.22+ and
// ships optional native packages; 2.x is Thrift plus native lz4. There is no
// emulator, so everything here is tested against a mock of the documented API.
//
// Read-only layers:
// 1. Unity Catalog grants are the boundary (setupGuide; test() inspects them).
//    Databricks has no read-only session mode.
// 2. The API runs exactly one statement per request.
// 3. The Databricks read-only guard runs before anything is sent.
//
// Every call is its own HTTP statement, so concurrent calls never share state
// beyond the cached OAuth token.

// ---------------------------------------------------------------------------
// Settings: in ../settings/databricks.ts, which org config loads without this driver.

export { DatabricksSettingsSchema, type DatabricksSettings, warehouseIdFromHttpPath } from '../settings/databricks';

function warehouseId(settings: DatabricksSettings): string {
  const parsed = warehouseIdFromHttpPath(settings.httpPath);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.id;
}

// ---------------------------------------------------------------------------
// Errors

/** A query stopped by its time limit or by the caller's signal: the shared error (errors.ts), plus the statement's last state. */
export class QueryTimeoutError extends SharedQueryTimeoutError {
  constructor(
    reason: 'timeout' | 'aborted',
    timeoutMs: number,
    /** The last state seen: PENDING at a timeout means the warehouse was still starting. */
    readonly lastState?: string,
  ) {
    super(reason, timeoutMs, {
      ...(reason === 'timeout' &&
        lastState === 'PENDING' && {
          message: `Query timed out after ${formatSeconds(timeoutMs)} while the SQL warehouse was starting (a classic warehouse can take minutes). Try again shortly.`,
        }),
    });
  }
}

/** An error from Databricks: an HTTP failure, a FAILED statement, or no answer at all. The message is redacted. */
export class DatabricksError extends Error {
  readonly status?: number;
  readonly errorCode?: string;
  readonly sqlState?: string;
  readonly state?: string;

  constructor(message: string, details: { status?: number; errorCode?: string; sqlState?: string; state?: string; cause?: unknown } = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'DatabricksError';
    this.status = details.status;
    this.errorCode = details.errorCode;
    this.sqlState = details.sqlState;
    this.state = details.state;
  }
}

/** The token endpoint refused the service principal's credentials. */
export class OAuthRejectedError extends DatabricksError {
  constructor(status: number) {
    super("The service principal's client id or secret was rejected.", { status, errorCode: 'UNAUTHENTICATED' });
    this.name = 'OAuthRejectedError';
  }
}

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** A Node network code (ENOTFOUND, ECONNREFUSED...) from fetch's error chain. */
function networkCode(error: unknown): string | undefined {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^E[A-Z_]+$/.test(code)) return code;
  }
  return undefined;
}

/** What a failed query is logged as: never the message, which can quote the SQL's literals. */
export function databricksErrorCode(error: unknown): string {
  if (error instanceof QueryRefusedError) return 'refused';
  if (error instanceof QueryTimeoutError) return 'timeout';
  if (error instanceof ResultTooLargeError) return 'result-too-large';
  if (error instanceof DatabricksError) {
    if (error.sqlState && SQLSTATE.test(error.sqlState)) return `SQLSTATE ${error.sqlState}`;
    if (error.errorCode) return `error_code ${error.errorCode}`;
    if (error.status) return `http ${error.status}`;
    if (error.state) return `state ${error.state}`;
  }
  const code = networkCode(error);
  return code ? `code ${code}` : 'no code';
}

// Databricks prefixes SQL errors with their error class: "[TABLE_OR_VIEW_NOT_FOUND] The table ...".
const ERROR_CLASS = /^\s*\[[A-Z][A-Z0-9_.]*\]/;

/**
 * Whether the SQL is at fault: refused by the guard, SQLSTATE class 42
 * (syntax, unknown objects or columns, object privileges) or 22 (bad data),
 * a BAD_REQUEST carrying a SQL error class, or a result too large to read
 * (as BigQuery's responseTooLarge). Sign-in, warehouse permission,
 * rate limits, outages and timeouts are not.
 */
export function isDatabricksInputError(error: unknown): boolean {
  if (error instanceof QueryRefusedError || error instanceof ResultTooLargeError) return true;
  if (!(error instanceof DatabricksError)) return false;
  if (error.status === 429 || (error.status !== undefined && error.status >= 500)) return false;
  if (error.sqlState && SQLSTATE.test(error.sqlState)) return /^(42|22)/.test(error.sqlState);
  return error.errorCode === 'BAD_REQUEST' && ERROR_CLASS.test(error.message.replace(/^Query execution failed: /, ''));
}

// ---------------------------------------------------------------------------
// HTTP: tokens and requests

type FetchLike = typeof fetch;

/** Refresh an OAuth token this long before it expires. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const TOKEN_TIMEOUT_MS = 10_000;

interface TokenSource {
  token(): Promise<string>;
  /** Drops a cached token the server rejected. */
  invalidate(): void;
  /** Every secret this source can put on the wire, for redaction. */
  secrets(): string[];
}

function patTokenSource(token: string): TokenSource {
  return { token: async () => token, invalidate: () => {}, secrets: () => [token] };
}

/**
 * OAuth M2M: client_credentials at /oidc/v1/token with HTTP Basic auth,
 * cached until a minute before it expires. Concurrent callers share one
 * request.
 */
function oauthTokenSource(baseUrl: string, clientId: string, clientSecret: string, fetchImpl: FetchLike): TokenSource {
  let cached: { token: string; refreshAt: number } | undefined;
  let pending: Promise<string> | undefined;
  const issued: string[] = [];

  // Not tied to one caller's signal: concurrent callers share this request.
  const fetchToken = async (signal = AbortSignal.timeout(TOKEN_TIMEOUT_MS)): Promise<string> => {
    const secrets = [clientSecret, ...issued];
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/oidc/v1/token`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials&scope=all-apis',
        signal,
      });
    } catch (error) {
      throw unreachable(baseUrl, error, secrets);
    }
    const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown; error?: unknown };
    if (response.status === 400 || response.status === 401) {
      throw new OAuthRejectedError(response.status);
    }
    if (!response.ok || typeof body.access_token !== 'string') {
      throw new DatabricksError(`Couldn't get an OAuth token (HTTP ${response.status}).`, { status: response.status });
    }
    const expiresInMs = (typeof body.expires_in === 'number' ? body.expires_in : 3600) * 1000;
    issued.push(body.access_token);
    cached = { token: body.access_token, refreshAt: Date.now() + expiresInMs - TOKEN_EXPIRY_MARGIN_MS };
    return body.access_token;
  };

  return {
    async token() {
      if (cached && Date.now() < cached.refreshAt) return cached.token;
      pending ??= fetchToken().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    invalidate: () => {
      cached = undefined;
    },
    secrets: () => [clientSecret, ...issued],
  };
}

/** `promise`, or the signal's reason once it aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

/** The HostRefusedError in fetch's error chain: the check's own, or the socket lookup's under TypeError('fetch failed'). */
function hostRefusal(error: unknown): HostRefusedError | undefined {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof HostRefusedError) return e;
  }
  return undefined;
}

function unreachable(baseUrl: string, error: unknown, secrets: readonly string[]): DatabricksError {
  const refused = hostRefusal(error);
  if (refused) return new DatabricksError(refused.message, { cause: error });
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new DatabricksError(`No answer from ${baseUrl} in time.`, { cause: error });
  }
  const code = networkCode(error);
  const what = code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? "the host name doesn't resolve" : (code ?? (error instanceof Error ? error.message : String(error)));
  return new DatabricksError(redactSecrets(`Couldn't reach ${baseUrl}: ${what}.`, secrets), { cause: error });
}

class DatabricksApi {
  constructor(
    readonly baseUrl: string,
    private readonly tokens: TokenSource,
    private readonly fetchImpl: FetchLike,
  ) {}

  secrets(): string[] {
    return this.tokens.secrets();
  }

  /** One call; with a `budget`, its answer's bytes are counted against it as they arrive, and reading stops past it. */
  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal, budget?: ResultBudget, retried = false): Promise<T> {
    const token = await untilAborted(this.tokens.token(), signal);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal,
      });
    } catch (error) {
      // Our deadline or the caller's signal: executeStatement turns it into a QueryTimeoutError.
      if (signal?.aborted && signal.reason instanceof QueryTimeoutError) throw signal.reason;
      throw unreachable(this.baseUrl, error, this.secrets());
    }
    let text: string;
    try {
      text = budget ? await readTextWithinBudget(response, budget) : await response.text();
    } catch (error) {
      if (error instanceof BodyTooLargeError) throw new ResultTooLargeError(error.limit, { cause: error });
      throw error;
    }
    let json: Record<string, unknown> = {};
    let isJson = true;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // A proxy's HTML error page: on a failure the status says enough.
      isJson = false;
    }
    if (response.ok) {
      // Read as {}, a result chunk would look like the last one and end the result early.
      if (!isJson) throw new DatabricksError(`Databricks returned HTTP ${response.status} with a body that isn't JSON (a proxy in the way?).`, { status: response.status });
      return json as T;
    }
    // An OAuth token can be revoked or expire early: get a new one, once.
    if (response.status === 401 && !retried) {
      this.tokens.invalidate();
      if ((await untilAborted(this.tokens.token(), signal)) !== token) return this.request<T>(method, path, body, signal, budget, true);
    }
    const errorCode = typeof json.error_code === 'string' ? json.error_code : undefined;
    const detail = typeof json.message === 'string' ? `: ${json.message}` : '';
    throw new DatabricksError(redactSecrets(`Databricks returned HTTP ${response.status}${errorCode ? ` ${errorCode}` : ''}${detail}`, this.secrets()), {
      status: response.status,
      errorCode,
    });
  }
}

// ---------------------------------------------------------------------------
// Statements

interface ColumnMeta {
  name: string;
  type_name?: string;
  type_text?: string;
  position?: number;
}

interface ResultData {
  data_array?: (string | null)[][];
  next_chunk_index?: number;
}

interface StatementResponse {
  statement_id: string;
  status: { state: string; error?: { error_code?: string; message?: string; sql_state?: string }; sql_state?: string };
  manifest?: { schema?: { columns?: ColumnMeta[] }; truncated?: boolean };
  result?: ResultData;
}

interface StatementParameter {
  name: string;
  value?: string;
  type?: string;
}

interface StatementRequest {
  warehouseId: string;
  statement: string;
  catalog: string;
  schema: string;
  parameters?: StatementParameter[];
  /** Server-side row cap: callers ask for one more row than they return, to know whether more existed. */
  rowLimit: number;
  /** Bounds the bytes of every answer about the statement together (default DEFAULT_RESULT_MAX_BYTES): a host can send any amount per chunk. */
  budget?: ResultBudget;
  timeoutMs: number;
  signal?: AbortSignal;
  pollIntervalMs: number;
}

interface StatementRows {
  columns: ColumnMeta[];
  rows: (string | null)[][];
  /** manifest.truncated: the server dropped rows (row_limit or byte_limit). */
  serverTruncated: boolean;
}

const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELED', 'CLOSED']);
const MAX_POLL_INTERVAL_MS = 2_000;
const CANCEL_TIMEOUT_MS = 5_000;
/**
 * An INLINE result over 25 MiB aborts the statement with no rows, and
 * manifest.truncated only reflects a byte_limit that was sent. Both count the
 * engine's internal representation; 1 MiB under keeps us clear of the abort.
 */
const INLINE_BYTE_LIMIT = 24 * 1024 * 1024;

/**
 * wait_timeout takes '0s' or 5-50 s. Keep it at least 2 s under our deadline
 * so the POST answers (with the statement id) before we give up: a POST we
 * abort leaves a statement we can't cancel.
 */
function waitTimeout(timeoutMs: number): string {
  const seconds = Math.min(10, Math.floor(timeoutMs / 1000) - 2);
  return seconds >= 5 ? `${seconds}s` : '0s';
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Submits one statement, polls until it ends, reads chunks up to `rowLimit`
 * rows. At our deadline or on the caller's signal, cancels the statement and
 * rejects with QueryTimeoutError. Past `budget` it stops reading and rejects
 * with ResultTooLargeError, fetching no further chunk.
 */
async function executeStatement(api: DatabricksApi, req: StatementRequest): Promise<StatementRows> {
  if (!Number.isFinite(req.timeoutMs) || req.timeoutMs < 1) throw new Error(`Invalid timeout: ${req.timeoutMs}`);
  const timeoutMs = Math.ceil(req.timeoutMs);
  if (req.signal?.aborted) throw new QueryTimeoutError('aborted', timeoutMs);
  const budget = req.budget ?? new ResultBudget();

  const controller = new AbortController();
  let stopReason: 'timeout' | 'aborted' | undefined;
  const stop = (reason: 'timeout' | 'aborted') => {
    stopReason ??= reason;
    controller.abort(new QueryTimeoutError(reason, timeoutMs));
  };
  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  const onAbort = () => stop('aborted');
  req.signal?.addEventListener('abort', onAbort, { once: true });

  let statementId: string | undefined;
  let state: string | undefined;
  try {
    let s = await api.request<StatementResponse>(
      'POST',
      '/api/2.0/sql/statements',
      {
        warehouse_id: req.warehouseId,
        statement: req.statement,
        catalog: req.catalog,
        schema: req.schema,
        ...(req.parameters && req.parameters.length > 0 && { parameters: req.parameters }),
        disposition: 'INLINE',
        format: 'JSON_ARRAY',
        row_limit: req.rowLimit,
        byte_limit: INLINE_BYTE_LIMIT,
        wait_timeout: waitTimeout(timeoutMs),
        on_wait_timeout: 'CONTINUE',
        query_tags: [{ key: 'app', value: 'query.new' }],
      },
      controller.signal,
      budget,
    );
    statementId = s.statement_id;
    state = s.status?.state;
    let interval = req.pollIntervalMs;
    while (!TERMINAL.has(state ?? '')) {
      await sleep(interval, controller.signal);
      interval = Math.min(MAX_POLL_INTERVAL_MS, Math.ceil(interval * 1.5));
      s = await api.request<StatementResponse>('GET', `/api/2.0/sql/statements/${encodeURIComponent(statementId)}`, undefined, controller.signal, budget);
      state = s.status?.state;
    }

    if (state !== 'SUCCEEDED') {
      const error = s.status.error;
      const message =
        state === 'FAILED'
          ? `Query execution failed: ${error?.message ?? 'no message'}`
          : `The statement ended as ${state} before it finished.`;
      throw new DatabricksError(redactSecrets(message, api.secrets()), {
        errorCode: error?.error_code,
        sqlState: error?.sql_state ?? s.status.sql_state,
        state,
      });
    }

    const rows = [...(s.result?.data_array ?? [])];
    let next = s.result?.next_chunk_index;
    while (next !== undefined && next !== null && rows.length < req.rowLimit) {
      const chunk = await api.request<ResultData>(
        'GET',
        `/api/2.0/sql/statements/${encodeURIComponent(statementId)}/result/chunks/${next}`,
        undefined,
        controller.signal,
        budget,
      );
      rows.push(...(chunk.data_array ?? []));
      next = chunk.next_chunk_index;
    }
    return { columns: s.manifest?.schema?.columns ?? [], rows, serverTruncated: s.manifest?.truncated === true };
  } catch (error) {
    // The statement keeps running on the warehouse unless we cancel it: on every
    // error exit (a 429, 5xx or network error on a poll too), not only ours.
    if (statementId && !TERMINAL.has(state ?? '')) {
      const id = statementId;
      await api
        .request('POST', `/api/2.0/sql/statements/${encodeURIComponent(id)}/cancel`, undefined, AbortSignal.timeout(CANCEL_TIMEOUT_MS))
        .catch(() => {});
    }
    if (stopReason) throw new QueryTimeoutError(stopReason, timeoutMs, state);
    throw error;
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------------------
// Values: INLINE + JSON_ARRAY sends every non-null value as a string

/** A nested value parsed with JSON.parse, unless that would round a number (BIGINT or DECIMAL inside an ARRAY or STRUCT). */
function parseNested(text: string): unknown {
  const numbers = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g) ?? [];
  if (numbers.some((n) => !/[eE]/.test(n) && typeof decimalToJson(n) === 'string')) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toNumber(text: string): number | string {
  const n = Number(text);
  // NaN and ±Infinity stay as Databricks wrote them: JSON has no such numbers.
  return Number.isFinite(n) ? n : text;
}

/**
 * One value by the column's type_name. TIMESTAMP and TIMESTAMP_NTZ keep
 * Databricks' text, with a 'T' for a space between date and time (ISO-ish:
 * the zone is whatever Databricks wrote). BINARY stays as sent (base64).
 * INTERVAL, DATE and strings stay as text.
 */
export function databricksValueToJson(typeName: string | undefined, value: string | null): JsonValue {
  if (value === null || value === undefined) return null;
  switch ((typeName ?? '').toUpperCase()) {
    case 'BYTE':
    case 'TINYINT':
    case 'SHORT':
    case 'SMALLINT':
    case 'INT':
    case 'INTEGER':
    case 'FLOAT':
    case 'DOUBLE':
      return toNumber(value);
    case 'LONG':
    case 'BIGINT':
      return int64ToJson(value);
    case 'DECIMAL':
      return decimalToJson(value);
    case 'BOOLEAN':
      return value === 'true' ? true : value === 'false' ? false : value;
    case 'TIMESTAMP':
    case 'TIMESTAMP_NTZ':
      return /^\d{4}-\d\d-\d\d \d/.test(value) ? value.replace(' ', 'T') : value;
    case 'ARRAY':
    case 'MAP':
    case 'STRUCT':
    case 'VARIANT':
      return toJsonSafe(parseNested(value));
    case 'NULL':
      return null;
    default:
      return value;
  }
}

/** Rows keyed by `names` (the deduped column names), by position: SELECT a.id, b.id keeps both. */
function toRows(columns: ColumnMeta[], names: string[], data: (string | null)[][]): Record<string, JsonValue>[] {
  return data.map((row) => Object.fromEntries(columns.map((c, i) => [names[i], databricksValueToJson(c.type_name, row[i] ?? null)])));
}

// ---------------------------------------------------------------------------
// Parameters

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Named parameters (`:name` markers) for the statement API: values go as
 * strings, numbers typed BIGINT or DOUBLE, booleans BOOLEAN, null without a
 * value. Arrays aren't supported yet: refused.
 */
export function databricksParams(params: QueryParams | undefined): StatementParameter[] | undefined {
  if (params === undefined) return undefined;
  if (Array.isArray(params)) {
    throw new Error('Databricks takes named parameters (:name markers) as an object, not positional ones');
  }
  return Object.entries(params).map(([name, value]): StatementParameter => {
    if (!PARAM_NAME.test(name)) throw new Error(`Invalid parameter name "${name}": use letters, digits and _`);
    if (value === null) return { name };
    if (Array.isArray(value)) throw new Error(`Parameter "${name}" is an array; Databricks parameters take single values`);
    if (typeof value === 'boolean') return { name, value: String(value), type: 'BOOLEAN' };
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(`Parameter "${name}" is not a finite number`);
      return { name, value: String(value), type: Number.isSafeInteger(value) ? 'BIGINT' : 'DOUBLE' };
    }
    return { name, value };
  });
}

// ---------------------------------------------------------------------------
// Introspection

const TABLE_KINDS: Record<string, TableKind> = {
  MANAGED: 'TABLE',
  TABLE: 'TABLE',
  BASE_TABLE: 'TABLE',
  STREAMING_TABLE: 'TABLE',
  EXTERNAL: 'EXTERNAL_TABLE',
  VIEW: 'VIEW',
  MATERIALIZED_VIEW: 'MATERIALIZED_VIEW',
  FOREIGN: 'FOREIGN_TABLE',
};

export function databricksTableKind(value: unknown): TableKind {
  return (typeof value === 'string' && TABLE_KINDS[value.toUpperCase().replace(/\s+/g, '_')]) || 'OTHER';
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const q = (name: string) => DIALECTS.databricks.quoteIdentifier(name);
// Unity Catalog stores names in lower case and matches them case-insensitively.
const lower = (name: string) => name.toLowerCase();

/** `:p0, :p1, ...` and the matching parameters. */
function inList(prefix: string, values: readonly string[]): { sql: string; params: StatementParameter[] } {
  return {
    sql: values.map((_, i) => `:${prefix}${i}`).join(', '),
    params: values.map((value, i) => ({ name: `${prefix}${i}`, value })),
  };
}

function target(settings: DatabricksSettings) {
  return { warehouseId: warehouseId(settings), catalog: settings.catalog, schema: settings.schemas[0] };
}

/** Bounds list_tables, describe_table and the test's queries, which take no timeout of their own. */
const INTROSPECTION_TIMEOUT_MS = 30_000;
const INTROSPECTION_ROW_LIMIT = 10_000;

interface InternalQuery {
  sql: string;
  params?: StatementParameter[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** What the rows are, e.g. "tables in main.marts": for the error when there are too many. */
  what: string;
  /** What to do about too many rows, for that error; '' for nothing (the configured schemas don't bound the rows). */
  remedy?: string;
}

/**
 * Our own fixed SQL (no guard), as rows of strings-or-null keyed by column.
 * Module-private on purpose: a client only exposes the guarded runQuery. More
 * than INTROSPECTION_ROW_LIMIT rows throws: a partial table list or grant list
 * would read as complete.
 */
async function introspect(
  api: DatabricksApi,
  target: { warehouseId: string; catalog: string; schema: string },
  pollIntervalMs: number,
  { sql, params, timeoutMs = INTROSPECTION_TIMEOUT_MS, signal, what, remedy = 'Configure fewer schemas.' }: InternalQuery,
): Promise<Record<string, string | null>[]> {
  const { columns, rows, serverTruncated } = await executeStatement(api, {
    ...target,
    statement: sql,
    parameters: params,
    rowLimit: INTROSPECTION_ROW_LIMIT + 1,
    timeoutMs,
    signal,
    pollIntervalMs,
  });
  if (rows.length > INTROSPECTION_ROW_LIMIT || serverTruncated) {
    throw new ListingTooLargeError(`More than ${INTROSPECTION_ROW_LIMIT.toLocaleString('en-US')} ${what}: an incomplete list isn't returned.${remedy && ` ${remedy}`}`);
  }
  return rows.map((row) => Object.fromEntries(columns.map((c, i) => [c.name, row[i] ?? null])));
}

/** How long one read of a warehouse's STATEMENT_TIMEOUT stands before a connection reads it again. */
export const STATEMENT_TIMEOUT_CHECK_TTL_MS = 60 * 60_000;

/**
 * Which warehouses had their STATEMENT_TIMEOUT read lately, by
 * workspace host and warehouse id: no secret, and never logged. A connection
 * opens per agent run, saved SQL call or block run, so without it each one
 * would send one more statement and log the same warning. A read counts from
 * when it starts, whatever it finds: one that fails isn't retried, or
 * warned about again, until the TTL is up. Per process: each replica reads
 * on its own.
 */
export class StatementTimeoutChecks {
  private readonly started = new Map<string, number>();

  constructor(
    private readonly ttlMs = STATEMENT_TIMEOUT_CHECK_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** True when the caller should read it now: once per key per TTL. */
  claim(key: string): boolean {
    const now = this.now();
    for (const [k, at] of this.started) if (now - at >= this.ttlMs) this.started.delete(k);
    if (this.started.has(key)) return false;
    this.started.set(key, now);
    return true;
  }
}

const processStatementTimeoutChecks = new StatementTimeoutChecks();

// ---------------------------------------------------------------------------
// The client

export class DatabricksClient implements WarehouseClient {
  private closed = false;
  private statementTimeoutAsked = false;
  readonly warehouseId: string;
  /** The STATEMENT_TIMEOUT check, when this connection started it (checkStatementTimeout): settles when it has logged, or not; never rejects. */
  statementTimeoutChecked?: Promise<void>;

  constructor(
    private readonly api: DatabricksApi,
    private readonly settings: DatabricksSettings,
    private readonly pollIntervalMs: number,
    private readonly statementTimeoutChecks: StatementTimeoutChecks | false = processStatementTimeoutChecks,
  ) {
    this.warehouseId = warehouseId(settings);
  }

  errorCode(error: unknown): string {
    return databricksErrorCode(error);
  }

  private get schemas(): string[] {
    return this.settings.schemas.map(lower);
  }

  async runQuery(sql: string, { maxRows, maxBytes, timeoutMs, params, signal }: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach the warehouse.
    assertReadOnlySql(sql, DIALECTS.databricks);
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    const budget = new ResultBudget(maxBytes);
    const parameters = databricksParams(params);
    this.assertOpen();
    const started = Date.now();
    const { columns, rows, serverTruncated } = await executeStatement(this.api, {
      ...target(this.settings),
      statement: sql,
      parameters,
      rowLimit: maxRows + 1,
      budget,
      timeoutMs,
      signal,
      pollIntervalMs: this.pollIntervalMs,
    });
    this.checkStatementTimeout();
    const names = dedupeColumnNames(columns.map((c) => c.name));
    return {
      columns: names,
      rows: toRows(columns, names, rows.slice(0, maxRows)),
      // More than maxRows came back, or the server dropped rows itself (the inline byte limit can cut below row_limit).
      truncated: rows.length > maxRows || serverTruncated,
      usage: { durationMs: Date.now() - started },
    };
  }

  private async introspect(query: InternalQuery): Promise<Record<string, string | null>[]> {
    this.assertOpen();
    const rows = await introspect(this.api, target(this.settings), this.pollIntervalMs, query);
    this.checkStatementTimeout();
    return rows;
  }

  /**
   * Reads the STATEMENT_TIMEOUT this connection's statements get and logs a
   * warning when it is longer than RECOMMENDED_STATEMENT_TIMEOUT_S or can't
   * be read: test() checks it only when a connection is set up, so
   * one saved before that check, or whose timeout was raised since, would
   * never say. At most once per warehouse per STATEMENT_TIMEOUT_CHECK_TTL_MS
   * in this process (StatementTimeoutChecks), asked after the connection's
   * first successful statement and not awaited: the warehouse is up by then
   * (a statement starts a stopped one, which ping() must not do), no query
   * waits on it, and a read that fails only logs. close() lets it finish, as
   * callers such as saved SQL close right after their one query; its own time
   * limit bounds it.
   */
  private checkStatementTimeout(): void {
    if (!this.statementTimeoutChecks || this.statementTimeoutAsked || this.closed) return;
    this.statementTimeoutAsked = true;
    const id = this.warehouseId;
    if (!this.statementTimeoutChecks.claim(`${this.settings.host.toLowerCase()}/${id}`)) return;
    this.statementTimeoutChecked = introspect(this.api, target(this.settings), this.pollIntervalMs, { sql: 'SET STATEMENT_TIMEOUT', what: 'rows' })
      .then(
        (rows) => statementTimeoutWarning(id, { ok: true, value: rows[0]?.value }),
        (error: unknown) => statementTimeoutWarning(id, { ok: false, error }),
      )
      .then((warning) => {
        if (warning) console.warn(warning);
      })
      // Never an unhandled rejection: the check must not fail a query.
      .catch(() => {});
  }

  async listTables(filter: ListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<TableInfo[]> {
    const wanted = filter.schemas?.map(lower);
    const schemas = wanted ? this.schemas.filter((s) => wanted.includes(s)) : this.schemas;
    if (schemas.length === 0) return [];
    const list = inList('s', schemas);
    const rows = await this.introspect({
      sql: `SELECT table_schema, table_name, table_type, comment FROM ${q(this.settings.catalog)}.information_schema.tables WHERE table_schema IN (${list.sql}) ORDER BY table_schema, table_name`,
      params: list.params,
      what: `tables in ${listSome(schemas.map((s) => `${this.settings.catalog}.${s}`))}`,
      ...deadline,
    });
    const tables = rows.map(
      (row): TableInfo => ({
        catalog: this.settings.catalog,
        schema: String(row.table_schema),
        name: String(row.table_name),
        kind: databricksTableKind(row.table_type),
        rowEstimate: null,
        description: textOrNull(row.comment),
      }),
    );
    return filterTables(tables, filter.pattern);
  }

  /** settings.catalog's schemas: its information_schema shows only what the user has privileges on, in that catalog alone. */
  async listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList> {
    const catalog = q(this.settings.catalog);
    const rows = await this.introspect({
      sql: `SELECT s.schema_name, count(t.table_name) AS table_count FROM ${catalog}.information_schema.schemata s LEFT JOIN ${catalog}.information_schema.tables t ON t.table_schema = s.schema_name WHERE s.schema_name <> 'information_schema' GROUP BY s.schema_name ORDER BY s.schema_name`,
      what: `schemas in ${this.settings.catalog}`,
      // Every schema of the catalog, not the configured ones: fewer configured schemas wouldn't help.
      remedy: '',
      ...deadline,
    });
    return { schemas: rows.map((row) => ({ catalog: this.settings.catalog, name: String(row.schema_name), tableCount: Number(row.table_count) })), complete: true };
  }

  async describeTable(table: TableRef, deadline?: IntrospectionDeadline): Promise<TableDescription> {
    const ref = { catalog: this.settings.catalog, schema: table.schema, name: table.name };
    const notFound = () => new ObjectNameError(`Table ${this.settings.catalog}.${table.schema}.${table.name} not found (or not visible to this user)`);
    if (table.catalog !== undefined && lower(table.catalog) !== lower(this.settings.catalog)) throw notFound();
    if (!this.schemas.includes(lower(table.schema))) throw notFound();
    const params = [
      { name: 'schema', value: lower(table.schema) },
      { name: 'table', value: lower(table.name) },
    ];
    const catalog = q(this.settings.catalog);
    const what = `columns in ${this.settings.catalog}.${table.schema}.${table.name}`;
    const [info, columns] = await Promise.all([
      this.introspect({
        sql: `SELECT table_type, comment FROM ${catalog}.information_schema.tables WHERE table_schema = :schema AND table_name = :table`,
        params,
        what: `tables named ${this.settings.catalog}.${table.schema}.${table.name}`,
        ...deadline,
      }),
      this.introspect({
        sql: `SELECT column_name, full_data_type, is_nullable, column_default, comment FROM ${catalog}.information_schema.columns WHERE table_schema = :schema AND table_name = :table ORDER BY ordinal_position`,
        params,
        what,
        ...deadline,
      }),
    ]);
    if (columns.length === 0) throw notFound();
    return {
      table: ref,
      kind: databricksTableKind(info[0]?.table_type),
      description: textOrNull(info[0]?.comment),
      columns: columns.map((row) => ({
        name: String(row.column_name),
        type: String(row.full_data_type),
        nullable: row.is_nullable !== 'NO',
        defaultValue: textOrNull(row.column_default),
        comment: textOrNull(row.comment),
      })),
    };
  }

  /**
   * The warehouse's state from the SQL Warehouses API, which leaves a stopped
   * warehouse stopped: a statement, even SELECT 1, starts it.
   * Rejects when the token or the warehouse is refused, the warehouse is
   * deleted, or its health is FAILED (its clusters couldn't be brought up); a
   * stopped one is reachable (its first query starts it).
   */
  async ping({ timeoutMs, signal }: IntrospectionDeadline): Promise<void> {
    this.assertOpen();
    const timeout = AbortSignal.timeout(timeoutMs);
    const warehouse = await this.api.request<{ state?: string; health?: { status?: string } }>(
      'GET',
      `/api/2.0/sql/warehouses/${encodeURIComponent(this.warehouseId)}`,
      undefined,
      signal ? AbortSignal.any([timeout, signal]) : timeout,
    );
    if (warehouse.state === 'DELETED' || warehouse.state === 'DELETING') {
      throw new DatabricksError(`SQL warehouse ${this.warehouseId} is ${warehouse.state.toLowerCase()}.`);
    }
    if (warehouse.health?.status === 'FAILED') {
      throw new DatabricksError(`SQL warehouse ${this.warehouseId} has failed: its clusters could not be brought up.`);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** The onboarding drafter's catalog over listTables and describeTable: the configured schemas of settings.catalog. */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot> {
    return introspectionSnapshot(this, { engine: 'databricks', database: this.settings.catalog }, options);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('This connection is closed; open a new one.');
  }
}

// ---------------------------------------------------------------------------
// Test connection

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
// Longer than Postgres: a serverless warehouse starts in seconds on the first query.
const DEFAULT_TEST_TIMEOUT_MS = 60_000;
const TEST_MARGIN_MS = 500;
const MAX_LISTED = 5;

const CHECKS = [
  { id: 'secret', label: 'Secret' },
  { id: 'connect', label: 'Sign in' },
  { id: 'query', label: 'Run a query' },
  { id: 'statementTimeout', label: 'Statement timeout' },
  { id: 'schemas', label: 'Catalog and schemas' },
  { id: 'readOnly', label: 'Read-only grants' },
] as const;

// Privileges that write, create, or administer. USE CATALOG, USE SCHEMA, SELECT, BROWSE, READ VOLUME and EXECUTE don't.
const READ_PRIVILEGES = ['USE CATALOG', 'USE SCHEMA', 'SELECT', 'BROWSE', 'READ VOLUME', 'EXECUTE'];
const WRITE_PRIVILEGE = /^(MODIFY|ALL PRIVILEGES|MANAGE|APPLY TAG|WRITE VOLUME|WRITE FILES|REFRESH|CREATE\b.*)$/;

/** Databricks' system default, and its maximum: 2 days. */
const DEFAULT_STATEMENT_TIMEOUT_S = 172_800;

/** STATEMENT_TIMEOUT as SET answers it, in seconds; undefined when it isn't a whole number. */
function parseStatementTimeout(value: string | null | undefined): number | undefined {
  const text = value?.trim();
  return text && /^\d+$/.test(text) ? Number(text) : undefined;
}

/** How long a statement left running can go on: 0 sets no limit, so the 2-day default applies. */
function effectiveStatementTimeout(seconds: number): number {
  return seconds === 0 ? DEFAULT_STATEMENT_TIMEOUT_S : seconds;
}

function describeStatementTimeout(effective: number): string {
  return effective >= DEFAULT_STATEMENT_TIMEOUT_S ? `Databricks' default, ${formatDuration(DEFAULT_STATEMENT_TIMEOUT_S)}` : formatDuration(effective);
}

/**
 * What a connection logs about the STATEMENT_TIMEOUT it read, or
 * undefined when it is short enough. Names the warehouse id, never the host,
 * and only the error code of a failed read, never its message.
 */
function statementTimeoutWarning(warehouseId: string, read: { ok: true; value: string | null | undefined } | { ok: false; error: unknown }): string | undefined {
  const prefix = `[databricks] SQL warehouse ${warehouseId}:`;
  const unknown = "if none is set on the warehouse or the workspace, a statement left running when query.new's server stops (a deploy or a crash) runs for up to 2 days, Databricks' default.";
  if (!read.ok) return `${prefix} STATEMENT_TIMEOUT not read (${databricksErrorCode(read.error)}); ${unknown}`;
  const seconds = parseStatementTimeout(read.value);
  if (seconds === undefined) return `${prefix} STATEMENT_TIMEOUT was read, but isn't a whole number of seconds; ${unknown}`;
  if (seconds > 0 && seconds <= RECOMMENDED_STATEMENT_TIMEOUT_S) return undefined;
  const effective = effectiveStatementTimeout(seconds);
  return `${prefix} STATEMENT_TIMEOUT is ${describeStatementTimeout(effective)}, longer than query.new's longest time limit (${formatDuration(RECOMMENDED_STATEMENT_TIMEOUT_S)}). The Statement Execution API can't carry a limit with the statement, so one left running when query.new's server stops (a deploy or a crash) runs, and bills, for up to ${formatDuration(effective)}. Set STATEMENT_TIMEOUT to ${RECOMMENDED_STATEMENT_TIMEOUT_S} seconds on the warehouse or the workspace; Test connection shows how.`;
}

function statementTimeoutFix(warehouseId: string): string {
  const s = RECOMMENDED_STATEMENT_TIMEOUT_S;
  return [
    `-- On this warehouse only: statement_timeout in the SQL warehouses API (Beta, no UI). Send it with the warehouse's other settings, as GET /api/2.0/sql/warehouses/${warehouseId} returns them; it restarts a running warehouse.`,
    `POST /api/2.0/sql/warehouses/${warehouseId}/edit  { ..., "statement_timeout": ${s} }`,
    "-- Or on every warehouse in the workspace, as a workspace admin: Settings → Compute → SQL warehouses → Manage → SQL configuration parameters (running warehouses restart). A warehouse's own statement_timeout wins over it, so it applies only to warehouses without one:",
    `STATEMENT_TIMEOUT ${s}`,
    `-- Either one also stops every other query on the warehouses it covers (dbt jobs, BI dashboards) at ${formatDuration(s)}. To leave those alone, give query.new a SQL warehouse of its own and set statement_timeout on that one.`,
  ].join('\n');
}

function listSome(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function describeWarehouseError(error: unknown, id: string, host: string): string {
  if (error instanceof DatabricksError && !(error instanceof OAuthRejectedError)) {
    if (error.status === 401) return `${host} rejected the token: it is expired, revoked, or for another workspace.`;
    if (error.status === 403) return `The token's user can't use SQL warehouse ${id}: grant it CAN USE on the warehouse.`;
    if (error.status === 404) return `There is no SQL warehouse ${id} in ${host}. Check the HTTP path.`;
  }
  return message(error);
}

async function testConnection(
  settings: DatabricksSettings,
  secrets: Record<string, string>,
  timeoutMs: number,
  options: ResolvedOptions,
  policy: HostPolicy,
): Promise<ConnectionTestResult> {
  const checks = new CheckList(CHECKS);
  const deadline = Date.now() + timeoutMs;
  const timedOut = `Timed out: the test stops after ${formatSeconds(timeoutMs)}.`;
  const secret = settings.auth.mode === 'pat' ? secrets.token : secrets.clientSecret;
  if (!secret) {
    checks.set('secret', 'fail', `The secret "${settings.auth.secretRef}" is empty or could not be read.`);
    return checks.result();
  }
  checks.set('secret', 'pass', `Read ${settings.auth.secretRef}.`);

  const api = openApi(settings, secrets, options, policy);
  const redact = (text: string) => redactSecrets(text, api.secrets());
  const at = target(settings);
  const id = at.warehouseId;
  const within = <T>(promise: Promise<T>) => beforeDeadline(promise, deadline);
  // A statement's own timeout ends a little before the test's, so it is cancelled and reported for what it was.
  const left = () => deadline - Date.now() - TEST_MARGIN_MS;
  const run = (sql: string, params: StatementParameter[] | undefined, what: string, timeoutMs = left()) =>
    within(introspect(api, at, options.pollIntervalMs, { sql, params, what, timeoutMs: Math.max(1, Math.min(INTROSPECTION_TIMEOUT_MS, timeoutMs)) }));

  try {
    let warehouse: { name?: string; state?: string; auto_stop_mins?: number; enable_serverless_compute?: boolean };
    try {
      warehouse = await within(api.request<typeof warehouse>('GET', `/api/2.0/sql/warehouses/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(DEFAULT_CONNECT_TIMEOUT_MS)));
    } catch (error) {
      checks.set('connect', 'fail', error instanceof DeadlineError ? timedOut : redact(describeWarehouseError(error, id, settings.host)));
      return checks.result();
    }
    const name = warehouse.name ? `"${warehouse.name}"` : id;
    const state = warehouse.state ?? 'UNKNOWN';
    if (state === 'DELETED' || state === 'DELETING') {
      checks.set('connect', 'fail', `SQL warehouse ${name} is ${state.toLowerCase()}. Use another warehouse's HTTP path.`);
      return checks.result();
    }
    const notes = [
      ...(state === 'STOPPED' || state === 'STOPPING'
        ? ['The warehouse is stopped; it starts on the first query (seconds for serverless, up to several minutes for classic).']
        : []),
      ...(state === 'STARTING' ? ['The warehouse is starting.'] : []),
      ...(typeof warehouse.auto_stop_mins === 'number' && warehouse.auto_stop_mins > 0
        ? [`It stops after ${warehouse.auto_stop_mins} idle minutes.`]
        : []),
    ];
    const as = settings.auth.mode === 'oauth-m2m' ? `service principal ${settings.auth.clientId}` : 'a personal access token';
    checks.set('connect', 'pass', `Signed in to ${settings.host} with ${as}; SQL warehouse ${name} is ${state.toLowerCase()}.`, { notes });

    let user: string;
    try {
      const [row] = await run('SELECT current_user() AS user, current_catalog() AS catalog', undefined, 'rows');
      user = String(row?.user);
      checks.set('query', 'pass', `A query ran as ${user} in catalog ${String(row?.catalog)}.`);
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      const starting = error instanceof QueryTimeoutError && error.lastState === 'PENDING';
      checks.set('query', 'fail', starting ? 'The warehouse is still starting; try again in a few minutes.' : `The query failed: ${redact(message(error))}`);
      return checks.result();
    }

    // SET with no value returns the one in effect: the session's (none here), else the warehouse's, the workspace's, or the 2-day default.
    // Only a warning: queries run either way. Half the time left at most, so a SET that hangs leaves the grant checks
    // time to run, instead of them timing out and reading as missing grants.
    const timeout = await run('SET STATEMENT_TIMEOUT', undefined, 'rows', left() / 2).then(
      (rows) => ({ ok: true as const, value: rows[0]?.value?.trim() }),
      (error: unknown) => {
        if (error instanceof DeadlineError) throw error;
        return { ok: false as const, error };
      },
    );
    const longest = formatDuration(RECOMMENDED_STATEMENT_TIMEOUT_S);
    if (!timeout.ok) {
      checks.set('statementTimeout', 'unknown', `Couldn't read STATEMENT_TIMEOUT (${databricksErrorCode(timeout.error)}). If none is set on the warehouse or the workspace, a statement left running when query.new's server stops (a deploy or a crash) runs for up to 2 days, Databricks' default.`);
    } else {
      const seconds = parseStatementTimeout(timeout.value);
      if (seconds === undefined) {
        checks.set('statementTimeout', 'unknown', `STATEMENT_TIMEOUT was read, but its value (${JSON.stringify(timeout.value ?? null)}) isn't a whole number of seconds.`);
      } else if (seconds > 0 && seconds <= RECOMMENDED_STATEMENT_TIMEOUT_S) {
        checks.set('statementTimeout', 'pass', `STATEMENT_TIMEOUT is ${formatDuration(seconds)} on SQL warehouse ${name}: a statement left running when query.new's server stops ends by then.`, {
          notes: seconds < RECOMMENDED_STATEMENT_TIMEOUT_S ? [`Queries that run longer stop at it, before query.new's own limits (up to ${longest}, for scheduled queries).`] : [],
        });
      } else {
        const effective = effectiveStatementTimeout(seconds);
        const what = describeStatementTimeout(effective);
        checks.set(
          'statementTimeout',
          'unknown',
          `STATEMENT_TIMEOUT on SQL warehouse ${name} is ${what}. query.new cancels each statement at its own time limit (at most ${longest}), but Databricks' Statement Execution API can't carry a limit with the statement, so one left running when query.new's server stops (a deploy or a crash) runs, and bills, for up to ${formatDuration(effective)}. Set STATEMENT_TIMEOUT to ${RECOMMENDED_STATEMENT_TIMEOUT_S} seconds on the warehouse or the workspace.`,
          { fix: statementTimeoutFix(id) },
        );
      }
    }

    const catalog = q(settings.catalog);
    const schemas = settings.schemas.map(lower);
    const list = inList('s', schemas);
    let visible: Set<string>;
    try {
      visible = new Set((await run(`SELECT schema_name FROM ${catalog}.information_schema.schemata WHERE schema_name IN (${list.sql})`, list.params, 'schemas')).map((r) => String(r.schema_name)));
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      checks.set('schemas', 'fail', `Catalog ${settings.catalog} isn't visible to ${user}: ${redact(message(error))}`, {
        fix: minimalGrants(settings.catalog, schemas, user).join('\n'),
      });
      return checks.result();
    }
    const missing = schemas.filter((s) => !visible.has(s));
    if (missing.length === 0) {
      checks.set('schemas', 'pass', `${user} can see ${listSome(schemas.map((s) => `${settings.catalog}.${s}`))}.`);
    } else {
      checks.set('schemas', 'fail', `Missing, or ${user} has no privileges on: ${listSome(missing.map((s) => `${settings.catalog}.${s}`))}.`, {
        fix: minimalGrants(settings.catalog, missing, user).join('\n'),
      });
    }

    // information_schema holds names in lower case: a configured MAIN matches catalog_name 'main'.
    const catalogParam = [{ name: 'catalog', value: lower(settings.catalog) }];
    // Read-only grants are left out in SQL, so thousands of per-table SELECT grants can't push a write grant past the row cap.
    const notRead = `privilege_type NOT IN (${READ_PRIVILEGES.map((p) => `'${p}'`).join(', ')})`;
    const grantsWhat = `write grants or owned objects for ${user}`;
    // An owner holds every privilege on what it owns, without a grant row.
    const [catalogGrants, schemaGrants, tableGrants, ownedCatalog, owned, ownedTables] = await Promise.all([
      run(`SELECT privilege_type, inherited_from FROM ${catalog}.information_schema.catalog_privileges WHERE grantee = current_user() AND catalog_name = :catalog AND ${notRead}`, catalogParam, grantsWhat),
      run(`SELECT schema_name, privilege_type, inherited_from FROM ${catalog}.information_schema.schema_privileges WHERE grantee = current_user() AND schema_name IN (${list.sql}) AND ${notRead}`, list.params, grantsWhat),
      run(`SELECT table_schema, table_name, privilege_type, inherited_from FROM ${catalog}.information_schema.table_privileges WHERE grantee = current_user() AND table_schema IN (${list.sql}) AND ${notRead}`, list.params, grantsWhat),
      run(`SELECT catalog_name FROM ${catalog}.information_schema.catalogs WHERE catalog_owner = current_user() AND catalog_name = :catalog`, catalogParam, grantsWhat),
      run(`SELECT schema_name FROM ${catalog}.information_schema.schemata WHERE schema_owner = current_user() AND schema_name IN (${list.sql})`, list.params, grantsWhat),
      run(`SELECT table_schema, table_name, table_type FROM ${catalog}.information_schema.tables WHERE table_owner = current_user() AND table_schema IN (${list.sql})`, list.params, grantsWhat),
    ]);
    // Rows inherited from a parent show up at every level: revoke each where it was granted.
    const direct = (r: Record<string, string | null>) => !r.inherited_from || r.inherited_from === 'NONE';
    const isWrite = (r: Record<string, string | null>) => WRITE_PRIVILEGE.test(String(r.privilege_type).toUpperCase());
    const problems: string[] = [];
    const fix: string[] = [];
    const revoke = (rows: Record<string, string | null>[], on: (r: Record<string, string | null>) => string) => {
      for (const r of rows.filter(isWrite)) {
        problems.push(`${r.privilege_type} on ${on(r)}`);
        if (direct(r)) fix.push(`REVOKE ${r.privilege_type} ON ${on(r)} FROM ${q(user)};`);
        else if (r.inherited_from === 'METASTORE') fix.push(`-- ${r.privilege_type} on ${on(r)} is inherited from the metastore: revoke it there.`);
      }
    };
    revoke(catalogGrants, () => `CATALOG ${catalog}`);
    revoke(schemaGrants, (r) => `SCHEMA ${catalog}.${q(String(r.schema_name))}`);
    revoke(tableGrants, (r) => `TABLE ${catalog}.${q(String(r.table_schema))}.${q(String(r.table_name))}`);
    if (ownedCatalog.length > 0) {
      problems.push(`owns CATALOG ${settings.catalog}`);
      fix.push(`ALTER CATALOG ${catalog} OWNER TO \`<another principal>\`;`);
    }
    for (const r of owned) {
      problems.push(`owns SCHEMA ${settings.catalog}.${r.schema_name}`);
      fix.push(`ALTER SCHEMA ${catalog}.${q(String(r.schema_name))} OWNER TO \`<another principal>\`;`);
    }
    for (const r of ownedTables) {
      const kind = databricksTableKind(r.table_type) === 'VIEW' ? 'VIEW' : 'TABLE';
      problems.push(`owns ${kind} ${settings.catalog}.${r.table_schema}.${r.table_name}`);
      fix.push(`ALTER ${kind} ${catalog}.${q(String(r.table_schema))}.${q(String(r.table_name))} OWNER TO \`<another principal>\`;`);
    }
    const groupsNote = `Privileges granted to groups ${user} belongs to aren't listed here. Check them with SHOW GRANTS ON SCHEMA ${catalog}.${q(schemas[0])}; and run nothing but these grants: USE CATALOG, USE SCHEMA, SELECT, plus CAN USE on the warehouse.`;
    if (problems.length > 0) {
      checks.set('readOnly', 'fail', `${user} can change data or objects: ${listSome([...new Set(problems)])}.`, {
        notes: [groupsNote],
        fix: [...new Set(fix), '-- The read-only grants:', ...minimalGrants(settings.catalog, schemas, user)].join('\n'),
      });
    } else {
      // Not 'pass': grants through groups can't be ruled out from here.
      checks.set('readOnly', 'unknown', `No write privileges are granted to ${user} directly on ${settings.catalog} or its configured schemas.`, { notes: [groupsNote] });
    }
  } catch (error) {
    const step = checks.firstUnset();
    if (step) checks.set(step, 'fail', error instanceof DeadlineError ? timedOut : redact(message(error)));
  }
  return checks.result();
}

// ---------------------------------------------------------------------------
// The adapter

export interface DatabricksAdapterOptions {
  /** Stand-in for the pinned transport (tests): requests through it are still checked first, but not pinned. */
  fetch?: FetchLike;
  /** The workspace URL for a host; default https://<host> (tests point it at a mock). */
  baseUrl?: (host: string) => string;
  /** First wait between polls of a running statement; it backs off to 2 s. */
  pollIntervalMs?: number;
  /** Resolves and checks hosts against the host policy (tests swap the resolver). */
  hostGuard?: HostGuard;
  /** Which warehouses had STATEMENT_TIMEOUT read lately: default, this process's; tests pass their own, or false to send no read where they count requests. */
  statementTimeoutChecks?: StatementTimeoutChecks | false;
}

type ResolvedOptions = Required<Omit<DatabricksAdapterOptions, 'fetch'>> & Pick<DatabricksAdapterOptions, 'fetch'>;

/**
 * `fetchImpl`, refused unless the URL's host passes the host policy, checked
 * again before every request (the token one included), and with redirects
 * refused rather than followed to a host nothing checked. The check gives a
 * clear error and covers IP literals; the pinned transport's lookup refuses a
 * name whose answer changed since (DNS rebinding).
 */
function guardedFetch(fetchImpl: FetchLike, guard: HostGuard, policy: HostPolicy): FetchLike {
  return async (input, init) => {
    await guard.check(new URL(input instanceof Request ? input.url : String(input)).hostname, policy);
    return fetchImpl(input, { ...init, redirect: 'error' });
  };
}

function openApi(settings: DatabricksSettings, secrets: Record<string, string>, options: ResolvedOptions, policy: HostPolicy): DatabricksApi {
  const baseUrl = options.baseUrl(settings.host);
  const fetchImpl = guardedFetch(options.fetch ?? pinnedFetch(options.hostGuard.lookup(policy)), options.hostGuard, policy);
  const tokens =
    settings.auth.mode === 'pat'
      ? patTokenSource(secrets.token)
      : oauthTokenSource(baseUrl, settings.auth.clientId, secrets.clientSecret, fetchImpl);
  return new DatabricksApi(baseUrl, tokens, fetchImpl);
}

export function createDatabricksAdapter(options: DatabricksAdapterOptions = {}): WarehouseAdapter<DatabricksSettings, DatabricksClient> {
  const resolved: ResolvedOptions = {
    fetch: options.fetch,
    baseUrl: options.baseUrl ?? ((host) => `https://${host}`),
    pollIntervalMs: options.pollIntervalMs ?? 250,
    hostGuard: options.hostGuard ?? defaultHostGuard,
    statementTimeoutChecks: options.statementTimeoutChecks ?? processStatementTimeoutChecks,
  };
  return {
    type: 'databricks',
    label: 'Databricks SQL',
    dialect: 'databricks',
    settingsSchema: databricksConnection.settingsSchema,
    secretRefs: databricksConnection.secretRefs,
    host: databricksConnection.host,
    async connect(settings, secrets, connectOptions = {}) {
      const secret = settings.auth.mode === 'pat' ? secrets.token : secrets.clientSecret;
      if (!secret) throw new Error(`The secret "${settings.auth.secretRef}" is empty or could not be read.`);
      const policy = connectOptions.hostPolicy ?? TENANT_HOST_POLICY;
      // A token makes no request here, so check the host now rather than at the first query.
      await resolved.hostGuard.check(new URL(resolved.baseUrl(settings.host)).hostname, policy);
      const api = openApi(settings, secrets, resolved, policy);
      const id = warehouseId(settings);
      // Sign in now with OAuth, so a bad client secret fails here; a token is only checked by its first request.
      if (settings.auth.mode === 'oauth-m2m') {
        const connectTimeoutMs = connectOptions.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        await api.request('GET', `/api/2.0/sql/warehouses/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(connectTimeoutMs)).catch((error: unknown) => {
          throw new Error(redactSecrets(describeWarehouseError(error, id, settings.host), api.secrets()), { cause: error });
        });
      }
      return new DatabricksClient(api, settings, resolved.pollIntervalMs, resolved.statementTimeoutChecks);
    },
    test: (settings, secrets, testOptions = {}) => testConnection(settings, secrets, testOptions.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, resolved, testOptions.hostPolicy ?? TENANT_HOST_POLICY),
    errorCode: databricksErrorCode,
    isInputError: isDatabricksInputError,
    form: databricksForm,
    setupGuide: databricksSetupGuide,
    // row_limit on the statement; the API reports no bytes.
    capabilities: { semanticViews: false, dryRun: false, serverRowLimit: true, readOnlySession: false, bytesUsage: false },
    binds: ['colon-name'],
  };
}

export const databricksAdapter = createDatabricksAdapter();
