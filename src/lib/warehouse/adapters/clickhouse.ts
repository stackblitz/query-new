import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {
  ClickHouseError,
  ClickHouseLogLevel,
  createClient as createClickHouseClient,
  type ClickHouseClientConfigOptions,
  type ClickHouseSettings as ClickHouseQuerySettings,
  type CommandParams,
  type PingParams,
  type PingResult,
  type ResponseHeaders,
} from '@clickhouse/client';
import { hostGuard as defaultHostGuard, HostRefusedError, TENANT_HOST_POLICY, type HostGuard, type HostPolicy } from '@/lib/net/host-policy';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { beforeDeadline, CheckList, DeadlineError, filterTables, redactSecrets } from '../checks';
import { ObjectNameError, QueryTimeoutError, ResultTooLargeError } from '../errors';
import { QUERY_DEADLINES_MS, type QueryDeadlinePurpose } from '../deadlines';
import { DIALECTS } from '../dialects';
import { decimalToJson, dedupeColumnNames, int64ToJson, toJsonSafe } from '../normalize';
import { assertReadOnlySql, SqlRefusedError } from '../read-only';
import { applyRowLimit } from '../row-limit';
import { DEFAULT_RESULT_MAX_BYTES, readWithinBudget, ResultBudget, type ByteSource } from '../result-size';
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
import { clickHouseConnection, type ClickHouseSettings } from '../settings/clickhouse';
import { clickHouseForm } from '../forms/clickhouse';
import { clickHouseSetupGuide, MAX_EXECUTION_TIME_S, sqlName } from '../guides/clickhouse';

// ClickHouse Cloud and self-hosted, over the HTTP interface with
// @clickhouse/client (W.15). The layers below were verified on a
// ClickHouse 26.11 server with client 1.25:
// 1. a SELECT-only user is the boundary (setupGuide, and test() reads SHOW GRANTS);
// 2. every request carries readonly=1 together with our caps: the server then
//    refuses any SETTINGS in the SQL (164), and writes, DDL and url() too.
//    Never readonly=2, which lets SQL change settings, create temporary
//    tables and call url()/remote();
// 3. the ClickHouse read-only guard runs before anything reaches the server.
// When the user's profile is already readonly=1, the server refuses every
// per-request setting (even readonly=1 itself), so the client then sends none
// and relies on the profile, the LIMIT and the client-side timer; configured
// read caps can't travel then, so calls are refused rather than run without them,
// and so are calls under profile overflow modes other than 'throw'.
// The time limit sent is never above the MAX of the profile's constraint on
// max_execution_time, read once per client: that MAX is how a
// customer caps query.new. The profile's default isn't a limit (the setup
// guide's is 60, below the 110s routes wait), since ours replaces it.
// Nor is the limit sent below that constraint's MIN, which refuses less:
// a call shorter than the MIN is still stopped at its own deadline,
// by the client.
// Under a CONST constraint on it no time limit is sent: the server refuses
// any, and the value the profile fixes is the limit.
// HTTP requests are independent, so concurrent calls need no queue.

// ---------------------------------------------------------------------------
// Settings: in ../settings/clickhouse.ts, which org config loads without this driver.

export { ClickHouseSettingsSchema, type ClickHouseSettings } from '../settings/clickhouse';

// ---------------------------------------------------------------------------
// The driver, swappable for tests

export interface ClickHouseResultSetLike {
  response_headers: ResponseHeaders;
  /** The rows in batches as they arrive; pipes the response body (readRows). */
  stream(): AsyncIterable<{ json(): unknown }[]>;
  close(): void;
}

export interface ClickHouseQueryArgs {
  query: string;
  format: 'JSONCompactEachRowWithNamesAndTypes';
  query_params?: Record<string, unknown>;
  clickhouse_settings?: ClickHouseQuerySettings;
  abort_signal?: AbortSignal;
  query_id?: string;
}

/** The part of @clickhouse/client's client this adapter uses. */
export interface ClickHouseClientLike {
  query(params: ClickHouseQueryArgs): Promise<ClickHouseResultSetLike>;
  command(params: CommandParams): Promise<unknown>;
  ping(params?: PingParams): Promise<PingResult>;
  close(): Promise<void>;
}

export type ClickHouseClientFactory = (config: ClickHouseClientConfigOptions) => ClickHouseClientLike;

export const defaultClickHouseClientFactory: ClickHouseClientFactory = (config) => createClickHouseClient(config) as unknown as ClickHouseClientLike;

/** Per-call timers bound each query; this only stops a request the server never answers. */
const REQUEST_TIMEOUT_MS = 30 * 60_000;

/** The client config: our application name (it shows in system.query_log), no driver logging (it can quote SQL). */
export function clickHouseClientConfig(settings: ClickHouseSettings, password: string, ca?: string, agent?: http.Agent): ClickHouseClientConfigOptions {
  return {
    url: settings.url,
    username: settings.username,
    password,
    database: settings.databases[0],
    request_timeout: REQUEST_TIMEOUT_MS,
    application: 'query.new',
    log: { level: ClickHouseLogLevel.OFF },
    // The client ignores `tls` when given an agent, so then the agent carries the CA (clickHouseAgent).
    ...(agent ? { http_agent: agent } : ca && { tls: { ca_cert: Buffer.from(ca) } }),
  };
}

interface ClickHouseHostAccess {
  guard: HostGuard;
  policy: HostPolicy;
}

/**
 * Refuses the url's host before any request, and returns the agent every
 * request goes through: its sockets resolve with the host policy's lookup, so
 * a DNS answer that changed since is checked again. As the client's own agent
 * does: keep-alive, the CA for https. The client follows no redirects.
 */
export async function clickHouseAgent(settings: ClickHouseSettings, ca: string | undefined, hosts: ClickHouseHostAccess): Promise<http.Agent> {
  const url = new URL(settings.url);
  await hosts.guard.check(url.hostname, hosts.policy);
  const lookup = hosts.guard.lookup(hosts.policy);
  return url.protocol === 'https:' ? new https.Agent({ keepAlive: true, lookup, ...(ca && { ca }) }) : new http.Agent({ keepAlive: true, lookup });
}

// ---------------------------------------------------------------------------
// Result types: the server's type names drive conversion

/** `Name(args)` → { name, args } with args split at top-level commas (quotes and nesting respected). */
export function parseTypeName(type: string): { name: string; args: string[] } {
  const text = type.trim();
  const open = text.indexOf('(');
  if (open < 0 || !text.endsWith(')')) return { name: text, args: [] };
  const inner = text.slice(open + 1, -1);
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '`' || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  args.push(inner.slice(start).trim());
  return { name: text.slice(0, open).trim(), args: args.filter((a) => a !== '') };
}

const UTC_ZONES = new Set(['UTC', 'UCT', 'GMT', 'Zulu', 'Universal', 'Etc/UTC', 'Etc/UCT', 'Etc/GMT', 'Etc/GMT0', 'Etc/GMT+0', 'Etc/GMT-0', 'Etc/Zulu', 'Etc/Universal', 'GMT0']);

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** The zone's offset from UTC at instant `ms`, in ms. Throws RangeError for an unknown zone. */
function zoneOffsetMs(ms: number, zone: string): number {
  let format = zoneFormatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    zoneFormatters.set(zone, format);
  }
  const p = Object.fromEntries(format.formatToParts(new Date(ms)).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/**
 * DateTime/DateTime64 text ('2026-01-01 00:01:00.000', the server's wall time
 * in the column's zone) as ISO: in UTC with a Z when the type names a zone
 * (converted with Intl; in the hour a DST change repeats, the earlier
 * reading wins), the wall time without a Z when it names none (the server's
 * own zone applies; test() reports it). Anything else stays as sent.
 */
export function clickHouseDateTimeToJson(text: string, zone: string | undefined): string {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(\.\d+)?$/.exec(text);
  if (!m) return text;
  const [, y, mo, d, h, mi, s, frac = ''] = m;
  const wall = `${y}-${mo}-${d}T${h}:${mi}:${s}${frac}`;
  if (!zone) return wall;
  if (UTC_ZONES.has(zone)) return `${wall}Z`;
  const guess = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (Number(y) < 1900) return wall;
  try {
    let utc = guess - zoneOffsetMs(guess, zone);
    const again = guess - zoneOffsetMs(utc, zone);
    if (again !== utc) utc = Math.min(utc, again);
    const t = new Date(utc);
    return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}T${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}${frac}Z`;
  } catch {
    return wall;
  }
}

const unquote = (arg: string | undefined) => (arg && /^'.*'$/.test(arg) ? arg.slice(1, -1).replace(/\\(.)/g, '$1') : undefined);

/** A tuple element's type: `name Type` or just `Type`. */
function tupleElement(arg: string): { name?: string; type: string } {
  const m = /^(`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)\s+(\S[\s\S]*)$/.exec(arg);
  return m ? { name: m[1].replace(/^`|`$/g, ''), type: m[2] } : { type: arg };
}

const BIG_INTS = /^U?Int(64|128|256)$/;

/**
 * One JSON value from ClickHouse as JSON-safe, by its type name: 64-bit and
 * wider integers and decimals (sent quoted) exact, DateTimes as ISO, nan and
 * inf as null, and Nullable, LowCardinality, Array, Map and Tuple recursively.
 */
export function clickHouseValueToJson(value: unknown, type: string): JsonValue {
  if (value === null || value === undefined) return null;
  const { name, args } = parseTypeName(type);
  switch (name) {
    case 'Nullable':
    case 'LowCardinality':
      return clickHouseValueToJson(value, args[0] ?? '');
    case 'SimpleAggregateFunction':
      return clickHouseValueToJson(value, args[1] ?? '');
    case 'Array':
      return Array.isArray(value) ? value.map((v) => clickHouseValueToJson(v, args[0] ?? '')) : toJsonSafe(value);
    case 'Map':
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clickHouseValueToJson(v, args[1] ?? '')]));
      }
      return toJsonSafe(value);
    case 'Tuple': {
      const elements = args.map(tupleElement);
      if (Array.isArray(value)) return value.map((v, i) => clickHouseValueToJson(v, elements[i]?.type ?? ''));
      if (value && typeof value === 'object') {
        // Named tuples arrive as objects (output_format_json_named_tuples_as_objects).
        const byName = new Map(elements.map((e) => [e.name, e.type]));
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clickHouseValueToJson(v, byName.get(k) ?? '')]));
      }
      return toJsonSafe(value);
    }
    case 'DateTime':
    case 'DateTime64':
      return typeof value === 'string' ? clickHouseDateTimeToJson(value, unquote(name === 'DateTime' ? args[0] : args[1])) : toJsonSafe(value);
    case 'Float32':
    case 'Float64':
    case 'BFloat16':
      if (typeof value === 'string') {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
      }
      return toJsonSafe(value);
  }
  if (BIG_INTS.test(name) && (typeof value === 'string' || typeof value === 'number')) return int64ToJson(value);
  if (/^Decimal(32|64|128|256)?$/.test(name) && (typeof value === 'string' || typeof value === 'number')) return decimalToJson(value);
  return toJsonSafe(value);
}

// ---------------------------------------------------------------------------
// Errors

// Shared by every adapter (errors.ts); exported here too, as before.
export { QueryTimeoutError };

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

/** The ClickHouseError in `error` or its causes. */
function findClickHouseError(error: unknown): ClickHouseError | undefined {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof ClickHouseError) return e;
  }
  return undefined;
}

/** The server's numeric code, or a Node code like ECONNREFUSED, from the error or its causes. */
export function clickHouseCode(error: unknown): string | undefined {
  const engine = findClickHouseError(error);
  if (engine) return engine.code;
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
  }
  return undefined;
}

export function clickHouseErrorCode(error: unknown): string {
  if (error instanceof QueryRefusedError) return 'refused';
  if (error instanceof ResultTooLargeError) return 'result-too-large';
  if (error instanceof QueryTimeoutError) return 'timeout';
  if (findProfileError(error)) return 'profile';
  const code = clickHouseCode(error);
  return code === undefined ? 'no code' : `code ${code}`;
}

// The SQL's fault: syntax, unknown objects and functions, wrong arguments (36,
// 42), type errors, an ambiguous column (352), an object it may not read,
// settings it tried to change (164), and the read caps. Names per ErrorCodes.cpp.
const INPUT_ERROR_CODES = new Set(['62', '60', '81', '47', '46', '36', '42', '43', '53', '352', '386', '497', '164', '158', '307', '396', '215', '184']);

/**
 * The user's settings profile, not the SQL, stops every query: readonly=2, or
 * readonly=1 with read caps configured that it won't let us send.
 */
export class ClickHouseProfileError extends Error {
  /** The admin's SQL that fixes the profile, for Test connection. */
  readonly fix?: string;

  constructor(message: string, options?: { cause?: unknown; fix?: string }) {
    super(message, options);
    this.name = 'ClickHouseProfileError';
    this.fix = options?.fix;
  }
}

function findProfileError(error: unknown): ClickHouseProfileError | undefined {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof ClickHouseProfileError) return e;
  }
  return undefined;
}

/**
 * Whether the SQL is at fault (see INPUT_ERROR_CODES). Timeouts (159), sign-in
 * (516, 194, 195), network and memory limits (241), settings-constraint
 * violations (452) and the profile (ClickHouseProfileError, even with a 164
 * inside) are not: rewriting the SQL can't fix them.
 */
export function isClickHouseInputError(error: unknown): boolean {
  if (error instanceof QueryRefusedError || error instanceof ResultTooLargeError) return true;
  if (error instanceof QueryTimeoutError || findProfileError(error)) return false;
  const engine = findClickHouseError(error);
  return engine !== undefined && INPUT_ERROR_CODES.has(engine.code);
}

const TIMEOUT_EXCEEDED = '159';
const READONLY = '164';
const UNKNOWN_SETTING = '115';
const SETTING_CONSTRAINT_VIOLATION = '452';
const AUTH_CODES = new Set(['516', '194', '195']);

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Our error for a failed call: the server's message redacted, the original as `cause`; 159 as a timeout. */
function wrapQueryError(error: unknown, secrets: readonly string[], timeoutMs: number): Error {
  if (error instanceof QueryRefusedError || error instanceof QueryTimeoutError || error instanceof ClickHouseProfileError || error instanceof ResultTooLargeError) return error;
  if (clickHouseCode(error) === TIMEOUT_EXCEEDED) return new QueryTimeoutError('timeout', callLimitMs(timeoutMs), { cause: error });
  if (!findClickHouseError(error) && clickHouseCode(error)) {
    // A network failure: the plain words from describeClickHouseConnectError, without the host (it's in the settings).
    return new Error(redactSecrets(`Query failed: ${networkProblem(error) ?? String((error as Error).message ?? error)}`, secrets), { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Error(redactSecrets(`Query execution failed: ${message}`, secrets), { cause: error });
}

function networkProblem(error: unknown): string | undefined {
  const code = clickHouseCode(error);
  if (code && TLS_CODES.has(code)) {
    return code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      ? "the server's TLS certificate isn't for this host name"
      : `the server's TLS certificate couldn't be verified (${code})`;
  }
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return "the host name couldn't be resolved";
    case 'ECONNREFUSED':
      return 'the server refused the connection';
    case 'ECONNRESET':
      return 'the server closed the connection';
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'no answer from the server';
  }
  return undefined;
}

/**
 * A failed sign-in in plain words, built from our settings and the error's
 * code so no secret can appear; the default case quotes the message, redacted.
 */
export function describeClickHouseConnectError(
  error: unknown,
  target: { url: string; username: string },
  timeoutMs: number,
  secrets: readonly string[],
): string {
  if (error instanceof HostRefusedError) return error.message;
  const url = new URL(target.url);
  const where = url.host;
  const code = clickHouseCode(error);
  const message = error instanceof Error ? error.message : String(error);
  const noAnswer = `No answer from ${where} within ${formatSeconds(timeoutMs)}. Check the url (Cloud listens on 8443, self-hosted HTTP on 8123), and that the server's IP access list or firewall allows this server's IP address.`;
  if (error instanceof DeadlineError || error instanceof QueryTimeoutError || (!code && /timeout|abort/i.test(message))) return noAnswer;
  if (code && TLS_CODES.has(code)) {
    return code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      ? `The server's TLS certificate isn't for "${url.hostname}". Connect with the host name on the certificate.`
      : `The server's TLS certificate couldn't be verified (${code}). For a private CA, add its certificate as tls.caRef.`;
  }
  switch (code) {
    case '516':
      return `Authentication failed for user "${target.username}": wrong password, or no such user.`;
    case '194':
      return `The password for user "${target.username}" is wrong or missing.`;
    case '195':
      return `User "${target.username}" may not sign in from this server's IP address: add it to the user's HOST list (or the Cloud service's IP access list).`;
    case '81':
      return `The first database in settings doesn't exist on ${where}, or "${target.username}" can't see it.`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Couldn't resolve host "${url.hostname}". Check the url.`;
    case 'ECONNREFUSED':
      return `${where} refused the connection. Check the url's port (Cloud listens on 8443, self-hosted HTTP on 8123).`;
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return noAnswer;
    case 'ECONNRESET':
    case 'EPROTO':
      return `${where} closed the connection. Check http:// versus https:// in the url, and the IP access list.`;
  }
  return redactSecrets(`Could not sign in: ${message}`, secrets);
}

// ---------------------------------------------------------------------------
// SQL checks of our own

/**
 * A top-level SETTINGS or FORMAT clause in the masked SQL: we send both
 * ourselves (a FORMAT clashes with the client's, and SETTINGS are refused
 * under readonly=1 anyway).
 */
export function topLevelClause(masked: string): 'SETTINGS' | 'FORMAT' | null {
  let depth = 0;
  for (const token of masked.matchAll(/[()]|[A-Za-z_][A-Za-z0-9_$]*/g)) {
    const text = token[0];
    if (text === '(') depth++;
    else if (text === ')') depth = Math.max(0, depth - 1);
    if (depth > 0 || /[.:]/.test(masked[token.index - 1] ?? '')) continue;
    const word = text.toUpperCase();
    const after = masked.slice(token.index + text.length);
    if (word === 'SETTINGS' && /^\s+[A-Za-z_]\w*\s*=/.test(after)) return 'SETTINGS';
    if (word === 'FORMAT' && /^\s+[A-Za-z_]\w*\s*(;\s*)?$/.test(after)) return 'FORMAT';
    if (word === 'FORMAT' && /^\s+[A-Za-z_]\w*\s+SETTINGS\b/i.test(after)) return 'FORMAT';
  }
  return null;
}

/** Named params for ClickHouse ({name:Type} placeholders). */
function namedParams(params: QueryParams | undefined): Record<string, unknown> | undefined {
  if (params === undefined) return undefined;
  if (Array.isArray(params)) {
    throw new Error('ClickHouse takes named parameters ({name:Type} placeholders) as an object, not positional ones');
  }
  return params;
}

// ---------------------------------------------------------------------------
// Requests: readonly=1 and the caps on each, or none under a readonly profile

interface Summary {
  read_rows?: string;
  read_bytes?: string;
}

function readSummary(headers: ResponseHeaders): Summary {
  const raw = headers['x-clickhouse-summary'];
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (!text) return {};
  try {
    return JSON.parse(text) as Summary;
  } catch {
    return {};
  }
}

const numberOrUndefined = (value: string | undefined) => (value !== undefined && Number.isFinite(Number(value)) ? Number(value) : undefined);

interface Fetched {
  names: string[];
  types: string[];
  rows: unknown[][];
  summary: Summary;
}

/**
 * The rows rs.json() gives (an error the server sends mid-body still throws,
 * from stream()), with the response body's bytes counted against `budget` as
 * they arrive: past it `stop` drops the transfer and the read rejects with
 * ResultTooLargeError. Counting parsed rows would come too late: stream()
 * holds an unfinished line whole, so a body with no newline grows unbounded.
 */
async function readRows(rs: ClickHouseResultSetLike, budget: ResultBudget, stop: () => void): Promise<unknown[]> {
  // First: stream() pipes the body, so it flows before we listen.
  const batches = rs.stream();
  // The body before the line splitter is the result set's private _stream (client 1.25); no public way to it.
  const body = (rs as unknown as { _stream: ByteSource })._stream;
  return readWithinBudget(body, budget, stop, async () => {
    const rows: unknown[] = [];
    for await (const batch of batches) for (const row of batch) rows.push(row.json());
    return rows;
  });
}

export interface ClickHouseSessionOptions {
  maxBytesToRead?: number;
  maxRowsToRead?: number;
  /** How long past max_execution_time the client waits before aborting the request itself. */
  graceMs?: number;
  secrets?: readonly string[];
}

const DEFAULT_GRACE_MS = 2_000;
const KILL_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;

const callLimitMs = (timeoutMs: number) => Math.min(Math.ceil(timeoutMs), MAX_EXECUTION_TIME_S * 1000);

/**
 * Every *_overflow_mode setting (system.settings on 26.12). With 'break' (or
 * 'any' for GROUP BY) a query over the matching limit returns a partial result
 * with no error, so each request pins them all to 'throw'.
 * timeout_overflow_mode_leaf is the newest, in ClickHouse 23.11.
 */
export const OVERFLOW_MODES = [
  'read_overflow_mode',
  'read_overflow_mode_leaf',
  'timeout_overflow_mode',
  'timeout_overflow_mode_leaf',
  'result_overflow_mode',
  'group_by_overflow_mode',
  'sort_overflow_mode',
  'distinct_overflow_mode',
  'set_overflow_mode',
  'join_overflow_mode',
  'transfer_overflow_mode',
] as const;

/**
 * The MIN and MAX of the user's constraint on max_execution_time (NULL without one), asked without per-request settings;
 * readonly is 1 under a CONST constraint, which shows no MAX, with the value it fixes.
 */
const EXECUTION_TIME_MAX_SQL = "SELECT value, min, max, readonly FROM system.settings WHERE name = 'max_execution_time'";

/** A constraint's MAX (or CONST value) as whole seconds of at least 1; null without one, or when it can't be sent (below 1s, where 0 would be no limit). */
function constraintSeconds(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const seconds = Math.floor(Number(raw));
  return Number.isFinite(seconds) && seconds >= 1 ? seconds : null;
}

/** A constraint's MIN as whole seconds, rounded up so what is sent never falls below it; null without one, or at 0 or less. */
function constraintMinSeconds(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const seconds = Math.ceil(Number(raw));
  return Number.isFinite(seconds) && seconds >= 1 ? seconds : null;
}

const READONLY_PROBE_SQL = "SELECT toString(getSetting('readonly')) AS readonly";
const PROFILE_PROBE_SQL = `SELECT toString(getSetting('readonly')) AS readonly, map(${OVERFLOW_MODES.map((name) => `'${name}', toString(getSetting('${name}'))`).join(', ')}) AS overflow`;

/** ALTER SETTINGS PROFILE ... SETTINGS (no MODIFY) replaces every setting of the profile, so the fixes change one at a time. */
const modifyProfileSetting = (setting: string) => `ALTER SETTINGS PROFILE <profile> MODIFY SETTING ${setting};`;
const OLD_SERVER_ALTER_NOTE = '-- Servers without MODIFY SETTING: a bare SETTINGS clause replaces the whole list, so repeat every setting the profile has.';

export interface ProfileProbe {
  readonly: string;
  /**
   * Overflow modes the profile doesn't hold at 'throw', as `name = 'value'`, or `name (unreadable)` when the probe's answer lacks it;
   * null when they couldn't be asked for (a server before 23.11 has no timeout_overflow_mode_leaf).
   */
  looseModes: string[] | null;
}

/**
 * The probe's Map(String, String) in every JSON shape the profile's output settings can give it:
 * an object, or with output_format_json_map_as_array_of_tuples an array of
 * {keys, values} (named tuples as objects, the default) or of [key, value];
 * also any of these as a JSON string. Anything else reads as no entries.
 */
function readSettingsMap(raw: unknown): Map<string, string> {
  const entries = new Map<string, string>();
  if (typeof raw === 'string') {
    try {
      return readSettingsMap(JSON.parse(raw));
    } catch {
      return entries;
    }
  }
  const add = (key: unknown, value: unknown) => {
    if (typeof key !== 'string' || typeof value !== 'string') return;
    // A key twice with different values: keep the one that isn't 'throw'.
    if (entries.get(key) === undefined || entries.get(key) === 'throw') entries.set(key, value);
  };
  if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (Array.isArray(pair) && pair.length === 2) add(pair[0], pair[1]);
      else if (pair && typeof pair === 'object' && !Array.isArray(pair) && Object.keys(pair).length === 2) add((pair as Record<string, unknown>).keys, (pair as Record<string, unknown>).values);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) add(key, value);
  }
  return entries;
}

/**
 * One server, each call its own HTTP request with readonly=1, the time limit
 * and the caps in the same request. The first 164 tells us one of two things:
 * the SQL tried to change a setting (its fault), or the user's profile is
 * already readonly=1 and refuses ours. getSetting('readonly'), asked without
 * per-request settings, decides; readonly=2 is refused outright. A call's
 * limit is at most MAX_EXECUTION_TIME_S and the profile's MAX for
 * max_execution_time, and the reads, the probe and the retry share it (and the
 * caller's signal).
 */
export class ClickHouseSession {
  /** The user's profile is readonly=1: it refuses every per-request setting, so we send none. */
  profileReadOnly = false;
  /** Under such a profile, its overflow modes other than 'throw', which we can't pin; null if unreadable. */
  private profileLooseModes: string[] | null = [];
  /**
   * The MAX of the profile's constraint on max_execution_time, in seconds: undefined until the server answers,
   * null without one or when its answer is unusable (the call limit is then MAX_EXECUTION_TIME_S, as without a constraint).
   * Under a CONST constraint, the value it fixes.
   */
  private executionTimeMaxS: number | null | undefined;
  /** The profile holds max_execution_time with CONST: any value sent, even its own, is refused (452 "should not be changed"), so none is. */
  private executionTimeConst = false;
  /** The MIN of that constraint, in seconds; null without one, until read, or under CONST. */
  private executionTimeMinS: number | null = null;
  /** The profile's own max_execution_time, in seconds: what the server applies when query.new sends none; null at 0 (no limit) or until read. */
  private executionTimeValueS: number | null = null;
  private readonly graceMs: number;

  constructor(
    readonly client: ClickHouseClientLike,
    private readonly options: ClickHouseSessionOptions = {},
  ) {
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  }

  get secrets(): readonly string[] {
    return this.options.secrets ?? [];
  }

  /** The profile's MAX for max_execution_time (under CONST, the value it fixes), in seconds, once read. */
  get profileExecutionTimeMaxS(): number | null | undefined {
    return this.executionTimeMaxS;
  }

  /** Whether that limit is a CONST constraint's fixed value rather than a MAX: Test connection's note differs. */
  get profileExecutionTimeConst(): boolean {
    return this.executionTimeConst;
  }

  /** The profile's own max_execution_time, in seconds, once read: what stops queries under a readonly=1 profile, since query.new sends it no settings. */
  get profileExecutionTimeValueS(): number | null {
    return this.executionTimeValueS;
  }

  /** A call's time limit: `timeoutMs`, at most MAX_EXECUTION_TIME_S and the profile's MAX for max_execution_time once read. */
  limitMs(timeoutMs: number): number {
    const ms = callLimitMs(timeoutMs);
    return this.executionTimeMaxS ? Math.min(ms, this.executionTimeMaxS * 1000) : ms;
  }

  /** What every request carries, unless the profile refuses per-request settings. */
  requestSettings(timeoutMs: number, maxBytes = DEFAULT_RESULT_MAX_BYTES): ClickHouseQuerySettings {
    return {
      readonly: '1',
      // 0 means no limit, so never round down to it. A MIN above the call's limit is sent as is, since the server
      // refuses less; the client timer still stops the call at its deadline (guarded).
      ...(!this.executionTimeConst && {
        max_execution_time: Math.max(1, Math.ceil(this.limitMs(timeoutMs) / 1000), this.executionTimeMinS ?? 0),
      }),
      ...(this.options.maxBytesToRead !== undefined && { max_bytes_to_read: String(this.options.maxBytesToRead) }),
      ...(this.options.maxRowsToRead !== undefined && { max_rows_to_read: String(this.options.maxRowsToRead) }),
      // The call's byte budget: the server stops there rather than build the whole result (wait_end_of_query buffers it).
      max_result_bytes: String(maxBytes),
      // A profile's 'break' would turn a cap into a partial result that looks complete.
      ...Object.fromEntries(OVERFLOW_MODES.map((name) => [name, 'throw'])),
      output_format_json_quote_64bit_integers: 1,
      output_format_json_quote_decimals: 1,
      // Errors come back as a clean HTTP 500 rather than mid-stream, and the summary header is final.
      wait_end_of_query: 1,
    };
  }

  /** One call; `budget` bounds the bytes it reads, shared by the retry under a readonly=1 profile as the time limit is. */
  async fetch(query: string, timeoutMs: number, params?: Record<string, unknown>, signal?: AbortSignal, budget = new ResultBudget()): Promise<Fetched> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    const started = Date.now();
    if (this.executionTimeMaxS === undefined && !this.profileReadOnly) await this.readExecutionTimeMax(callLimitMs(timeoutMs), started + callLimitMs(timeoutMs), signal);
    const ms = this.limitMs(timeoutMs);
    const deadline = started + ms;
    if (this.profileReadOnly) return this.withoutSettings(query, ms, deadline, params, signal, budget);
    try {
      return await this.guarded(query, ms, deadline, params, signal, this.requestSettings(ms, budget.maxBytes), budget);
    } catch (error) {
      if (clickHouseCode(error) !== READONLY || !findClickHouseError(error)) throw error;
      const probe = await this.profileProbe(deadline, signal).catch((probeError: unknown) => {
        if (probeError instanceof DeadlineError) throw new QueryTimeoutError('timeout', ms);
        throw probeError;
      });
      if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
      if (probe === undefined && Date.now() >= deadline) throw new QueryTimeoutError('timeout', ms);
      if (probe?.readonly === '2') {
        throw new ClickHouseProfileError('The user\'s settings profile has readonly=2, which lets SQL change its own limits; set readonly to 0 or 1 in the profile (see the setup guide).', { cause: error });
      }
      if (probe?.readonly !== '1') throw error;
      this.profileReadOnly = true;
      this.profileLooseModes = probe.looseModes;
      return this.withoutSettings(query, ms, deadline, params, signal, budget);
    }
  }

  /**
   * Reads the profile's MAX for max_execution_time, within the call's deadline and signal and PROBE_TIMEOUT_MS.
   * A failure the server answered leaves today's limit for the client; any other leaves the next call to ask again.
   * Concurrent first calls each read: an answer always stores (they agree), a failure only while nothing is known,
   * so a transient error on one can't erase the MAX another learned.
   * QueryTimeoutError when the call's own deadline or signal stopped it.
   */
  private async readExecutionTimeMax(ms: number, deadline: number, signal: AbortSignal | undefined): Promise<void> {
    const readDeadline = Math.min(deadline, Date.now() + PROBE_TIMEOUT_MS);
    try {
      const { names, rows } = await this.guarded(EXECUTION_TIME_MAX_SQL, ms, readDeadline, undefined, signal, undefined, new ResultBudget());
      const column = (name: string) => rows[0]?.[names.indexOf(name)];
      this.executionTimeConst = String(column('readonly')) === '1';
      this.executionTimeMaxS = constraintSeconds(column(this.executionTimeConst ? 'value' : 'max'));
      this.executionTimeValueS = constraintSeconds(column('value'));
      // A MIN only bounds what is sent, and under CONST nothing is.
      this.executionTimeMinS = this.executionTimeConst ? null : constraintMinSeconds(column('min'));
    } catch (error) {
      if (error instanceof QueryTimeoutError && (error.reason === 'aborted' || readDeadline === deadline)) throw error;
      if (findClickHouseError(error) && this.executionTimeMaxS === undefined) this.executionTimeMaxS = null;
    }
  }

  /** Configured read caps that a readonly=1 profile won't let us send. */
  private unsendableCaps(): string[] {
    return [
      ...(this.options.maxBytesToRead !== undefined ? ['maxBytesToRead'] : []),
      ...(this.options.maxRowsToRead !== undefined ? ['maxRowsToRead'] : []),
    ];
  }

  /**
   * Under a readonly=1 profile: no per-request settings, so refused when read
   * caps are configured or an overflow mode isn't 'throw'; the rest of the call's time.
   * No max_result_bytes either: only the client's count bounds the result.
   */
  private withoutSettings(
    query: string,
    ms: number,
    deadline: number,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    budget: ResultBudget,
  ): Promise<Fetched> {
    if (this.profileLooseModes === null) {
      return Promise.reject(
        new ClickHouseProfileError(
          "The user's settings profile is readonly=1, which refuses per-request settings, and its overflow modes couldn't be read, so query.new can't tell whether a query over one of its limits would return a partial result. query.new needs ClickHouse 23.11 or later (older servers lack timeout_overflow_mode_leaf).",
          { fix: '-- Upgrade the server to ClickHouse 23.11 or later.' },
        ),
      );
    }
    if (this.profileLooseModes.length > 0) {
      const names = this.profileLooseModes.map((mode) => mode.split(' ')[0]);
      return Promise.reject(
        new ClickHouseProfileError(
          `The user's settings profile is readonly=1, which refuses per-request settings, and doesn't hold every overflow mode at 'throw' (${this.profileLooseModes.join(', ')}): a query over one of its limits would return a partial result that looks complete. Set ${names.length === 1 ? 'it' : 'them'} to 'throw' in the profile, or set readonly = 0 there (query.new sends readonly=1 and 'throw' with each query).`,
          {
            fix: [
              '-- Either let the profile accept readonly=1 and the overflow modes per request (never readonly=2):',
              modifyProfileSetting('readonly = 0'),
              "-- or set the overflow modes to 'throw':",
              ...names.map((name) => modifyProfileSetting(`${name} = 'throw'`)),
              OLD_SERVER_ALTER_NOTE,
            ].join('\n'),
          },
        ),
      );
    }
    const caps = this.unsendableCaps();
    if (caps.length > 0) {
      return Promise.reject(
        new ClickHouseProfileError(
          `The user's settings profile is readonly=1, which refuses per-request settings, so ${caps.join(' and ')} can't be applied. Set the read caps in the profile and remove them from these settings, or set readonly = 0 in the profile (query.new sends readonly=1 with each query).`,
        ),
      );
    }
    if (Date.now() >= deadline) return Promise.reject(new QueryTimeoutError('timeout', ms));
    return this.guarded(query, ms, deadline, params, signal, undefined, budget);
  }

  /**
   * The profile's readonly level and overflow modes, asked without per-request settings, within the call's deadline and signal; undefined if the question fails.
   * DeadlineError when the call's deadline (not the probe's own limit) stopped it.
   */
  async profileProbe(deadline = Date.now() + PROBE_TIMEOUT_MS, signal?: AbortSignal): Promise<ProfileProbe | undefined> {
    const remainingMs = deadline - Date.now();
    const boundByDeadline = remainingMs <= PROBE_TIMEOUT_MS;
    const limitMs = boundByDeadline ? Math.max(1, remainingMs) : PROBE_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(limitMs);
    const ask = async (query: string) => {
      const rs = await this.client.query({ query, format: 'JSONCompactEachRowWithNamesAndTypes', abort_signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
      return ((await readRows(rs, new ResultBudget(), () => rs.close())) as unknown[][])[2] ?? [];
    };
    try {
      let row: unknown[];
      try {
        row = await ask(PROFILE_PROBE_SQL);
      } catch (error) {
        // getSetting refuses a setting the server doesn't have: ask for readonly alone. Any other failure is this call's, and the next call asks again.
        if (timeout.aborted || signal?.aborted || clickHouseCode(error) !== UNKNOWN_SETTING) throw error;
        const [readonly] = await ask(READONLY_PROBE_SQL);
        return typeof readonly === 'string' ? { readonly, looseModes: null } : undefined;
      }
      const [readonly, overflow] = row;
      if (typeof readonly !== 'string') return undefined;
      // A mode missing from the answer isn't known to be 'throw'.
      const modes = readSettingsMap(overflow);
      const looseModes = OVERFLOW_MODES.filter((name) => modes.get(name) !== 'throw').map((name) => (modes.has(name) ? `${name} = '${modes.get(name)}'` : `${name} (unreadable)`));
      return { readonly, looseModes };
    } catch {
      // Decided by the timer, not Date.now(): under load the timer can fire a moment before Date.now() reaches the deadline.
      if (timeout.aborted && !signal?.aborted && boundByDeadline) throw new DeadlineError();
      return undefined;
    }
  }

  /**
   * One request under a client-side guard: after the time limit (plus the
   * grace period when the server enforces max_execution_time too) or the
   * caller's abort, the request is aborted, KILL QUERY is tried for its
   * query_id (it may lack the privilege; that's fine), and the call rejects
   * with QueryTimeoutError. Past `budget` the same, but with ResultTooLargeError.
   */
  private async guarded(
    query: string,
    timeoutMs: number,
    deadline: number,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    settings: ClickHouseQuerySettings | undefined,
    budget: ResultBudget,
  ): Promise<Fetched> {
    if (signal?.aborted) throw new QueryTimeoutError('aborted', timeoutMs);
    const queryId = randomUUID();
    const controller = new AbortController();
    const work = (async () => {
      const rs = await this.client.query({
        query,
        format: 'JSONCompactEachRowWithNamesAndTypes',
        query_id: queryId,
        abort_signal: controller.signal,
        ...(params && { query_params: params }),
        ...(settings && { clickhouse_settings: settings }),
      });
      // Rows (not text()) surface an error sent after the HTTP 200 as a ClickHouseError.
      const data = (await readRows(rs, budget, () => {
        rs.close();
        controller.abort();
        void this.kill(queryId);
      })) as unknown[][];
      if (!Array.isArray(data) || data.length < 2) throw new Error('ClickHouse sent no column names and types');
      return { names: data[0].map(String), types: data[1].map(String), rows: data.slice(2), summary: readSummary(rs.response_headers) };
    })();

    let stopped: Promise<QueryTimeoutError> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_, reject) => {
      const stop = (reason: 'timeout' | 'aborted') => {
        stopped ??= this.stop(reason, timeoutMs, queryId, controller);
        stopped.then(reject, reject);
      };
      timer = setTimeout(() => stop('timeout'), deadline - Date.now() + (settings ? this.graceMs : 0));
      onAbort = () => stop('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    work.catch(() => {});
    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (stopped) throw await stopped;
      throw error;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private async stop(reason: 'timeout' | 'aborted', timeoutMs: number, queryId: string, controller: AbortController): Promise<QueryTimeoutError> {
    controller.abort();
    await this.kill(queryId);
    return new QueryTimeoutError(reason, timeoutMs);
  }

  /** KILL QUERY for a request we dropped, best effort: the server keeps running a query whose HTTP client went away. */
  private async kill(queryId: string): Promise<void> {
    const kill = this.client.command({
      query: 'KILL QUERY WHERE query_id = {id:String} ASYNC',
      query_params: { id: queryId },
      abort_signal: AbortSignal.timeout(KILL_TIMEOUT_MS),
    });
    await beforeDeadline(kill, Date.now() + KILL_TIMEOUT_MS).catch(() => {});
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

/** Fetched rows as objects of JSON-safe values. */
function toRows({ names, types, rows }: Fetched): Record<string, JsonValue>[] {
  return rows.map((row) => Object.fromEntries(names.map((name, i) => [name, clickHouseValueToJson(row[i], types[i] ?? '')])));
}

// ---------------------------------------------------------------------------
// Introspection (verified as the reader: system.tables and system.columns
// show only objects it was granted; information_schema is refused to it)

const LIST_TABLES_SQL = `SELECT database, name, engine, total_rows, comment
FROM system.tables
WHERE database IN {dbs:Array(String)} AND NOT is_temporary
ORDER BY database, name`;

// In ClickHouse a database is a schema: every database the user was granted on the server, but the server's own.
// Counted apart rather than joined: an unmatched LEFT JOIN row holds '' unless join_use_nulls is set.
const LIST_DATABASES_SQL = `SELECT name FROM system.databases
WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')
ORDER BY name`;

const COUNT_TABLES_SQL = `SELECT database, count() AS table_count
FROM system.tables
WHERE NOT is_temporary
GROUP BY database`;

const DESCRIBE_TABLE_SQL = `SELECT engine, comment FROM system.tables WHERE database = {db:String} AND name = {tbl:String}`;

const DESCRIBE_COLUMNS_SQL = `SELECT name, type, default_kind, default_expression, comment
FROM system.columns
WHERE database = {db:String} AND table = {tbl:String}
ORDER BY position`;

function tableKind(engine: unknown): TableKind {
  switch (engine) {
    case 'View':
      return 'VIEW';
    case 'MaterializedView':
      return 'MATERIALIZED_VIEW';
    case 'Dictionary':
      return 'OTHER';
    default:
      return 'TABLE';
  }
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** Bounds list_tables and describe_table, which take no timeout of their own. */
const INTROSPECTION_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// The client

class ClickHouseWarehouseClient implements WarehouseClient {
  constructor(
    private readonly session: ClickHouseSession,
    private readonly databases: readonly string[],
  ) {}

  errorCode(error: unknown): string {
    return clickHouseErrorCode(error);
  }

  async runQuery(sql: string, { maxRows, maxBytes, timeoutMs, params, signal }: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach the server.
    const scan = assertReadOnlySql(sql, DIALECTS.clickhouse);
    const clause = topLevelClause(scan.masked);
    if (clause) throw new SqlRefusedError(`it has a ${clause} clause; query.new sets the ${clause === 'FORMAT' ? 'output format' : 'query settings'} itself, so leave it out`);
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    const budget = new ResultBudget(maxBytes);
    const values = namedParams(params);
    const limited = applyRowLimit(sql, scan, DIALECTS.clickhouse, maxRows + 1);
    // Trailing comments and semicolons off: the client appends FORMAT after the query.
    // Unchanged is a suffix of `sql` (leading `;` dropped), so cut what follows codeEnd.
    const query = limited.mode === 'unchanged' ? limited.sql.slice(0, limited.sql.length - (sql.length - scan.codeEnd)) : limited.sql;
    const started = Date.now();
    try {
      const fetched = await this.session.fetch(query, timeoutMs, values, signal, budget);
      // SELECT a.id, b.id: both values survive, as id and id_2.
      const columns = dedupeColumnNames(fetched.names);
      const rows = toRows({ ...fetched, names: columns });
      return {
        columns,
        rows: rows.slice(0, maxRows),
        truncated: rows.length > maxRows,
        usage: {
          durationMs: Date.now() - started,
          bytesProcessed: numberOrUndefined(fetched.summary.read_bytes),
          rowsRead: numberOrUndefined(fetched.summary.read_rows),
        },
      };
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.limitMs(timeoutMs));
    }
  }

  async listTables(filter: ListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<TableInfo[]> {
    const databases = filter.schemas ? this.databases.filter((d) => filter.schemas!.includes(d)) : [...this.databases];
    if (databases.length === 0) return [];
    const rows = await this.introspect(LIST_TABLES_SQL, { dbs: databases }, deadline);
    const tables = rows.map(
      (row): TableInfo => ({
        schema: String(row.database),
        name: String(row.name),
        kind: tableKind(row.engine),
        rowEstimate: row.total_rows === null || row.total_rows === undefined ? null : Number(row.total_rows),
        description: textOrNull(row.comment),
      }),
    );
    return filterTables(tables, filter.pattern);
  }

  async listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList> {
    const [databases, counts] = await Promise.all([this.introspect(LIST_DATABASES_SQL, {}, deadline), this.introspect(COUNT_TABLES_SQL, {}, deadline)]);
    const tableCount = new Map(counts.map((row) => [String(row.database), Number(row.table_count)]));
    return { schemas: databases.map((row) => ({ name: String(row.name), tableCount: tableCount.get(String(row.name)) ?? 0 })), complete: true };
  }

  async describeTable(table: TableRef, deadline?: IntrospectionDeadline): Promise<TableDescription> {
    const ref = { schema: table.schema, name: table.name };
    const notFound = () => new ObjectNameError(`Table ${table.schema}.${table.name} not found (or not visible to this user)`);
    if (!this.databases.includes(table.schema)) throw notFound();
    const params = { db: ref.schema, tbl: ref.name };
    const [info, columns] = await Promise.all([this.introspect(DESCRIBE_TABLE_SQL, params, deadline), this.introspect(DESCRIBE_COLUMNS_SQL, params, deadline)]);
    if (columns.length === 0) throw notFound();
    return {
      table: ref,
      kind: tableKind(info[0]?.engine),
      description: textOrNull(info[0]?.comment),
      columns: columns.map((row) => ({
        name: String(row.name),
        type: String(row.type),
        // LowCardinality(Nullable(String)) is the usual nullable string.
        nullable: /^(LowCardinality\(\s*)?Nullable\(/.test(String(row.type)),
        defaultValue: textOrNull(row.default_kind) ? textOrNull(row.default_expression) : null,
        comment: textOrNull(row.comment),
      })),
    };
  }

  private async introspect(
    sql: string,
    params: Record<string, unknown>,
    { timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS },
  ): Promise<Record<string, JsonValue>[]> {
    try {
      return toRows(await this.session.fetch(sql, timeoutMs, params, signal));
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.limitMs(timeoutMs));
    }
  }

  /** The onboarding drafter's catalog over listTables and describeTable, named for the first configured database, the default for unqualified names: in ClickHouse a database is a schema, and a table's name is database.table (the draft names them so). */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot> {
    return introspectionSnapshot(this, { engine: 'clickhouse', database: this.databases[0], defaultSchema: this.databases[0] }, options);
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
  { id: 'databases', label: 'Databases' },
  { id: 'readOnly', label: 'Read-only user' },
] as const;

const SESSION_SQL = 'SELECT version() AS version, currentUser() AS user, currentDatabase() AS db, timezone() AS time_zone';
const DATABASES_SQL = 'SELECT name FROM system.databases WHERE name IN {dbs:Array(String)}';

// Privileges a reader may hold: reading data and metadata, and dictionary lookups.
const READ_PRIVILEGES = /^(SELECT|SHOW|SHOW DATABASES|SHOW TABLES|SHOW COLUMNS|SHOW DICTIONARIES|DICTGET|DICTHAS|DICTGETHIERARCHY|DICTISIN)$/;

/** `text` with quoted names, strings and parenthesised lists blanked out (same length), so keywords are found only in the code. */
function maskQuoted(text: string): string {
  let out = '';
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && i + 1 < text.length) {
        out += '__';
        i++;
      } else if (ch === quote && text[i + 1] === quote) {
        out += '__';
        i++;
      } else {
        if (ch === quote) quote = null;
        out += '_';
      }
    } else if (ch === '`' || ch === '"' || ch === "'") {
      quote = ch;
      out += '_';
    } else if (ch === '(' || ch === ')') {
      depth = Math.max(0, depth + (ch === '(' ? 1 : -1));
      out += '_';
    } else {
      out += depth > 0 ? '_' : ch;
    }
  }
  return out;
}

export type ClickHouseGrant =
  | { kind: 'privileges'; privileges: string[]; target: string; grantee: string; option?: 'GRANT' | 'REPLACE' }
  | { kind: 'roles'; roles: string; grantee: string };

/**
 * One SHOW GRANTS line: `GRANT <privileges> ON <target> TO <grantee> [WITH
 * GRANT|REPLACE OPTION]` or `GRANT <roles> TO <grantee> [WITH ADMIN OPTION]`.
 * Keywords are found outside quoted names (`my db`.*) and column lists
 * (SELECT(a, b)), which are dropped from the privileges.
 */
export function parseClickHouseGrant(line: string): ClickHouseGrant | null {
  const text = line.trim();
  const masked = maskQuoted(text);
  const head = /^GRANT\s+/i.exec(masked);
  if (!head) return null;
  const option = /\s+WITH\s+(GRANT|REPLACE|ADMIN)\s+OPTION\s*$/i.exec(masked);
  const end = option ? option.index : masked.length;
  const on = /\sON\s/i.exec(masked.slice(0, end));
  const from = on ? on.index + on[0].length : head[0].length;
  const to = /\sTO\s/i.exec(masked.slice(from, end));
  if (!to) return null;
  const toIndex = from + to.index;
  const grantee = text.slice(toIndex + to[0].length, end).trim();
  if (!on) return { kind: 'roles', roles: text.slice(head[0].length, toIndex).trim(), grantee };
  const privileges: string[] = [];
  let start = head[0].length;
  for (let i = start; i <= on.index; i++) {
    if (i === on.index || masked[i] === ',') {
      const name = text.slice(start, i).replace(/\([\s\S]*$/, '').trim().toUpperCase().replace(/\s+/g, ' ');
      if (name) privileges.push(name);
      start = i + 1;
    }
  }
  const kind = option?.[1].toUpperCase();
  return {
    kind: 'privileges',
    privileges,
    target: text.slice(on.index + on[0].length, toIndex).trim(),
    grantee,
    ...((kind === 'GRANT' || kind === 'REPLACE') && { option: kind }),
  };
}

export interface GrantExcess {
  target: string;
  grantee: string;
  /** Privileges beyond reading. */
  privileges: string[];
  /** WITH GRANT/REPLACE OPTION, and the privileges it is on. */
  option?: { kind: 'GRANT' | 'REPLACE'; privileges: string[] };
}

/** The privileges beyond reading in SHOW GRANTS lines, and the role lists granted. */
export function grantExcesses(lines: string[]): { excesses: GrantExcess[]; roles: string[] } {
  const excesses: GrantExcess[] = [];
  const roles: string[] = [];
  for (const line of lines) {
    const grant = parseClickHouseGrant(line);
    if (!grant) continue;
    if (grant.kind === 'roles') {
      roles.push(grant.roles);
      continue;
    }
    const privileges = grant.privileges.filter((p) => !READ_PRIVILEGES.test(p));
    const option = grant.option ? { kind: grant.option, privileges: grant.privileges } : undefined;
    if (privileges.length > 0 || option) excesses.push({ target: grant.target, grantee: grant.grantee, privileges, ...(option && { option }) });
  }
  return { excesses, roles };
}

const describeExcess = ({ privileges, option, target }: GrantExcess): string[] => [
  ...(privileges.length > 0 ? [`${privileges.join(', ')} ON ${target}`] : []),
  ...(option ? [`WITH ${option.kind} OPTION on ${target}`] : []),
];

const revokeExcess = ({ privileges, option, target, grantee }: GrantExcess): string[] => [
  ...(privileges.length > 0 ? [`REVOKE ${privileges.join(', ')} ON ${target} FROM ${grantee};`] : []),
  ...(option ? [`REVOKE GRANT OPTION FOR ${option.privileges.join(', ')} ON ${target} FROM ${grantee};`] : []),
];

/** The privileges beyond reading in SHOW GRANTS output, per line, with the REVOKE that removes them, and the role lists granted. */
export function excessGrants(lines: string[]): { problems: string[]; revokes: string[]; roles: string[] } {
  const { excesses, roles } = grantExcesses(lines);
  return { problems: excesses.flatMap(describeExcess), revokes: excesses.flatMap(revokeExcess), roles };
}

/** The excess in `merged` (SHOW GRANTS FINAL: the user's and its roles') that the user's own lines don't hold: it comes through a role. */
export function excessThroughRoles(own: GrantExcess[], merged: GrantExcess[]): GrantExcess[] {
  const ownHas = (target: string, privilege: string) => own.some((e) => e.target === target && e.privileges.includes(privilege));
  const ownOption = (target: string) => own.some((e) => e.target === target && e.option);
  return merged
    .map((e) => ({
      target: e.target,
      grantee: e.grantee,
      privileges: e.privileges.filter((p) => !ownHas(e.target, p)),
      ...(e.option && !ownOption(e.target) && { option: e.option }),
    }))
    .filter((e) => e.privileges.length > 0 || e.option);
}

function listSome(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

/** Each query path, as the Test connection note on a lower MAX names it. A Record, so a new path has to be named here. */
const QUERY_PATHS: Record<QueryDeadlinePurpose, string> = {
  'agent-run': 'agent runs',
  certification: 'certification runs',
  eval: 'evals',
  'artifact-query': 'chart, table and paper re-runs',
  download: 'CSV downloads',
  'workflow-app': 'workflow apps',
  'dashboard-refresh': 'dashboard refreshes',
  'scheduled-query': 'scheduled queries',
  metadata: 'catalog lookups',
};

/**
 * The max_execution_time the server applies to query.new's queries, in seconds (null or undefined: no limit, or unread), and why:
 * - 'const': the profile fixes it with CONST, so query.new sends none and the fixed value applies.
 * - 'readonly': a readonly=1 profile, to which query.new sends no settings, so the profile's own value applies. system.settings
 *   shows every setting as CONST with no MIN or MAX then (ClickHouse's READONLY checker), hiding the real constraint.
 * - 'changeableInReadonly': the same, but a CHANGEABLE_IN_READONLY constraint skips that checker, so system.settings shows
 *   readonly=0 with the real MIN and MAX. query.new still sends nothing, so the MAX bounds nothing and the profile's value applies.
 * - 'max': query.new sends its own limit, at most the constraint's MAX (a MIN only raises what is sent), so the MAX applies.
 * Theoretical, so not handled: a profile value above its own CHANGEABLE_IN_READONLY MAX reads as the binding limit (no note
 * at 300 or more), and a value below 1s reads as no limit, as constraintSeconds drops it; neither is a setup the guide or a
 * real profile is likely to have.
 */
interface AppliedExecutionTime {
  kind: 'const' | 'readonly' | 'changeableInReadonly' | 'max';
  seconds: number | null | undefined;
}

function appliedExecutionTime(session: ClickHouseSession): AppliedExecutionTime {
  const isConst = session.profileExecutionTimeConst;
  if (session.profileReadOnly) return { kind: isConst ? 'readonly' : 'changeableInReadonly', seconds: session.profileExecutionTimeValueS };
  return { kind: isConst ? 'const' : 'max', seconds: session.profileExecutionTimeMaxS };
}

/**
 * A note naming the query paths whose own limit (at most MAX_EXECUTION_TIME_S) the max_execution_time the server applies
 * cuts short, since every query is then stopped there without saying so; none otherwise. Each kind has its fix:
 * a CONST is replaced with a MAX; a readonly=1 profile's value is raised (with WRITABLE, which lifts a CONST readonly=1
 * may hide, or keeping CHANGEABLE_IN_READONLY when that is the constraint); a MAX is raised.
 */
function executionTimeLimitNotes({ kind, seconds: maxS }: AppliedExecutionTime): string[] {
  if (!maxS || maxS >= MAX_EXECUTION_TIME_S) return [];
  const byLimit = new Map<number, string[]>();
  for (const [purpose, ms] of Object.entries(QUERY_DEADLINES_MS) as [QueryDeadlinePurpose, number][]) {
    const limitS = Math.min(Math.ceil(ms / 1000), MAX_EXECUTION_TIME_S);
    if (limitS > maxS) byLimit.set(limitS, [...(byLimit.get(limitS) ?? []), QUERY_PATHS[purpose]]);
  }
  const cut = [...byLimit].sort(([a], [b]) => b - a).map(([limitS, paths]) => `${paths.join(', ')} (${limitS}s)`);
  // Notes are prose, so the SQL comment's marker goes.
  const oldServer = OLD_SERVER_ALTER_NOTE.replace(/^-- /, '');
  if (kind === 'readonly' || kind === 'changeableInReadonly') {
    const fix =
      kind === 'readonly'
        ? `(WRITABLE lifts a CONST, should the profile have one: readonly=1 hides it): ${modifyProfileSetting(`max_execution_time = ${MAX_EXECUTION_TIME_S} MIN 1 MAX ${MAX_EXECUTION_TIME_S} WRITABLE`)}`
        : `and its MAX with it, keeping CHANGEABLE_IN_READONLY: ${modifyProfileSetting(`max_execution_time = ${MAX_EXECUTION_TIME_S} MIN 1 MAX ${MAX_EXECUTION_TIME_S} CHANGEABLE_IN_READONLY`)}`;
    return [
      `The settings profile's own max_execution_time is ${maxS}s, and query.new sends no settings under a readonly=1 profile, so these queries are stopped at ${maxS}s: ${cut.join('; ')}. To give them their full time, raise the profile's value to ${MAX_EXECUTION_TIME_S} ${fix} ${oldServer}`,
    ];
  }
  if (kind === 'const') {
    return [
      `The settings profile fixes max_execution_time at ${maxS}s with CONST, below query.new's own time limits, so these queries are stopped at ${maxS}s: ${cut.join('; ')}. To give them their full time, replace the CONST with the setup guide's MAX of ${MAX_EXECUTION_TIME_S}: ${modifyProfileSetting(`max_execution_time = 60 MIN 1 MAX ${MAX_EXECUTION_TIME_S} WRITABLE`)} ${oldServer}`,
    ];
  }
  return [
    `The settings profile's MAX for max_execution_time is ${maxS}s, below query.new's own time limits, so query.new stops these queries at ${maxS}s: ${cut.join('; ')}. To give them their full time, raise the MAX to ${MAX_EXECUTION_TIME_S} (the setup guide's): ${modifyProfileSetting(`max_execution_time = 60 MIN 1 MAX ${MAX_EXECUTION_TIME_S}`)} ${oldServer}`,
  ];
}

/** Why the server refused the per-request settings, in plain words, with the admin's fix. */
function describeSettingsRefusal(error: unknown, version: string, detail: string): { message: string; fix: string } {
  const code = clickHouseCode(error);
  if (error instanceof ClickHouseProfileError && error.fix) return { message: detail, fix: error.fix };
  if (code === READONLY || error instanceof ClickHouseProfileError) {
    return {
      message: `The server refused readonly=1 with query.new's limits: ${detail}`,
      fix: ['-- Let the profile accept readonly=1 per request (never readonly=2):', modifyProfileSetting('readonly = 0'), OLD_SERVER_ALTER_NOTE].join('\n'),
    };
  }
  const held = code === SETTING_CONSTRAINT_VIOLATION ? /Setting (\w+) should not be changed/.exec(detail)?.[1] : undefined;
  if (held && (OVERFLOW_MODES as readonly string[]).includes(held)) {
    return {
      message: `A settings constraint (CONST or READONLY) in the user's profile holds ${held} at a value other than 'throw' and refuses query.new's 'throw': a query over that limit would return a partial result that looks complete, so query.new won't run. ${detail}`,
      fix: [`-- Let the profile hold ${held} at 'throw' instead (or drop its constraint):`, modifyProfileSetting(`${held} = 'throw'`), OLD_SERVER_ALTER_NOTE].join('\n'),
    };
  }
  if (code === UNKNOWN_SETTING) {
    return {
      message: `ClickHouse ${version} doesn't know a setting query.new sends with each query; query.new needs ClickHouse 23.11 or later. ${detail}`,
      fix: '-- Upgrade the server to ClickHouse 23.11 or later.',
    };
  }
  return {
    message: `The server refused readonly=1 with query.new's limits: ${detail}`,
    fix: ["-- Let the profile accept query.new's per-request limits, e.g.:", modifyProfileSetting(`max_execution_time = 60 MIN 1 MAX ${MAX_EXECUTION_TIME_S}`), OLD_SERVER_ALTER_NOTE].join('\n'),
  };
}

async function testConnection(
  settings: ClickHouseSettings,
  secrets: Record<string, string>,
  timeoutMs: number,
  createClient: ClickHouseClientFactory,
  hosts: ClickHouseHostAccess,
): Promise<ConnectionTestResult> {
  const checks = new CheckList(CHECKS);
  const deadline = Date.now() + timeoutMs;
  const timedOut = `Timed out: the test stops after ${formatSeconds(timeoutMs)}.`;

  const password = secrets.password;
  if (!password) {
    checks.set('secret', 'fail', `The secret "${settings.auth.secretRef}" is empty or could not be read.`);
    return checks.result();
  }
  const caRef = settings.tls?.caRef;
  if (caRef && !secrets.ca) {
    checks.set('secret', 'fail', `The secret "${caRef}" (the CA certificate) is empty or could not be read.`);
    return checks.result();
  }
  checks.set('secret', 'pass', `Read ${[settings.auth.secretRef, caRef].filter(Boolean).join(' and ')}.`);
  const secretValues = [password, secrets.ca].filter((s): s is string => Boolean(s));
  const redact = (text: string) => redactSecrets(text, secretValues);
  const message = (error: unknown) => redact(error instanceof Error ? error.message : String(error));

  let agent: http.Agent;
  try {
    agent = await beforeDeadline(clickHouseAgent(settings, secrets.ca, hosts), deadline);
  } catch (error) {
    checks.set('connect', 'fail', error instanceof DeadlineError ? timedOut : describeClickHouseConnectError(error, settings, timeoutMs, secretValues));
    return checks.result();
  }
  const client = createClient(clickHouseClientConfig(settings, password, secrets.ca, agent));
  const session = new ClickHouseSession(client, { maxBytesToRead: settings.maxBytesToRead, maxRowsToRead: settings.maxRowsToRead, secrets: secretValues });
  const remaining = () => Math.max(1, deadline - Date.now());
  const fetch = (sql: string, params?: Record<string, unknown>) => beforeDeadline(session.fetch(sql, remaining(), params), deadline);
  const where = new URL(settings.url).host;
  const connectTimeoutMs = Math.min(DEFAULT_CONNECT_TIMEOUT_MS, remaining());

  try {
    const ping = await beforeDeadline(client.ping({ select: false, abort_signal: AbortSignal.timeout(connectTimeoutMs) }), deadline).catch(
      (error: unknown) => ({ success: false as const, error: error as Error }),
    );
    if (!ping.success) {
      checks.set('connect', 'fail', describeClickHouseConnectError(ping.error, settings, connectTimeoutMs, secretValues));
      return checks.result();
    }

    let row: Record<string, JsonValue>;
    try {
      // Plain, without per-request settings: a sign-in failure shouldn't hide behind a settings refusal.
      const rs = await beforeDeadline(client.query({ query: SESSION_SQL, format: 'JSONCompactEachRowWithNamesAndTypes', abort_signal: AbortSignal.timeout(remaining()) }), deadline);
      const data = (await beforeDeadline(readRows(rs, new ResultBudget(), () => rs.close()), deadline)) as unknown[][];
      [row] = toRows({ names: data[0].map(String), types: data[1].map(String), rows: data.slice(2), summary: {} });
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      const code = clickHouseCode(error);
      if ((code && AUTH_CODES.has(code)) || !findClickHouseError(error)) {
        checks.set('connect', 'fail', describeClickHouseConnectError(error, settings, connectTimeoutMs, secretValues));
      } else {
        checks.set('connect', 'pass', `Signed in to ${where} as ${settings.username}.`);
        checks.set('query', 'fail', `SELECT version() failed: ${message(error)}`);
      }
      return checks.result();
    }
    const user = String(row.user);
    checks.set('connect', 'pass', `Signed in to ${where} as ${settings.username}.`);
    checks.set('query', 'pass', `A query ran as ${user} on ${String(row.db)}: ClickHouse ${String(row.version)}, time zone ${String(row.time_zone)}.`);

    // Through the session from here: readonly=1 and the caps, or the readonly-profile fallback.
    let readOnlyProbe: { ok: true; notes: string[] } | { ok: false; message: string; fix: string };
    try {
      await fetch('SELECT 1');
      readOnlyProbe = session.profileReadOnly
        ? {
            ok: true,
            notes: [
              `${user}'s settings profile is readonly=1, which refuses every per-request setting: queries run without query.new's time limit on the server (the client still stops them) and under the profile's own overflow modes, which are all 'throw' (query.new refuses to run if one isn't), and 64-bit integers and decimals may lose precision. Read caps in these settings can't be applied then, so they must stay unset. For exact results, set readonly = 0 in the profile; query.new sends readonly=1 with each query.`,
              ...executionTimeLimitNotes(appliedExecutionTime(session)),
            ],
          }
        : { ok: true, notes: executionTimeLimitNotes(appliedExecutionTime(session)) };
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      readOnlyProbe = { ok: false, ...describeSettingsRefusal(error, String(row.version), message(error)) };
    }

    if (!readOnlyProbe.ok) {
      // Every request carries the same settings, so nothing more can run.
      checks.set('databases', 'unknown', "Not checked: the server refused query.new's per-request settings (see Read-only user).");
      checks.set('readOnly', 'fail', readOnlyProbe.message, { fix: readOnlyProbe.fix });
      return checks.result();
    }

    const visible = new Set(toRows(await fetch(DATABASES_SQL, { dbs: settings.databases })).map((r) => String(r.name)));
    const missing = settings.databases.filter((d) => !visible.has(d));
    if (missing.length === 0) {
      checks.set('databases', 'pass', `${user} can see ${listSome(settings.databases)}.`);
    } else {
      checks.set('databases', 'fail', `Missing, or ${user} has no grant on: ${listSome(missing)}. Names are case-sensitive.`, {
        fix: missing.map((d) => `GRANT SELECT ON ${sqlName(d)}.* TO ${sqlName(user)};`).join('\n'),
      });
    }

    let lines: string[];
    try {
      lines = toRows(await fetch('SHOW GRANTS')).map((r) => String(Object.values(r)[0] ?? ''));
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      checks.set('readOnly', 'unknown', `Couldn't read ${user}'s grants (SHOW GRANTS: ${message(error)}). Every query is sent with readonly=1 either way.`, {
        notes: readOnlyProbe.notes,
      });
      return checks.result();
    }
    const own = grantExcesses(lines);
    const roles = own.roles;
    // A role's privileges aren't in the user's own lines; FINAL merges them in (with inheritance).
    let viaRoles: GrantExcess[] = [];
    let rolesUnread: string | undefined;
    if (roles.length > 0) {
      try {
        const merged = toRows(await fetch('SHOW GRANTS FINAL')).map((r) => String(Object.values(r)[0] ?? ''));
        viaRoles = excessThroughRoles(own.excesses, grantExcesses(merged).excesses);
      } catch (error) {
        if (error instanceof DeadlineError) throw error;
        rolesUnread = message(error);
      }
    }
    const roleList = listSome(roles);
    const notes = [
      ...readOnlyProbe.notes,
      ...(rolesUnread !== undefined
        ? [`${user} also has role${roles.length === 1 ? '' : 's'} ${roleList}, whose privileges couldn't be read (SHOW GRANTS FINAL: ${rolesUnread}); check that ${roles.length === 1 ? 'it grants' : 'they grant'} only SELECT (SHOW GRANTS FOR <role>, as an admin).`]
        : roles.length > 0
          ? [`Includes the privileges of ${user}'s role${roles.length === 1 ? '' : 's'} ${roleList} (SHOW GRANTS FINAL).`]
          : []),
    ];
    const problems = [...own.excesses.flatMap(describeExcess), ...viaRoles.flatMap(describeExcess).map((p) => `${p} (through a granted role)`)];
    if (problems.length > 0) {
      const fix = own.excesses.flatMap(revokeExcess);
      if (viaRoles.length > 0) {
        // REVOKE ... FROM the user can't take away what a role gives it.
        fix.push(`-- Through a granted role (${roleList}): revoke the role that grants it, REVOKE <role> FROM ${sqlName(user)}; (an admin sees each role's privileges with SHOW GRANTS FOR <role>).`);
        notes.push(`Privileges that come through a role are fixed by revoking the role from ${user}. Revoking them from the role instead also changes every other user who holds it.`);
      }
      checks.set('readOnly', 'fail', `${user} has more than read access: ${problems.slice(0, MAX_LISTED).join('; ')}${problems.length > MAX_LISTED ? ` and ${problems.length - MAX_LISTED} more` : ''}. Use a user with only SELECT on the chosen databases.`, {
        notes,
        fix: [...fix, '-- Then attach the recommended settings profile (see the setup guide).'].join('\n'),
      });
    } else if (rolesUnread !== undefined) {
      // A role we couldn't read may hold any privilege.
      checks.set('readOnly', 'unknown', `${user} has only read privileges of its own; its roles couldn't be checked. Every query is sent with readonly=1 either way.`, { notes });
    } else {
      checks.set(
        'readOnly',
        'pass',
        session.profileReadOnly
          ? `${user} has only read privileges, and its settings profile is readonly=1 (see the notes).`
          : `${user} has only read privileges, and the server accepts readonly=1 with query.new's limits.`,
        { notes },
      );
    }
  } catch (error) {
    const step = checks.firstUnset();
    if (step) checks.set(step, 'fail', error instanceof DeadlineError ? timedOut : message(error));
  } finally {
    await session.close().catch(() => {});
  }
  return checks.result();
}

// ---------------------------------------------------------------------------
// The adapter

export interface ClickHouseAdapterOptions {
  /** Stand-in for @clickhouse/client's createClient (tests). */
  createClient?: ClickHouseClientFactory;
  /** Past max_execution_time, how long before the client aborts the request itself. */
  timeoutGraceMs?: number;
  /** Resolves and checks hosts against the host policy (tests swap the resolver). */
  hostGuard?: HostGuard;
}

export function createClickHouseAdapter(options: ClickHouseAdapterOptions = {}): WarehouseAdapter<ClickHouseSettings> {
  const createClient = options.createClient ?? defaultClickHouseClientFactory;
  const hostAccess = (policy: HostPolicy | undefined): ClickHouseHostAccess => ({ guard: options.hostGuard ?? defaultHostGuard, policy: policy ?? TENANT_HOST_POLICY });
  return {
    type: 'clickhouse',
    label: 'ClickHouse',
    dialect: 'clickhouse',
    settingsSchema: clickHouseConnection.settingsSchema,
    secretRefs: clickHouseConnection.secretRefs,
    host: clickHouseConnection.host,
    async connect(settings, secrets, connectOptions = {}) {
      if (!secrets.password) throw new Error(`No password: the secret "${settings.auth.secretRef}" is empty or could not be read.`);
      const connectTimeoutMs = connectOptions.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const secretValues = [secrets.password, secrets.ca].filter((s): s is string => Boolean(s));
      const agent = await beforeDeadline(clickHouseAgent(settings, secrets.ca, hostAccess(connectOptions.hostPolicy)), Date.now() + connectTimeoutMs).catch((error: unknown) => {
        throw new Error(describeClickHouseConnectError(error, settings, connectTimeoutMs, secretValues), { cause: error });
      });
      const client = createClient(clickHouseClientConfig(settings, secrets.password, secrets.ca, agent));
      // SELECT 'ping' (not /ping, which takes no credentials) checks the sign-in; it sends no settings.
      const ping = await beforeDeadline(client.ping({ select: true, abort_signal: AbortSignal.timeout(connectTimeoutMs) }), Date.now() + connectTimeoutMs).catch(
        (error: unknown) => ({ success: false as const, error: error as Error }),
      );
      if (!ping.success) {
        await client.close().catch(() => {});
        throw new Error(describeClickHouseConnectError(ping.error, settings, connectTimeoutMs, secretValues), { cause: ping.error });
      }
      const session = new ClickHouseSession(client, {
        maxBytesToRead: settings.maxBytesToRead,
        maxRowsToRead: settings.maxRowsToRead,
        graceMs: options.timeoutGraceMs,
        secrets: secretValues,
      });
      return new ClickHouseWarehouseClient(session, settings.databases);
    },
    test: (settings, secrets, testOptions = {}) =>
      testConnection(settings, secrets, testOptions.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, createClient, hostAccess(testOptions.hostPolicy)),
    errorCode: clickHouseErrorCode,
    isInputError: isClickHouseInputError,
    form: clickHouseForm,
    setupGuide: clickHouseSetupGuide,
    // readonly=1 on every request (or the user's readonly profile), a LIMIT in the SQL, read_bytes from the summary.
    capabilities: { semanticViews: false, dryRun: false, serverRowLimit: false, readOnlySession: true, bytesUsage: true },
    binds: ['brace-typed'],
  };
}

export const clickhouseAdapter = createClickHouseAdapter();
