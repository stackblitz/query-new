import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type snowflake from 'snowflake-sdk';
import { DOWNLOAD_ROW_LIMIT } from '@/lib/download/csv';
import { sdkConnection, type WireAnswer, type WireColumn } from '@/lib/warehouse/__fixtures__/snowflake-sdk';

/**
 * POST /api/download/query on Snowflake: the CSV cells on SnowflakeClient.runQuery,
 * against a stand-in for snowflake-sdk's Connection whose values
 * come from the pinned SDK's own Column (__fixtures__/snowflake-sdk.ts). No
 * Snowflake account is used; session access, the query history write and the
 * warehouse limit check are mocked.
 */

vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: 'u', email: 'u@example.com' })) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
vi.mock('@/lib/sessions/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessions/access')>()),
  getSessionAccess: async () => ({ ownerId: 'owner', viewAccess: 'private', editAccess: 'private', title: 'T', role: 'owner', canView: true }),
}));
const warehouse = vi.hoisted(() => ({ connection: null as snowflake.Connection | null }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  resolveWarehouse: async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
    if (chosen) chosen.id = id ?? 'warehouse';
    return warehouse.connection;
  },
  resolveConnectionId: async (_orgId: string, id: string) => id,
  WarehouseConnectionError: class extends Error {},
}));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  legacyUnsetSqlTargetNow: async () => undefined,
}));
const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: { insert: () => ({ values: (row: Record<string, unknown>) => (inserted.push(row), Promise.resolve()) }) },
}));
// Connection health from query outcomes is query-health.test.ts's.
vi.mock('@/lib/warehouse/query-health', () => ({ trackQueryHealth: () => async () => {} }));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({ admitWarehouseQuery: async () => {}, noteWarehouseQueryDuration: () => {} }));

const { POST } = await import('./route');

const SQL = 'SELECT a.id, b.id, neg, amount, ratio, day, at, name, b, v FROM a JOIN b USING (k)';

function connect(answer: (sql: string) => WireAnswer) {
  const fake = sdkConnection(answer);
  warehouse.connection = fake.connection;
  return fake;
}

const read = async (body: ReadableStream<Uint8Array> | Response) =>
  new TextDecoder('utf-8', { ignoreBOM: true }).decode(await (body instanceof Response ? body : new Response(body)).arrayBuffer());

const download = () => POST(new NextRequest('http://localhost/api/download/query', { method: 'POST', body: JSON.stringify({ sql: SQL, sessionId: 's1' }) }));

beforeEach(() => {
  inserted.length = 0;
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/download/query on Snowflake: the CSV cells on the adapter', () => {
  const COLUMNS: WireColumn[] = [
    { name: 'ID', type: 'fixed' },
    { name: 'ID', type: 'fixed' },
    { name: 'NEG', type: 'fixed' },
    { name: 'AMOUNT', type: 'fixed', scale: 2 },
    { name: 'RATIO', type: 'real' },
    { name: 'DAY', type: 'date' },
    { name: 'AT', type: 'timestamp_ntz', scale: 9 },
    { name: 'NAME', type: 'text' },
    { name: 'B', type: 'binary' },
    { name: 'V', type: 'variant' },
  ];
  // As Snowflake sends them: a.id above 2^53, b.id, a negative NUMBER below -2^53, NUMBER(38,2), a NaN FLOAT,
  // DATE as days since the epoch, TIMESTAMP_NTZ, text a spreadsheet would run as a formula, bytes, a VARIANT.
  const WIRE = [['9007199254740993', '7', '-9007199254740993', '12.30', 'NaN', '19723', '1704067200.000000000', '=1+2', 'ABCD', '{"a":1}']];

  it("writes both same-named columns, exact NUMBERs, base64 bytes and the session's dates", async () => {
    connect(() => ({ columns: COLUMNS, rows: WIRE }));

    // ID and ID_2 keep both values (the SDK's name-keyed row had overwritten a.id with b.id under both ID headers); NUMBER is its exact text, and a negative one stays a number (the
    // formula guard leaves a plain decimal number alone) while the formula text is still guarded; DATE and
    // TIMESTAMP_NTZ are the session's text; bytes are base64.
    const AFTER = "\uFEFFID,ID_2,NEG,AMOUNT,RATIO,DAY,AT,NAME,B,V\r\n9007199254740993,7,-9007199254740993,12.3,NaN,2024-01-01,2024-01-01 00:00:00.000,'=1+2,q80=,\"{\"\"a\"\":1}\"";

    const res = await download();
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Row-Count')).toBe('1');
    expect(res.headers.get('X-Truncated')).toBeNull();
    expect(await read(res)).toBe(AFTER);
  });

  it('sends Snowflake the SQL with LIMIT cap + 1 after it, and stops the fetch at that row', async () => {
    const fake = connect(() => ({ columns: COLUMNS, rows: WIRE }));
    await download();
    expect(fake.execute.mock.calls.map((c) => c[0].sqlText)).toEqual([`${SQL}\nLIMIT ${DOWNLOAD_ROW_LIMIT + 1}`]);
    expect(fake.streamed).toEqual([{ start: 0, end: DOWNLOAD_ROW_LIMIT }]);
  });

  it('writes query history: the SQL, the connection and the rows fetched', async () => {
    connect(() => ({ columns: COLUMNS, rows: WIRE }));
    await download();
    const entry = expect.objectContaining({ orgId: 'org-1', userId: 'u', purpose: 'download', sessionId: 's1', connectionId: 'warehouse', sqlText: SQL, rowCount: 1, errorCode: null });
    await vi.waitFor(() => expect(inserted).toEqual([entry]));
  });

  it('cuts a result over the cap at the cap and marks it truncated', async () => {
    const rows = Array.from({ length: DOWNLOAD_ROW_LIMIT + 5 }, (_, i) => [String(i)]);
    connect(() => ({ columns: [{ name: 'N', type: 'fixed' }], rows }));

    const res = await download();

    expect(res.headers.get('X-Truncated')).toBe('true');
    expect(res.headers.get('X-Row-Count')).toBe(String(DOWNLOAD_ROW_LIMIT));
    // The header, then rows 0 to the cap - 1.
    expect(await read(res)).toBe(['\uFEFFN', ...rows.slice(0, DOWNLOAD_ROW_LIMIT).map(([n]) => n)].join('\r\n'));
    // History counts the rows fetched, one past the cap.
    await vi.waitFor(() => expect(inserted.map((r) => r.rowCount)).toEqual([DOWNLOAD_ROW_LIMIT + 1]));
  });
});
