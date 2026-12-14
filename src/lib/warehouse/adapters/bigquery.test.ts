import { BigQuery, type BigQueryOptions, type Query, type QueryResultsOptions } from '@google-cloud/bigquery';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { SqlRefusedError } from '../read-only';
import {
  bigQueryParams,
  BigQuerySettingsSchema,
  bigqueryAdapter,
  BytesCapError,
  createBigQueryAdapter,
  fieldType,
  formatBytes,
  normalizeBigQueryValue,
  parseServiceAccountKey,
  QueryTimeoutError,
  unquoteOption,
  withoutClientOnlyParams,
  type BigQueryLike,
  type BigQuerySettings,
} from './bigquery';

// The adapter against a fake Google client (createQueryJob, getQueryResults,
// cancel, getMetadata, dataset, table): nothing leaves the process. Values go
// through the real client's own row parser (mergeSchemaWithRows_) so the
// normalizer sees the exact wrapper objects the client returns. The opt-in
// emulator suite is bigquery.db.test.ts.

const KEY = {
  type: 'service_account',
  project_id: 'acme-analytics',
  private_key_id: 'kid-0451deadbeef0451',
  private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCSECRETSECRET\n-----END PRIVATE KEY-----\n',
  client_email: 'qn-reader@acme-analytics.iam.gserviceaccount.com',
};
const SECRETS = { credentials: JSON.stringify(KEY) };
const EMAIL = KEY.client_email;

function expectNoKeyMaterial(value: unknown) {
  const text = JSON.stringify(value) + String(value instanceof Error ? value.message : '');
  expect(text).not.toContain('SECRETSECRET');
  expect(text).not.toContain('BEGIN PRIVATE KEY');
  expect(text).not.toContain(KEY.private_key_id);
}

function settings(overrides: Record<string, unknown> = {}): BigQuerySettings {
  return BigQuerySettingsSchema.parse({
    projectId: 'acme-analytics',
    location: 'US',
    datasets: ['marts', 'shared-data.public_ref'],
    auth: { mode: 'service-account-json', secretRef: 'secret:BQ_KEY' },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// The fake client

interface Spec {
  rows?: Record<string, unknown>[];
  fields?: string[];
  statementType?: string;
  bytes?: number;
  /** Rows per page at most, whatever maxResults asks (BigQuery's page-size limit). */
  pageSize?: number;
  /** getQueryResults never answers. */
  hang?: boolean;
  /** The real createQueryJob answers after this long. */
  createDelayMs?: number;
  error?: unknown;
  /** getQueryResults throws `error` after this long. */
  errorAfterMs?: number;
  dryError?: unknown;
  /** Rows in BigQuery's REST shape, read by the real client's row parser with the options getQueryResults got. */
  raw?: { schema: { fields: { name: string; type: string }[] }; rows: { f: { v: unknown }[] }[] };
}

function apiError(reason: string, code: number, message = `${reason}: something`) {
  return Object.assign(new Error(message), { code, errors: [{ reason, message }] });
}

class FakeJob {
  constructor(private readonly spec: Spec) {}
  cancel = vi.fn(async () => [{}]);
  getMetadata = vi.fn(async () => [{ statistics: { totalBytesProcessed: '1234', query: { totalBytesBilled: '10485760' } } }] as [Record<string, unknown>]);
  getQueryResults = vi.fn(async (options: QueryResultsOptions): Promise<[unknown[], unknown, Record<string, unknown>]> => {
    if (this.spec.hang) return new Promise(() => {});
    if (this.spec.errorAfterMs) await new Promise((resolve) => setTimeout(resolve, this.spec.errorAfterMs));
    if (this.spec.error) throw this.spec.error;
    // Like the real client: skipParsing returns the REST rows ({ f: [{ v }] }), otherwise rows keyed by field name.
    if (this.spec.raw) {
      const { schema, rows } = this.spec.raw;
      const parsed = options.skipParsing ? rows : BigQuery.mergeSchemaWithRows_(schema, rows, { wrapIntegers: options.wrapIntegers ?? false, parseJSON: options.parseJSON });
      return [parsed, null, { jobComplete: true, schema }];
    }
    const rows = this.spec.rows ?? [];
    const start = Number(options.pageToken ?? 0);
    const end = Math.min(start + (options.maxResults ?? Infinity), start + (this.spec.pageSize ?? Infinity), rows.length);
    const fields = this.spec.fields ?? Object.keys(rows[0] ?? {});
    const page = rows.slice(start, end);
    return [
      options.skipParsing ? page.map((row) => ({ f: fields.map((name) => ({ v: row[name] })) })) : page,
      null,
      { jobComplete: true, ...(end < rows.length && { pageToken: String(end) }), schema: { fields: fields.map((name) => ({ name })) } },
    ];
  });
}

interface FakeWorld {
  query?: (sql: string, options: Query) => Spec;
  /** The customer's default_query_job_timeout_ms, as EFFECTIVE_PROJECT_OPTIONS answers it: unset (no row) by default, or an error. */
  jobTimeout?: string | null | Error;
  datasets?: Record<string, Record<string, unknown> | Error>;
  tables?: Record<string, Record<string, unknown> | Error>;
  /** datasets.list pages, by project; each dataset with its location. */
  datasetPages?: Record<string, { datasetId: string; location?: string }[][] | Error>;
  /** tables.list's totalItems, by project.dataset; never answers for 'hang'. */
  tableCounts?: Record<string, number | Error | 'hang'>;
}

/**
 * The read of the customer's default job timeout is answered from
 * `world.jobTimeout` and kept out of `calls` and `jobs`; `optionReads` has its
 * job options.
 */
function fakeBigQuery(world: FakeWorld = {}) {
  const jobs: FakeJob[] = [];
  const calls: Query[] = [];
  const optionReads: Query[] = [];
  const createQueryJob = vi.fn(async (options: Query) => {
    if (String(options.query).includes('INFORMATION_SCHEMA.EFFECTIVE_PROJECT_OPTIONS')) {
      optionReads.push(options);
      const answer = world.jobTimeout;
      if (answer instanceof Error) throw answer;
      return [new FakeJob({ fields: ['option_value'], rows: answer === undefined ? [] : [{ option_value: answer }] })];
    }
    calls.push(options);
    const spec = world.query?.(String(options.query), options) ?? { rows: [{ ok: 1 }] };
    if (options.dryRun) {
      if (spec.dryError) throw spec.dryError;
      const bytes = String(spec.bytes ?? 0);
      return [{ metadata: { statistics: { totalBytesProcessed: bytes, query: { statementType: spec.statementType ?? 'SELECT', totalBytesProcessed: bytes } } } }];
    }
    if (spec.createDelayMs) await new Promise((resolve) => setTimeout(resolve, spec.createDelayMs));
    const job = new FakeJob(spec);
    jobs.push(job);
    return [job];
  });
  const lookup = async (map: Record<string, Record<string, unknown> | Error> | undefined, key: string): Promise<[Record<string, unknown>]> => {
    const found = map?.[key];
    if (found instanceof Error) throw found;
    if (!found) throw apiError('notFound', 404, `Not found: ${key}`);
    return [found];
  };
  const dataset = vi.fn((id: string, options?: { projectId?: string }) => {
    const name = `${options?.projectId}.${id}`;
    return {
      getMetadata: () => lookup(world.datasets, name),
      table: (table: string) => ({ getMetadata: () => lookup(world.tables, `${name}.${table}`) }),
      getTables: vi.fn(async () => {
        const count = world.tableCounts?.[name] ?? 0;
        if (count === 'hang') return new Promise(() => {});
        if (count instanceof Error) throw count;
        return [[], null, { totalItems: count }];
      }),
    };
  });
  // As the REST API pages them: nextPageToken is the next page's index.
  const getDatasets = vi.fn(async (options: { projectId?: string; pageToken?: string }) => {
    const pages = world.datasetPages?.[String(options.projectId)] ?? [];
    if (pages instanceof Error) throw pages;
    const i = Number(options.pageToken ?? 0);
    const datasets = (pages[i] ?? []).map(({ datasetId, location }) => ({ datasetReference: { datasetId, projectId: options.projectId }, ...(location && { location }) }));
    return [[], null, { datasets, ...(i + 1 < pages.length && { nextPageToken: String(i + 1) }) }];
  });
  const bq = { createQueryJob, dataset, getDatasets } as unknown as BigQueryLike;
  return { bq, jobs, calls, optionReads, createQueryJob, dataset, getDatasets };
}

function adapterWith(world: FakeWorld = {}, options: { timeoutGraceMs?: number } = {}) {
  const fake = fakeBigQuery(world);
  const clientOptions: BigQueryOptions[] = [];
  const adapter = createBigQueryAdapter({
    ...options,
    createClient: (o) => {
      clientOptions.push(o);
      return fake.bq;
    },
  });
  return { adapter, ...fake, clientOptions };
}

const RUN = { maxRows: 100, timeoutMs: 10_000 };

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe('settings', () => {
  it('fills in the default byte cap and names its secret', () => {
    const parsed = settings();
    expect(parsed.maximumBytesBilled).toBe(10737418240);
    expect(bigqueryAdapter.secretRefs(parsed)).toEqual({ credentials: 'secret:BQ_KEY' });
    expect(settings({ projectId: 'example.com:legacy-proj', datasets: ['d'] }).projectId).toBe('example.com:legacy-proj');
  });

  it('accepts an env: key ref, as no setting names a host: the key only goes to Google', () => {
    expect(bigqueryAdapter.secretRefs(settings({ auth: { mode: 'service-account-json', secretRef: 'env:BQ_KEY' } }))).toEqual({ credentials: 'env:BQ_KEY' });
    expect(bigqueryAdapter.host(settings())).toBeNull();
    expect(() => settings({ apiEndpoint: 'https://bq.example.com' })).toThrow();
  });

  it.each([
    ['no datasets', { datasets: [] }],
    ['a dataset with a backtick', { datasets: ['marts`; DROP'] }],
    ['a dataset with a dash', { datasets: ['my-dataset'] }],
    ['a project with upper case', { datasets: ['Acme.marts'] }],
    ['a bad project id', { projectId: 'ab' }],
    ['a bad location', { location: 'mars' }],
    ['a zero byte cap', { maximumBytesBilled: 0 }],
    ['an unknown field', { keyFile: '/tmp/key.json' }],
    ['an inline key', { auth: { mode: 'service-account-json', secretRef: '{"type":"service_account"}' } }],
  ])('refuses %s', (_, overrides) => {
    expect(() => settings(overrides)).toThrow();
  });

  it('builds the Google client from the key, with no endpoint override unless asked', async () => {
    const { adapter, clientOptions } = adapterWith();
    await adapter.connect(settings(), SECRETS);
    expect(clientOptions[0]).toEqual({
      projectId: 'acme-analytics',
      location: 'US',
      credentials: { client_email: EMAIL, private_key: KEY.private_key },
    });
  });

  it.each([
    ['empty', '', /empty/],
    ['not JSON', 'MIIEvSECRETSECRET-not-json', /not valid JSON/],
    ['user credentials', JSON.stringify({ type: 'authorized_user', refresh_token: 'SECRETSECRET' }), /not a service-account key/],
    ['a federation config', JSON.stringify({ type: 'external_account' }), /Workload Identity Federation/],
    ['missing the key', JSON.stringify({ type: 'service_account', client_email: EMAIL }), /missing client_email or private_key/],
  ])('refuses a secret that is %s, naming only its reference', async (_, text, message) => {
    const parsed = parseServiceAccountKey(text, 'secret:BQ_KEY');
    expect(parsed).toMatchObject({ ok: false, message: expect.stringMatching(message) });
    expect(JSON.stringify(parsed)).toContain('secret:BQ_KEY');
    expect(JSON.stringify(parsed)).not.toContain('SECRETSECRET');
    const { adapter } = adapterWith();
    await expect(adapter.connect(settings(), { credentials: text })).rejects.toThrow(message);
  });
});

describe('runQuery', () => {
  it.each([
    ['a write', 'DELETE FROM marts.fct_orders WHERE true'],
    ['two statements', 'SELECT 1; SELECT 2'],
    ['the # comment script trick', 'SELECT 1 # comment\n; DROP TABLE marts.x'],
    ['EXTERNAL_QUERY', "SELECT * FROM EXTERNAL_QUERY('conn', 'SELECT 1')"],
  ])('refuses %s before anything reaches Google', async (_, sql) => {
    const { adapter, createQueryJob } = adapterWith();
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery(sql, RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SqlRefusedError);
    expect(createQueryJob).not.toHaveBeenCalled();
    expect(bigqueryAdapter.errorCode(error)).toBe('refused');
    expect(bigqueryAdapter.isInputError(error)).toBe(true);
  });

  it.each(['SCRIPT', 'INSERT', 'CREATE_TABLE_AS_SELECT', 'EXPORT_DATA', undefined])('refuses what the dry run reports as %s, and runs nothing', async (type) => {
    const { adapter, calls } = adapterWith({ query: () => ({ statementType: type ?? '', rows: [] }) });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT 1', RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SqlRefusedError);
    expect((error as Error).message).toMatch(type ? new RegExp(`BigQuery reports it as an? ${type} statement`) : /an? \S+ statement/);
    expect(calls.map((c) => c.dryRun ?? false)).toEqual([true]);
    expect(bigqueryAdapter.errorCode(error)).toBe('refused');
  });

  it('refuses a query over the byte cap before it runs, in plain words the agent can act on', async () => {
    const { adapter, calls } = adapterWith({ query: () => ({ bytes: 1.2 * 1024 ** 4 }) });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT * FROM marts.fct_orders', RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BytesCapError);
    expect((error as Error).message).toBe("This query would scan 1.2 TB; the cap is 10 GB. Filter on the table's partition column, or select fewer columns.");
    expect(calls).toHaveLength(1);
    expect(bigqueryAdapter.errorCode(error)).toBe('refused-bytes');
    expect(bigqueryAdapter.isInputError(error)).toBe(true);
  });

  it('runs the dry run and the job with the same options, the byte cap and the time limit', async () => {
    const { adapter, calls } = adapterWith({ query: () => ({ rows: [{ n: 1 }], bytes: 100 }) });
    const client = await adapter.connect(settings({ maximumBytesBilled: 5000, location: 'europe-west2' }), SECRETS);
    await client.runQuery('SELECT @n AS n', { ...RUN, timeoutMs: 1500.2, params: { n: 1 } });
    const common = { query: 'SELECT @n AS n', location: 'europe-west2', useLegacySql: false, maximumBytesBilled: '5000', params: { n: 1 } };
    expect(calls).toEqual([
      { ...common, dryRun: true },
      { ...common, jobTimeoutMs: 1501 },
    ]);
  });

  // /api/health's check uses no slots, and reads no job timeout (that read is a billed job).
  it('ping is a dry run of SELECT 1 only', async () => {
    const { adapter, calls, jobs, optionReads } = adapterWith();
    const client = await adapter.connect(settings({ location: 'EU' }), SECRETS);
    await client.ping!({ timeoutMs: 5_000 });
    expect(calls).toEqual([{ query: 'SELECT 1', location: 'EU', useLegacySql: false, maximumBytesBilled: '10737418240', dryRun: true }]);
    expect(jobs).toEqual([]);
    expect(optionReads).toEqual([]);
  });

  it('ping rejects when the dry run is refused', async () => {
    const { adapter } = adapterWith({ query: () => ({ dryError: apiError('accessDenied', 403, 'User does not have bigquery.jobs.create permission') }) });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.ping!({ timeoutMs: 5_000 })).rejects.toThrow('bigquery.jobs.create');
  });

  it('caps rows at maxRows through getQueryResults, and says when there were more', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ order_id: i + 1 }));
    const { adapter, jobs } = adapterWith({ query: () => ({ rows }) });
    const client = await adapter.connect(settings(), SECRETS);

    const capped = await client.runQuery('SELECT order_id FROM marts.fct_orders', RUN);
    expect(capped.rows).toHaveLength(100);
    expect(capped.rows[99]).toEqual({ order_id: 100 });
    expect(capped.truncated).toBe(true);
    expect(capped.columns).toEqual(['order_id']);
    expect(jobs[0].getQueryResults).toHaveBeenCalledWith({ maxResults: 101, autoPaginate: false, skipParsing: true });

    const exact = await client.runQuery('SELECT order_id FROM marts.fct_orders', { ...RUN, maxRows: 250 });
    expect(exact.rows).toHaveLength(250);
    expect(exact.truncated).toBe(false);
  });

  it('keeps both values of SELECT a.id, b.id, the second as id_2', async () => {
    const raw = {
      schema: { fields: [{ name: 'id', type: 'INTEGER' }, { name: 'id', type: 'INTEGER' }, { name: 'name', type: 'STRING' }] },
      rows: [{ f: [{ v: '1' }, { v: '9007199254740993' }, { v: 'a' }] }, { f: [{ v: '2' }, { v: null }, { v: 'b' }] }],
    };
    const { adapter } = adapterWith({ query: () => ({ raw }) });
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT a.id, b.id, a.name FROM marts.a AS a LEFT JOIN marts.b AS b USING (k)', RUN);
    expect(result.columns).toEqual(['id', 'id_2', 'name']);
    expect(result.rows).toEqual([
      { id: 1, id_2: '9007199254740993', name: 'a' },
      { id: 2, id_2: null, name: 'b' },
    ]);
  });

  it("keeps the client-side skipParsing option off Google's wire", () => {
    const bq = withoutClientOnlyParams(new BigQuery({ projectId: 'acme-analytics' }));
    // As the client's request_ applies them: every interceptor, in order.
    type Opts = Parameters<NonNullable<BigQuery['interceptors'][number]['request']>>[0] & { qs?: unknown };
    const intercepted = (reqOpts: Opts): Opts => bq.interceptors.reduce<Opts>((opts, i) => (i.request ? i.request(opts) : opts), reqOpts);
    expect(intercepted({ uri: '/queries/job1', qs: { location: 'US', maxResults: 11, skipParsing: true } }).qs).toEqual({ location: 'US', maxResults: 11, prettyPrint: false });
    expect(intercepted({ uri: '/jobs', method: 'POST', json: {} })).toMatchObject({ uri: '/jobs', method: 'POST', json: {} });
  });

  it('pages on when BigQuery returns fewer rows than asked', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i }));
    const { adapter, jobs } = adapterWith({ query: () => ({ rows, pageSize: 7 }) });
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT id FROM marts.t', { ...RUN, maxRows: 20 });
    expect(result.rows).toEqual(rows.slice(0, 20));
    expect(result.truncated).toBe(true);
    expect(jobs[0].getQueryResults.mock.calls.map(([o]) => [o.maxResults, o.pageToken])).toEqual([
      [21, undefined],
      [14, '7'],
      [7, '14'],
    ]);

    const all = await client.runQuery('SELECT id FROM marts.t', { ...RUN, maxRows: 30 });
    expect(all.truncated).toBe(false);
    expect(all.rows).toHaveLength(30);
  });

  describe('the byte budget (maxBytes)', () => {
    it('stops at a page whose one cell is past the budget', async () => {
      const { adapter, jobs } = adapterWith({ query: () => ({ rows: [{ big: 'x'.repeat(5_000) }, { big: 'y' }], pageSize: 1 }) });
      const client = await adapter.connect(settings(), SECRETS);
      const error = await client.runQuery('SELECT big FROM marts.blobs', { ...RUN, maxBytes: 1_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect(adapter.errorCode(error)).toBe('result-too-large');
      expect(client.errorCode(error)).toBe('result-too-large');
      expect(adapter.isInputError(error)).toBe(true);
      expect(jobs[0].getQueryResults).toHaveBeenCalledTimes(1);
    });

    it('requests no page after the one that passes the budget', async () => {
      const rows = Array.from({ length: 1_000 }, (_, i) => ({ id: i, pad: 'z'.repeat(40) }));
      const { adapter, jobs } = adapterWith({ query: () => ({ rows, pageSize: 10 }) });
      const client = await adapter.connect(settings(), SECRETS);
      await expect(client.runQuery('SELECT id, pad FROM marts.t', { ...RUN, maxRows: 10_000, maxBytes: 2_000 })).rejects.toBeInstanceOf(ResultTooLargeError);
      expect(jobs[0].getQueryResults.mock.calls.length).toBeLessThan(10);
    });

    it('returns a paged result under the budget unchanged', async () => {
      const rows = Array.from({ length: 30 }, (_, i) => ({ id: i }));
      const { adapter } = adapterWith({ query: () => ({ rows, pageSize: 7 }) });
      const client = await adapter.connect(settings(), SECRETS);
      const result = await client.runQuery('SELECT id FROM marts.t', { ...RUN, maxBytes: 10_000 });
      expect(result).toMatchObject({ columns: ['id'], rows, truncated: false });
    });

    it('refuses an invalid budget before anything reaches Google', async () => {
      const { adapter, createQueryJob } = adapterWith();
      const client = await adapter.connect(settings(), SECRETS);
      await expect(client.runQuery('SELECT 1', { ...RUN, maxBytes: 0 })).rejects.toThrow('Invalid maxBytes: 0');
      expect(createQueryJob).not.toHaveBeenCalled();
    });
  });

  it('returns the columns of an empty result and the job usage', async () => {
    const { adapter } = adapterWith({ query: () => ({ rows: [], fields: ['order_id', 'amount'] }) });
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT order_id, amount FROM marts.fct_orders WHERE false', RUN);
    expect(result).toMatchObject({ columns: ['order_id', 'amount'], rows: [], truncated: false, usage: { bytesProcessed: 1234, bytesBilled: 10485760 } });
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('cancels the job and reports a timeout when it runs past the limit', async () => {
    const { adapter, jobs } = adapterWith({ query: () => ({ hang: true }) }, { timeoutGraceMs: 0 });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT 1', { ...RUN, timeoutMs: 30 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect((error as Error).message).toBe('Query timed out after 30ms');
    expect(jobs[0].cancel).toHaveBeenCalledTimes(1);
    expect(bigqueryAdapter.errorCode(error)).toBe('timeout');
    expect(bigqueryAdapter.isInputError(error)).toBe(false);
  });

  it('cancels the job when reading its results fails after it was submitted', async () => {
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const { adapter, jobs } = adapterWith({ query: () => ({ error: reset }) });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toThrow('Query execution failed: socket hang up');
    await vi.waitFor(() => expect(jobs[0].cancel).toHaveBeenCalledTimes(1));
  });

  it('cancels a job created after the time limit passed', async () => {
    const { adapter, jobs } = adapterWith({ query: () => ({ createDelayMs: 60 }) }, { timeoutGraceMs: 0 });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', { ...RUN, timeoutMs: 10 })).rejects.toBeInstanceOf(QueryTimeoutError);
    await vi.waitFor(() => expect(jobs[0]?.cancel).toHaveBeenCalled());
  });

  it('cancels the job when the signal aborts, and refuses an already aborted call', async () => {
    const { adapter, jobs, createQueryJob } = adapterWith({ query: () => ({ hang: true }) });
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    const running = client.runQuery('SELECT 1', { ...RUN, signal: controller.signal });
    await vi.waitFor(() => expect(jobs[0]?.getQueryResults).toHaveBeenCalled());
    controller.abort();
    const error = await running.catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(jobs[0].cancel).toHaveBeenCalledTimes(1);

    createQueryJob.mockClear();
    await expect(client.runQuery('SELECT 1', { ...RUN, signal: controller.signal })).rejects.toMatchObject({ reason: 'aborted' });
    expect(createQueryJob).not.toHaveBeenCalled();
  });

  it('cancels running jobs on close, and refuses calls after it', async () => {
    const { adapter, jobs } = adapterWith({ query: () => ({ hang: true }) });
    const client = await adapter.connect(settings(), SECRETS);
    const running = client.runQuery('SELECT 1', RUN);
    await vi.waitFor(() => expect(jobs[0]?.getQueryResults).toHaveBeenCalled());
    await client.close();
    await expect(running).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(jobs[0].cancel).toHaveBeenCalled();
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toThrow(/closed/);
  });

  it('answers concurrent calls, each in its own job', async () => {
    const { adapter, jobs } = adapterWith({
      query: (sql) => ({ rows: sql.includes('INFORMATION_SCHEMA') ? [{ table_name: 'fct_orders', table_type: 'BASE TABLE' }] : [{ q: sql }] }),
    });
    const client = await adapter.connect(settings(), SECRETS);
    const [a, b, tables] = await Promise.all([client.runQuery("SELECT 'a' AS q", RUN), client.runQuery("SELECT 'b' AS q", RUN), client.listTables()]);
    expect(a.rows).toEqual([{ q: "SELECT 'a' AS q" }]);
    expect(b.rows).toEqual([{ q: "SELECT 'b' AS q" }]);
    expect(tables).toHaveLength(2);
    expect(jobs).toHaveLength(4);
  });

  it('wraps API errors with the reason on the cause, redacted', async () => {
    const leak = apiError('invalidQuery', 400, `Syntax error near ${KEY.private_key_id}`);
    const { adapter } = adapterWith({ query: () => ({ dryError: leak }) });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT nope FROM marts.t', RUN).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/^Query execution failed: Syntax error near \[redacted\]/);
    expect((error as Error).cause).toBe(leak);
    expect(bigqueryAdapter.errorCode(error)).toBe('reason invalidQuery');
    // What query history records for it: the client's own code.
    expect(client.errorCode(error)).toBe('reason invalidQuery');
    expect(bigqueryAdapter.isInputError(error)).toBe(true);
    expectNoKeyMaterial((error as Error).message);
  });

  it('reports a job past its jobTimeoutMs as a timeout', async () => {
    const { adapter } = adapterWith({ query: () => ({ error: apiError('timeout', 400, 'Job timed out') }) });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toBeInstanceOf(QueryTimeoutError);
  });
});

// A job's jobTimeoutMs overrides the project's or organization's default_query_job_timeout_ms.
describe("never above the customer's default job timeout", () => {
  const jobTimeouts = (calls: Query[]) => calls.filter((c) => !c.dryRun).map((c) => c.jobTimeoutMs);

  it('sends their default when it is lower than the deadline, on every job', async () => {
    const { adapter, calls } = adapterWith({ jobTimeout: '300000', query: (sql) => ({ rows: sql.includes('INFORMATION_SCHEMA') ? [] : [{ n: 1 }] }) });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT 1 AS n', { ...RUN, timeoutMs: 30 * 60_000 });
    await client.listTables({}, { timeoutMs: 30 * 60_000 });
    expect(jobTimeouts(calls)).toEqual([300_000, 300_000, 300_000]);
  });

  it.each([
    ['higher than the deadline', '3600000'],
    ['unset (no row)', undefined],
    ['unset (null)', null],
  ])('sends the deadline when theirs is %s', async (_label, jobTimeout) => {
    const { adapter, calls } = adapterWith({ jobTimeout });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT 1', { ...RUN, timeoutMs: 10_000 });
    expect(jobTimeouts(calls)).toEqual([10_000]);
  });

  it("reads it once per connection, in the job's region, under a short limit of its own", async () => {
    const { adapter, optionReads } = adapterWith({ jobTimeout: '300000' });
    const client = await adapter.connect(settings({ location: 'europe-west2' }), SECRETS);
    await Promise.all([client.runQuery('SELECT 1', RUN), client.runQuery('SELECT 2', RUN)]);
    await client.runQuery('SELECT 3', RUN);
    expect(optionReads).toEqual([
      {
        query: "SELECT option_value FROM `region-europe-west2`.INFORMATION_SCHEMA.EFFECTIVE_PROJECT_OPTIONS WHERE option_name = 'default_query_job_timeout_ms'",
        location: 'europe-west2',
        useLegacySql: false,
        maximumBytesBilled: '10737418240',
        jobTimeoutMs: 10_000,
      },
    ]);
  });

  it.each([
    ['missing bigquery.config.get', apiError('accessDenied', 403, 'Access Denied: Project acme-analytics: User does not have bigquery.config.get permission')],
    ['a value it does not understand', 'soon'],
  ])("sends a deadline of 5 minutes or less when theirs can't be read (%s), and says so once", async (_label, jobTimeout) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { adapter, calls, optionReads } = adapterWith({ jobTimeout });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT 1', RUN);
    await client.runQuery('SELECT 2', RUN);
    expect(jobTimeouts(calls)).toEqual([10_000, 10_000]);
    expect(optionReads).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/^\[bigquery\] acme-analytics \(US\): default_query_job_timeout_ms not read \(.+\);.*bigquery\.config\.get/);
    expectNoKeyMaterial(warn.mock.calls[0][0]);
  });

  // Their default is at least 5 minutes (BigQuery's minimum), so only a longer deadline could raise it.
  it("sends no jobTimeoutMs above 5 minutes when theirs can't be read; the client deadline still cancels the job", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const denied = apiError('accessDenied', 403, 'Access Denied: Project acme-analytics: User does not have bigquery.config.get permission');
    const { adapter, calls } = adapterWith({ jobTimeout: denied });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT 1', { ...RUN, timeoutMs: 30 * 60_000 });
    await client.runQuery('SELECT 2', { ...RUN, timeoutMs: 5 * 60_000 });
    const jobs = calls.filter((c) => !c.dryRun);
    expect(jobs.map((c) => c.jobTimeoutMs)).toEqual([undefined, 300_000]);
    expect('jobTimeoutMs' in jobs[0]).toBe(false);
  });

  it("cancels a job sent without jobTimeoutMs at the client deadline", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const { adapter, calls, jobs } = adapterWith({ jobTimeout: 'soon', query: () => ({ hang: true }) }, { timeoutGraceMs: 0 });
      const client = await adapter.connect(settings(), SECRETS);
      const running = client.runQuery('SELECT 1', { ...RUN, timeoutMs: 10 * 60_000 }).catch((e: unknown) => e);
      await vi.waitFor(() => expect(jobs).toHaveLength(1));
      expect(calls.filter((c) => !c.dryRun).map((c) => c.jobTimeoutMs)).toEqual([undefined]);
      expect(jobs[0].cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(await running).toBeInstanceOf(QueryTimeoutError);
      expect(jobs[0].cancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says nothing when close() stops the read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { adapter, optionReads, createQueryJob } = adapterWith({ query: () => ({ hang: true }) });
    const read = createQueryJob.getMockImplementation()!;
    // The read's job never answers, so close() is what stops it.
    createQueryJob.mockImplementation(async (options) => {
      if (!String(options.query).includes('EFFECTIVE_PROJECT_OPTIONS')) return read(options);
      optionReads.push(options);
      return [new FakeJob({ hang: true })];
    });
    const client = await adapter.connect(settings(), SECRETS);
    const running = client.runQuery('SELECT 1', RUN);
    await vi.waitFor(() => expect(optionReads).toHaveLength(1));
    await client.close();
    await expect(running).rejects.toBeInstanceOf(QueryTimeoutError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).not.toHaveBeenCalled();
  });

  // BigQuery cancels a job past its jobTimeoutMs with reason 'stopped' (troubleshooting docs, "Query exceeds execution time limit").
  it("reports a job stopped at their lower default as a timeout, with their limit", async () => {
    vi.useFakeTimers();
    try {
      const stoppedJob = apiError('stopped', 400, 'Job execution was cancelled: Job timed out after 5 min');
      const { adapter } = adapterWith({ jobTimeout: '300000', query: () => ({ error: stoppedJob, errorAfterMs: 300_000 }) });
      const client = await adapter.connect(settings(), SECRETS);
      const running = client.runQuery('SELECT 1', { ...RUN, timeoutMs: 30 * 60_000 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(300_000);
      const error = await running;
      expect(error).toBeInstanceOf(QueryTimeoutError);
      expect((error as Error).message).toBe('Query timed out after 300s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a job stopped before the limit a cancel, not a timeout', async () => {
    const cancelled = apiError('stopped', 400, 'Job execution was cancelled: User requested cancellation');
    const { adapter } = adapterWith({ jobTimeout: '300000', query: () => ({ error: cancelled }) });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT 1', { ...RUN, timeoutMs: 30 * 60_000 }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(QueryTimeoutError);
    expect((error as Error).message).toBe('Query execution failed: Job execution was cancelled: User requested cancellation');
  });
});

describe('params', () => {
  it('passes named and positional params through, typing only what the client can’t infer', () => {
    expect(bigQueryParams(undefined)).toEqual({});
    expect(bigQueryParams({ id: 1, name: 'a' })).toEqual({ params: { id: 1, name: 'a' } });
    expect(bigQueryParams([1, 'a'])).toEqual({ params: [1, 'a'] });
    expect(bigQueryParams({ id: null, ok: true })).toEqual({ params: { id: null, ok: true }, types: { id: 'STRING', ok: 'BOOL' } });
    expect(bigQueryParams([1.5, [], [2]])).toEqual({ params: [1.5, [], [2]], types: ['FLOAT64', ['STRING'], ['INT64']] });
  });

  it('builds query parameters the real client accepts', () => {
    const bq = new BigQuery({ projectId: 'acme-analytics' });
    const built = (bq as unknown as { buildQueryParams_: (p: unknown, t: unknown) => { parameterMode: string; params: unknown[] } }).buildQueryParams_;
    const { params, types } = bigQueryParams([null, 'x', [1, 2]]);
    expect(built.call(bq, params, types)).toMatchObject({
      parameterMode: 'positional',
      params: [{ parameterType: { type: 'STRING' } }, { parameterType: { type: 'STRING' } }, { parameterType: { type: 'ARRAY', arrayType: { type: 'INT64' } } }],
    });
  });
});

describe('normalizeBigQueryValue', () => {
  // The REST shape BigQuery sends, read by the real client exactly as Job.getQueryResults does.
  const schema = {
    fields: [
      { name: 'big', type: 'INTEGER' },
      { name: 'small', type: 'INT64' },
      { name: 'num', type: 'NUMERIC' },
      { name: 'num_exact', type: 'NUMERIC' },
      { name: 'bignum', type: 'BIGNUMERIC' },
      { name: 'f_nan', type: 'FLOAT' },
      { name: 'f_inf', type: 'FLOAT64' },
      { name: 'f', type: 'FLOAT64' },
      { name: 'b', type: 'BOOLEAN' },
      { name: 'd', type: 'DATE' },
      { name: 'dt', type: 'DATETIME' },
      { name: 't', type: 'TIME' },
      { name: 'ts', type: 'TIMESTAMP' },
      { name: 'bytes', type: 'BYTES' },
      { name: 'geo', type: 'GEOGRAPHY' },
      { name: 'j', type: 'JSON' },
      { name: 'tags', type: 'STRING', mode: 'REPEATED' },
      {
        name: 'items',
        type: 'RECORD',
        mode: 'REPEATED',
        fields: [
          { name: 'id', type: 'INT64' },
          { name: 'price', type: 'NUMERIC' },
        ],
      },
      { name: 'n', type: 'STRING' },
    ],
  };
  const row = {
    f: [
      { v: '9007199254740993' },
      { v: '42' },
      { v: '12345678901234567890.123456789' },
      { v: '123.45' },
      { v: '123456789012345678901234567890123456789.5' },
      { v: 'NaN' },
      { v: 'Infinity' },
      { v: '1.5' },
      { v: 'true' },
      { v: '2024-01-15' },
      { v: '2024-01-15T23:30:00.123456' },
      { v: '23:30:00' },
      { v: '1705361400123456' },
      { v: Buffer.from([1, 2]).toString('base64') },
      { v: 'POINT(1 2)' },
      { v: '{"k":[1,2]}' },
      { v: [{ v: 'a' }, { v: 'b' }] },
      { v: [{ v: { f: [{ v: '9007199254740993' }, { v: '1.10' }] } }, { v: { f: [{ v: '7' }, { v: null }] } }] },
      { v: null },
    ],
  };

  it('returns every type exact and JSON-safe', () => {
    const [parsed] = BigQuery.mergeSchemaWithRows_(schema, [row], { wrapIntegers: true, listParams: { 'formatOptions.useInt64Timestamp': true } });
    const normalized = normalizeBigQueryValue(parsed);
    expect(normalized).toEqual({
      big: '9007199254740993',
      small: 42,
      num: '12345678901234567890.123456789',
      num_exact: 123.45,
      bignum: '123456789012345678901234567890123456789.5',
      f_nan: null,
      f_inf: null,
      f: 1.5,
      b: true,
      d: '2024-01-15',
      dt: '2024-01-15T23:30:00.123456',
      t: '23:30:00',
      ts: '2024-01-15T23:30:00.123456Z',
      bytes: 'AQI=',
      geo: 'POINT(1 2)',
      j: '{"k":[1,2]}',
      tags: ['a', 'b'],
      items: [
        { id: '9007199254740993', price: 1.1 },
        { id: 7, price: null },
      ],
      n: null,
    });
    expect(JSON.parse(JSON.stringify(normalized))).toEqual(normalized);
  });

  it('returns JSON columns as values, as read with the options runQuery passes', async () => {
    const raw = {
      schema: { fields: [{ name: 'j', type: 'JSON' }, { name: 'big', type: 'INT64' }] },
      rows: [{ f: [{ v: '{"k":[1,2],"s":"x"}' }, { v: '9007199254740993' }] }],
    };
    const { adapter } = adapterWith({ query: () => ({ raw }) });
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT j, big FROM marts.t', RUN);
    expect(result.columns).toEqual(['j', 'big']);
    expect(result.rows).toEqual([{ j: { k: [1, 2], s: 'x' }, big: '9007199254740993' }]);
  });

  it('shows why wrapIntegers is needed: without it INT64 silently rounds', () => {
    const [parsed] = BigQuery.mergeSchemaWithRows_({ fields: [{ name: 'big', type: 'INT64' }] }, [{ f: [{ v: '9007199254740993' }] }], { wrapIntegers: false });
    expect(parsed.big).toBe(9007199254740992);
  });

  it('keeps plain values, and turns stray objects JSON-safe', () => {
    expect(normalizeBigQueryValue(NaN)).toBeNull();
    expect(normalizeBigQueryValue(undefined)).toBeNull();
    expect(normalizeBigQueryValue(new Date('2024-01-15T00:00:00Z'))).toBe('2024-01-15T00:00:00.000Z');
    expect(normalizeBigQueryValue({ a: [BigQuery.int('9007199254740993')] })).toEqual({ a: ['9007199254740993'] });
    expect(normalizeBigQueryValue(BigQuery.timestamp('2024-01-15 23:30:00+00'))).toBe('2024-01-15T23:30:00.000Z');
  });
});

describe('errorCode and isInputError', () => {
  it.each([
    ['invalidQuery', 400, true],
    ['notFound', 404, true],
    ['accessDenied', 403, true],
    ['bytesBilledLimitExceeded', 400, true],
    ['responseTooLarge', 403, true],
    ['quotaExceeded', 403, false],
    ['rateLimitExceeded', 403, false],
    ['backendError', 500, false],
    ['internalError', 500, false],
    ['jobInternalError', 400, false],
  ])('%s → input error %s', (reason, code, input) => {
    const wrapped = new Error('Query execution failed', { cause: apiError(reason, code) });
    expect(bigqueryAdapter.errorCode(wrapped)).toBe(`reason ${reason}`);
    expect(bigqueryAdapter.isInputError(wrapped)).toBe(input);
  });

  it('treats a missing jobs.create permission and sign-in failures as setup problems', () => {
    const noJobs = apiError('accessDenied', 403, 'Access Denied: Project acme-analytics: User does not have bigquery.jobs.create permission in project acme-analytics.');
    expect(bigqueryAdapter.isInputError(noJobs)).toBe(false);
    const grant = Object.assign(new Error('invalid_grant: Invalid JWT Signature.'), { response: { status: 400, data: { error: 'invalid_grant' } } });
    expect(bigqueryAdapter.errorCode(grant)).toBe('auth invalid_grant');
    expect(bigqueryAdapter.isInputError(grant)).toBe(false);
    const network = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    expect(bigqueryAdapter.errorCode(network)).toBe('code ENOTFOUND');
    expect(bigqueryAdapter.errorCode(new Error('plain'))).toBe('no code');
  });
});

describe('introspection', () => {
  const world: FakeWorld = {
    query: (sql) => {
      if (sql.includes('`acme-analytics`.`marts`.INFORMATION_SCHEMA')) {
        return {
          rows: [
            { table_name: 'dim_customers', table_type: 'BASE TABLE', description: null },
            { table_name: 'fct_orders', table_type: 'BASE TABLE', description: '"One row per order, \\"net\\""' },
            { table_name: 'mv_ltv', table_type: 'MATERIALIZED VIEW', description: null },
            { table_name: 'orders_snap', table_type: 'SNAPSHOT', description: null },
            { table_name: 'v_daily', table_type: 'VIEW', description: '"Revenue by day"' },
            { table_name: 'gcs_raw', table_type: 'EXTERNAL', description: null },
          ],
        };
      }
      return { rows: [{ table_name: 'countries', table_type: 'BASE TABLE', description: null }] };
    },
    tables: {
      'acme-analytics.marts.fct_orders': {
        type: 'TABLE',
        description: 'One row per order',
        schema: {
          fields: [
            { name: 'order_id', type: 'INTEGER', mode: 'REQUIRED', description: 'Order key' },
            { name: 'amount', type: 'NUMERIC', precision: '12', scale: '2' },
            { name: 'note', type: 'STRING', maxLength: '100', defaultValueExpression: "'none'" },
            { name: 'tags', type: 'STRING', mode: 'REPEATED' },
            {
              name: 'items',
              type: 'RECORD',
              mode: 'REPEATED',
              fields: [
                { name: 'sku', type: 'STRING', description: 'Stock unit' },
                { name: 'dims', type: 'RECORD', fields: [{ name: 'w', type: 'FLOAT' }] },
              ],
            },
          ],
        },
      },
      'shared-data.public_ref.countries': { type: 'VIEW', schema: { fields: [{ name: 'code', type: 'STRING' }] } },
    },
  };

  it('lists tables per configured dataset, with kinds and unquoted descriptions', async () => {
    const { adapter, calls } = adapterWith(world);
    const client = await adapter.connect(settings(), SECRETS);
    const tables = await client.listTables();
    expect(tables.map((t) => [t.catalog, t.schema, t.name, t.kind, t.description])).toEqual([
      ['acme-analytics', 'marts', 'dim_customers', 'TABLE', null],
      ['acme-analytics', 'marts', 'fct_orders', 'TABLE', 'One row per order, "net"'],
      ['acme-analytics', 'marts', 'mv_ltv', 'MATERIALIZED_VIEW', null],
      ['acme-analytics', 'marts', 'orders_snap', 'TABLE', null],
      ['acme-analytics', 'marts', 'v_daily', 'VIEW', 'Revenue by day'],
      ['acme-analytics', 'marts', 'gcs_raw', 'EXTERNAL_TABLE', null],
      ['shared-data', 'public_ref', 'countries', 'TABLE', null],
    ]);
    expect(tables[0].rowEstimate).toBeNull();
    // Our own SQL: no dry-run checks, but the byte cap and a time limit on every job.
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => !c.dryRun && c.maximumBytesBilled === '10737418240' && c.jobTimeoutMs === 30_000)).toBe(true);
    expect(calls[1].query).toContain('FROM `shared-data`.`public_ref`.INFORMATION_SCHEMA.TABLES');
    expect(calls[1].query).toContain("o.option_name = 'description'");
  });

  it('filters by dataset (by id or project.dataset) and pattern, inside the configured scope', async () => {
    const { adapter, calls } = adapterWith(world);
    const client = await adapter.connect(settings(), SECRETS);
    expect((await client.listTables({ schemas: ['marts'], pattern: '%revenue%' })).map((t) => t.name)).toEqual(['v_daily']);
    expect((await client.listTables({ schemas: ['shared-data.public_ref'] })).map((t) => t.name)).toEqual(['countries']);
    expect(await client.listTables({ schemas: ['staging'] })).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  describe('listSchemas', () => {
    const schemasWorld: FakeWorld = {
      datasetPages: {
        'acme-analytics': [
          [
            { datasetId: 'staging', location: 'US' },
            { datasetId: 'marts', location: 'US' },
          ],
          [
            { datasetId: 'eu_copy', location: 'EU' },
            { datasetId: 'empty', location: 'us' },
          ],
        ],
        'shared-data': [[{ datasetId: 'public_ref', location: 'US' }]],
      },
      tableCounts: { 'acme-analytics.marts': 6, 'acme-analytics.staging': 14, 'acme-analytics.eu_copy': 3 },
    };

    it("lists every dataset of the billing project in the connection's location, configured or not, with its table count", async () => {
      const { adapter, calls, getDatasets, dataset } = adapterWith(schemasWorld);
      const client = await adapter.connect(settings(), SECRETS);
      expect(await client.listSchemas()).toEqual({ schemas: [
        { catalog: 'acme-analytics', name: 'empty', tableCount: 0 },
        { catalog: 'acme-analytics', name: 'marts', tableCount: 6 },
        { catalog: 'acme-analytics', name: 'staging', tableCount: 14 },
      ], complete: true });
      // Every page, of the billing project only: shared-data.public_ref is configured but another project's.
      expect(getDatasets.mock.calls.map(([o]) => [o.projectId, o.pageToken])).toEqual([
        ['acme-analytics', undefined],
        ['acme-analytics', '1'],
      ]);
      expect(dataset.mock.calls.every(([, o]) => o?.projectId === 'acme-analytics')).toBe(true);
      // API calls only: no job, nothing billed.
      expect(calls).toEqual([]);
    });

    it('says the API refused, with no key material in it', async () => {
      const { adapter } = adapterWith({ ...schemasWorld, tableCounts: { 'acme-analytics.marts': apiError('accessDenied', 403, 'Access Denied: Dataset acme-analytics:marts') } });
      const client = await adapter.connect(settings(), SECRETS);
      const error = await client.listSchemas().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/Access Denied/);
      expectNoKeyMaterial((error as Error).message);
    });

    it('stops at the deadline and on the caller signal', async () => {
      const { adapter } = adapterWith({ ...schemasWorld, tableCounts: { 'acme-analytics.marts': 'hang' } });
      const client = await adapter.connect(settings(), SECRETS);
      await expect(client.listSchemas({ timeoutMs: 30 })).rejects.toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout' });
      const controller = new AbortController();
      const running = client.listSchemas({ timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
      controller.abort();
      expect(await running).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    });
  });

  it('describes a table from its metadata, flattening nested fields', async () => {
    const { adapter } = adapterWith(world);
    const client = await adapter.connect(settings(), SECRETS);
    const described = await client.describeTable({ schema: 'marts', name: 'fct_orders' });
    expect(described).toEqual({
      table: { catalog: 'acme-analytics', schema: 'marts', name: 'fct_orders' },
      kind: 'TABLE',
      description: 'One row per order',
      columns: [
        { name: 'order_id', type: 'INT64', nullable: false, defaultValue: null, comment: 'Order key' },
        { name: 'amount', type: 'NUMERIC(12, 2)', nullable: true, defaultValue: null, comment: null },
        { name: 'note', type: 'STRING(100)', nullable: true, defaultValue: "'none'", comment: null },
        { name: 'tags', type: 'ARRAY<STRING>', nullable: false, defaultValue: null, comment: null },
        { name: 'items', type: 'ARRAY<STRUCT<sku STRING, dims STRUCT<w FLOAT64>>>', nullable: false, defaultValue: null, comment: null },
        { name: 'items.sku', type: 'STRING', nullable: true, defaultValue: null, comment: 'Stock unit' },
        { name: 'items.dims', type: 'STRUCT<w FLOAT64>', nullable: true, defaultValue: null, comment: null },
        { name: 'items.dims.w', type: 'FLOAT64', nullable: true, defaultValue: null, comment: null },
      ],
    });
    const other = await client.describeTable({ catalog: 'shared-data', schema: 'public_ref', name: 'countries' });
    expect(other.kind).toBe('VIEW');
    expect((await client.describeTable({ schema: 'shared-data.public_ref', name: 'countries' })).table.catalog).toBe('shared-data');
  });

  it('says "not found" for anything outside the scope, invalid, missing or forbidden, without asking Google about bad names', async () => {
    const { adapter, dataset } = adapterWith({ ...world, tables: { ...world.tables, 'acme-analytics.marts.secret': apiError('accessDenied', 403) } });
    const client = await adapter.connect(settings(), SECRETS);
    for (const ref of [
      { schema: 'staging', name: 'raw' },
      { catalog: 'other-project', schema: 'marts', name: 'fct_orders' },
      { schema: 'marts', name: 'fct_orders`; DROP' },
      { schema: 'marts', name: '../../datasets' },
    ]) {
      await expect(client.describeTable(ref)).rejects.toThrow(/not found \(or not visible/);
      // Our words naming only what it was given: the agent tool passes it on as it is.
      await expect(client.describeTable(ref)).rejects.toBeInstanceOf(ObjectNameError);
    }
    expect(dataset).not.toHaveBeenCalled();
    await expect(client.describeTable({ schema: 'marts', name: 'nope' })).rejects.toThrow(/not found/);
    await expect(client.describeTable({ schema: 'marts', name: 'secret' })).rejects.toThrow(/not found/);
    await expect(client.describeTable({ schema: 'marts', name: 'secret' })).rejects.toBeInstanceOf(ObjectNameError);
  });

  it("describes tables with Google's documented Unicode and space names", async () => {
    const names = ['Ventes été 2024', 'sales 2024', '注文', 'étudiant-01'];
    const { adapter, dataset } = adapterWith({
      tables: Object.fromEntries(names.map((n) => [`acme-analytics.marts.${n}`, { type: 'TABLE', schema: { fields: [{ name: 'id', type: 'INTEGER' }] } }])),
    });
    const client = await adapter.connect(settings(), SECRETS);
    for (const name of names) expect((await client.describeTable({ schema: 'marts', name })).table.name).toBe(name);
    expect(dataset).toHaveBeenCalledTimes(names.length);
    dataset.mockClear();
    for (const name of ['a/b', 'a.b', '50%', 'a?b', 'x'.repeat(1025)]) {
      await expect(client.describeTable({ schema: 'marts', name })).rejects.toThrow(/not found \(or not visible/);
    }
    expect(dataset).not.toHaveBeenCalled();
  });

  it('cancels the INFORMATION_SCHEMA jobs when the caller signal aborts a listTables with a longer deadline', async () => {
    const { adapter, jobs } = adapterWith({ query: () => ({ hang: true }) });
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    const running = client.listTables({}, { timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(jobs).toHaveLength(2));
    await vi.waitFor(() => expect(jobs.every((j) => j.getQueryResults.mock.calls.length > 0)).toBe(true));
    controller.abort();
    expect(await running).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    for (const job of jobs) expect(job.cancel).toHaveBeenCalledTimes(1);
  });

  it("describeTable uses the caller's timeoutMs", async () => {
    const { adapter, dataset } = adapterWith(world);
    dataset.mockImplementation(() => ({ getMetadata: vi.fn(), getTables: vi.fn(), table: () => ({ getMetadata: () => new Promise(() => {}) }) }));
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.describeTable({ schema: 'marts', name: 'fct_orders' }, { timeoutMs: 30 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error).toMatchObject({ reason: 'timeout' });
    expect((error as Error).message).toBe('Query timed out after 30ms');
  });

  it('stops waiting for describeTable when the caller signal aborts, and refuses an already aborted one', async () => {
    const { adapter, dataset } = adapterWith(world);
    const getMetadata = vi.fn(() => new Promise<never>(() => {}));
    dataset.mockImplementation(() => ({ getMetadata: vi.fn(), getTables: vi.fn(), table: () => ({ getMetadata }) }));
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    const running = client.describeTable({ schema: 'marts', name: 'fct_orders' }, { timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(getMetadata).toHaveBeenCalled());
    controller.abort();
    expect(await running).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });

    getMetadata.mockClear();
    await expect(client.describeTable({ schema: 'marts', name: 'fct_orders' }, { timeoutMs: 60_000, signal: controller.signal })).rejects.toMatchObject({ reason: 'aborted' });
    expect(getMetadata).not.toHaveBeenCalled();
  });

  it('throws rather than return a table list cut at 10,000 rows', async () => {
    const rows = Array.from({ length: 10_005 }, (_, i) => ({ table_name: `t${String(i).padStart(5, '0')}`, table_type: 'BASE TABLE', description: null }));
    const { adapter } = adapterWith({ query: () => ({ rows }) });
    const client = await adapter.connect(settings({ datasets: ['marts'] }), SECRETS);
    // A ListingTooLargeError, which the agent's tools hand on as it is.
    await expect(client.listTables({ pattern: 't10004' })).rejects.toMatchObject({
      name: 'ListingTooLargeError',
      message: "More than 10,000 tables in acme-analytics.marts: an incomplete list isn't returned. Describe tables by name instead, or configure fewer datasets.",
    });
  });

  it('maps legacy and parameterised field types', () => {
    expect(fieldType({ name: 'r', type: 'RANGE', rangeElementType: { type: 'DATE' } })).toBe('RANGE<DATE>');
    expect(fieldType({ name: 'b', type: 'BOOLEAN' })).toBe('BOOL');
    expect(fieldType({ name: 'n', type: 'BIGNUMERIC', precision: '40' })).toBe('BIGNUMERIC(40)');
    expect(unquoteOption("\"it\\'s\"")).toBe("it\\'s");
    expect(unquoteOption(null)).toBeNull();
  });
});

describe('test()', () => {
  const datasets = { 'acme-analytics.marts': { location: 'US' }, 'shared-data.public_ref': { location: 'US' } };
  const denied = apiError('accessDenied', 403, 'Access Denied: Dataset acme-analytics:marts: Permission bigquery.tables.create denied');
  const readOnlyWorld = (extra: Partial<FakeWorld> = {}): FakeWorld => ({
    datasets,
    query: (sql) => (sql.startsWith('CREATE TABLE') ? { dryError: denied } : { rows: [{ ok: 1 }] }),
    ...extra,
  });

  it('passes every check for a read-only account, and never runs the write probe', async () => {
    const { adapter, calls } = adapterWith(readOnlyWorld());
    const result = await adapter.test(settings(), SECRETS);
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([
      ['secret', 'pass'],
      ['connect', 'pass'],
      ['query', 'pass'],
      ['jobTimeout', 'pass'],
      ['datasets', 'pass'],
      ['readOnly', 'pass'],
      ['bytesCap', 'pass'],
    ]);
    expect(result.ok).toBe(true);
    expect(result.checks[0].message).toContain(EMAIL);
    expect(result.checks[6].message).toContain('10 GB');
    expect(result.checks[5]).toMatchObject({ label: "Can't create tables", notes: [expect.stringMatching(/read-only guard and in the dry run's statementType check/)] });
    const probes = calls.filter((c) => String(c.query).startsWith('CREATE TABLE'));
    expect(probes.map((c) => [c.query, c.dryRun])).toEqual([
      ['CREATE TABLE `acme-analytics`.`marts`.`_qn_write_probe` AS SELECT 1 AS probe', true],
      ['CREATE TABLE `shared-data`.`public_ref`.`_qn_write_probe` AS SELECT 1 AS probe', true],
    ]);
    expect(calls.filter((c) => !c.dryRun).map((c) => c.query)).toEqual(['SELECT 1 AS ok']);
    expectNoKeyMaterial(result);
  });

  // Whether the customer's default_query_job_timeout_ms could be read.
  describe('default job timeout', () => {
    const jobTimeoutCheck = (result: { checks: { id: string }[] }) => result.checks.find((c) => c.id === 'jobTimeout');

    it('reports the default it read, from the one read the SELECT 1 made', async () => {
      const { adapter, optionReads } = adapterWith(readOnlyWorld({ jobTimeout: '600000' }));
      const result = await adapter.test(settings(), SECRETS);
      expect(jobTimeoutCheck(result)).toEqual({
        id: 'jobTimeout',
        label: 'Default job timeout',
        status: 'pass',
        message: 'The default query job timeout in project acme-analytics (US) is 10 minutes: no query is sent a longer limit.',
      });
      expect(optionReads).toHaveLength(1);
    });

    it('says when none is set', async () => {
      const { adapter } = adapterWith(readOnlyWorld());
      const result = await adapter.test(settings(), SECRETS);
      expect(jobTimeoutCheck(result)).toMatchObject({ status: 'pass', message: expect.stringContaining('No default_query_job_timeout_ms is set on acme-analytics or its organization') });
    });

    it('warns, without failing the test, when bigquery.config.get is missing, and names the role to grant', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const denied = apiError('accessDenied', 403, `Access Denied: Table region-us.INFORMATION_SCHEMA.EFFECTIVE_PROJECT_OPTIONS: User does not have permission bigquery.config.get, key ${KEY.private_key_id}`);
      const { adapter, optionReads } = adapterWith(readOnlyWorld({ jobTimeout: denied }));
      const result = await adapter.test(settings(), SECRETS);
      const check = jobTimeoutCheck(result)!;
      expect(result.ok).toBe(true);
      expect(check).toMatchObject({
        status: 'unknown',
        message: expect.stringContaining(
          `access to it was denied on acme-analytics. Usually ${EMAIL} lacks bigquery.config.get: its jobs permission comes from a custom role without it, or roles/bigquery.jobUser (which includes it) isn't granted on acme-analytics. If ${EMAIL} already has it, an IAM deny policy on bigquery.googleapis.com/config.get may block it, and no grant overrides that.`,
        ),
      });
      expect(check).toMatchObject({ message: expect.stringContaining('one longer than 5 minutes is sent with no limit of its own') });
      // "Run a query" names the permission it proved, not a role this warning may show the account lacks.
      const query = result.checks.find((c) => c.id === 'query')!;
      expect(query.message).toBe(`SELECT 1 ran in project acme-analytics (US): ${EMAIL} can create jobs (bigquery.jobs.create).`);
      expect(check).toMatchObject({
        fix: [
          '# roles/bigquery.jobUser includes bigquery.config.get:',
          `gcloud projects add-iam-policy-binding acme-analytics --member=serviceAccount:${EMAIL} --role=roles/bigquery.jobUser`,
          '# Or add the permission to the custom role, where it is defined. On the project:',
          'gcloud iam roles update <ROLE_ID> --project=acme-analytics --add-permissions=bigquery.config.get',
          '# On the organization:',
          'gcloud iam roles update <ROLE_ID> --organization=<ORG_ID> --add-permissions=bigquery.config.get',
          `# If ${EMAIL} already has bigquery.config.get, look for an IAM deny policy on bigquery.googleapis.com/config.get (on the project, a folder or the organization): no grant overrides a deny.`,
        ].join('\n'),
      });
      expect(result.checks.filter((c) => c.id !== 'jobTimeout').every((c) => c.status === 'pass')).toBe(true);
      expect(optionReads).toHaveLength(1);
      expectNoKeyMaterial(result);
    });

    // An IAM deny on bigquery.googleapis.com/config.get also answers accessDenied, with jobUser granted and SELECT 1 passing.
    it('does not claim a missing grant when access is denied, and names deny policies', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const denied = apiError('accessDenied', 403, 'Access Denied: Permission bigquery.config.get denied on resource projects/acme-analytics by an IAM deny policy');
      const { adapter } = adapterWith(readOnlyWorld({ jobTimeout: denied }));
      const result = await adapter.test(settings(), SECRETS);
      const check = jobTimeoutCheck(result)!;
      expect(result.ok).toBe(true);
      expect(check).toMatchObject({
        status: 'unknown',
        message: expect.stringContaining('access to it was denied on acme-analytics. Usually'),
        fix: expect.stringContaining('look for an IAM deny policy on bigquery.googleapis.com/config.get'),
      });
      expect(check).toMatchObject({ message: expect.stringContaining('an IAM deny policy on bigquery.googleapis.com/config.get may block it, and no grant overrides that') });
      expect(check).not.toMatchObject({ message: expect.stringContaining(`${EMAIL} can create jobs but lacks`) });
    });

    it('warns with the error code, and no grant, when the read fails for another reason', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { adapter } = adapterWith(readOnlyWorld({ jobTimeout: apiError('backendError', 500, 'Backend error') }));
      const result = await adapter.test(settings(), SECRETS);
      const check = jobTimeoutCheck(result)!;
      expect(result.ok).toBe(true);
      expect(check).toMatchObject({ status: 'unknown', message: expect.stringContaining('the read failed (reason backendError)') });
      expect(check).not.toHaveProperty('fix');
    });

    it('says the value was read but not understood when it is malformed, with no grant', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { adapter } = adapterWith(readOnlyWorld({ jobTimeout: 'soon' }));
      const result = await adapter.test(settings(), SECRETS);
      const check = jobTimeoutCheck(result)!;
      expect(check).toMatchObject({
        status: 'unknown',
        message: expect.stringMatching(/^Couldn't read the project's default query job timeout \(default_query_job_timeout_ms\): it was read, but its value \("soon"\) isn't a whole number of milliseconds\. Queries still run/),
      });
      expect(check).not.toHaveProperty('fix');
      expect(result.ok).toBe(true);
    });
  });

  it('fails read-only with the commands to fix it when the account can create tables', async () => {
    const { adapter } = adapterWith(readOnlyWorld({ query: (sql) => (sql.includes('`shared-data`') ? { dryError: denied } : { rows: [{ ok: 1 }] }) }));
    const result = await adapter.test(settings(), SECRETS);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(result.ok).toBe(false);
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toContain('can create tables in acme-analytics.marts');
    expect(readOnly.message).not.toContain('shared-data');
    expect(readOnly.fix).toContain(`gcloud projects remove-iam-policy-binding acme-analytics --member=serviceAccount:${EMAIL} --role=roles/bigquery.dataEditor`);
    expect(readOnly.fix).toContain('roles/bigquery.dataViewer');
    expectNoKeyMaterial(result);
  });

  it('leaves read-only unknown when the probe fails for another reason', async () => {
    const { adapter } = adapterWith(readOnlyWorld({ query: (sql) => (sql.startsWith('CREATE') ? { dryError: apiError('backendError', 500, 'Backend error') } : { rows: [] }) }));
    const result = await adapter.test(settings(), SECRETS);
    expect(result.checks.find((c) => c.id === 'readOnly')).toMatchObject({ status: 'unknown', message: expect.stringContaining('Backend error') });
    expect(result.ok).toBe(true);
  });

  it('names a dataset in another location, and missing datasets with the grant', async () => {
    const { adapter } = adapterWith(readOnlyWorld({ datasets: { 'acme-analytics.marts': { location: 'EU' } } }));
    const result = await adapter.test(settings(), SECRETS);
    const check = result.checks.find((c) => c.id === 'datasets')!;
    expect(check.status).toBe('fail');
    expect(check.message).toContain('acme-analytics.marts is in EU, not US');
    expect(check.message).toContain('shared-data.public_ref');
    expect(check.fix).toContain(`GRANT \`roles/bigquery.dataViewer\` ON SCHEMA \`shared-data.public_ref\` TO "serviceAccount:${EMAIL}";`);

    const single = adapterWith(readOnlyWorld({ datasets: { 'acme-analytics.marts': { location: 'EU' } } }));
    const one = await single.adapter.test(settings({ datasets: ['marts'] }), SECRETS);
    expect(one.checks.find((c) => c.id === 'datasets')!.message).toContain('set location to "EU"');
  });

  it("doesn't ask for a dataViewer grant when the dataset lookup failed for a network reason", async () => {
    const offline = Object.assign(new Error('getaddrinfo ENOTFOUND bigquery.googleapis.com'), { code: 'ENOTFOUND' });
    const { adapter } = adapterWith(readOnlyWorld({ datasets: { ...datasets, 'acme-analytics.marts': offline } }));
    const result = await adapter.test(settings(), SECRETS);
    const check = result.checks.find((c) => c.id === 'datasets')!;
    expect(check).toMatchObject({
      status: 'unknown',
      message: "Couldn't check acme-analytics.marts: Couldn't reach BigQuery (ENOTFOUND). Check that this server can reach bigquery.googleapis.com.",
    });
    expect(check.fix).toBeUndefined();
  });

  it('fails sign-in in plain words without the key, and stops there', async () => {
    const grant = Object.assign(new Error(`invalid_grant: Invalid JWT Signature for ${KEY.private_key_id}`), { response: { status: 400, data: { error: 'invalid_grant' } } });
    const { adapter } = adapterWith({ query: () => ({ dryError: grant }) });
    const result = await adapter.test(settings(), SECRETS);
    expect(result.checks[1]).toMatchObject({ id: 'connect', status: 'fail', message: expect.stringContaining(`Google refused the key for ${EMAIL} (invalid_grant)`) });
    expect(result.checks.slice(2).every((c) => c.status === 'unknown')).toBe(true);
    expectNoKeyMaterial(result);
  });

  it('fails with the jobUser grant when the account cannot create jobs', async () => {
    const noJobs = apiError('accessDenied', 403, 'Access Denied: Project acme-analytics: User does not have bigquery.jobs.create permission in project acme-analytics.');
    const { adapter } = adapterWith({ query: () => ({ dryError: noJobs }) });
    const result = await adapter.test(settings(), SECRETS);
    expect(result.checks[1]).toMatchObject({
      status: 'fail',
      fix: `gcloud projects add-iam-policy-binding acme-analytics --member=serviceAccount:${EMAIL} --role=roles/bigquery.jobUser`,
    });
    const scoped = await adapter.test(settings({ projectId: 'example.com:legacy-proj', datasets: ['d'] }), SECRETS);
    expect(scoped.checks[1].fix?.split('\n')[0]).toMatch(/^# example\.com:legacy-proj is a domain-scoped project: edit these commands/);
  });

  it('fails the secret check without the key', async () => {
    const { adapter, createQueryJob } = adapterWith();
    const result = await adapter.test(settings(), { credentials: 'SECRETSECRET{' });
    expect(result.checks[0]).toMatchObject({ status: 'fail', message: expect.stringContaining('secret:BQ_KEY') });
    expect(createQueryJob).not.toHaveBeenCalled();
    expectNoKeyMaterial(result);
  });

  it('stops at its deadline and cancels what was running', async () => {
    const { adapter, jobs } = adapterWith({ datasets, query: (sql, o) => (o.dryRun ? { rows: [] } : { hang: sql === 'SELECT 1 AS ok' }) });
    const result = await adapter.test(settings(), SECRETS, { timeoutMs: 50 });
    expect(result.checks.find((c) => c.id === 'query')).toMatchObject({ status: 'fail', message: 'Timed out: the test stops after 50ms.' });
    await vi.waitFor(() => expect(jobs[0].cancel).toHaveBeenCalled());
  });
});

describe('setupGuide', () => {
  it('grants jobUser on the project and dataViewer per dataset', () => {
    const guide = bigqueryAdapter.setupGuide(settings());
    expect(guide).toContain('gcloud projects add-iam-policy-binding acme-analytics --member=serviceAccount:qn-reader@acme-analytics.iam.gserviceaccount.com --role=roles/bigquery.jobUser');
    expect(guide).toContain('GRANT `roles/bigquery.dataViewer` ON SCHEMA `acme-analytics.marts` TO "serviceAccount:qn-reader@acme-analytics.iam.gserviceaccount.com";');
    expect(guide).toContain('ON SCHEMA `shared-data.public_ref`');
    expect(guide).toContain('gcloud iam service-accounts keys create');
    expect(guide).toContain('Workload Identity Federation');
  });

  it('uses placeholders without settings', () => {
    expect(bigqueryAdapter.setupGuide({})).toContain('ON SCHEMA `<billing-project>.<dataset>`');
  });

  it('says the commands need editing for a domain-scoped project, without guessing its email format', () => {
    const note = /example\.com:legacy-proj is a domain-scoped project: edit these commands with the real service-account email/;
    expect(bigqueryAdapter.setupGuide(settings({ projectId: 'example.com:legacy-proj', datasets: ['d'] }))).toMatch(note);
    expect(bigqueryAdapter.setupGuide(settings())).not.toMatch(/domain-scoped/);
  });

  it('formats byte sizes as the console does', () => {
    expect(formatBytes(10737418240)).toBe('10 GB');
    expect(formatBytes(1.2 * 1024 ** 4)).toBe('1.2 TB');
    expect(formatBytes(512)).toBe('512 bytes');
    expect(formatBytes(150.4 * 1024 ** 2)).toBe('150 MB');
  });
});
