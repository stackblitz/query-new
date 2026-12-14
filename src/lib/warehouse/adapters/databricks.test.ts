import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { BodyTooLargeError, MAX_BODY_BYTES } from '@/lib/net/pinned-fetch';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { SqlRefusedError } from '../read-only';
import {
  createDatabricksAdapter,
  databricksErrorCode,
  databricksParams,
  databricksTableKind,
  databricksValueToJson,
  DatabricksError,
  DatabricksSettingsSchema,
  isDatabricksInputError,
  QueryTimeoutError,
  STATEMENT_TIMEOUT_CHECK_TTL_MS,
  StatementTimeoutChecks,
  warehouseIdFromHttpPath,
  type DatabricksSettings,
} from './databricks';

// Contract tests: the adapter against an in-process mock of the documented
// SQL Statement Execution API, warehouses API and OAuth token endpoint
// (docs.databricks.com/api/workspace/statementexecution). No Databricks
// account exists for this work; the shapes here are the docs', not a real
// workspace's.

const PAT = 'dapi-never-shown-0451';
const CLIENT_ID = 'sp-client-1234';
const CLIENT_SECRET = 'dose-never-shown-9876';
const WAREHOUSE = 'abc123def456';

type Row = (string | null)[];
interface Column {
  name: string;
  type_name: string;
}
/** What the mock does with a statement. */
interface Behaviour {
  columns?: Column[];
  rows?: Row[];
  chunkSize?: number;
  /** Polls before SUCCEEDED; the first answer is PENDING, then RUNNING. */
  polls?: number;
  /** PENDING or RUNNING forever. */
  forever?: 'PENDING' | 'RUNNING';
  error?: { error_code: string; message: string; sql_state?: string };
  http?: { status: number; body: string };
  /**
   * The result is bigger than the inline limit: with a byte_limit in the
   * request it is cut (manifest.truncated); without one the statement is
   * aborted, as the docs say for INLINE results over 25 MiB.
   */
  overInlineLimit?: boolean;
  /** What every status poll answers instead of the statement. */
  pollHttp?: { status: number; body: string };
  /** What result chunk requests answer instead of the chunk. */
  chunkHttp?: { status: number; body: string; contentType?: string };
}
interface Statement {
  id: string;
  body: Record<string, unknown>;
  state: string;
  polls: number;
  behaviour: Behaviour;
  chunks: Row[][];
  truncated: boolean;
}

class MockWorkspace {
  server!: Server;
  url = '';
  requests: { method: string; path: string; auth?: string; body?: unknown }[] = [];
  statements = new Map<string, Statement>();
  tokenCalls = 0;
  tokenExpiresIn = 3600;
  issued = new Set<string>();
  warehouse: { status: number; body: Record<string, unknown> } = { status: 200, body: { id: WAREHOUSE, name: 'Analytics', state: 'RUNNING', auto_stop_mins: 10 } };
  onStatement: (sql: string, params: { name: string; value?: string }[]) => Behaviour = () => ({});

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  stop() {
    return new Promise((resolve) => this.server.close(resolve));
  }

  reset() {
    this.requests = [];
    this.statements.clear();
    this.tokenCalls = 0;
    this.tokenExpiresIn = 3600;
    this.issued.clear();
    this.warehouse = { status: 200, body: { id: WAREHOUSE, name: 'Analytics', state: 'RUNNING', auto_stop_mins: 10 } };
    this.onStatement = () => ({});
  }

  statementRequests() {
    return this.requests.filter((r) => r.method === 'POST' && r.path === '/api/2.0/sql/statements');
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, body: unknown, contentType = 'application/json') => {
      res.writeHead(status, { 'content-type': contentType });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const isJson = req.headers['content-type'] === 'application/json';
    this.requests.push({ method: req.method ?? '', path, auth: req.headers.authorization, body: isJson ? JSON.parse(raw) : raw });

    if (req.method === 'POST' && path === '/oidc/v1/token') {
      this.tokenCalls++;
      const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
      if (req.headers.authorization !== expected || raw !== 'grant_type=client_credentials&scope=all-apis') {
        return send(401, { error: 'invalid_client', error_description: `Client authentication failed for ${req.headers.authorization}` });
      }
      const token = `oauth-access-${this.tokenCalls}-secretish`;
      this.issued.add(token);
      return send(200, { access_token: token, token_type: 'Bearer', expires_in: this.tokenExpiresIn });
    }
    const bearer = req.headers.authorization?.replace(/^Bearer /, '');
    if (bearer !== PAT && !this.issued.has(bearer ?? '')) {
      return send(401, { error_code: 'UNAUTHENTICATED', message: `Invalid access token ${bearer}` });
    }

    if (req.method === 'GET' && path === `/api/2.0/sql/warehouses/${WAREHOUSE}`) return send(this.warehouse.status, this.warehouse.body);
    if (path.startsWith('/api/2.0/sql/warehouses/')) return send(404, { error_code: 'RESOURCE_DOES_NOT_EXIST', message: 'no such warehouse' });

    if (req.method === 'POST' && path === '/api/2.0/sql/statements') {
      const body = JSON.parse(raw) as Record<string, unknown>;
      const behaviour = this.onStatement(String(body.statement), (body.parameters as { name: string; value?: string }[]) ?? []);
      if (behaviour.http) return send(behaviour.http.status, behaviour.http.body);
      const rowLimit = typeof body.row_limit === 'number' ? body.row_limit : Infinity;
      const all = behaviour.rows ?? [];
      const kept = all.slice(0, rowLimit);
      const size = behaviour.chunkSize ?? 2000;
      const chunks: Row[][] = [];
      for (let i = 0; i < kept.length; i += size) chunks.push(kept.slice(i, i + size));
      const id = `stmt-${this.statements.size + 1}`;
      const aborted = behaviour.overInlineLimit && typeof body.byte_limit !== 'number';
      const error = aborted ? { error_code: 'BAD_REQUEST', message: 'Inline byte limit exceeded. Statement produced more than 26214400 bytes of result data.' } : behaviour.error;
      const state = error ? 'FAILED' : behaviour.forever ?? (behaviour.polls ? 'PENDING' : 'SUCCEEDED');
      const s: Statement = { id, body, state, polls: 0, behaviour: { ...behaviour, error }, chunks, truncated: all.length > kept.length || Boolean(behaviour.overInlineLimit) };
      this.statements.set(id, s);
      return send(200, this.statementBody(s));
    }
    const m = /^\/api\/2\.0\/sql\/statements\/([^/]+)(\/cancel|\/result\/chunks\/(\d+))?$/.exec(path);
    const s = m && this.statements.get(m[1]);
    if (!m || !s) return send(404, { error_code: 'NOT_FOUND', message: 'no such statement' });
    if (m[2] === '/cancel') {
      s.state = 'CANCELED';
      return send(200, {});
    }
    if (m[3] !== undefined) {
      if (s.behaviour.chunkHttp) return send(s.behaviour.chunkHttp.status, s.behaviour.chunkHttp.body, s.behaviour.chunkHttp.contentType);
      const i = Number(m[3]);
      return send(200, { chunk_index: i, row_count: s.chunks[i].length, data_array: s.chunks[i], ...(i + 1 < s.chunks.length && { next_chunk_index: i + 1 }) });
    }
    if (s.behaviour.pollHttp) return send(s.behaviour.pollHttp.status, s.behaviour.pollHttp.body);
    if ((s.state === 'PENDING' || s.state === 'RUNNING') && !s.behaviour.forever) {
      s.polls++;
      s.state = s.polls >= (s.behaviour.polls ?? 0) ? 'SUCCEEDED' : 'RUNNING';
    }
    return send(200, this.statementBody(s));
  }

  private statementBody(s: Statement) {
    const body: Record<string, unknown> = { statement_id: s.id, status: { state: s.state, ...(s.state === 'FAILED' && { error: s.behaviour.error }) } };
    if (s.state === 'SUCCEEDED') {
      const columns = (s.behaviour.columns ?? []).map((c, position) => ({ ...c, type_text: c.type_name, position }));
      body.manifest = { format: 'JSON_ARRAY', schema: { column_count: columns.length, columns }, total_chunk_count: s.chunks.length, truncated: s.truncated };
      const first = s.chunks[0] ?? [];
      body.result = { chunk_index: 0, row_offset: 0, row_count: first.length, data_array: first, ...(s.chunks.length > 1 && { next_chunk_index: 1 }) };
    }
    return body;
  }
}

const mock = new MockWorkspace();
beforeAll(() => mock.start());
afterAll(() => mock.stop());
beforeEach(() => mock.reset());

const adapter = createDatabricksAdapter({ baseUrl: () => mock.url, pollIntervalMs: 10, hostGuard: ANY_HOST, statementTimeoutChecks: false });
const PAT_SECRETS = { token: PAT };
const OAUTH_SECRETS = { clientSecret: CLIENT_SECRET };
const RUN = { maxRows: 100, timeoutMs: 5_000 };
const SECRET_PATTERN = /dapi-never|dose-never|oauth-access/;

function settings(overrides: Record<string, unknown> = {}): DatabricksSettings {
  return DatabricksSettingsSchema.parse({
    host: 'dbc-1234abcd-5678.cloud.databricks.com',
    httpPath: `/sql/1.0/warehouses/${WAREHOUSE}`,
    catalog: 'main',
    schemas: ['marts', 'finance'],
    auth: { mode: 'pat', secretRef: 'secret:DATABRICKS_TOKEN' },
    ...overrides,
  });
}
const OAUTH = { auth: { mode: 'oauth-m2m', clientId: CLIENT_ID, secretRef: 'secret:DATABRICKS_SP_SECRET' } };

const col = (name: string, type_name: string): Column => ({ name, type_name });
const numbers = (n: number): Behaviour => ({ columns: [col('n', 'INT')], rows: Array.from({ length: n }, (_, i) => [String(i + 1)]) });

async function connect(overrides: Record<string, unknown> = {}, secrets: Record<string, string> = PAT_SECRETS) {
  return adapter.connect(settings(overrides), secrets);
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

describe('settings', () => {
  it('parses PAT and OAuth M2M settings and names their secrets', () => {
    expect(adapter.secretRefs(settings())).toEqual({ token: 'secret:DATABRICKS_TOKEN' });
    expect(adapter.secretRefs(settings(OAUTH))).toEqual({ clientSecret: 'secret:DATABRICKS_SP_SECRET' });
    expect(settings({ host: 'adb-123456789.12.azuredatabricks.net' }).host).toBe('adb-123456789.12.azuredatabricks.net');
  });

  it.each([
    ['a scheme in host', { host: 'https://dbc-1.cloud.databricks.com' }, 'without https://'],
    ['a path in host', { host: 'dbc-1.cloud.databricks.com/sql' }, 'without https://'],
    ['a cluster HTTP path', { httpPath: '/sql/protocolv1/o/123/0123-456789-abc' }, 'all-purpose cluster'],
    ['a bad warehouse id', { httpPath: '/sql/1.0/warehouses/XYZ!' }, 'SQL warehouse HTTP path'],
    ['no schemas', { schemas: [] }, ''],
    ['an inline secret', { auth: { mode: 'pat', secretRef: 'dapi123' } }, 'secret reference'],
    // The host is the config's choice: a deployment env var must never be sent there.
    ['an env: PAT ref', { auth: { mode: 'pat', secretRef: 'env:SNOWFLAKE_TOKEN' } }, 'secret:NAME'],
    ['an env: OAuth secret ref', { auth: { ...OAUTH.auth, secretRef: 'env:SNOWFLAKE_TOKEN' } }, 'secret:NAME'],
    ['OAuth without a client id', { auth: { mode: 'oauth-m2m', secretRef: 'secret:X' } }, ''],
    ['an unknown auth mode', { auth: { mode: 'password', secretRef: 'secret:X' } }, ''],
    ['an unknown field', { port: 443 }, ''],
  ])('refuses %s', (_, overrides, text) => {
    const result = DatabricksSettingsSchema.safeParse({ ...settings(), ...overrides });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(text);
  });

  it('reads the warehouse id from warehouse and legacy endpoint paths', () => {
    expect(warehouseIdFromHttpPath('/sql/1.0/warehouses/abc123')).toEqual({ id: 'abc123' });
    expect(warehouseIdFromHttpPath('/sql/1.0/endpoints/abc123/')).toEqual({ id: 'abc123' });
  });
});

describe('runQuery', () => {
  it('sends the documented request and returns typed, JSON-safe rows', async () => {
    mock.onStatement = () => ({
      columns: [col('order_id', 'INT'), col('amount', 'DECIMAL'), col('order_date', 'DATE'), col('tag', 'STRING'), col('big_id', 'LONG')],
      rows: [['1', '10.50', '2024-01-01', 'vip', '9007199254740993'], ['2', '21.00', '2024-01-02', null, '42']],
    });
    const client = await connect();
    const result = await client.runQuery('SELECT * FROM main.marts.fct_orders', { maxRows: 500, timeoutMs: 30_000 });
    expect(result.columns).toEqual(['order_id', 'amount', 'order_date', 'tag', 'big_id']);
    expect(result.rows).toEqual([
      { order_id: 1, amount: 10.5, order_date: '2024-01-01', tag: 'vip', big_id: '9007199254740993' },
      { order_id: 2, amount: 21, order_date: '2024-01-02', tag: null, big_id: 42 },
    ]);
    expect(result.truncated).toBe(false);
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.usage.bytesProcessed).toBeUndefined();
    expect(JSON.parse(JSON.stringify(result.rows))).toEqual(result.rows);
    const [request] = mock.statementRequests();
    expect(request.auth).toBe(`Bearer ${PAT}`);
    expect(request.body).toEqual({
      warehouse_id: WAREHOUSE,
      statement: 'SELECT * FROM main.marts.fct_orders',
      catalog: 'main',
      schema: 'marts',
      disposition: 'INLINE',
      format: 'JSON_ARRAY',
      row_limit: 501,
      byte_limit: 24 * 1024 * 1024,
      wait_timeout: '10s',
      on_wait_timeout: 'CONTINUE',
      query_tags: [{ key: 'app', value: 'query.new' }],
    });
  });

  it('keeps both values of SELECT a.id, b.id, the second as id_2', async () => {
    mock.onStatement = () => ({ columns: [col('id', 'INT'), col('id', 'BIGINT'), col('name', 'STRING')], rows: [['1', '9007199254740993', 'a'], ['2', null, 'b']] });
    const result = await (await connect()).runQuery('SELECT a.id, b.id, a.name FROM a LEFT JOIN b ON a.k = b.k', RUN);
    expect(result.columns).toEqual(['id', 'id_2', 'name']);
    expect(result.rows).toEqual([
      { id: 1, id_2: '9007199254740993', name: 'a' },
      { id: 2, id_2: null, name: 'b' },
    ]);
  });

  it('keeps wait_timeout under the deadline', async () => {
    mock.onStatement = () => numbers(1);
    const client = await connect();
    await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 7_000 });
    await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 3_000 });
    expect(mock.statementRequests().map((r) => (r.body as { wait_timeout: string }).wait_timeout)).toEqual(['5s', '0s']);
  });

  it('caps rows exactly: asks for maxRows + 1 and reports truncated only when more existed', async () => {
    mock.onStatement = () => numbers(3);
    const client = await connect();
    const capped = await client.runQuery('SELECT n FROM t', { ...RUN, maxRows: 2 });
    expect(capped.rows).toEqual([{ n: 1 }, { n: 2 }]);
    expect(capped.truncated).toBe(true);
    const exact = await client.runQuery('SELECT n FROM t', { ...RUN, maxRows: 3 });
    expect(exact.rows).toHaveLength(3);
    expect(exact.truncated).toBe(false);
    expect(mock.statementRequests().map((r) => (r.body as { row_limit: number }).row_limit)).toEqual([3, 4]);
  });

  it('sends a byte_limit under the 25 MiB inline cap, so a wide result comes back truncated instead of aborted', async () => {
    mock.onStatement = () => ({ ...numbers(2), overInlineLimit: true });
    const result = await (await connect()).runQuery('SELECT n FROM t', RUN);
    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect((mock.statementRequests()[0].body as { byte_limit: number }).byte_limit).toBeLessThan(25 * 1024 * 1024);
  });

  it('cancels a running statement when a poll fails, and rethrows that failure', async () => {
    mock.onStatement = () => ({ forever: 'RUNNING', pollHttp: { status: 503, body: JSON.stringify({ error_code: 'TEMPORARILY_UNAVAILABLE', message: 'try later' }) } });
    const error = await failure((await connect()).runQuery('SELECT slow FROM t', RUN));
    expect(error).toBeInstanceOf(DatabricksError);
    expect((error as DatabricksError).status).toBe(503);
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/2.0/sql/statements',
      'GET /api/2.0/sql/statements/stmt-1',
      'POST /api/2.0/sql/statements/stmt-1/cancel',
    ]);
  });

  it("refuses a 2xx body that isn't JSON instead of reading it as the last chunk", async () => {
    mock.onStatement = () => ({ ...numbers(5000), chunkHttp: { status: 200, body: '<html>proxy login</html>', contentType: 'text/html' } });
    const error = await failure((await connect()).runQuery('SELECT n FROM big', { ...RUN, maxRows: 4500 }));
    expect(error).toBeInstanceOf(DatabricksError);
    expect(error.message).toBe("Databricks returned HTTP 200 with a body that isn't JSON (a proxy in the way?).");
  });

  // JSON can run several times the 25 MiB the inline limit counts.
  it('reports a result over the body cap as too large, an input error that says to narrow the query', async () => {
    mock.onStatement = () => numbers(5000);
    // A chunk read as pinnedFetch errors one over MAX_BODY_BYTES.
    const overCap: typeof fetch = async (input, init) =>
      String(input).includes('/result/chunks/')
        ? new Response(new ReadableStream({ start: (controller) => controller.error(new BodyTooLargeError(MAX_BODY_BYTES)) }))
        : fetch(input, init);
    const big = createDatabricksAdapter({ baseUrl: () => mock.url, pollIntervalMs: 10, hostGuard: ANY_HOST, fetch: overCap });
    const error = await failure((await big.connect(settings(), PAT_SECRETS)).runQuery('SELECT n FROM big', { ...RUN, maxRows: 4500 }));
    expect(error).toBeInstanceOf(ResultTooLargeError);
    expect(error.message).toBe('The result is too large to read (over 256 MiB). Narrow the query: select fewer columns or rows, or aggregate.');
    expect(error.cause).toBeInstanceOf(BodyTooLargeError);
    expect(big.errorCode(error)).toBe('result-too-large');
    expect(big.isInputError(error)).toBe(true);
  });

  describe('the byte budget (maxBytes)', () => {
    it('drops an inline answer past the budget: cancels the body and reads no more of it', async () => {
      const source = { pulled: 0, cancelled: false };
      const encoder = new TextEncoder();
      // One huge cell in the POST's answer, never ending.
      const endless: typeof fetch = async (input, init) =>
        String(input).endsWith('/api/2.0/sql/statements')
          ? new Response(
              new ReadableStream({
                pull: (controller) => {
                  source.pulled++;
                  controller.enqueue(encoder.encode(source.pulled === 1 ? '{"statement_id":"stmt-1","status":{"state":"SUCCEEDED"},"result":{"data_array":[["' : 'x'.repeat(100)));
                },
                cancel: () => {
                  source.cancelled = true;
                },
              }),
            )
          : fetch(input, init);
      const huge = createDatabricksAdapter({ baseUrl: () => mock.url, pollIntervalMs: 10, hostGuard: ANY_HOST, fetch: endless, statementTimeoutChecks: false });
      const error = await failure((await huge.connect(settings(), PAT_SECRETS)).runQuery("SELECT repeat('x', 100000000)", { ...RUN, maxBytes: 1_000 }));
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect(error.message).toBe('The result is too large to read (over 1000 bytes). Narrow the query: select fewer columns or rows, or aggregate.');
      expect(source.pulled).toBeLessThan(20);
      expect(source.cancelled).toBe(true);
      expect(mock.requests).toEqual([]);
    });

    it('stops at the chunk that passes the budget and requests no later one', async () => {
      mock.onStatement = () => ({ ...numbers(5000), chunkSize: 100 });
      const client = await connect();
      const error = await failure(client.runQuery('SELECT n FROM big', { maxRows: 10_000, timeoutMs: 5_000, maxBytes: 5_000 }));
      expect(error).toBeInstanceOf(ResultTooLargeError);
      const chunkPaths = mock.requests.filter((r) => r.path.includes('/result/chunks/'));
      expect(chunkPaths.length).toBeGreaterThan(0);
      expect(chunkPaths.length).toBeLessThan(10);
      // SUCCEEDED already: nothing left to cancel.
      expect(mock.requests.some((r) => r.path.endsWith('/cancel'))).toBe(false);
      expect(adapter.errorCode(error)).toBe('result-too-large');
      expect(client.errorCode(error)).toBe('result-too-large');
      expect(adapter.isInputError(error)).toBe(true);
    });

    it('returns a multi-chunk result under the budget unchanged', async () => {
      mock.onStatement = () => ({ ...numbers(5000), chunkSize: 1000 });
      const client = await connect();
      const plain = await client.runQuery('SELECT n FROM big', { ...RUN, maxRows: 10_000 });
      const budgeted = await client.runQuery('SELECT n FROM big', { ...RUN, maxRows: 10_000, maxBytes: 1_000_000 });
      expect(budgeted).toEqual({ ...plain, usage: { ...plain.usage, durationMs: budgeted.usage.durationMs } });
      expect(budgeted.rows).toHaveLength(5000);
      expect(budgeted.truncated).toBe(false);
      expect(mock.requests.filter((r) => r.path.includes('/result/chunks/')).map((r) => r.path.split('/').pop())).toEqual(['1', '2', '3', '4', '1', '2', '3', '4']);
    });

    it('refuses an invalid budget before anything reaches the workspace', async () => {
      const client = await connect();
      await expect(client.runQuery('SELECT 1', { ...RUN, maxBytes: 0 })).rejects.toThrow('Invalid maxBytes: 0');
      expect(mock.requests).toHaveLength(0);
    });
  });

  it('walks next_chunk_index until the cap, and to the end when under it', async () => {
    mock.onStatement = () => numbers(5000);
    const client = await connect();
    const capped = await client.runQuery('SELECT n FROM big', { ...RUN, maxRows: 4500 });
    expect(capped.rows).toHaveLength(4500);
    expect(capped.rows[4499]).toEqual({ n: 4500 });
    expect(capped.truncated).toBe(true);
    const chunkPaths = mock.requests.filter((r) => r.path.includes('/result/chunks/')).map((r) => r.path.split('/').pop());
    expect(chunkPaths).toEqual(['1', '2']);
    const all = await client.runQuery('SELECT n FROM big', { ...RUN, maxRows: 10_000 });
    expect(all.rows).toHaveLength(5000);
    expect(all.truncated).toBe(false);
  });

  it('polls a PENDING then RUNNING statement until it succeeds', async () => {
    mock.onStatement = () => ({ ...numbers(3), polls: 3 });
    const result = await (await connect()).runQuery('SELECT n FROM t', RUN);
    expect(result.rows).toHaveLength(3);
    expect(mock.requests.filter((r) => r.method === 'GET' && /statements\/stmt-1$/.test(r.path))).toHaveLength(3);
  });

  it('cancels the statement at our deadline and reports a timeout, not an input error', async () => {
    mock.onStatement = () => ({ forever: 'RUNNING' });
    const error = await failure((await connect()).runQuery('SELECT slow FROM t', { ...RUN, timeoutMs: 200 }));
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error.message).toBe('Query timed out after 200ms');
    expect(adapter.errorCode(error)).toBe('timeout');
    expect(adapter.isInputError(error)).toBe(false);
    expect(mock.requests.some((r) => r.method === 'POST' && r.path === '/api/2.0/sql/statements/stmt-1/cancel')).toBe(true);
    expect(mock.statements.get('stmt-1')?.state).toBe('CANCELED');
  });

  it('says the warehouse was starting when the statement never left PENDING', async () => {
    mock.onStatement = () => ({ forever: 'PENDING' });
    const error = await failure((await connect()).runQuery('SELECT 1', { ...RUN, timeoutMs: 150 }));
    expect(error.message).toMatch(/SQL warehouse was starting/);
  });

  it('cancels on the caller signal; an already aborted signal sends nothing', async () => {
    mock.onStatement = () => ({ forever: 'RUNNING' });
    const client = await connect();
    const controller = new AbortController();
    const running = failure(client.runQuery('SELECT slow FROM t', { ...RUN, signal: controller.signal }));
    setTimeout(() => controller.abort(), 100);
    const error = await running;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect((error as QueryTimeoutError).reason).toBe('aborted');
    expect(mock.requests.some((r) => r.path.endsWith('/cancel'))).toBe(true);

    mock.reset();
    const aborted = await failure(client.runQuery('SELECT 1', { ...RUN, signal: AbortSignal.abort() }));
    expect(aborted).toBeInstanceOf(QueryTimeoutError);
    expect(mock.requests).toHaveLength(0);
  });

  it.each([
    'DELETE FROM main.marts.fct_orders',
    'SELECT 1; DROP TABLE t',
    'SELECT * FROM read_files("s3://bucket/x")',
    'OPTIMIZE main.marts.fct_orders',
  ])('never sends refused SQL: %s', async (sql) => {
    const client = await connect();
    const error = await failure(client.runQuery(sql, RUN));
    expect(error).toBeInstanceOf(SqlRefusedError);
    expect(adapter.errorCode(error)).toBe('refused');
    expect(adapter.isInputError(error)).toBe(true);
    expect(mock.requests).toHaveLength(0);
  });

  it('runs concurrent calls as independent statements', async () => {
    mock.onStatement = (sql) => ({ columns: [col('v', 'INT')], rows: [[/\d+/.exec(sql)![0]]], polls: Number(/\d+/.exec(sql)![0]) % 3 });
    const client = await connect();
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => client.runQuery(`SELECT ${i} AS v`, RUN)));
    expect(results.map((r) => r.rows[0].v)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(mock.statementRequests()).toHaveLength(6);
  });

  it('binds named parameters with types; refuses positional ones and arrays before sending', async () => {
    mock.onStatement = () => numbers(1);
    const client = await connect();
    await client.runQuery('SELECT n FROM t WHERE a = :a AND b = :b AND c = :c AND d = :d AND e = :e', {
      ...RUN,
      params: { a: 'x', b: 42, c: 1.5, d: true, e: null },
    });
    expect((mock.statementRequests()[0].body as { parameters: unknown }).parameters).toEqual([
      { name: 'a', value: 'x' },
      { name: 'b', value: '42', type: 'BIGINT' },
      { name: 'c', value: '1.5', type: 'DOUBLE' },
      { name: 'd', value: 'true', type: 'BOOLEAN' },
      { name: 'e' },
    ]);
    mock.reset();
    await expect(client.runQuery('SELECT 1', { ...RUN, params: [1] })).rejects.toThrow(/named parameters/);
    await expect(client.runQuery('SELECT 1', { ...RUN, params: { ids: [1, 2] } })).rejects.toThrow(/array/);
    expect(() => databricksParams({ 'bad-name': 1 })).toThrow(/Invalid parameter name/);
    expect(mock.requests).toHaveLength(0);
  });

  it('reports a FAILED statement with its SQLSTATE as an input error', async () => {
    mock.onStatement = () => ({
      error: { error_code: 'BAD_REQUEST', message: '[TABLE_OR_VIEW_NOT_FOUND] The table or view `nonexistent` cannot be found.', sql_state: '42P01' },
    });
    const client = await connect();
    const error = await failure(client.runQuery('SELECT * FROM nonexistent', RUN));
    expect(error).toBeInstanceOf(DatabricksError);
    expect(error.message).toContain('[TABLE_OR_VIEW_NOT_FOUND]');
    expect(adapter.errorCode(error)).toBe('SQLSTATE 42P01');
    // What query history records for it: the client's own code.
    expect(client.errorCode(error)).toBe('SQLSTATE 42P01');
    expect(adapter.isInputError(error)).toBe(true);
  });

  it('classifies a BAD_REQUEST with a SQL error class but no SQLSTATE as an input error', async () => {
    mock.onStatement = () => ({ error: { error_code: 'BAD_REQUEST', message: '[UNRESOLVED_COLUMN.WITH_SUGGESTION] A column `x` cannot be resolved.' } });
    const error = await failure((await connect()).runQuery('SELECT x FROM t', RUN));
    expect(adapter.errorCode(error)).toBe('error_code BAD_REQUEST');
    expect(adapter.isInputError(error)).toBe(true);
  });

  it.each([
    [429, JSON.stringify({ error_code: 'RESOURCE_EXHAUSTED', message: 'Too many requests' }), 'error_code RESOURCE_EXHAUSTED'],
    [503, JSON.stringify({ error_code: 'TEMPORARILY_UNAVAILABLE', message: 'try later' }), 'error_code TEMPORARILY_UNAVAILABLE'],
    [502, '<html>Bad gateway</html>', 'http 502'],
    [403, JSON.stringify({ error_code: 'PERMISSION_DENIED', message: 'no CAN USE on the warehouse' }), 'error_code PERMISSION_DENIED'],
  ])('classifies HTTP %i as an engine error', async (status, body, code) => {
    mock.onStatement = () => ({ http: { status, body } });
    const error = await failure((await connect()).runQuery('SELECT 1', RUN));
    expect(adapter.errorCode(error)).toBe(code);
    expect(adapter.isInputError(error)).toBe(false);
  });

  it("rejects a bad token without echoing it, and doesn't call it an input error", async () => {
    const error = await failure((await connect({}, { token: 'dapi-wrong-token-7777' })).runQuery('SELECT 1', RUN));
    expect(adapter.errorCode(error)).toBe('error_code UNAUTHENTICATED');
    expect(adapter.isInputError(error)).toBe(false);
    expect(error.message).toContain('[redacted]');
    expect(JSON.stringify({ message: error.message, error })).not.toContain('dapi-wrong-token-7777');
  });

  it('refuses after close', async () => {
    const client = await connect();
    await client.close();
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toThrow(/closed/);
  });
});

describe('values', () => {
  it.each([
    ['TINYINT', '7', 7],
    ['BYTE', '-7', -7],
    ['SMALLINT', '300', 300],
    ['SHORT', '300', 300],
    ['INT', '2147483647', 2147483647],
    ['FLOAT', '1.5', 1.5],
    ['DOUBLE', '-2.25E10', -22500000000],
    ['DOUBLE', 'NaN', 'NaN'],
    ['DOUBLE', 'Infinity', 'Infinity'],
    ['LONG', '9007199254740991', 9007199254740991],
    ['BIGINT', '9007199254740993', '9007199254740993'],
    ['DECIMAL', '12.30', 12.3],
    ['DECIMAL', '12345678901234567890.123456789', '12345678901234567890.123456789'],
    ['BOOLEAN', 'true', true],
    ['BOOLEAN', 'false', false],
    ['DATE', '2024-02-29', '2024-02-29'],
    ['TIMESTAMP', '2024-01-15 23:30:00.123456', '2024-01-15T23:30:00.123456'],
    ['TIMESTAMP', '2024-01-15T23:30:00.000Z', '2024-01-15T23:30:00.000Z'],
    ['TIMESTAMP_NTZ', '2024-01-15 23:30:00', '2024-01-15T23:30:00'],
    ['STRING', 'héllo', 'héllo'],
    ['CHAR', 'ab', 'ab'],
    ['BINARY', 'AQID', 'AQID'],
    ['INTERVAL', '1 02:03:04.000000000', '1 02:03:04.000000000'],
    ['ARRAY', '[1,2,3]', [1, 2, 3]],
    ['ARRAY', '[9007199254740993]', '[9007199254740993]'],
    ['MAP', '{"a":1,"b":null}', { a: 1, b: null }],
    ['STRUCT', '{"id":"7","tags":["x"],"price":1.25}', { id: '7', tags: ['x'], price: 1.25 }],
    ['STRUCT', '{not json', '{not json'],
    ['NULL', 'anything', null],
    ['USER_DEFINED_TYPE', 'raw', 'raw'],
  ])('%s %j', (type, text, expected) => {
    expect(databricksValueToJson(type, text)).toEqual(expected);
  });

  it('maps null of any type to null', () => {
    expect(databricksValueToJson('INT', null)).toBeNull();
    expect(databricksValueToJson('STRUCT', null)).toBeNull();
  });
});

const TABLES: Row[] = [
  ['marts', 'fct_orders', 'MANAGED', 'One row per order'],
  ['marts', 'raw_events', 'EXTERNAL', null],
  ['marts', 'v_revenue', 'VIEW', 'Revenue by day'],
  ['marts', 'mv_ltv', 'MATERIALIZED_VIEW', null],
  ['finance', 'st_payments', 'STREAMING_TABLE', null],
  ['finance', 'pg_ledger', 'FOREIGN', 'Ledger from Postgres'],
  ['finance', 'odd', 'METRIC_VIEW', null],
];

describe('introspection', () => {
  it('lists tables in the configured schemas, binding each schema', async () => {
    let seen: { sql: string; params: unknown } | undefined;
    mock.onStatement = (sql, params) => {
      seen = { sql, params };
      return { columns: [col('table_schema', 'STRING'), col('table_name', 'STRING'), col('table_type', 'STRING'), col('comment', 'STRING')], rows: TABLES };
    };
    const tables = await (await connect({ schemas: ['Marts', 'finance'] })).listTables();
    expect(seen?.sql).toContain('FROM `main`.information_schema.tables WHERE table_schema IN (:s0, :s1)');
    expect(seen?.params).toEqual([{ name: 's0', value: 'marts' }, { name: 's1', value: 'finance' }]);
    expect((mock.statementRequests()[0].body as { row_limit: number }).row_limit).toBe(10_001);
    expect(tables.map((t) => [t.name, t.kind])).toEqual([
      ['fct_orders', 'TABLE'],
      ['raw_events', 'EXTERNAL_TABLE'],
      ['v_revenue', 'VIEW'],
      ['mv_ltv', 'MATERIALIZED_VIEW'],
      ['st_payments', 'TABLE'],
      ['pg_ledger', 'FOREIGN_TABLE'],
      ['odd', 'OTHER'],
    ]);
    expect(tables[0]).toEqual({ catalog: 'main', schema: 'marts', name: 'fct_orders', kind: 'TABLE', rowEstimate: null, description: 'One row per order' });
  });

  it('filters by schema and pattern, and sends nothing for schemas outside the scope', async () => {
    mock.onStatement = () => ({ columns: [col('table_schema', 'STRING'), col('table_name', 'STRING'), col('table_type', 'STRING'), col('comment', 'STRING')], rows: TABLES });
    const client = await connect();
    expect((await client.listTables({ pattern: '%revenue%' })).map((t) => t.name)).toEqual(['v_revenue']);
    expect((await client.listTables({ pattern: '%postgres%' })).map((t) => t.name)).toEqual(['pg_ledger']);
    mock.reset();
    expect(await client.listTables({ schemas: ['staging'] })).toEqual([]);
    expect(mock.requests).toHaveLength(0);
  });

  it("lists every schema of the configured catalog, configured or not, with its table count, but information_schema", async () => {
    let seen: { sql: string; params: unknown } | undefined;
    mock.onStatement = (sql, params) => {
      seen = { sql, params };
      return { columns: [col('schema_name', 'STRING'), col('table_count', 'BIGINT')], rows: [['default', '0'], ['finance', '3'], ['marts', '4'], ['staging', '12']] };
    };
    const schemas = await (await connect({ catalog: 'prod' })).listSchemas();
    expect(schemas).toEqual({ schemas: [
      { catalog: 'prod', name: 'default', tableCount: 0 },
      { catalog: 'prod', name: 'finance', tableCount: 3 },
      { catalog: 'prod', name: 'marts', tableCount: 4 },
      { catalog: 'prod', name: 'staging', tableCount: 12 },
    ], complete: true });
    // Only the configured catalog's information_schema, and no schema bound: not limited to the configured ones.
    expect(seen?.sql).toContain('FROM `prod`.information_schema.schemata s LEFT JOIN `prod`.information_schema.tables t');
    expect(seen?.sql).toContain("WHERE s.schema_name <> 'information_schema'");
    expect(seen?.params).toEqual([]);
  });

  it('throws rather than return a schema list cut at 10,000 rows, naming schemas, not the configured ones', async () => {
    const rows: Row[] = Array.from({ length: 10_001 }, (_, i) => [`s${String(i).padStart(5, '0')}`, '0']);
    mock.onStatement = () => ({ columns: [col('schema_name', 'STRING'), col('table_count', 'BIGINT')], rows });
    await expect((await connect({ catalog: 'prod' })).listSchemas()).rejects.toMatchObject({
      name: 'ListingTooLargeError',
      message: "More than 10,000 schemas in prod: an incomplete list isn't returned.",
    });
  });

  it('cancels the statement when the caller signal aborts a listSchemas', async () => {
    mock.onStatement = () => ({ forever: 'RUNNING' });
    const controller = new AbortController();
    const running = failure((await connect()).listSchemas({ timeoutMs: 60_000, signal: controller.signal }));
    setTimeout(() => controller.abort(), 100);
    expect(await running).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(mock.statements.get('stmt-1')?.state).toBe('CANCELED');
  });

  it('describes a table: columns, kind and comment', async () => {
    mock.onStatement = (sql) =>
      sql.includes('information_schema.columns')
        ? {
            columns: [col('column_name', 'STRING'), col('full_data_type', 'STRING'), col('is_nullable', 'STRING'), col('column_default', 'STRING'), col('comment', 'STRING')],
            rows: [['order_id', 'bigint', 'NO', null, null], ['amount', 'decimal(12,2)', 'YES', '0', 'USD'], ['tags', 'array<string>', 'YES', null, null]],
          }
        : { columns: [col('table_type', 'STRING'), col('comment', 'STRING')], rows: [['MANAGED', 'One row per order']] };
    const description = await (await connect()).describeTable({ schema: 'marts', name: 'fct_orders' });
    expect(description).toEqual({
      table: { catalog: 'main', schema: 'marts', name: 'fct_orders' },
      kind: 'TABLE',
      description: 'One row per order',
      columns: [
        { name: 'order_id', type: 'bigint', nullable: false, defaultValue: null, comment: null },
        { name: 'amount', type: 'decimal(12,2)', nullable: true, defaultValue: '0', comment: 'USD' },
        { name: 'tags', type: 'array<string>', nullable: true, defaultValue: null, comment: null },
      ],
    });
    const params = mock.statementRequests().map((r) => (r.body as { parameters: unknown }).parameters);
    expect(params).toEqual([
      [{ name: 'schema', value: 'marts' }, { name: 'table', value: 'fct_orders' }],
      [{ name: 'schema', value: 'marts' }, { name: 'table', value: 'fct_orders' }],
    ]);
  });

  it('says not found for tables outside the scope (without asking) and for missing ones', async () => {
    const client = await connect();
    await expect(client.describeTable({ schema: 'staging', name: 'x' })).rejects.toThrow(/not found \(or not visible/);
    await expect(client.describeTable({ catalog: 'other', schema: 'marts', name: 'x' })).rejects.toThrow(/not found/);
    // Our words naming only what it was given and the configured catalog: the agent tool passes it on as it is.
    await expect(client.describeTable({ schema: 'staging', name: 'x' })).rejects.toBeInstanceOf(ObjectNameError);
    expect(mock.requests).toHaveLength(0);
    mock.onStatement = () => ({ columns: [col('column_name', 'STRING')], rows: [] });
    await expect(client.describeTable({ schema: 'marts', name: 'nope' })).rejects.toThrow(/main\.marts\.nope not found/);
    await expect(client.describeTable({ schema: 'marts', name: 'nope' })).rejects.toBeInstanceOf(ObjectNameError);
  });

  it('throws rather than return a table list cut at 10,000 rows', async () => {
    const rows: Row[] = Array.from({ length: 10_001 }, (_, i) => ['marts', `t${String(i).padStart(5, '0')}`, 'MANAGED', null]);
    mock.onStatement = () => ({ columns: [col('table_schema', 'STRING'), col('table_name', 'STRING'), col('table_type', 'STRING'), col('comment', 'STRING')], rows });
    // A ListingTooLargeError, which the agent's tools hand on as it is.
    await expect((await connect()).listTables({ pattern: 't10000' })).rejects.toMatchObject({
      name: 'ListingTooLargeError',
      message: "More than 10,000 tables in main.marts, main.finance: an incomplete list isn't returned. Configure fewer schemas.",
    });
  });

  it('cancels the statement when the caller signal aborts a listTables with a longer deadline', async () => {
    mock.onStatement = () => ({ forever: 'RUNNING' });
    const controller = new AbortController();
    const running = failure((await connect()).listTables({}, { timeoutMs: 60_000, signal: controller.signal }));
    setTimeout(() => controller.abort(), 100);
    const error = await running;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect((error as QueryTimeoutError).reason).toBe('aborted');
    expect(mock.requests.some((r) => r.method === 'POST' && r.path === '/api/2.0/sql/statements/stmt-1/cancel')).toBe(true);
    expect(mock.statements.get('stmt-1')?.state).toBe('CANCELED');
  });

  it("describeTable uses the caller's timeoutMs, and cancels both statements", async () => {
    mock.onStatement = () => ({ forever: 'RUNNING' });
    const error = await failure((await connect()).describeTable({ schema: 'marts', name: 'fct_orders' }, { timeoutMs: 200 }));
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect((error as QueryTimeoutError).reason).toBe('timeout');
    expect(error.message).toBe('Query timed out after 200ms');
    await vi.waitFor(() => expect(mock.requests.filter((r) => r.path.endsWith('/cancel'))).toHaveLength(2));
  });

  it('keeps the unguarded introspection path off the client', async () => {
    const client = await connect();
    // @ts-expect-error private: only runQuery (guarded) takes SQL from outside
    expect(client.internalQuery).toBeUndefined();
    // @ts-expect-error private
    void client.api;
    // @ts-expect-error private
    void client.introspect;
  });

  it('maps table types case-insensitively', () => {
    expect(databricksTableKind('managed')).toBe('TABLE');
    expect(databricksTableKind(null)).toBe('OTHER');
  });
});

describe('OAuth M2M', () => {
  it('gets a token with Basic auth, shares it between concurrent calls and caches it', async () => {
    mock.onStatement = () => numbers(1);
    const client = await connect(OAUTH, OAUTH_SECRETS);
    await Promise.all([1, 2, 3].map(() => client.runQuery('SELECT n FROM t', RUN)));
    await client.runQuery('SELECT n FROM t', RUN);
    expect(mock.tokenCalls).toBe(1);
    expect(mock.statementRequests().every((r) => r.auth === 'Bearer oauth-access-1-secretish')).toBe(true);
  });

  it('gets a new token once the cached one is within a minute of expiring', async () => {
    mock.tokenExpiresIn = 60;
    mock.onStatement = () => numbers(1);
    const client = await connect(OAUTH, OAUTH_SECRETS);
    await client.runQuery('SELECT n FROM t', RUN);
    await client.runQuery('SELECT n FROM t', RUN);
    expect(mock.tokenCalls).toBe(3);
  });

  it('gets a new token and retries once when a token is rejected', async () => {
    mock.onStatement = () => numbers(1);
    const client = await connect(OAUTH, OAUTH_SECRETS);
    mock.issued.clear();
    expect((await client.runQuery('SELECT n FROM t', RUN)).rows).toEqual([{ n: 1 }]);
    expect(mock.tokenCalls).toBe(2);
  });

  it('says plainly when the client id or secret is rejected, without the secret', async () => {
    const error = await failure(connect(OAUTH, { clientSecret: 'dose-never-shown-wrong' }));
    expect(error.message).toBe("The service principal's client id or secret was rejected.");
    expect(JSON.stringify({ m: error.message, error })).not.toMatch(/never-shown/);
  });
});

// /api/health's check, which must not start a stopped warehouse.
describe('ping', () => {
  it.each(['RUNNING', 'STOPPED', 'STOPPING', 'STARTING'])('reads a %s warehouse from the warehouses API and sends no statement', async (state) => {
    mock.warehouse = { status: 200, body: { id: WAREHOUSE, name: 'Analytics', state } };
    const client = await connect();
    await client.ping({ timeoutMs: 5_000 });
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /api/2.0/sql/warehouses/${WAREHOUSE}`]);
    expect(mock.requests[0].auth).toBe(`Bearer ${PAT}`);
  });

  it.each(['DELETED', 'DELETING'])('rejects a %s warehouse', async (state) => {
    mock.warehouse = { status: 200, body: { id: WAREHOUSE, state } };
    const client = await connect();
    const error = await failure(client.ping({ timeoutMs: 5_000 }));
    expect(error).toBeInstanceOf(DatabricksError);
    expect(error.message).toBe(`SQL warehouse ${WAREHOUSE} is ${state.toLowerCase()}.`);
    expect(mock.statementRequests()).toEqual([]);
  });

  it.each([
    ['STOPPED', { status: 'HEALTHY' }],
    ['RUNNING', { status: 'DEGRADED', summary: 'slow' }],
    ['STOPPED', undefined],
  ])('accepts a %s warehouse with health %j', async (state, health) => {
    mock.warehouse = { status: 200, body: { id: WAREHOUSE, state, ...(health && { health }) } };
    const client = await connect();
    await client.ping({ timeoutMs: 5_000 });
    expect(mock.statementRequests()).toEqual([]);
  });

  it.each(['STARTING', 'STOPPED', 'RUNNING'])('rejects a %s warehouse whose health is FAILED, without its failure details', async (state) => {
    mock.warehouse = { status: 200, body: { id: WAREHOUSE, state, health: { status: 'FAILED', summary: 'no instances', failure_reason: { code: 'AWS_AUTHORIZATION_FAILURE', type: 'CLIENT_ERROR' } } } };
    const client = await connect();
    const error = await failure(client.ping({ timeoutMs: 5_000 }));
    expect(error).toBeInstanceOf(DatabricksError);
    expect(error.message).toBe(`SQL warehouse ${WAREHOUSE} has failed: its clusters could not be brought up.`);
    expect(error.message).not.toMatch(/AWS_AUTHORIZATION_FAILURE|no instances/);
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /api/2.0/sql/warehouses/${WAREHOUSE}`]);
  });

  it('rejects a refused token, without the token', async () => {
    mock.warehouse = { status: 403, body: { error_code: 'PERMISSION_DENIED', message: 'no CAN USE' } };
    const client = await connect();
    const error = await failure(client.ping({ timeoutMs: 5_000 }));
    expect(error).toMatchObject({ status: 403 });
    expect(JSON.stringify({ m: error.message, error })).not.toMatch(SECRET_PATTERN);
    expect(mock.statementRequests()).toEqual([]);
  });

  it('with OAuth, reuses the token connect() got', async () => {
    const client = await connect(OAUTH, OAUTH_SECRETS);
    await client.ping({ timeoutMs: 5_000 });
    expect(mock.tokenCalls).toBe(1);
    expect(mock.requests.filter((r) => r.path.startsWith('/api/2.0/sql/warehouses/')).map((r) => r.auth)).toEqual(['Bearer oauth-access-1-secretish', 'Bearer oauth-access-1-secretish']);
    expect(mock.statementRequests()).toEqual([]);
  });

  it('stops at its signal', async () => {
    const client = await connect();
    const controller = new AbortController();
    controller.abort(new Error('health gave up'));
    await expect(client.ping({ timeoutMs: 5_000, signal: controller.signal })).rejects.toThrow();
    expect(mock.requests).toEqual([]);
  });

  it('refuses a closed client', async () => {
    const client = await connect();
    await client.close();
    await expect(client.ping({ timeoutMs: 5_000 })).rejects.toThrow('closed');
  });
});

// test() reads STATEMENT_TIMEOUT only when a connection is set up; connections read it again after their first statement, once per warehouse per hour.
describe('STATEMENT_TIMEOUT on every connection', () => {
  // The shared adapter turns the check off so the request counts above stay exact; each test here gets its own cache and clock.
  let clock: number;
  let checks: StatementTimeoutChecks;
  let checking: ReturnType<typeof createDatabricksAdapter>;
  const adapterWith = (cache: StatementTimeoutChecks) => createDatabricksAdapter({ baseUrl: () => mock.url, pollIntervalMs: 10, hostGuard: ANY_HOST, statementTimeoutChecks: cache });
  beforeEach(() => {
    clock = 0;
    checks = new StatementTimeoutChecks(STATEMENT_TIMEOUT_CHECK_TTL_MS, () => clock);
    checking = adapterWith(checks);
  });
  const HOST = 'dbc-1234abcd-5678';
  const sets = () => mock.statementRequests().filter((r) => (r.body as { statement: string }).statement === 'SET STATEMENT_TIMEOUT');
  const value = (seconds: string): Behaviour => ({ columns: [col('key', 'STRING'), col('value', 'STRING')], rows: [['STATEMENT_TIMEOUT', seconds]] });
  function answer(timeout: string | Behaviour, query: Behaviour = numbers(1)) {
    mock.onStatement = (sql) => (sql === 'SET STATEMENT_TIMEOUT' ? (typeof timeout === 'string' ? value(timeout) : timeout) : query);
  }
  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  const warning = (what: string, upTo: string) =>
    `[databricks] SQL warehouse ${WAREHOUSE}: STATEMENT_TIMEOUT is ${what}, longer than query.new's longest time limit (30 minutes). The Statement Execution API can't carry a limit with the statement, so one left running when query.new's server stops (a deploy or a crash) runs, and bills, for up to ${upTo}. Set STATEMENT_TIMEOUT to 1800 seconds on the warehouse or the workspace; Test connection shows how.`;

  it.each([
    ['7200', '2 hours', '2 hours'],
    ['1801', '1801 seconds', '1801 seconds'],
    ['172800', "Databricks' default, 2 days", '2 days'],
    ['0', "Databricks' default, 2 days", '2 days'],
  ])('warns exactly once per connection at %s seconds, with no secret or host', async (seconds, what, upTo) => {
    answer(seconds);
    for (const [overrides, secrets] of [[{}, PAT_SECRETS], [OAUTH, OAUTH_SECRETS]] as const) {
      // A cache of its own each, so both auth modes read.
      const client = await adapterWith(new StatementTimeoutChecks()).connect(settings(overrides), secrets);
      await Promise.all([client.runQuery('SELECT 1', RUN), client.runQuery('SELECT 2', RUN)]);
      await client.runQuery('SELECT 3', RUN);
      await client.listTables();
      await client.statementTimeoutChecked;
      await client.close();
    }
    expect(sets()).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [message] of warn.mock.calls) {
      expect(message).toBe(warning(what, upTo));
      expect(message).not.toMatch(SECRET_PATTERN);
      expect(message).not.toContain(HOST);
    }
  });

  it.each(['1800', '600'])('says nothing at %s seconds', async (seconds) => {
    answer(seconds);
    const client = await checking.connect(settings(), PAT_SECRETS);
    await client.runQuery('SELECT 1', RUN);
    await client.statementTimeoutChecked;
    expect(sets()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads it after the first statement, never on connect, ping or a failed query', async () => {
    answer('7200', { error: { error_code: 'UNAUTHENTICATED', message: 'no' } });
    const client = await checking.connect(settings(), PAT_SECRETS);
    await client.ping({ timeoutMs: 5_000 });
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toBeInstanceOf(DatabricksError);
    expect(sets()).toHaveLength(0);
    expect(client.statementTimeoutChecked).toBeUndefined();
    mock.onStatement = (sql) => (sql === 'SET STATEMENT_TIMEOUT' ? value('7200') : numbers(1));
    await client.runQuery('SELECT 1', RUN);
    await client.statementTimeoutChecked;
    expect(sets()).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('warns once with the error code, and no secret, when SET fails; queries still succeed', async () => {
    answer({ error: { error_code: 'BAD_REQUEST', message: `[UNSUPPORTED] no ${PAT} at ${HOST}`, sql_state: '0A000' } });
    const client = await checking.connect(settings(), PAT_SECRETS);
    await client.runQuery('SELECT 1', RUN);
    await client.statementTimeoutChecked;
    await expect(client.runQuery('SELECT 2', RUN)).resolves.toMatchObject({ rows: [{ n: 1 }] });
    expect(sets()).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toBe(
      `[databricks] SQL warehouse ${WAREHOUSE}: STATEMENT_TIMEOUT not read (SQLSTATE 0A000); if none is set on the warehouse or the workspace, a statement left running when query.new's server stops (a deploy or a crash) runs for up to 2 days, Databricks' default.`,
    );
    expect(warn.mock.calls[0][0]).not.toMatch(SECRET_PATTERN);
    expect(warn.mock.calls[0][0]).not.toContain(HOST);
  });

  it("warns when the value isn't a whole number of seconds", async () => {
    answer('soon');
    const client = await checking.connect(settings(), PAT_SECRETS);
    await client.runQuery('SELECT 1', RUN);
    await client.statementTimeoutChecked;
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/^\[databricks\] SQL warehouse abc123def456: STATEMENT_TIMEOUT was read, but isn't a whole number of seconds; /);
  });

  async function runOn(overrides: Record<string, unknown> = {}, secrets: Record<string, string> = PAT_SECRETS) {
    const client = await checking.connect(settings(overrides), secrets);
    await client.runQuery('SELECT 1', RUN);
    await client.statementTimeoutChecked;
    await client.close();
    return client;
  }

  it('reads and warns once per warehouse per hour across connections, whatever their credentials', async () => {
    answer('7200');
    const first = await runOn();
    await runOn(OAUTH, OAUTH_SECRETS);
    clock += STATEMENT_TIMEOUT_CHECK_TTL_MS - 1;
    const third = await runOn();
    expect(first.statementTimeoutChecked).toBeDefined();
    expect(third.statementTimeoutChecked).toBeUndefined();
    expect(sets()).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();

    clock += 1;
    await runOn();
    expect(sets()).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toBe(warn.mock.calls[0][0]);
  });

  it('starts one read for concurrent connections to the same warehouse', async () => {
    answer('7200');
    const clients = await Promise.all([1, 2, 3].map(() => checking.connect(settings(), PAT_SECRETS)));
    await Promise.all(clients.map((c) => c.runQuery('SELECT 1', RUN)));
    await Promise.all(clients.map((c) => c.statementTimeoutChecked));
    expect(sets()).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('reads each warehouse, and each workspace host, on its own', async () => {
    answer('7200');
    await runOn();
    await runOn({ httpPath: '/sql/1.0/warehouses/0123456789abcdef' });
    await runOn({ host: 'adb-123456789.12.azuredatabricks.net' });
    // Host names are case-insensitive: the same warehouse.
    await runOn({ host: 'DBC-1234ABCD-5678.cloud.databricks.com' });
    expect(sets()).toHaveLength(3);
    expect(warn.mock.calls.map(([message]) => String(message).split(':')[0])).toEqual([
      `[databricks] SQL warehouse ${WAREHOUSE}`,
      '[databricks] SQL warehouse 0123456789abcdef',
      `[databricks] SQL warehouse ${WAREHOUSE}`,
    ]);
  });

  it("doesn't retry a failed read, or warn again, within the hour", async () => {
    answer({ error: { error_code: 'BAD_REQUEST', message: 'no', sql_state: '0A000' } });
    await runOn();
    await runOn();
    expect(sets()).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    clock += STATEMENT_TIMEOUT_CHECK_TTL_MS;
    await runOn();
    expect(sets()).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keys the cache by host and warehouse id only, never a secret', async () => {
    const keys: string[] = [];
    const recording = new (class extends StatementTimeoutChecks {
      claim(key: string) {
        keys.push(key);
        return super.claim(key);
      }
    })();
    answer('1800');
    for (const [overrides, secrets] of [[{}, PAT_SECRETS], [OAUTH, OAUTH_SECRETS]] as const) {
      const client = await adapterWith(recording).connect(settings(overrides), secrets);
      await client.runQuery('SELECT 1', RUN);
      await client.runQuery('SELECT 2', RUN);
      await client.statementTimeoutChecked;
    }
    // One ask per connection, not per statement.
    expect(keys).toEqual([`dbc-1234abcd-5678.cloud.databricks.com/${WAREHOUSE}`, `dbc-1234abcd-5678.cloud.databricks.com/${WAREHOUSE}`]);
  });

  it('forgets warehouses whose read is past the TTL', () => {
    const cache = new StatementTimeoutChecks(1_000, () => clock);
    expect(cache.claim('a')).toBe(true);
    expect(cache.claim('a')).toBe(false);
    clock = 999;
    expect(cache.claim('b')).toBe(true);
    expect(cache.claim('a')).toBe(false);
    clock = 1_000;
    expect(cache.claim('a')).toBe(true);
    expect(cache.claim('b')).toBe(false);
    clock = 1_999;
    expect(cache.claim('b')).toBe(true);
  });

  it('keeps no query waiting on a SET that hangs', async () => {
    answer({ ...value('7200'), forever: 'RUNNING' });
    const client = await checking.connect(settings(), PAT_SECRETS);
    await client.runQuery('SELECT 1', RUN);
    await vi.waitFor(() => expect(sets()).toHaveLength(1));
    await expect(client.runQuery('SELECT 2', RUN)).resolves.toMatchObject({ rows: [{ n: 1 }] });
    const set = [...mock.statements.values()].find((s) => s.body.statement === 'SET STATEMENT_TIMEOUT')!;
    expect(set.state).toBe('RUNNING');
    expect(warn).not.toHaveBeenCalled();
    // Let it finish, so it doesn't poll past the test.
    set.behaviour = { ...set.behaviour, forever: undefined };
    await client.statementTimeoutChecked;
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('test()', () => {
  const PRIVILEGES = { catalog: [] as Row[], schema: [] as Row[], table: [] as Row[], owned: [] as Row[], ownedCatalog: [] as Row[], ownedTables: [] as Row[] };

  function workspace(overrides: Partial<typeof PRIVILEGES> & { schemata?: Row[]; currentUser?: Behaviour; statementTimeout?: string | Behaviour } = {}) {
    const p = { ...PRIVILEGES, ...overrides };
    mock.onStatement = (sql, params) => {
      // Like information_schema: catalog names in lower case, and the SQL's privilege_type filter applied.
      const catalogParam = params.find((x) => x.name === 'catalog')?.value;
      const ofCatalog = (rows: Row[]) => (catalogParam === undefined || catalogParam === 'main' ? rows : []);
      const excluded = [.../privilege_type NOT IN \(([^)]*)\)/.exec(sql)?.[1].matchAll(/'([^']*)'/g) ?? []].map((x) => x[1]);
      const granted = (rows: Row[], at: number) => rows.filter((r) => !excluded.includes(String(r[at])));
      if (sql.includes('current_user() AS user')) return overrides.currentUser ?? { columns: [col('user', 'STRING'), col('catalog', 'STRING')], rows: [['sp-uuid-1', 'main']] };
      // SET with only a key answers its value in effect, as key and value columns.
      if (sql === 'SET STATEMENT_TIMEOUT') {
        const answer = overrides.statementTimeout ?? '1800';
        return typeof answer === 'string' ? { columns: [col('key', 'STRING'), col('value', 'STRING')], rows: [['STATEMENT_TIMEOUT', answer]] } : answer;
      }
      if (sql.includes('schema_owner')) return { columns: [col('schema_name', 'STRING')], rows: p.owned };
      if (sql.includes('catalog_owner')) return { columns: [col('catalog_name', 'STRING')], rows: ofCatalog(p.ownedCatalog) };
      if (sql.includes('table_owner')) return { columns: [col('table_schema', 'STRING'), col('table_name', 'STRING'), col('table_type', 'STRING')], rows: p.ownedTables };
      if (sql.includes('information_schema.schemata')) return { columns: [col('schema_name', 'STRING')], rows: overrides.schemata ?? [['marts'], ['finance']] };
      if (sql.includes('catalog_privileges')) return { columns: [col('privilege_type', 'STRING'), col('inherited_from', 'STRING')], rows: granted(ofCatalog(p.catalog), 0) };
      if (sql.includes('schema_privileges')) return { columns: [col('schema_name', 'STRING'), col('privilege_type', 'STRING'), col('inherited_from', 'STRING')], rows: granted(p.schema, 1) };
      if (sql.includes('table_privileges')) return { columns: [col('table_schema', 'STRING'), col('table_name', 'STRING'), col('privilege_type', 'STRING'), col('inherited_from', 'STRING')], rows: granted(p.table, 2) };
      return { error: { error_code: 'BAD_REQUEST', message: 'unexpected' } };
    };
  }
  const status = (result: { checks: { id: string; status: string }[] }) => Object.fromEntries(result.checks.map((c) => [c.id, c.status]));
  const check = (result: { checks: { id: string; message: string; fix?: string; notes?: string[] }[] }, id: string) => result.checks.find((c) => c.id === id)!;

  it('passes a read-only principal, leaving the group-granted privileges unknown', async () => {
    workspace({ schema: [['marts', 'USE SCHEMA', 'NONE'], ['marts', 'SELECT', 'NONE']], catalog: [['USE CATALOG', 'NONE']] });
    const result = await adapter.test(settings(OAUTH), OAUTH_SECRETS);
    expect(status(result)).toEqual({ secret: 'pass', connect: 'pass', query: 'pass', statementTimeout: 'pass', schemas: 'pass', readOnly: 'unknown' });
    expect(result.ok).toBe(true);
    expect(check(result, 'connect').message).toContain('SQL warehouse "Analytics" is running');
    expect(check(result, 'query').message).toBe('A query ran as sp-uuid-1 in catalog main.');
    expect(check(result, 'readOnly').notes?.[0]).toMatch(/groups/);
    expect(JSON.stringify(result)).not.toMatch(SECRET_PATTERN);
  });

  // The Statement Execution API takes no timeout, so the warehouse's or workspace's STATEMENT_TIMEOUT is all that stops a statement this process left behind.
  describe('statement timeout', () => {
    const FIX = [
      '-- On this warehouse only: statement_timeout in the SQL warehouses API (Beta, no UI). Send it with the warehouse\'s other settings, as GET /api/2.0/sql/warehouses/abc123def456 returns them; it restarts a running warehouse.',
      'POST /api/2.0/sql/warehouses/abc123def456/edit  { ..., "statement_timeout": 1800 }',
      "-- Or on every warehouse in the workspace, as a workspace admin: Settings → Compute → SQL warehouses → Manage → SQL configuration parameters (running warehouses restart). A warehouse's own statement_timeout wins over it, so it applies only to warehouses without one:",
      'STATEMENT_TIMEOUT 1800',
      "-- Either one also stops every other query on the warehouses it covers (dbt jobs, BI dashboards) at 30 minutes. To leave those alone, give query.new a SQL warehouse of its own and set statement_timeout on that one.",
    ].join('\n');

    it('reads the value in effect with one SET and passes one no longer than the longest client deadline', async () => {
      workspace({ statementTimeout: '1800' });
      const result = await adapter.test(settings(), PAT_SECRETS);
      expect(check(result, 'statementTimeout')).toEqual({
        id: 'statementTimeout',
        label: 'Statement timeout',
        status: 'pass',
        message: 'STATEMENT_TIMEOUT is 30 minutes on SQL warehouse "Analytics": a statement left running when query.new\'s server stops ends by then.',
      });
      expect(mock.statementRequests().filter((r) => (r.body as { statement: string }).statement === 'SET STATEMENT_TIMEOUT')).toHaveLength(1);
    });

    it('notes that a shorter one stops queries before our own limits', async () => {
      workspace({ statementTimeout: '600' });
      const result = await adapter.test(settings(), PAT_SECRETS);
      expect(status(result).statementTimeout).toBe('pass');
      expect(check(result, 'statementTimeout').notes).toEqual(["Queries that run longer stop at it, before query.new's own limits (up to 30 minutes, for scheduled queries)."]);
    });

    it.each([
      ['172800', "Databricks' default, 2 days", '2 days'],
      ['0', "Databricks' default, 2 days", '2 days'],
      ['7200', '2 hours', '2 hours'],
      ['1801', '1801 seconds', '1801 seconds'],
    ])('warns, without failing the test, at %s seconds, with how to set it on the warehouse or the workspace', async (value, what, upTo) => {
      workspace({ statementTimeout: value });
      const result = await adapter.test(settings(), PAT_SECRETS);
      expect(result.ok).toBe(true);
      expect(check(result, 'statementTimeout')).toEqual({
        id: 'statementTimeout',
        label: 'Statement timeout',
        status: 'unknown',
        message: `STATEMENT_TIMEOUT on SQL warehouse "Analytics" is ${what}. query.new cancels each statement at its own time limit (at most 30 minutes), but Databricks' Statement Execution API can't carry a limit with the statement, so one left running when query.new's server stops (a deploy or a crash) runs, and bills, for up to ${upTo}. Set STATEMENT_TIMEOUT to 1800 seconds on the warehouse or the workspace.`,
        fix: FIX,
      });
      expect(status(result)).toMatchObject({ query: 'pass', schemas: 'pass' });
    });

    it('warns with the error code, and no secret, when SET fails, and goes on with the other checks', async () => {
      workspace({ statementTimeout: { error: { error_code: 'BAD_REQUEST', message: `[UNSUPPORTED] no ${PAT}`, sql_state: '0A000' } } });
      const result = await adapter.test(settings(), PAT_SECRETS);
      expect(result.ok).toBe(true);
      expect(check(result, 'statementTimeout')).toMatchObject({
        status: 'unknown',
        message: "Couldn't read STATEMENT_TIMEOUT (SQLSTATE 0A000). If none is set on the warehouse or the workspace, a statement left running when query.new's server stops (a deploy or a crash) runs for up to 2 days, Databricks' default.",
      });
      expect(check(result, 'statementTimeout').fix).toBeUndefined();
      expect(status(result)).toMatchObject({ schemas: 'pass', readOnly: 'unknown' });
      expect(JSON.stringify(result)).not.toMatch(SECRET_PATTERN);
    });

    it('leaves the later checks their time when SET hangs, rather than failing them as missing grants', async () => {
      workspace({ statementTimeout: { forever: 'RUNNING' } });
      const result = await adapter.test(settings(), PAT_SECRETS, { timeoutMs: 4_000 });
      expect(check(result, 'statementTimeout')).toMatchObject({ status: 'unknown', message: expect.stringMatching(/^Couldn't read STATEMENT_TIMEOUT \(timeout\)\./) });
      expect(status(result)).toMatchObject({ schemas: 'pass', readOnly: 'unknown' });
      expect(result.ok).toBe(true);
      expect(mock.requests.some((r) => r.path.endsWith('/cancel'))).toBe(true);
    });

    it('says when the value is not a number of seconds', async () => {
      workspace({ statementTimeout: '<undefined>' });
      const result = await adapter.test(settings(), PAT_SECRETS);
      expect(check(result, 'statementTimeout')).toMatchObject({ status: 'unknown', message: 'STATEMENT_TIMEOUT was read, but its value ("<undefined>") isn\'t a whole number of seconds.' });
      expect(check(result, 'statementTimeout').fix).toBeUndefined();
    });
  });

  it('fails a principal that can write, with REVOKE statements and the minimal grants', async () => {
    workspace({
      catalog: [['ALL PRIVILEGES', 'NONE']],
      schema: [['marts', 'MODIFY', 'NONE'], ['marts', 'CREATE TABLE', 'NONE'], ['finance', 'ALL PRIVILEGES', 'CATALOG'], ['finance', 'MANAGE', 'METASTORE']],
      table: [['marts', 'fct_orders', 'MODIFY', 'SCHEMA']],
      owned: [['finance']],
    });
    const result = await adapter.test(settings(), PAT_SECRETS);
    expect(result.ok).toBe(false);
    const readOnly = check(result, 'readOnly');
    expect(readOnly.message).toMatch(/^sp-uuid-1 can change data or objects: ALL PRIVILEGES on CATALOG `main`/);
    expect(readOnly.fix).toContain('REVOKE ALL PRIVILEGES ON CATALOG `main` FROM `sp-uuid-1`;');
    expect(readOnly.fix).toContain('REVOKE MODIFY ON SCHEMA `main`.`marts` FROM `sp-uuid-1`;');
    expect(readOnly.fix).toContain('REVOKE CREATE TABLE ON SCHEMA `main`.`marts` FROM `sp-uuid-1`;');
    expect(readOnly.fix).toContain('inherited from the metastore');
    expect(readOnly.fix).toContain('ALTER SCHEMA `main`.`finance` OWNER TO');
    expect(readOnly.fix).toContain('GRANT SELECT ON SCHEMA `main`.`finance` TO `sp-uuid-1`;');
    // Inherited rows are revoked where they were granted, not again per schema or table.
    expect(readOnly.fix).not.toContain('ON TABLE');
    expect(readOnly.fix).not.toContain('ALL PRIVILEGES ON SCHEMA');
  });

  it('fails a principal that owns the catalog or a table, which needs no grant to write', async () => {
    workspace({ ownedCatalog: [['main']], ownedTables: [['marts', 'fct_orders', 'MANAGED'], ['marts', 'v_orders', 'VIEW']] });
    const result = await adapter.test(settings(), PAT_SECRETS);
    expect(status(result).readOnly).toBe('fail');
    const readOnly = check(result, 'readOnly');
    expect(readOnly.message).toBe('sp-uuid-1 can change data or objects: owns CATALOG main, owns TABLE main.marts.fct_orders, owns VIEW main.marts.v_orders.');
    expect(readOnly.fix).toContain('ALTER CATALOG `main` OWNER TO');
    expect(readOnly.fix).toContain('ALTER TABLE `main`.`marts`.`fct_orders` OWNER TO');
    expect(readOnly.fix).toContain('ALTER VIEW `main`.`marts`.`v_orders` OWNER TO');
  });

  it('matches a catalog configured in upper case, as information_schema stores it in lower case', async () => {
    workspace({ ownedCatalog: [['main']] });
    const result = await adapter.test(settings({ catalog: 'MAIN' }), PAT_SECRETS);
    expect(status(result).readOnly).toBe('fail');
    expect(check(result, 'readOnly').message).toBe('sp-uuid-1 can change data or objects: owns CATALOG MAIN.');
    const catalogParams = mock.statementRequests().flatMap((r) => (r.body as { parameters?: { name: string; value: string }[] }).parameters ?? []).filter((x) => x.name === 'catalog');
    expect(catalogParams.map((x) => x.value)).toEqual(['main', 'main']);
  });

  it('finds a write grant behind 10,000 SELECT grants, and fails outright past 10,000 write grants', async () => {
    const selects: Row[] = Array.from({ length: 10_000 }, (_, i) => ['marts', `t${i}`, 'SELECT', 'NONE']);
    workspace({ table: [...selects, ['marts', 't_last', 'MODIFY', 'NONE']] });
    const result = await adapter.test(settings(), PAT_SECRETS);
    expect(status(result).readOnly).toBe('fail');
    expect(check(result, 'readOnly').message).toBe('sp-uuid-1 can change data or objects: MODIFY on TABLE `main`.`marts`.`t_last`.');

    workspace({ table: Array.from({ length: 10_001 }, (_, i) => ['marts', `t${i}`, 'MODIFY', 'NONE']) });
    const many = await adapter.test(settings(), PAT_SECRETS);
    expect(status(many).readOnly).toBe('fail');
    expect(check(many, 'readOnly').message).toBe("More than 10,000 write grants or owned objects for sp-uuid-1: an incomplete list isn't returned. Configure fewer schemas.");
  });

  it('fails missing schemas with the grants that fix them', async () => {
    workspace({ schemata: [['marts']] });
    const result = await adapter.test(settings(), PAT_SECRETS);
    const schemas = check(result, 'schemas');
    expect(status(result).schemas).toBe('fail');
    expect(schemas.message).toContain('main.finance');
    expect(schemas.fix).toBe(
      ['GRANT USE CATALOG ON CATALOG `main` TO `sp-uuid-1`;', 'GRANT USE SCHEMA ON SCHEMA `main`.`finance` TO `sp-uuid-1`;', 'GRANT SELECT ON SCHEMA `main`.`finance` TO `sp-uuid-1`;'].join('\n'),
    );
  });

  it.each([
    [{ status: 401, body: { error_code: 'UNAUTHENTICATED' } }, /rejected the token/],
    [{ status: 403, body: { error_code: 'PERMISSION_DENIED' } }, /grant it CAN USE/],
    [{ status: 404, body: { error_code: 'RESOURCE_DOES_NOT_EXIST' } }, /no SQL warehouse abc123def456/],
    [{ status: 200, body: { name: 'Old', state: 'DELETED' } }, /is deleted/],
  ])('fails sign-in in plain words: %j', async (warehouse, text) => {
    mock.warehouse = warehouse;
    const result = await adapter.test(settings(), PAT_SECRETS);
    expect(status(result)).toMatchObject({ secret: 'pass', connect: 'fail', query: 'unknown' });
    expect(check(result, 'connect').message).toMatch(text);
    expect(mock.statementRequests()).toHaveLength(0);
  });

  it('notes a stopped warehouse starts on the first query', async () => {
    workspace();
    mock.warehouse = { status: 200, body: { name: 'Analytics', state: 'STOPPED', auto_stop_mins: 0 } };
    const result = await adapter.test(settings(), PAT_SECRETS);
    expect(check(result, 'connect').notes).toEqual([expect.stringMatching(/starts on the first query/)]);
  });

  it('says the warehouse is starting when the query check times out in PENDING', async () => {
    workspace({ currentUser: { forever: 'PENDING' } });
    const result = await adapter.test(settings(), PAT_SECRETS, { timeoutMs: 1_000 });
    expect(status(result).query).toBe('fail');
    expect(check(result, 'query').message).toBe('The warehouse is still starting; try again in a few minutes.');
    expect(mock.requests.some((r) => r.path.endsWith('/cancel'))).toBe(true);
  });

  it('fails a bad token, a rejected OAuth secret and a missing secret without showing them', async () => {
    const badToken = await adapter.test(settings(), { token: 'dapi-never-shown-bad' });
    expect(check(badToken, 'connect').message).toMatch(/rejected the token/);
    const badSecret = await adapter.test(settings(OAUTH), { clientSecret: 'dose-never-shown-bad' });
    expect(check(badSecret, 'connect').message).toBe("The service principal's client id or secret was rejected.");
    const missing = await adapter.test(settings(), {});
    expect(status(missing).secret).toBe('fail');
    expect(JSON.stringify([badToken, badSecret, missing])).not.toMatch(/never-shown/);
  });
});

describe('errors', () => {
  it('classifies plain and network errors as engine errors', () => {
    const network = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) });
    expect(databricksErrorCode(network)).toBe('code ENOTFOUND');
    expect(isDatabricksInputError(network)).toBe(false);
    expect(databricksErrorCode(new Error('x'))).toBe('no code');
    expect(isDatabricksInputError(new DatabricksError('x', { sqlState: '22012' }))).toBe(true);
    expect(isDatabricksInputError(new DatabricksError('x', { sqlState: '08000' }))).toBe(false);
    expect(isDatabricksInputError(new DatabricksError('[X] y', { errorCode: 'DEADLINE_EXCEEDED' }))).toBe(false);
    expect(databricksErrorCode(new DatabricksError('x', { state: 'CANCELED' }))).toBe('state CANCELED');
  });

  it('classifies a result past its byte budget as an input error', () => {
    expect(databricksErrorCode(new ResultTooLargeError(1_000))).toBe('result-too-large');
    expect(isDatabricksInputError(new ResultTooLargeError(1_000))).toBe(true);
  });

  it('reports an unreachable workspace without a secret', async () => {
    // A port that was free a moment ago: nothing listens there.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as { port: number };
    await new Promise((resolve) => probe.close(resolve));
    const offline = createDatabricksAdapter({ baseUrl: () => `http://127.0.0.1:${port}`, pollIntervalMs: 10, hostGuard: ANY_HOST });
    const error = await failure((await offline.connect(settings(), PAT_SECRETS)).runQuery('SELECT 1', RUN));
    expect(error.message).toBe(`Couldn't reach http://127.0.0.1:${port}: ECONNREFUSED.`);
    expect(JSON.stringify({ m: error.message, error })).not.toMatch(SECRET_PATTERN);
    expect(offline.errorCode(error)).toBe('code ECONNREFUSED');
    expect(offline.isInputError(error)).toBe(false);
  });
});

describe('setupGuide', () => {
  it('grants USE CATALOG, USE SCHEMA and SELECT for the configured scope, and CAN USE on the warehouse', () => {
    const guide = adapter.setupGuide(settings(OAUTH));
    expect(guide).toContain(`GRANT USE CATALOG ON CATALOG \`main\` TO \`${CLIENT_ID}\`;`);
    expect(guide).toContain(`GRANT USE SCHEMA ON SCHEMA \`main\`.\`finance\` TO \`${CLIENT_ID}\`;`);
    expect(guide).toContain(`GRANT SELECT ON SCHEMA \`main\`.\`marts\` TO \`${CLIENT_ID}\`;`);
    expect(guide).toContain(`SQL warehouse \`${WAREHOUSE}\``);
    expect(guide).toContain('CAN USE');
    expect(guide).toMatch(/OAuth secret \(recommended\)/);
  });

  it('asks for a STATEMENT_TIMEOUT of the longest client deadline, on the warehouse or the workspace', () => {
    const guide = adapter.setupGuide(settings(OAUTH));
    expect(guide).toContain('### Limit how long a statement can run');
    expect(guide).toContain('Set `STATEMENT_TIMEOUT` to `1800` (30 minutes');
    expect(guide).toContain(`\`POST /api/2.0/sql/warehouses/${WAREHOUSE}/edit\``);
    expect(guide).toContain('`"statement_timeout": 1800`');
    expect(guide).toContain("SQL configuration parameters: `STATEMENT_TIMEOUT 1800`. Running warehouses restart. It applies only to warehouses without a `statement_timeout` of their own: Databricks takes the session's value (query.new sets none), else the warehouse's, else the workspace's.");
    expect(guide).toContain("Either one also stops every other query on the warehouses it covers (dbt jobs, BI dashboards) at 30 minutes. To leave those alone, give query.new a SQL warehouse of its own and set `statement_timeout` on that one.");
    expect(guide).toContain('Test connection reads the value in effect and warns when it is longer. query.new reads it again while it runs queries, at most once an hour per warehouse, and logs a warning on its server when it is longer.');
  });

  it('uses placeholders without settings', () => {
    const guide = adapter.setupGuide({});
    expect(guide).toContain('GRANT SELECT ON SCHEMA `<catalog>`.`<schema>` TO `<service principal application id>`;');
    expect(guide).toContain('`<warehouse id>`');
  });
});
