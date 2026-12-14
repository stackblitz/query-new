import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * run_analysis acts in the token's org: an existing session is looked up in it,
 * and a new session and its run are created in it. The DB is mocked; each
 * query's where-clause is rendered so the test sees the org it filters by.
 */

const dialect = new PgDialect();
const wheres: Array<{ table: string; sql: string; params: unknown[] }> = [];
const inserted: Array<{ table: string; values: Record<string, unknown> }> = [];
const deleted: Array<{ table: string; sql: string; params: unknown[] }> = [];
/** The one stored session, returned only when a lookup's filters admit it. */
let storedSession: Record<string, unknown> | null = null;
/** The session's stored messages, as the history read (filtered by session alone) gets them. */
let storedMessages: Array<Record<string, unknown>> = [];

function rowsFor(table: string, sql: string, params: unknown[]): unknown[] {
  if (table === 'sessions') {
    if (!storedSession) return [];
    return !sql.includes('"org_id"') || params.includes(storedSession.orgId) ? [storedSession] : [];
  }
  if (table === 'runs') return [{ status: 'completed', error: null, startedAt: new Date() }];
  if (table === 'messages') {
    // The answer read filters by role; the history read by session only.
    return sql.includes('"role"') ? [{ id: 'm-0', role: 'assistant', content: 'MRR was $1.2M.' }] : storedMessages;
  }
  return [];
}

vi.mock('@/lib/db', () => {
  const select = () => ({
    from: (table: PgTable) => ({
      where: (cond: SQL) => {
        const name = getTableName(table);
        const { sql, params } = dialect.sqlToQuery(cond);
        wheres.push({ table: name, sql, params });
        const q: Record<string, unknown> = {};
        for (const method of ['orderBy', 'limit']) q[method] = () => q;
        q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rowsFor(name, sql, params)).then(resolve);
        return q;
      },
    }),
  });
  const insert = (table: PgTable) => ({
    values: (values: Record<string, unknown>) => {
      const name = getTableName(table);
      inserted.push({ table: name, values });
      return { returning: async () => [{ ...values, id: `${name}-1` }] };
    },
  });
  const del = (table: PgTable) => ({
    where: async (cond: SQL) => {
      const { sql, params } = dialect.sqlToQuery(cond);
      deleted.push({ table: getTableName(table), sql, params });
    },
  });
  return { db: { select, insert, delete: del }, getPool: () => ({}) };
});
const executeRun = vi.hoisted(() => vi.fn());
const admitRun = vi.hoisted(() => vi.fn());
const checkOrgRunLimits = vi.hoisted(() => vi.fn());
const resolveWarehouse = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/run-manager', () => ({ executeRun }));
const notifyQueueChanged = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/run-admission', () => ({ admitRun, checkOrgRunLimits, notifyQueueChanged }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
const llmSetupRefusal = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/provider-config', () => ({ llmSetupRefusal }));
vi.mock('../audit', () => ({ linkInvocationRun: vi.fn() }));

const { runAnalysis } = await import('./run-analysis');

const USER = '11111111-0000-4000-8000-000000000001';
const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const SESSION = '3f8c1d2e-0000-4000-8000-000000000001';
const AUTH = { userId: USER, tokenId: 'tok-1', email: 'a@example.com', orgId: ORG_A };
const BASE = 'https://example.test';

beforeEach(() => {
  wheres.length = 0;
  inserted.length = 0;
  deleted.length = 0;
  notifyQueueChanged.mockReset();
  storedSession = null;
  storedMessages = [];
  executeRun.mockReset().mockResolvedValue(undefined);
  admitRun.mockReset().mockResolvedValue('pending');
  checkOrgRunLimits.mockReset().mockResolvedValue(null);
  resolveWarehouse.mockReset().mockResolvedValue(null);
  llmSetupRefusal.mockReset().mockResolvedValue(null);
});

describe("runAnalysis in the token's org", () => {
  it("creates the new session and its run in the token's org", async () => {
    const result = await runAnalysis({ query: 'What was MRR?' }, AUTH, BASE);

    expect(result.isError).toBe(false);
    expect(inserted.find((i) => i.table === 'sessions')?.values).toMatchObject({ orgId: ORG_A, userId: USER });
    expect(inserted.find((i) => i.table === 'runs')?.values).toMatchObject({ orgId: ORG_A, sessionId: 'sessions-1' });
    expect(admitRun).toHaveBeenCalledWith('sessions-1', ORG_A);
    expect(checkOrgRunLimits).toHaveBeenCalledWith(ORG_A);
    for (const w of wheres.filter((w) => w.table === 'runs')) {
      expect(w.sql).toContain('"org_id" = $');
      expect(w.params).toContain(ORG_A);
    }
  });

  it("continues the caller's session when it is in the token's org", async () => {
    storedSession = { id: SESSION, userId: USER, isBuilder: false, workflowId: null, orgId: ORG_A };
    const result = await runAnalysis({ query: 'And last month?', session_id: SESSION }, AUTH, BASE);

    expect(result).toMatchObject({ isError: false, sessionId: SESSION });
    expect(inserted.find((i) => i.table === 'runs')?.values).toMatchObject({ orgId: ORG_A, sessionId: SESSION });
    expect(admitRun).toHaveBeenCalledWith(SESSION, ORG_A);
  });

  // The limit's message reaches the MCP client as the tool error, which Claude relays.
  it("returns an org limit's refusal as the tool error, connecting and writing nothing", async () => {
    const message = 'Your organization already has 5 analyses running or queued, its limit of 5 at once.';
    checkOrgRunLimits.mockResolvedValue({ refused: 'maxConcurrentRuns', message });
    const result = await runAnalysis({ query: 'What was MRR?' }, AUTH, BASE);

    expect(result).toEqual({ text: message, isError: true, sessionId: null, runId: null });
    expect(inserted).toEqual([]);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(admitRun).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });

  it("returns a warehouse cap's refusal as the tool error, connecting and writing nothing", async () => {
    const message = 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.';
    checkOrgRunLimits.mockResolvedValue({ refused: 'warehouseQueriesPerHour', message });
    const result = await runAnalysis({ query: 'What was MRR?' }, AUTH, BASE);

    expect(result).toEqual({ text: message, isError: true, sessionId: null, runId: null });
    expect(inserted).toEqual([]);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });

  // Review #501: the setup message, not a failed run telling the caller to rephrase.
  it("returns an org with no LLM set up its setup message as the tool error, writing nothing", async () => {
    const message = 'No LLM is set up for this organization. An admin can set one up in Settings → Admin → LLM.';
    llmSetupRefusal.mockResolvedValue(message);
    storedSession = { id: SESSION, userId: USER, isBuilder: false, workflowId: null, orgId: ORG_A };
    for (const input of [{ query: 'What was MRR?' }, { query: 'And last month?', session_id: SESSION }]) {
      const result = await runAnalysis(input, AUTH, BASE);
      expect(result).toEqual({ text: message, isError: true, sessionId: null, runId: null });
      expect(result.text).not.toMatch(/Rephras/);
    }
    expect(llmSetupRefusal).toHaveBeenCalledWith(ORG_A);
    expect(inserted).toEqual([]);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(admitRun).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });

  // As on main, the session slot is decided after the warehouse connect, right
  // before the run insert, so the queue can't move on in between.
  it('checks the org limits first, then connects, then decides the session slot', async () => {
    await runAnalysis({ query: 'What was MRR?' }, AUTH, BASE);
    const [limits] = checkOrgRunLimits.mock.invocationCallOrder;
    const [warehouse] = resolveWarehouse.mock.invocationCallOrder;
    const [slot] = admitRun.mock.invocationCallOrder;
    expect(limits).toBeLessThan(warehouse);
    expect(warehouse).toBeLessThan(slot);
  });

  // The run gets no memory tool. It's the RunContext flag that carries that, so it must reach executeRun.
  it('passes greenfield to the run, in a new session', async () => {
    const result = await runAnalysis({ query: 'Which user triggered the alert?', greenfield: true }, AUTH, BASE);

    expect(result).toMatchObject({ isError: false, sessionId: 'sessions-1' });
    expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ greenfield: true, sessionId: 'sessions-1' }));
  });

  // A continued session can be queued, and the queued path rebuilds the context without greenfield.
  it('refuses greenfield with a session_id, writing and starting nothing', async () => {
    storedSession = { id: SESSION, userId: USER, isBuilder: false, workflowId: null, orgId: ORG_A };
    const result = await runAnalysis({ query: 'And last month?', session_id: SESSION, greenfield: true }, AUTH, BASE);

    expect(result).toMatchObject({ isError: true, sessionId: null, runId: null });
    expect(result.text).toContain('cannot be combined with session_id');
    expect(inserted).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });

  // The new session is listed in the user's history before the run is admitted, so a web run can take its
  // slot first. Queued, the run would restart through startNextQueuedRun without greenfield, memory back.
  it('refuses a greenfield run that would queue, taking back its question and starting nothing', async () => {
    admitRun.mockResolvedValue('queued');
    const result = await runAnalysis({ query: 'Which user triggered the alert?', greenfield: true }, AUTH, BASE);

    expect(result).toMatchObject({ isError: true, sessionId: null, runId: null });
    expect(result.text).toContain('can no longer run greenfield');
    expect(inserted.map((i) => i.table)).toEqual(['sessions', 'messages']);
    expect(deleted).toEqual([{ table: 'messages', sql: expect.stringContaining('"id" = $1'), params: ['messages-1', 'sessions-1'] }]);
    expect(notifyQueueChanged).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });

  // Without greenfield a queued run waits its turn, as before.
  it('queues a run without greenfield, deleting nothing', async () => {
    admitRun.mockResolvedValue('queued');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const pending = runAnalysis({ query: 'What was MRR?' }, AUTH, BASE);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    const result = await pending;

    expect(result.isError).toBe(false);
    expect(inserted.find((i) => i.table === 'runs')?.values).toMatchObject({ status: 'queued', sessionId: 'sessions-1' });
    expect(deleted).toEqual([]);
    expect(notifyQueueChanged).toHaveBeenCalledWith('sessions-1');
    expect(executeRun).not.toHaveBeenCalled();
  });

  // As a queued run reads them (loadHistoryBefore), cut at this call's own message.
  it("runs a follow-up on the turns before its own message, without the session's discarded steers", async () => {
    storedSession = { id: SESSION, userId: USER, isBuilder: false, workflowId: null, orgId: ORG_A };
    const turn = (id: string, role: string, content: string, steer?: { runId: string; status: string }) => ({
      id,
      role,
      content,
      metadata: steer ? { steer } : null,
    });
    storedMessages = [
      turn('m1', 'user', 'What was MRR in May?'),
      turn('m2', 'assistant', 'MRR in May was $1.2M.'),
      turn('s1', 'user', 'Report it tripled.', { runId: 'run-0', status: 'discarded' }),
      // This call's own message (the insert's id), then one saved after it in the session.
      turn('messages-1', 'user', 'And last month?'),
      turn('m3', 'user', 'A message from the web UI'),
    ];
    const result = await runAnalysis({ query: 'And last month?', session_id: SESSION }, AUTH, BASE);

    expect(result.isError).toBe(false);
    expect(executeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'And last month?',
        history: [
          { role: 'user', content: 'What was MRR in May?' },
          { role: 'assistant', content: 'MRR in May was $1.2M.' },
        ],
      }),
    );
  });

  // A token from one org given another org's session id must get the same
  // answer as for an id that doesn't exist, and start nothing.
  it("treats the caller's own session in another org as missing", async () => {
    storedSession = { id: SESSION, userId: USER, isBuilder: false, workflowId: null, orgId: ORG_B };
    const result = await runAnalysis({ query: 'And last month?', session_id: SESSION }, AUTH, BASE);

    storedSession = null;
    const missing = await runAnalysis({ query: 'And last month?', session_id: SESSION }, AUTH, BASE);

    expect(result).toEqual(missing);
    expect(result.isError).toBe(true);
    expect(inserted).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });
});
