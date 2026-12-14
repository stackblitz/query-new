import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A run in an org with no LLM set up fails before any other setup,
 * records the setup message as its error and in the stream, and hands the
 * session's queue on to the next queued run. The database is a recording stub;
 * provider-config is real but for the org's stored llm section (none).
 */

const ORG = '00000000-0000-0000-0000-0000000000b2';
const RUN = 'run-1';
const QUEUED = 'run-2';
const SESSION = 'sess-1';

const calls = vi.hoisted(() => [] as { op: string; table: string; values?: unknown }[]);
// Answers for selects, by table and the fields selected; the claim (update ... returning) gets the run's row.
const answer = vi.hoisted(() => ({ fn: (_table: string, _fields: string[]): unknown[] => [] }));

vi.mock('@/lib/db', () => {
  const chain = (rows: () => unknown): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => (prop === 'then' ? (resolve: (v: unknown) => void) => resolve(rows()) : () => chain(rows)),
    });
  const name = (table: unknown) => getTableName(table as Table);
  const db = {
    select: (fields: Record<string, unknown> = {}) => ({
      from: (table: unknown) => chain(() => answer.fn(name(table), Object.keys(fields))),
    }),
    update: (table: unknown) => ({
      set: (values: unknown) => {
        calls.push({ op: 'update', table: name(table), values });
        return chain(() => (name(table) === 'runs' && (values as { status?: string }).status === 'running' ? [{ id: RUN, surface: 'chat', orgId: ORG }] : []));
      },
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        calls.push({ op: 'insert', table: name(table), values });
        return chain(() => []);
      },
    }),
  };
  const client = { query: async () => ({ rows: [] }), release: () => {} };
  return { db, getPool: () => ({ connect: async () => client }) };
});
vi.mock('@/lib/db/org-context', () => ({ bindOrg: () => {}, runCrossOrg: (_why: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/org-config/current', () => ({
  getOrgLlmSection: async () => undefined,
  getPromptConfig: vi.fn(async () => {
    throw new Error('setup must not run before the LLM check');
  }),
}));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => false) }));
const executeRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-manager', () => ({ executeRun }));
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess: async () => ({ role: 'editor' }) }));
vi.mock('@/lib/admin', () => ({ getOrgAccess: async () => ({ role: 'member', disabled: false }) }));
vi.mock('../run-target-access', () => ({ checkRunTargetAccess: async () => null }));
// Records whether the heartbeat was already scheduled when the pre-run capture began.
const beatingAtCapture = vi.hoisted(() => ({ beating: (): boolean => false, value: null as boolean | null }));
vi.mock('@/lib/dashboard/version-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  computeDashboardFingerprint: vi.fn(async () => {
    beatingAtCapture.value = beatingAtCapture.beating();
    return null;
  }),
  buildDashboardSnapshot: vi.fn(async () => null),
}));

const { executeRunZidane } = await import('./run');
const { RUN_HEARTBEAT_MS } = await import('../run-limits');
const { getPromptConfig } = await import('@/lib/org-config/current');

beforeEach(() => {
  calls.length = 0;
  answer.fn = () => [];
  executeRun.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-deployment');
});

describe('a run in an org with no LLM set up', () => {
  it('fails with the setup message before any other setup, and starts the next queued run', async () => {
    answer.fn = (table, fields) => {
      if (table === 'runs' && fields.includes('messageId')) return [{ id: QUEUED, userId: 'u-2', messageId: 'm-2', dashboardId: null, workflowId: null }];
      if (table === 'messages' && fields.includes('createdByUserId')) return [{ content: 'And last month?', metadata: null, createdByUserId: 'u-2' }];
      if (table === 'messages') return [{ id: 'm-2', role: 'user', content: 'And last month?', metadata: null }];
      if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
      if (table === 'profiles') return [{ email: 'u-2@example.test' }];
      return [];
    };

    await executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn: null } as never);

    expect(getPromptConfig).not.toHaveBeenCalled();
    const failed = calls.find((c) => c.op === 'update' && c.table === 'runs' && (c.values as { status?: string }).status === 'failed');
    expect((failed?.values as { error: string }).error).toMatch(/^No LLM is set up for this organization\. .*Settings → Admin → LLM/);
    const errorEvent = calls.find((c) => c.op === 'insert' && c.table === 'run_events' && (c.values as { type: string }).type === 'error');
    expect((errorEvent?.values as { data: { error: string } }).data.error).toContain('Settings → Admin → LLM');
    await vi.waitFor(() => expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ runId: QUEUED, sessionId: SESSION, message: 'And last month?' })));
  });

  // One run at a time per session: a second consumer of the queue (a Stop
  // that took a live runner for dead) may have started the next run already.
  it("doesn't start the next queued run while another run of the session is running", async () => {
    answer.fn = (table, fields) => {
      if (table === 'runs' && fields.length === 1 && fields[0] === 'id') return [{ id: 'run-b' }];
      if (table === 'runs' && fields.includes('messageId')) return [{ id: QUEUED, userId: 'u-2', messageId: 'm-2', dashboardId: null, workflowId: null }];
      if (table === 'messages' && fields.includes('createdByUserId')) return [{ content: 'And last month?', metadata: null, createdByUserId: 'u-2' }];
      if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
      if (table === 'profiles') return [{ email: 'u-2@example.test' }];
      return [];
    };

    await executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn: null } as never);

    expect(calls.some((c) => c.op === 'update' && c.table === 'runs' && (c.values as { status?: string }).status === 'failed')).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(executeRun).not.toHaveBeenCalled();
  });

  // Any claimed run, this one failing early included: its heartbeat tells a
  // cancel this process will end the stream itself.
  it('beats from the claim and stops beating once the run has ended', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');

    await executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn: null } as never);

    const claim = calls.find((c) => c.op === 'update' && c.table === 'runs' && (c.values as { status?: string }).status === 'running');
    expect(claim?.values).toHaveProperty('heartbeatAt');
    const beat = setSpy.mock.calls.findIndex(([, ms]) => ms === RUN_HEARTBEAT_MS);
    expect(beat).toBeGreaterThanOrEqual(0);
    expect(clearSpy).toHaveBeenCalledWith(setSpy.mock.results[beat].value);
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  // Slow pre-run work (a dashboard's fingerprint and snapshot) must not leave
  // the run without beats, or a Stop then takes the live run for dead.
  it('starts beating before the pre-run dashboard capture', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    beatingAtCapture.beating = () => setSpy.mock.calls.some(([, ms]) => ms === RUN_HEARTBEAT_MS);
    beatingAtCapture.value = null;

    await executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn: null, dashboardId: 'dash-1' } as never);

    expect(beatingAtCapture.value).toBe(true);
    setSpy.mockRestore();
  });

  // A Stop that took this run's process for dead ended the stream already
  // (run-cancel.ts); the runner's own error/done would replay as a second end.
  it('writes no error or done of its own when the stream already has a done', async () => {
    answer.fn = (table, fields) => (table === 'run_events' && fields.includes('seq') ? [{ seq: 2 }] : []);

    await executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn: null } as never);

    expect(calls.some((c) => c.op === 'update' && c.table === 'runs' && (c.values as { status?: string }).status === 'failed')).toBe(true);
    expect(calls.filter((c) => c.op === 'insert' && c.table === 'run_events')).toEqual([]);
  });
});
