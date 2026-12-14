import {
  BigQuery,
  BigQueryDate,
  BigQueryDatetime,
  BigQueryInt,
  BigQueryTime,
  BigQueryTimestamp,
  Geography,
  type BigQueryOptions,
  type JobMetadata,
  type Query,
  type QueryResultsOptions,
  type TableField,
  type TableRow,
} from '@google-cloud/bigquery';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { beforeDeadline, CheckList, DeadlineError, filterTables, redactSecrets } from '../checks';
import { ListingTooLargeError, ObjectNameError, QueryTimeoutError, ResultTooLargeError } from '../errors';
import { DIALECTS } from '../dialects';
import { decimalToJson, dedupeColumnNames, int64ToJson, toJsonSafe } from '../normalize';
import { assertReadOnlySql, SqlRefusedError } from '../read-only';
import { ResultBudget } from '../result-size';
import type {
  CatalogSnapshot,
  CatalogSnapshotOptions,
  ColumnInfo,
  ConnectionTestResult,
  JsonValue,
  IntrospectionDeadline,
  ListTablesFilter,
  QueryParams,
  QueryParamValue,
  QueryResult,
  RunQueryOptions,
  TableDescription,
  SchemaInfo,
  SchemaList,
  TableInfo,
  TableKind,
  TableRef,
  WarehouseAdapter,
  WarehouseClient,
} from '../types';
import { introspectionSnapshot } from '../snapshot';
import { bigQueryConnection, type BigQuerySettings, parseDatasetEntry, type DatasetRef } from '../settings/bigquery';
import { bigQueryForm } from '../forms/bigquery';
import { bigQuerySetupGuide, domainScopedNote, grantViewer } from '../guides/bigquery';

// Google BigQuery (W.4). There is no read-only session and one query
// text can be a multi-statement script, so the layers are, strongest first:
// 1. IAM: dataViewer on the datasets, jobUser on the billing project
//    (setupGuide; test() probes for write access);
// 2. a dry run before every query, accepting only statementType SELECT
//    (refuses scripts, DML, DDL and EXPORT DATA);
// 3. the dry run's byte estimate against maximumBytesBilled, then the same cap
//    on the job itself;
// 4. the BigQuery read-only guard, before anything reaches Google.
// The client is stateless HTTP and every call is its own job, so concurrent
// calls need no queue.

// ---------------------------------------------------------------------------
// Settings: in ../settings/bigquery.ts, which org config loads without this driver.

export { BigQuerySettingsSchema, type BigQuerySettings, DEFAULT_MAXIMUM_BYTES_BILLED, parseDatasetEntry, type DatasetRef } from '../settings/bigquery';

// Google's documented table-name characters: Unicode letters, marks, numbers,
// connectors (_), dashes and spaces, up to 1,024 UTF-8 bytes; plus $ as before.
// Never '/', '.', '%' or '?', which would change the REST path.
const TABLE_NAME = /^[\p{L}\p{M}\p{N}\p{Pc}\p{Pd}\p{Zs}$]+$/u;
const isTableName = (name: string) => TABLE_NAME.test(name) && Buffer.byteLength(name, 'utf8') <= 1024;

function datasetRefs(settings: BigQuerySettings): DatasetRef[] {
  return settings.datasets.map((entry) => parseDatasetEntry(entry, settings.projectId)!);
}

const label = (ref: DatasetRef) => `${ref.project}.${ref.dataset}`;
const q = (name: string) => DIALECTS.bigquery.quoteIdentifier(name);

// ---------------------------------------------------------------------------
// Credentials

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  project_id?: string;
}

/**
 * The service-account key in the secret, or why it isn't one. Messages name
 * the secret reference only: never the content, and never JSON.parse's
 * message (it quotes the input).
 */
export function parseServiceAccountKey(text: string | undefined, secretRef: string): { ok: true; key: ServiceAccountKey } | { ok: false; message: string } {
  if (!text || !text.trim()) return { ok: false, message: `The secret "${secretRef}" is empty or could not be read.` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: `The secret "${secretRef}" is not valid JSON: store the whole service-account key file.` };
  }
  const key = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
  if (key.type === 'external_account') {
    return { ok: false, message: `The secret "${secretRef}" holds a Workload Identity Federation config (external_account); only service-account JSON keys are supported for now.` };
  }
  if (key.type !== 'service_account') {
    return { ok: false, message: `The secret "${secretRef}" is not a service-account key (its "type" is not "service_account"). Create a key for a service account; user credentials don't work here.` };
  }
  if (typeof key.client_email !== 'string' || !key.client_email || typeof key.private_key !== 'string' || !key.private_key) {
    return { ok: false, message: `The secret "${secretRef}" is missing client_email or private_key: store the whole key file as downloaded.` };
  }
  return {
    ok: true,
    key: {
      client_email: key.client_email,
      private_key: key.private_key,
      ...(typeof key.private_key_id === 'string' && { private_key_id: key.private_key_id }),
      ...(typeof key.project_id === 'string' && { project_id: key.project_id }),
    },
  };
}

/** Everything that must never appear in a message: the whole secret, the key in both its JSON and PEM forms, its id. */
function secretValues(text: string | undefined, key: ServiceAccountKey | undefined): string[] {
  return [text, key?.private_key, key && JSON.stringify(key.private_key).slice(1, -1), key?.private_key_id].filter((s): s is string => Boolean(s));
}

// ---------------------------------------------------------------------------
// Result types

const isBig = (v: object): v is { toFixed(): string } =>
  typeof (v as { toFixed?: unknown }).toFixed === 'function' && 'c' in v && 'e' in v && 's' in v;

/**
 * Any value from @google-cloud/bigquery (read with wrapIntegers) as JSON:
 * INT64 exact (BigQueryInt → number when safe, else the string); NUMERIC and
 * BIGNUMERIC (Big) → number when exact, else the string (toFixed: never
 * exponent notation); DATE, DATETIME, TIME → their text; TIMESTAMP → ISO in
 * UTC; GEOGRAPHY → WKT; BYTES → base64; JSON (parsed by the client, parseJSON)
 * recursively; NaN and ±Infinity → null; ARRAY and STRUCT recursively.
 */
export function normalizeBigQueryValue(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') return toJsonSafe(value);
  if (value instanceof BigQueryInt) return int64ToJson(value.value);
  if (value instanceof BigQueryTimestamp) {
    // PreciseDate writes nanoseconds; BigQuery stores microseconds.
    if (/Z$/.test(value.value)) return value.value.replace(/(\.\d{6})000Z$/, '$1Z');
    const date = new Date(value.value);
    return Number.isNaN(date.getTime()) ? value.value : date.toISOString();
  }
  if (value instanceof BigQueryDate || value instanceof BigQueryDatetime || value instanceof BigQueryTime || value instanceof Geography) return value.value;
  if (isBig(value)) return decimalToJson(value.toFixed());
  if (Array.isArray(value)) return value.map(normalizeBigQueryValue);
  if (Buffer.isBuffer(value) || value instanceof Date) return toJsonSafe(value);
  if (Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeBigQueryValue(v)]));
  }
  return toJsonSafe(value);
}

// ---------------------------------------------------------------------------
// Errors

// A query stopped by its time limit, by the caller's signal or by close(). Shared by every adapter (errors.ts); exported here too, as before.
export { QueryTimeoutError };

/**
 * Refused before running: the dry run estimates more bytes than
 * maximumBytesBilled. An input error: the agent can filter or narrow it.
 * errorCode 'refused-bytes'.
 */
export class BytesCapError extends QueryRefusedError {
  constructor(
    readonly bytes: number,
    readonly cap: number,
  ) {
    super();
    this.name = 'BytesCapError';
    this.message = `This query would scan ${formatBytes(bytes)}; the cap is ${formatBytes(cap)}. Filter on the table's partition column, or select fewer columns.`;
  }
}

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

/** A default_query_job_timeout_ms, at least 5 minutes. */
function formatMinutes(ms: number): string {
  return `${Math.round(ms / 6_000) / 10} minutes`;
}

/** Binary units with BigQuery's console labels (10 GiB reads "10 GB"). */
export function formatBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const text = Number.isInteger(v) || v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
  return `${text} ${units[i]}`;
}

interface ApiErrorInfo {
  reason?: string;
  /** HTTP status, or a Node network code. */
  code?: number | string;
  /** OAuth error from the token endpoint, e.g. 'invalid_grant'. */
  auth?: string;
  message?: string;
}

/** What Google's client tells us about a failure, from the error or its causes. */
export function bigQueryErrorInfo(error: unknown): ApiErrorInfo {
  const info: ApiErrorInfo = {};
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const err = e as { errors?: { reason?: unknown; message?: unknown }[]; code?: unknown; message?: unknown; response?: { status?: unknown; data?: { error?: unknown } } };
    const first = Array.isArray(err.errors) ? err.errors[0] : undefined;
    if (!info.reason && typeof first?.reason === 'string' && first.reason) info.reason = first.reason;
    if (info.code === undefined && (typeof err.code === 'number' || (typeof err.code === 'string' && err.code))) info.code = err.code;
    if (info.code === undefined && typeof err.response?.status === 'number') info.code = err.response.status;
    if (!info.auth && typeof err.response?.data?.error === 'string') info.auth = err.response.data.error;
    if (!info.message && typeof first?.message === 'string') info.message = first.message;
    if (!info.message && typeof err.message === 'string') info.message = err.message;
  }
  return info;
}

// Object-level accessDenied is the SQL's fault (a table it can't read); a missing bigquery.jobs.create is the setup's.
const INPUT_REASONS = new Set(['invalidQuery', 'notFound', 'accessDenied', 'bytesBilledLimitExceeded', 'responseTooLarge']);

const lacksJobsCreate = (info: ApiErrorInfo) => /bigquery\.jobs\.create/.test(info.message ?? '');

export function bigQueryErrorCode(error: unknown): string {
  if (error instanceof BytesCapError) return 'refused-bytes';
  if (error instanceof QueryRefusedError) return 'refused';
  if (error instanceof QueryTimeoutError) return 'timeout';
  if (error instanceof ResultTooLargeError) return 'result-too-large';
  const info = bigQueryErrorInfo(error);
  if (info.reason) return `reason ${info.reason}`;
  if (info.auth) return `auth ${info.auth}`;
  return info.code === undefined ? 'no code' : `code ${info.code}`;
}

/**
 * Whether the SQL is at fault: refused (by the guard, the dry run or the byte
 * cap), or failed with invalidQuery, notFound, object-level accessDenied,
 * bytesBilledLimitExceeded or responseTooLarge. Quota, rate limits, backend
 * errors, sign-in and timeouts are not.
 */
export function isBigQueryInputError(error: unknown): boolean {
  if (error instanceof QueryRefusedError || error instanceof ResultTooLargeError) return true;
  if (error instanceof QueryTimeoutError) return false;
  const info = bigQueryErrorInfo(error);
  return info.reason !== undefined && INPUT_REASONS.has(info.reason) && !(info.reason === 'accessDenied' && lacksJobsCreate(info));
}

/**
 * `sent` is the jobTimeoutMs on the job and how long ago it was created (the
 * limit counts from creation), when one was. BigQuery's troubleshooting docs:
 * a job past its jobTimeoutMs is cancelled with reason 'stopped'; 'timeout' is
 * its own execution limit (6 hours). A job stopped before our limit was
 * cancelled by someone (a user, or us), and stays that error.
 */
function wrapQueryError(error: unknown, secrets: readonly string[], timeoutMs: number, sent?: { jobTimeoutMs: number; ranMs: number }): Error {
  if (error instanceof QueryRefusedError || error instanceof QueryTimeoutError || error instanceof ResultTooLargeError) return error;
  const { reason } = bigQueryErrorInfo(error);
  if (reason === 'timeout') return new QueryTimeoutError('timeout', timeoutMs, { cause: error });
  // Unverified against real BigQuery: the 'stopped' reason, and that it comes no earlier than the limit by our clock.
  if (reason === 'stopped' && sent && sent.ranMs >= sent.jobTimeoutMs) return new QueryTimeoutError('timeout', sent.jobTimeoutMs, { cause: error });
  const message = error instanceof Error ? error.message : String(error);
  return new Error(redactSecrets(`Query execution failed: ${message}`, secrets), { cause: error });
}

const NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']);

/** A 404 or 403, as Google answers for what doesn't exist and for what the account can't see. */
function isNotVisible(error: unknown): boolean {
  const info = bigQueryErrorInfo(error);
  return info.code === 404 || info.code === 403 || info.reason === 'notFound' || info.reason === 'accessDenied';
}

/** A failed sign-in or setup problem in plain words, from our settings and the error's reason; the fallback quotes Google's message, redacted. */
export function describeBigQueryError(
  error: unknown,
  ctx: { projectId: string; clientEmail: string; secretRef: string },
  secrets: readonly string[],
): { message: string; fix?: string } {
  const info = bigQueryErrorInfo(error);
  const who = ctx.clientEmail;
  if (info.auth || info.code === 401) {
    return {
      message: `Google refused the key for ${who}${info.auth ? ` (${info.auth})` : ''}: the key was deleted, or the service account is disabled, or this server's clock is wrong. Create a new key and store it in "${ctx.secretRef}".`,
    };
  }
  if (info.reason === 'accessDenied' && lacksJobsCreate(info)) {
    return {
      message: `${who} can't run jobs in project ${ctx.projectId}: it needs roles/bigquery.jobUser there.`,
      fix: [...domainScopedNote([ctx.projectId], '# '), `gcloud projects add-iam-policy-binding ${ctx.projectId} --member=serviceAccount:${who} --role=roles/bigquery.jobUser`].join('\n'),
    };
  }
  if (typeof info.code === 'string' && NETWORK_CODES.has(info.code)) {
    return { message: `Couldn't reach BigQuery (${info.code}). Check that this server can reach bigquery.googleapis.com.` };
  }
  return { message: redactSecrets(`BigQuery refused: ${info.message ?? String(error)}`, secrets) };
}

// ---------------------------------------------------------------------------
// The Google client, as far as we use it (tests stand in for it)

export interface QueryResponseLike {
  jobComplete?: boolean | null;
  pageToken?: string | null;
  schema?: { fields?: TableField[] | null } | null;
}

export interface BigQueryJobLike {
  metadata?: JobMetadata;
  getQueryResults(options: QueryResultsOptions): Promise<[unknown[], unknown?, QueryResponseLike?, ...unknown[]]>;
  getMetadata(): Promise<[JobMetadata, ...unknown[]]>;
  cancel(): Promise<unknown>;
}

export interface MetadataLike {
  getMetadata(): Promise<[Record<string, unknown>, ...unknown[]]>;
}

/** A page of datasets.list / tables.list as the REST API sends it (the third element of the client's paged response). */
interface DatasetListLike {
  datasets?: { datasetReference?: { datasetId?: string | null } | null; location?: string | null }[] | null;
  nextPageToken?: string | null;
}
interface TableListLike {
  totalItems?: number | null;
}
type PageOptions = { maxResults?: number; pageToken?: string; autoPaginate?: boolean };

export interface BigQueryLike {
  createQueryJob(options: Query): Promise<[BigQueryJobLike, ...unknown[]]>;
  getDatasets(options: PageOptions & { projectId?: string }): Promise<[unknown[], unknown?, DatasetListLike?, ...unknown[]]>;
  dataset(
    id: string,
    options?: { projectId?: string },
  ): MetadataLike & { table(id: string): MetadataLike; getTables(options: PageOptions): Promise<[unknown[], unknown?, TableListLike?, ...unknown[]]> };
}

export type BigQueryClientFactory = (options: BigQueryOptions) => BigQueryLike;

/**
 * The Google client, minus one quirk: Job.getQueryResults forwards the
 * client-side skipParsing option to Google as a query parameter, which the
 * REST API doesn't document. It is taken off the wire here.
 */
export function withoutClientOnlyParams(bq: BigQuery): BigQuery {
  type Interceptor = BigQuery['interceptors'][number];
  const request: NonNullable<Interceptor['request']> = (reqOpts) => {
    const qs = (reqOpts as { qs?: unknown }).qs;
    if (qs && typeof qs === 'object') delete (qs as Record<string, unknown>).skipParsing;
    return reqOpts as ReturnType<NonNullable<Interceptor['request']>>;
  };
  bq.interceptors.push({ request });
  return bq;
}

export const defaultBigQueryClientFactory: BigQueryClientFactory = (options) => withoutClientOnlyParams(new BigQuery(options));

// ---------------------------------------------------------------------------
// Params

type ParamType = string | string[];

function paramType(value: QueryParamValue): ParamType {
  if (Array.isArray(value)) {
    const first = value.find((v) => v !== null && v !== undefined);
    return [first === undefined ? 'STRING' : (paramType(first) as string)];
  }
  if (typeof value === 'boolean') return 'BOOL';
  if (typeof value === 'number') return Number.isInteger(value) ? 'INT64' : 'FLOAT64';
  return 'STRING';
}

/**
 * Named (@name, a record) or positional (?, an array), as BigQuery takes them.
 * The client infers each type from the value, except for null and empty
 * arrays: then every type is given (positional types must cover them all),
 * null as STRING.
 */
export function bigQueryParams(params: QueryParams | undefined): Pick<Query, 'params' | 'types'> {
  if (params === undefined) return {};
  const values = Array.isArray(params) ? params : Object.values(params);
  const needsTypes = values.some((v) => v === null || (Array.isArray(v) && v.length === 0));
  if (!needsTypes) return { params };
  const types = Array.isArray(params) ? params.map(paramType) : Object.fromEntries(Object.entries(params).map(([k, v]) => [k, paramType(v)]));
  return { params, types: types as Query['types'] };
}

// ---------------------------------------------------------------------------
// The client

const DEFAULT_GRACE_MS = 2_000;
const CANCEL_TIMEOUT_MS = 5_000;
/** Bounds list_tables and describe_table, which take no timeout of their own. */
const INTROSPECTION_TIMEOUT_MS = 30_000;
const INTROSPECTION_MAX_ROWS = 10_000;
/** listSchemas' tables.list calls in flight at once, one per dataset. */
const TABLE_COUNT_CONCURRENCY = 8;
/** The read of the customer's default job timeout, unanswered this long: unreadable for this connection. */
const JOB_TIMEOUT_READ_MS = 10_000;
/** The lowest default_query_job_timeout_ms BigQuery accepts: a job limit up to this can't raise any customer's default. */
const MIN_CUSTOMER_JOB_TIMEOUT_MS = 300_000;

interface ExecuteOptions extends RunQueryOptions {
  /** The dry-run checks (statement type, byte estimate): every caller's SQL; skipped for our own introspection SQL. */
  dryRunChecks: boolean;
  /** jobTimeoutMs is the call's own, without reading the customer's default: that read itself. */
  ownJobTimeout?: boolean;
}

/** The billing project's effective default_query_job_timeout_ms, as set on the project or the organization. */
export function customerJobTimeoutSql(location: string): string {
  return `SELECT option_value FROM ${q(`region-${location.toLowerCase()}`)}.INFORMATION_SCHEMA.EFFECTIVE_PROJECT_OPTIONS WHERE option_name = 'default_query_job_timeout_ms'`;
}

/** default_query_job_timeout_ms was read, but its value isn't a whole number of ms. */
export class CustomerJobTimeoutValueError extends Error {
  constructor(readonly value: unknown) {
    super(`unexpected default_query_job_timeout_ms: ${JSON.stringify(value)}`);
  }
}

/** customerJobTimeoutSql's rows: the customer's default in ms, null when none is set. Throws on anything else. */
export function parseCustomerJobTimeout(rows: readonly Record<string, unknown>[]): number | null {
  const value = rows[0]?.option_value;
  if (value === undefined || value === null || value === '') return null;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 1) throw new CustomerJobTimeoutValueError(value);
  return ms;
}

/**
 * A job's jobTimeoutMs: the call's limit, but never above the customer's
 * default (a job's own jobTimeoutMs overrides it, so sending more would raise
 * it). The call's own when theirs is unset (null). When it is unreadable
 * (undefined), the call's own only up to BigQuery's minimum default, otherwise
 * none: their default (if any) applies, and the client deadline cancels.
 */
export function jobTimeoutFor(ms: number, customer: number | null | undefined): number | undefined {
  if (customer === undefined) return ms <= MIN_CUSTOMER_JOB_TIMEOUT_MS ? ms : undefined;
  return customer ? Math.min(ms, customer) : ms;
}

export interface BigQueryClientConfig {
  projectId: string;
  location: string;
  datasets: DatasetRef[];
  maximumBytesBilled: number;
  graceMs?: number;
  secrets: readonly string[];
}

export class BigQueryClient implements WarehouseClient {
  private readonly closing = new AbortController();
  private readonly graceMs: number;
  private customerTimeout?: Promise<number | null | undefined>;
  /** Why customerTimeout is undefined, for test(). */
  private customerTimeoutError?: unknown;

  constructor(
    private readonly bq: BigQueryLike,
    private readonly config: BigQueryClientConfig,
  ) {
    this.graceMs = config.graceMs ?? DEFAULT_GRACE_MS;
  }

  errorCode(error: unknown): string {
    return bigQueryErrorCode(error);
  }

  async runQuery(sql: string, options: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach Google.
    assertReadOnlySql(sql, DIALECTS.bigquery);
    return this.execute(sql, { ...options, dryRunChecks: true });
  }

  /** A dry run of our own SQL (test()): nothing runs, nothing is billed. */
  async dryRun(sql: string): Promise<JobMetadata | undefined> {
    this.assertOpen();
    const [job] = await this.bq.createQueryJob({ ...this.jobOptions(sql, undefined), dryRun: true });
    return job.metadata;
  }

  /**
   * A dry run of SELECT 1: it checks the key and bigquery.jobs.create
   * and uses no slots. A real SELECT 1 bills no bytes on demand, but under an
   * Editions reservation it can scale the autoscaler, billed a minute at least.
   */
  async ping(): Promise<void> {
    await this.dryRun('SELECT 1');
  }

  datasetMetadata(ref: DatasetRef): Promise<Record<string, unknown>> {
    this.assertOpen();
    return this.bq
      .dataset(ref.dataset, { projectId: ref.project })
      .getMetadata()
      .then(([metadata]) => metadata);
  }

  /**
   * The customer's default_query_job_timeout_ms, read once per connection;
   * null when none is set, undefined when it can't be read (it needs
   * bigquery.config.get, in roles/bigquery.jobUser). Unreadable is kept too,
   * and logged once: each read is a job, billed BigQuery's 10 MB minimum.
   */
  private customerJobTimeout(): Promise<number | null | undefined> {
    this.customerTimeout ??= this.execute(customerJobTimeoutSql(this.config.location), {
      maxRows: 1,
      timeoutMs: JOB_TIMEOUT_READ_MS,
      dryRunChecks: false,
      ownJobTimeout: true,
    })
      .then(({ rows }) => parseCustomerJobTimeout(rows))
      .catch((error: unknown) => {
        // close() stopped the read: nothing is wrong with the permission, and no job follows.
        if (this.closing.signal.aborted) return undefined;
        this.customerTimeoutError = error;
        console.warn(
          `[bigquery] ${this.config.projectId} (${this.config.location}): default_query_job_timeout_ms not read (${bigQueryErrorCode(error)}); jobs past 5 minutes get no jobTimeoutMs, only the client deadline, so a process that dies leaves them to the project or organization default, or BigQuery's own limit. Grant bigquery.config.get (in roles/bigquery.jobUser).`,
        );
        return undefined;
      });
    return this.customerTimeout;
  }

  /**
   * The customer's default job timeout as this connection reads it (once, as
   * every job does), for test(): the value, null when none is set, or why it
   * couldn't be read.
   */
  async readCustomerJobTimeout(): Promise<{ ok: true; ms: number | null } | { ok: false; error: unknown }> {
    const ms = await this.customerJobTimeout();
    return ms === undefined ? { ok: false, error: this.customerTimeoutError } : { ok: true, ms };
  }

  private assertOpen(): void {
    if (this.closing.signal.aborted) throw new Error('This connection is closed; open a new one.');
  }

  private jobOptions(sql: string, params: QueryParams | undefined): Query {
    return {
      query: sql,
      location: this.config.location,
      useLegacySql: false,
      maximumBytesBilled: String(this.config.maximumBytesBilled),
      ...bigQueryParams(params),
    };
  }

  /**
   * One query: the dry-run checks, the job, then pages of getQueryResults
   * until maxRows + 1 rows or the last page (a page can hold fewer rows than
   * asked when they are large). `truncated` means a row past maxRows exists.
   * A page that takes the rows past maxBytes ends the read with ResultTooLargeError.
   * The time limit is jobTimeoutMs on the job (never above the customer's
   * default, jobTimeoutFor), and a client-side timer (timeout plus a grace
   * period) that, like the signal and close(), cancels the job and rejects
   * with QueryTimeoutError.
   */
  async execute(sql: string, { maxRows, maxBytes, timeoutMs, params, signal, dryRunChecks, ownJobTimeout }: ExecuteOptions): Promise<QueryResult> {
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    const budget = new ResultBudget(maxBytes);
    this.assertOpen();
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);

    const started = Date.now();
    let job: BigQueryJobLike | undefined;
    let stopped: QueryTimeoutError | undefined;
    let rejectGuard: (error: Error) => void = () => {};
    const guard = new Promise<never>((_, reject) => {
      rejectGuard = reject;
    });
    const stop = (reason: 'timeout' | 'aborted') => {
      if (stopped) return;
      stopped = new QueryTimeoutError(reason, ms);
      if (job) this.cancel(job);
      rejectGuard(stopped);
    };
    const timer = setTimeout(() => stop('timeout'), ms + this.graceMs);
    const onAbort = () => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    this.closing.signal.addEventListener('abort', onAbort, { once: true });

    const base = this.jobOptions(sql, params);
    // Read alongside the dry run; never rejects.
    const customer = ownJobTimeout ? Promise.resolve(null) : this.customerJobTimeout();
    let jobTimeoutMs: number | undefined = ms;
    let submitted: number | undefined;
    const work = (async (): Promise<QueryResult> => {
      if (dryRunChecks) {
        const [dry] = await this.bq.createQueryJob({ ...base, dryRun: true });
        const stats = dry.metadata?.statistics;
        const type = stats?.query?.statementType || 'unknown';
        if (type !== 'SELECT') throw new SqlRefusedError(`BigQuery reports it as ${/^[AEIOU]/.test(type) ? 'an' : 'a'} ${type} statement`);
        const bytes = Number(stats?.totalBytesProcessed ?? stats?.query?.totalBytesProcessed);
        if (bytes > this.config.maximumBytesBilled) throw new BytesCapError(bytes, this.config.maximumBytesBilled);
      }
      jobTimeoutMs = jobTimeoutFor(ms, await customer);
      if (stopped) throw stopped;
      submitted = Date.now();
      [job] = await this.bq.createQueryJob({ ...base, ...(jobTimeoutMs !== undefined && { jobTimeoutMs }) });
      if (stopped) {
        this.cancel(job);
        throw stopped;
      }

      const rows: unknown[] = [];
      let columns: string[] | undefined;
      let schema: { fields: TableField[] } | undefined;
      let pageToken: string | undefined;
      for (;;) {
        if (stopped) throw stopped;
        // No timeoutMs here: with it the client throws on a long poll that ends before the job does. Our timer bounds the loop.
        // Raw rows (skipParsing): the client keys parsed rows by name, so a second `id` would overwrite the first.
        const [page, , response] = await job.getQueryResults({
          maxResults: maxRows + 1 - rows.length,
          autoPaginate: false,
          skipParsing: true,
          ...(pageToken && { pageToken }),
        });
        if (response?.jobComplete === false) continue;
        // Counted as sent, before the parse: Google caps a page at about 10 MB, so that is the most read past the budget.
        for (const row of page as TableRow[]) budget.addRow(row);
        if (!schema) {
          const fields = response?.schema?.fields ?? [];
          columns = dedupeColumnNames(fields.map((f) => String(f.name)));
          schema = { fields: fields.map((f, i) => ({ ...f, name: columns![i] })) };
        }
        // The client's own row parser, on the deduped names: positional, with the options its parsed path takes.
        // wrapIntegers keeps INT64 exact; parseJSON returns JSON columns as values, as the other adapters do.
        rows.push(...BigQuery.mergeSchemaWithRows_(schema, page as TableRow[], { wrapIntegers: true, parseJSON: true }));
        pageToken = response?.pageToken ?? undefined;
        if (rows.length > maxRows || !pageToken) break;
      }

      const [metadata] = await job.getMetadata().catch(() => [undefined]);
      const usage = { durationMs: Date.now() - started, ...bytesUsage(metadata) };
      return {
        columns: columns ?? [],
        rows: rows.slice(0, maxRows).map((row) => normalizeBigQueryValue(row) as Record<string, JsonValue>),
        truncated: rows.length > maxRows,
        usage,
      };
    })();
    // Once the guard has fired, the work's own failure is expected.
    work.catch(() => {});

    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (stopped) throw stopped;
      // A failure after the job was submitted (e.g. getQueryResults' ECONNRESET): nobody waits for the job any more.
      // jobTimeoutMs bounds it server-side; cancelling frees the slots now. A no-op for a job that already ended.
      if (job) this.cancel(job);
      // A job stopped by the customer's lower default reports that limit, not the call's.
      const sent = submitted !== undefined && jobTimeoutMs !== undefined ? { jobTimeoutMs, ranMs: Date.now() - submitted } : undefined;
      throw wrapQueryError(error, this.config.secrets, jobTimeoutMs ?? ms, sent);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.closing.signal.removeEventListener('abort', onAbort);
    }
  }

  private cancel(job: BigQueryJobLike): void {
    void beforeDeadline(Promise.resolve().then(() => job.cancel()), Date.now() + CANCEL_TIMEOUT_MS).catch(() => {});
  }

  private scope(names: string[] | undefined): DatasetRef[] {
    if (!names) return [...this.config.datasets];
    return this.config.datasets.filter((ref) => names.includes(ref.dataset) || names.includes(label(ref)));
  }

  /**
   * INFORMATION_SCHEMA, one job per dataset (TABLES joined to TABLE_OPTIONS
   * for descriptions): tables.list is free but has no descriptions, and
   * getMetadata per table would be a call per table. Each job is billed
   * BigQuery's 10 MB minimum. Row estimates would cost a call per table: null.
   */
  async listTables(filter: ListTablesFilter = {}, { timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS }): Promise<TableInfo[]> {
    const lists = await Promise.all(
      this.scope(filter.schemas).map(async (ref) => {
        const ds = `${q(ref.project)}.${q(ref.dataset)}`;
        const sql = `SELECT t.table_name, t.table_type, o.option_value AS description
FROM ${ds}.INFORMATION_SCHEMA.TABLES AS t
LEFT JOIN ${ds}.INFORMATION_SCHEMA.TABLE_OPTIONS AS o ON o.table_name = t.table_name AND o.option_name = 'description'
ORDER BY t.table_name`;
        const { rows, truncated } = await this.execute(sql, { maxRows: INTROSPECTION_MAX_ROWS, timeoutMs, signal, dryRunChecks: false });
        // A partial list would read as complete, and the pattern filter below runs on it.
        if (truncated) {
          throw new ListingTooLargeError(
            `More than ${INTROSPECTION_MAX_ROWS.toLocaleString('en-US')} tables in ${label(ref)}: an incomplete list isn't returned. Describe tables by name instead, or configure fewer datasets.`,
          );
        }
        return rows.map(
          (row): TableInfo => ({
            catalog: ref.project,
            schema: ref.dataset,
            name: String(row.table_name),
            kind: INFORMATION_SCHEMA_KINDS[String(row.table_type)] ?? 'OTHER',
            rowEstimate: null,
            description: unquoteOption(row.description),
          }),
        );
      }),
    );
    return filterTables(lists.flat(), filter.pattern);
  }

  /**
   * The billing project's datasets in the configured location (queries run only there), with their
   * table counts. API calls rather than INFORMATION_SCHEMA: datasets.list and tables.list are free,
   * show only what the service account can read (as listTables' per-dataset views do), and need no
   * project-level grant, which the region-wide SCHEMATA and TABLES views do. One tables.list per
   * dataset: its totalItems is the count. Another project's datasets aren't listed.
   */
  async listSchemas({ timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS }): Promise<SchemaList> {
    this.assertOpen();
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    const { projectId, location } = this.config;
    // API calls run no job and hold no slot: once stopped, no more are sent and the pending ones aren't waited for.
    let stopped = false;
    const read = async (): Promise<SchemaInfo[]> => {
      const names: string[] = [];
      let pageToken: string | undefined;
      do {
        const [, , page] = await this.bq.getDatasets({ projectId, autoPaginate: false, ...(pageToken && { pageToken }) });
        for (const d of page?.datasets ?? []) {
          const name = d.datasetReference?.datasetId;
          if (name && !(typeof d.location === 'string' && d.location.toLowerCase() !== location.toLowerCase())) names.push(name);
        }
        pageToken = page?.nextPageToken ?? undefined;
      } while (pageToken && !stopped);
      names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const counts: number[] = [];
      let next = 0;
      const worker = async () => {
        while (next < names.length && !stopped) {
          const i = next++;
          const [, , list] = await this.bq.dataset(names[i], { projectId }).getTables({ autoPaginate: false, maxResults: 1 });
          counts[i] = Number(list?.totalItems ?? 0);
        }
      };
      await Promise.all(Array.from({ length: Math.min(TABLE_COUNT_CONCURRENCY, names.length) }, worker));
      return names.map((name, i) => ({ catalog: projectId, name, tableCount: counts[i] }));
    };
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new QueryTimeoutError('aborted', ms));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // datasets.list is paged to its end: every dataset is listed.
      return { schemas: await beforeDeadline(Promise.race([read(), aborted]), Date.now() + ms), complete: true };
    } catch (error) {
      if (error instanceof DeadlineError) throw new QueryTimeoutError('timeout', ms);
      throw wrapQueryError(error, this.config.secrets, ms);
    } finally {
      stopped = true;
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** The client's table metadata (free, and it has nested fields and descriptions); RECORD fields flattened as 'parent.child' rows. */
  async describeTable(table: TableRef, { timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS }): Promise<TableDescription> {
    this.assertOpen();
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    const where = [table.catalog, table.schema, table.name].filter(Boolean).join('.');
    const notFound = () => new ObjectNameError(`Table ${where} not found (or not visible to this service account)`);
    const ref = this.config.datasets.find(
      (d) => (table.schema === d.dataset && (!table.catalog || table.catalog === d.project)) || table.schema === label(d),
    );
    if (!ref || !isTableName(table.name)) throw notFound();
    let metadata: Record<string, unknown>;
    // A metadata GET runs no job and holds no slot: on abort it is only no longer waited for.
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new QueryTimeoutError('aborted', ms));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      [metadata] = await beforeDeadline(
        Promise.race([this.bq.dataset(ref.dataset, { projectId: ref.project }).table(table.name).getMetadata(), aborted]),
        Date.now() + ms,
      );
    } catch (error) {
      if (error instanceof DeadlineError) throw new QueryTimeoutError('timeout', ms);
      if (isNotVisible(error)) throw notFound();
      throw wrapQueryError(error, this.config.secrets, ms);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    const schema = metadata.schema as { fields?: TableField[] } | undefined;
    return {
      table: { catalog: ref.project, schema: ref.dataset, name: table.name },
      kind: METADATA_KINDS[String(metadata.type)] ?? 'OTHER',
      description: typeof metadata.description === 'string' ? metadata.description : null,
      columns: flattenFields(schema?.fields ?? [], ''),
    };
  }

  /** The onboarding drafter's catalog over listTables and describeTable: the configured datasets, named for the billing project, each table of another project's with its project. */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot> {
    return introspectionSnapshot(this, { engine: 'bigquery', database: this.config.projectId }, options);
  }

  async close(): Promise<void> {
    // Cancels the jobs still running.
    this.closing.abort();
  }
}

function bytesUsage(metadata: JobMetadata | undefined): { bytesProcessed?: number; bytesBilled?: number } {
  const stats = metadata?.statistics;
  const processed = Number(stats?.totalBytesProcessed ?? stats?.query?.totalBytesProcessed);
  const billed = Number(stats?.query?.totalBytesBilled);
  return {
    ...(stats?.totalBytesProcessed != null && Number.isFinite(processed) && { bytesProcessed: processed }),
    ...(stats?.query?.totalBytesBilled != null && Number.isFinite(billed) && { bytesBilled: billed }),
  };
}

// ---------------------------------------------------------------------------
// Introspection mapping

const INFORMATION_SCHEMA_KINDS: Record<string, TableKind> = {
  'BASE TABLE': 'TABLE',
  VIEW: 'VIEW',
  'MATERIALIZED VIEW': 'MATERIALIZED_VIEW',
  EXTERNAL: 'EXTERNAL_TABLE',
  SNAPSHOT: 'TABLE',
  CLONE: 'TABLE',
};

const METADATA_KINDS: Record<string, TableKind> = {
  TABLE: 'TABLE',
  VIEW: 'VIEW',
  MATERIALIZED_VIEW: 'MATERIALIZED_VIEW',
  EXTERNAL: 'EXTERNAL_TABLE',
  SNAPSHOT: 'TABLE',
};

/** TABLE_OPTIONS.option_value holds a string literal ('"Orders, one per row"'); its text. */
export function unquoteOption(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // A BigQuery escape JSON doesn't know (\'): drop the quotes only.
    }
    return value.slice(1, -1);
  }
  return value;
}

// The REST schema still uses the legacy type names.
const LEGACY_TYPES: Record<string, string> = { INTEGER: 'INT64', FLOAT: 'FLOAT64', BOOLEAN: 'BOOL', RECORD: 'STRUCT' };

/** A field's GoogleSQL type: STRUCT<a INT64, ...> for records, ARRAY<...> when repeated, with length or precision. */
export function fieldType(field: TableField): string {
  const raw = String(field.type ?? 'UNKNOWN').toUpperCase();
  const name = LEGACY_TYPES[raw] ?? raw;
  let type = name;
  if (name === 'STRUCT') type = `STRUCT<${(field.fields ?? []).map((f) => `${f.name} ${fieldType(f)}`).join(', ')}>`;
  else if (name === 'RANGE' && field.rangeElementType?.type) type = `RANGE<${field.rangeElementType.type}>`;
  else if (field.precision) type = `${name}(${field.precision}${field.scale ? `, ${field.scale}` : ''})`;
  else if (field.maxLength) type = `${name}(${field.maxLength})`;
  return field.mode === 'REPEATED' ? `ARRAY<${type}>` : type;
}

function flattenFields(fields: TableField[], prefix: string): ColumnInfo[] {
  return fields.flatMap((field) => {
    const name = `${prefix}${field.name}`;
    const column: ColumnInfo = {
      name,
      type: fieldType(field),
      // REPEATED is never NULL (an empty array); REQUIRED never is either.
      nullable: (field.mode ?? 'NULLABLE') === 'NULLABLE',
      defaultValue: field.defaultValueExpression ?? null,
      comment: field.description ?? null,
    };
    return [column, ...flattenFields(field.fields ?? [], `${name}.`)];
  });
}

// ---------------------------------------------------------------------------
// Test connection

const DEFAULT_TEST_TIMEOUT_MS = 30_000;
const MAX_LISTED = 5;
const WRITE_PROBE_TABLE = '_qn_write_probe';

const CHECKS = [
  { id: 'secret', label: 'Service-account key' },
  { id: 'connect', label: 'Sign in' },
  { id: 'query', label: 'Run a query' },
  { id: 'jobTimeout', label: 'Default job timeout' },
  { id: 'datasets', label: 'Datasets' },
  { id: 'readOnly', label: "Can't create tables" },
  { id: 'bytesCap', label: 'Byte cap' },
] as const;

function listSome(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function testConnection(
  settings: BigQuerySettings,
  secrets: Record<string, string>,
  timeoutMs: number,
  createClient: BigQueryClientFactory,
  apiEndpoint: string | undefined,
): Promise<ConnectionTestResult> {
  const checks = new CheckList(CHECKS);
  const deadline = Date.now() + timeoutMs;
  const timedOut = `Timed out: the test stops after ${formatSeconds(timeoutMs)}.`;
  const secretRef = settings.auth.secretRef;

  const parsed = parseServiceAccountKey(secrets.credentials, secretRef);
  if (!parsed.ok) {
    checks.set('secret', 'fail', parsed.message);
    return checks.result();
  }
  const { key } = parsed;
  const email = key.client_email;
  const hidden = secretValues(secrets.credentials, key);
  const redact = (text: string) => redactSecrets(text, hidden);
  const notes = key.project_id && key.project_id !== settings.projectId ? [`The key belongs to project ${key.project_id}; queries run in, and are billed to, ${settings.projectId}.`] : [];
  checks.set('secret', 'pass', `Read "${secretRef}": service account ${email}.`, { notes });

  const client = new BigQueryClient(createClient(clientOptions(settings, key, apiEndpoint)), clientConfig(settings, hidden));
  const ctx = { projectId: settings.projectId, clientEmail: email, secretRef };
  const where = `project ${settings.projectId} (${settings.location})`;
  try {
    try {
      await beforeDeadline(client.dryRun('SELECT 1'), deadline);
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      const { message, fix } = describeBigQueryError(error, ctx, hidden);
      checks.set('connect', 'fail', message, { fix });
      return checks.result();
    }
    checks.set('connect', 'pass', `Signed in as ${email}; BigQuery accepted a dry run in ${where}.`);

    try {
      await beforeDeadline(
        client.execute('SELECT 1 AS ok', { maxRows: 1, timeoutMs: Math.max(1, deadline - Date.now()), dryRunChecks: false }),
        deadline,
      );
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      const { message, fix } = describeBigQueryError(error, ctx, hidden);
      checks.set('query', 'fail', `SELECT 1 failed: ${message}`, { fix });
      return checks.result();
    }
    checks.set('query', 'pass', `SELECT 1 ran in ${where}: ${email} can create jobs (bigquery.jobs.create).`);

    // Read once by the SELECT 1 above, as by every connection's first job; only a warning when unreadable.
    const read = await beforeDeadline(client.readCustomerJobTimeout(), deadline);
    if (read.ok) {
      checks.set(
        'jobTimeout',
        'pass',
        read.ms === null
          ? `No default_query_job_timeout_ms is set on ${settings.projectId} or its organization: each query carries query.new's own time limit.`
          : `The default query job timeout in ${where} is ${formatMinutes(read.ms)}: no query is sent a longer limit.`,
      );
    } else {
      const denied = bigQueryErrorInfo(read.error).reason === 'accessDenied';
      const why = denied
        ? `access to it was denied on ${settings.projectId}. Usually ${email} lacks bigquery.config.get: its jobs permission comes from a custom role without it, or roles/bigquery.jobUser (which includes it) isn't granted on ${settings.projectId}. If ${email} already has it, an IAM deny policy on bigquery.googleapis.com/config.get may block it, and no grant overrides that`
        : read.error instanceof CustomerJobTimeoutValueError
          ? `it was read, but its value (${JSON.stringify(read.error.value)}) isn't a whole number of milliseconds`
          : `the read failed (${bigQueryErrorCode(read.error)})`;
      checks.set(
        'jobTimeout',
        'unknown',
        `Couldn't read the project's default query job timeout (default_query_job_timeout_ms): ${why}. Queries still run, and never get a longer limit than yours, but one longer than 5 minutes is sent with no limit of its own: if query.new's server stops, only your project or organization default (or BigQuery's own maximum) stops it.`,
        denied
          ? {
              fix: [
                ...domainScopedNote([settings.projectId], '# '),
                '# roles/bigquery.jobUser includes bigquery.config.get:',
                `gcloud projects add-iam-policy-binding ${settings.projectId} --member=serviceAccount:${email} --role=roles/bigquery.jobUser`,
                '# Or add the permission to the custom role, where it is defined. On the project:',
                `gcloud iam roles update <ROLE_ID> --project=${settings.projectId} --add-permissions=bigquery.config.get`,
                '# On the organization:',
                'gcloud iam roles update <ROLE_ID> --organization=<ORG_ID> --add-permissions=bigquery.config.get',
                `# If ${email} already has bigquery.config.get, look for an IAM deny policy on bigquery.googleapis.com/config.get (on the project, a folder or the organization): no grant overrides a deny.`,
              ].join('\n'),
            }
          : {},
      );
    }

    const refs = datasetRefs(settings);
    const found = await beforeDeadline(
      Promise.all(refs.map((ref) => client.datasetMetadata(ref).then((metadata) => ({ ref, metadata }), (error: unknown) => ({ ref, error })))),
      deadline,
    );
    const errors = found.filter((f): f is { ref: DatasetRef; error: unknown } => 'error' in f);
    // Only a 404 or 403 means "grant dataViewer"; a network, quota or sign-in failure says nothing about the grant.
    const missing = errors.filter((f) => isNotVisible(f.error)).map((f) => f.ref);
    const unchecked = errors.filter((f) => !isNotVisible(f.error));
    const visible = found.filter((f): f is { ref: DatasetRef; metadata: Record<string, unknown> } => 'metadata' in f);
    const elsewhere = visible.filter((f) => typeof f.metadata.location === 'string' && f.metadata.location.toLowerCase() !== settings.location.toLowerCase());
    const problems: string[] = [];
    const fix: string[] = [];
    if (missing.length > 0) {
      problems.push(`Not found, or ${email} can't see: ${listSome(missing.map(label))}. Dataset ids are case-sensitive.`);
      fix.push('-- Run in the BigQuery console as a dataset owner:', ...missing.map((ref) => grantViewer(ref, email)));
    }
    if (elsewhere.length > 0) {
      const locations = [...new Set(elsewhere.map((f) => String(f.metadata.location)))];
      problems.push(
        `${listSome(elsewhere.map((f) => `${label(f.ref)} is in ${String(f.metadata.location)}`))}, not ${settings.location}. Queries only run in the datasets' location: ${
          locations.length === 1 && elsewhere.length === visible.length ? `set location to "${locations[0]}"` : 'use datasets from one location'
        }.`,
      );
    }
    const uncheckedText =
      unchecked.length > 0 ? `Couldn't check ${listSome(unchecked.map((f) => label(f.ref)))}: ${describeBigQueryError(unchecked[0].error, ctx, hidden).message}` : '';
    if (problems.length > 0) {
      checks.set('datasets', 'fail', [...problems, uncheckedText].filter(Boolean).join(' '), {
        fix: fix.length > 0 ? [...domainScopedNote(missing.map((r) => r.project), '-- '), ...fix].join('\n') : undefined,
      });
    } else if (unchecked.length > 0) checks.set('datasets', 'unknown', uncheckedText);
    else checks.set('datasets', 'pass', `${email} can see ${listSome(refs.map(label))} in ${settings.location}.`);

    // Write access probed without writing: a dry run of CREATE TABLE ... AS is checked for
    // bigquery.tables.create and then not executed. This relies on real BigQuery never
    // executing a dry run; the emulator does execute some dry-run DDL, so never point this at
    // an emulator holding anything that matters (the unit tests fake it).
    if (visible.length > 0) {
      const probes = await beforeDeadline(
        Promise.all(
          visible.map(({ ref }) =>
            client
              .dryRun(`CREATE TABLE ${q(ref.project)}.${q(ref.dataset)}.${q(WRITE_PROBE_TABLE)} AS SELECT 1 AS probe`)
              .then(() => ({ ref, verdict: 'writable' as const }), (error: unknown) => ({ ref, verdict: bigQueryErrorInfo(error).reason === 'accessDenied' ? ('denied' as const) : error })),
          ),
        ),
        deadline,
      );
      const writable = probes.filter((p) => p.verdict === 'writable').map((p) => p.ref);
      const unclear = probes.filter((p) => p.verdict !== 'writable' && p.verdict !== 'denied');
      if (writable.length > 0) {
        const projects = [...new Set([settings.projectId, ...writable.map((r) => r.project)])];
        checks.set('readOnly', 'fail', `${email} can create tables in ${listSome(writable.map(label))}. Grant it only roles/bigquery.dataViewer on the datasets and roles/bigquery.jobUser on the project.`, {
          fix: [
            ...domainScopedNote(projects, '# '),
            '# Remove every role that can write, on the projects and on the datasets:',
            ...projects.flatMap((p) =>
              ['roles/bigquery.dataEditor', 'roles/bigquery.dataOwner', 'roles/bigquery.admin', 'roles/editor', 'roles/owner'].map(
                (role) => `gcloud projects remove-iam-policy-binding ${p} --member=serviceAccount:${email} --role=${role}`,
              ),
            ),
            ...writable.map((ref) => `# In the BigQuery console: REVOKE \`roles/bigquery.dataEditor\` ON SCHEMA \`${label(ref)}\` FROM "serviceAccount:${email}";`),
            '# Then grant read access only:',
            ...writable.map((ref) => `# ${grantViewer(ref, email)}`),
          ].join('\n'),
        });
      } else if (unclear.length > 0) {
        checks.set('readOnly', 'unknown', `Couldn't tell whether ${email} can create tables in ${listSome(unclear.map((p) => label(p.ref)))}: ${redact(errorMessage(unclear[0].verdict))}`);
      } else {
        checks.set('readOnly', 'pass', `${email} can't create tables in ${listSome(visible.map((f) => label(f.ref)))}.`, {
          notes: [
            'This probes table creation only: changing existing tables (bigquery.tables.updateData) is a separate permission it can\'t test without writing. query.new refuses DML anyway, in the read-only guard and in the dry run\'s statementType check (SELECT only).',
          ],
        });
      }
    }

    checks.set('bytesCap', 'pass', `Each query may scan at most ${formatBytes(settings.maximumBytesBilled)} (maximumBytesBilled); bigger ones are refused before they run.`);
  } catch (error) {
    const step = checks.firstUnset();
    if (step) checks.set(step, 'fail', error instanceof DeadlineError ? timedOut : redact(errorMessage(error)));
  } finally {
    await client.close();
  }
  return checks.result();
}

// ---------------------------------------------------------------------------
// The adapter

export interface BigQueryAdapterOptions {
  /** Stand-in for the Google client (tests). */
  createClient?: BigQueryClientFactory;
  /** Past the time limit, how long before the client cancels the job itself. */
  timeoutGraceMs?: number;
  /**
   * Internal, for the emulator suite. Not a user setting. Google's client still
   * signs in with the key for a custom endpoint, so pair it with a createClient
   * that supplies its own auth.
   */
  apiEndpoint?: string;
}

function clientOptions(settings: BigQuerySettings, key: ServiceAccountKey, apiEndpoint: string | undefined): BigQueryOptions {
  return {
    projectId: settings.projectId,
    location: settings.location,
    credentials: { client_email: key.client_email, private_key: key.private_key },
    ...(apiEndpoint && { apiEndpoint }),
  };
}

function clientConfig(settings: BigQuerySettings, secrets: readonly string[], graceMs?: number): BigQueryClientConfig {
  return {
    projectId: settings.projectId,
    location: settings.location,
    datasets: datasetRefs(settings),
    maximumBytesBilled: settings.maximumBytesBilled,
    graceMs,
    secrets,
  };
}

export function createBigQueryAdapter(options: BigQueryAdapterOptions = {}): WarehouseAdapter<BigQuerySettings> {
  const createClient = options.createClient ?? defaultBigQueryClientFactory;
  return {
    type: 'bigquery',
    label: 'BigQuery',
    dialect: 'bigquery',
    settingsSchema: bigQueryConnection.settingsSchema,
    secretRefs: bigQueryConnection.secretRefs,
    host: bigQueryConnection.host,
    // Nothing goes over the network here: the client signs in on its first request, so connectTimeoutMs has nothing to bound.
    async connect(settings, secrets) {
      const parsed = parseServiceAccountKey(secrets.credentials, settings.auth.secretRef);
      if (!parsed.ok) throw new Error(parsed.message);
      const bq = createClient(clientOptions(settings, parsed.key, options.apiEndpoint));
      return new BigQueryClient(bq, clientConfig(settings, secretValues(secrets.credentials, parsed.key), options.timeoutGraceMs));
    },
    test: (settings, secrets, testOptions = {}) =>
      testConnection(settings, secrets, testOptions.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, createClient, options.apiEndpoint),
    errorCode: bigQueryErrorCode,
    isInputError: isBigQueryInputError,
    form: bigQueryForm,
    setupGuide: bigQuerySetupGuide,
    // getQueryResults pages up to maxRows + 1 rows; bigQueryParams takes @name as an object, ? as an array.
    capabilities: { semanticViews: false, dryRun: true, serverRowLimit: true, readOnlySession: false, bytesUsage: true },
    binds: ['at-name', 'question'],
  };
}

export const bigqueryAdapter = createBigQueryAdapter();
