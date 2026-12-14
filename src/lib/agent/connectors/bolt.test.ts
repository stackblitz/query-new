import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorSetup } from './types';

/**
 * Which Bolt tools a run gets (boltAccess): read-only ones in web chat by
 * default, Slack and /mcp only with allowSlackAndMcp, writes only with
 * allowWrites and only in web chat; and loadTools' cache, which after a failed
 * tools/list serves the last list without asking Bolt again for a while.
 */

const listBoltTools = vi.hoisted(() => vi.fn());
const callBoltTool = vi.hoisted(() => vi.fn(async () => ({ ok: true, data: 'done' })));
vi.mock('../tools/bolt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/bolt')>()),
  listBoltTools,
  callBoltTool,
  orgBoltStateStore: () => ({}),
}));
// The audit log's writer runs for real (connectors/write-audit.ts, lib/audit.ts) down to the INSERT.
const audit = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], profiles: [{ id: 'user-1', email: 'ana@acme.com' }], failInsert: false, hang: undefined as Promise<void> | undefined }));
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => audit.profiles }) }),
    insert: () => ({
      values: async (rows: Record<string, unknown>[]) => {
        await audit.hang;
        if (audit.failInsert) throw new Error('db down');
        audit.rows.push(...rows);
      },
    }),
  },
}));

const { boltAccess, boltConnector, forgetBoltTools, webChatBoltToolCount } = await import('./bolt');
const { WRITE_AUDIT_BUDGET_MS } = await import('./write-audit');
const { BoltNotConnectedError } = await import('../tools/bolt');

const ORG = 'org-1';
const object = { type: 'object' as const, properties: {} };
const BOLT_TOOLS = [
  { name: 'list_projects', inputSchema: object, annotations: { readOnlyHint: true } },
  { name: 'create_project', inputSchema: object, annotations: { readOnlyHint: false } },
  { name: 'publish_project', inputSchema: object },
];

function setup(bolt: Record<string, unknown> = {}): ConnectorSetup {
  return { enabled: new Set(['bolt']), config: { integrations: { bolt: { enabled: true, ...bolt } } } } as never;
}

const names = async (s: ConnectorSetup, surface?: string) => (await boltConnector.loadTools!(s, ORG, { surface })).map((t) => t.name);

beforeEach(() => {
  forgetBoltTools(ORG);
  listBoltTools.mockReset().mockResolvedValue(BOLT_TOOLS);
  callBoltTool.mockClear();
  audit.rows = [];
  audit.profiles = [{ id: 'user-1', email: 'ana@acme.com' }];
  audit.failInsert = false;
  audit.hang = undefined;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('boltAccess', () => {
  it.each([
    // surface, config, reads, writes
    ['chat', {}, true, false],
    ['paper', {}, true, false],
    ['chat', { allowWrites: true }, true, true],
    ['paper', { allowWrites: true }, true, true],
    ['slack', {}, false, false],
    ['mcp', {}, false, false],
    ['slack', { allowWrites: true }, false, false],
    ['slack', { allowSlackAndMcp: true }, true, false],
    ['mcp', { allowSlackAndMcp: true, allowWrites: true }, true, false],
    ['eval', { allowSlackAndMcp: true, allowWrites: true }, false, false],
    ['workflow', { allowSlackAndMcp: true, allowWrites: true }, false, false],
    [undefined, { allowSlackAndMcp: true, allowWrites: true }, false, false],
  ])('%s with %j: reads %s, writes %s', (surface, config, reads, writes) => {
    expect(boltAccess({ enabled: true, ...config }, surface)).toEqual({ reads, writes });
  });
});

describe('webChatBoltToolCount', () => {
  it('counts what a web chat run gets: the read-only tools, the write ones too only with allowWrites', () => {
    expect(webChatBoltToolCount(BOLT_TOOLS, { enabled: true })).toBe(1);
    expect(webChatBoltToolCount(BOLT_TOOLS, { enabled: true, allowWrites: true })).toBe(3);
    expect(webChatBoltToolCount(BOLT_TOOLS.slice(1), { enabled: true, allowSlackAndMcp: true })).toBe(0);
  });
});

describe("the Bolt connector's tool list", () => {
  it('logs one line per tools/list with how many tools it left out as not read-only and for their schema', async () => {
    listBoltTools.mockResolvedValue([...BOLT_TOOLS, { name: 'search', inputSchema: { type: 'object', oneOf: [] }, annotations: { readOnlyHint: true } }]);
    expect(await names(setup(), 'chat')).toEqual(['bolt_list_projects']);
    await names(setup(), 'chat');
    expect(vi.mocked(console.info).mock.calls).toEqual([[`[bolt] tools/list for org ${ORG}: 4 listed, 1 given to this run, 2 left out as not read-only, 1 left out for their schema`]]);
  });

  it('gives web chat the read-only tools, and the write ones too only with allowWrites', async () => {
    expect(await names(setup(), 'chat')).toEqual(['bolt_list_projects']);
    expect(await names(setup({ allowWrites: true }), 'chat')).toEqual(['bolt_create_project', 'bolt_list_projects', 'bolt_publish_project']);
    // One tools/list for both: the cache keeps every tool and picks per run.
    expect(listBoltTools).toHaveBeenCalledOnce();
  });

  it('gives Slack and MCP runs nothing, without asking Bolt, unless allowSlackAndMcp; then reads only', async () => {
    expect(await names(setup({ allowWrites: true }), 'slack')).toEqual([]);
    expect(await names(setup({ allowWrites: true }), 'mcp')).toEqual([]);
    expect(listBoltTools).not.toHaveBeenCalled();
    expect(await names(setup({ allowWrites: true, allowSlackAndMcp: true }), 'slack')).toEqual(['bolt_list_projects']);
  });

  it('after a failed tools/list, serves the last list for a minute without asking Bolt, then asks again', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T12:00:00Z'), toFake: ['Date'] });
    expect(await names(setup(), 'chat')).toEqual(['bolt_list_projects']);
    vi.setSystemTime(Date.now() + 6 * 60_000);
    listBoltTools.mockRejectedValue(new Error('Bolt is down'));
    expect(await names(setup(), 'chat')).toEqual(['bolt_list_projects']);
    expect(listBoltTools).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 30_000);
    expect(await names(setup(), 'chat')).toEqual(['bolt_list_projects']);
    expect(listBoltTools).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 31_000);
    listBoltTools.mockResolvedValue(BOLT_TOOLS.slice(0, 1));
    expect(await names(setup(), 'chat')).toEqual(['bolt_list_projects']);
    expect(listBoltTools).toHaveBeenCalledTimes(3);
  });

  it('backs off after a failure with no list to fall back on too, and drops the list once the connection is gone', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T12:00:00Z'), toFake: ['Date'] });
    listBoltTools.mockRejectedValue(new Error('Bolt is down'));
    expect(await names(setup(), 'chat')).toEqual([]);
    expect(await names(setup(), 'chat')).toEqual([]);
    expect(listBoltTools).toHaveBeenCalledOnce();

    forgetBoltTools(ORG);
    listBoltTools.mockReset().mockResolvedValue(BOLT_TOOLS);
    await names(setup(), 'chat');
    vi.setSystemTime(Date.now() + 6 * 60_000);
    listBoltTools.mockRejectedValue(new BoltNotConnectedError());
    expect(await names(setup(), 'chat')).toEqual([]);
  });
});

describe('running a Bolt tool', () => {
  it('refuses a run whose surface gets no Bolt tools, and lets a write through only where the run may write', async () => {
    await expect(boltConnector.execute('bolt_list_projects', {}, { connectors: setup({ allowWrites: true }), orgId: ORG, surface: 'slack' })).rejects.toThrow(/not available/);
    expect(callBoltTool).not.toHaveBeenCalled();

    await boltConnector.execute('bolt_create_project', {}, { connectors: setup({ allowWrites: true }), orgId: ORG, surface: 'chat' });
    await boltConnector.execute('bolt_create_project', {}, { connectors: setup({ allowWrites: true, allowSlackAndMcp: true }), orgId: ORG, surface: 'mcp' });
    await boltConnector.execute('bolt_create_project', {}, { connectors: setup(), orgId: ORG, surface: 'chat' });
    expect(callBoltTool.mock.calls.map((c) => (c as unknown[])[3])).toEqual([
      expect.objectContaining({ writes: true }),
      expect.objectContaining({ writes: false }),
      expect.objectContaining({ writes: false }),
    ]);
  });
});

describe("auditing Bolt's write tools", () => {
  /** callBoltTool reaching a tool of `readOnly`, then answering `result` (or throwing it). */
  const reaching = (readOnly: boolean, result: { ok: boolean; data: unknown } | Error) =>
    (async (_store: unknown, name: string, _args: unknown, opts: { onCall?: (t: unknown) => void }) => {
      opts.onCall?.({ mcpName: name.replace('bolt_', ''), readOnly, tool: { name } });
      if (result instanceof Error) throw result;
      return result;
    }) as never;
  const run = { connectors: setup({ allowWrites: true }), orgId: ORG, userId: 'user-1', runId: 'run-1', surface: 'chat' };

  it("records each write call in the run's org with the user, run, tool and outcome, never its arguments or result", async () => {
    callBoltTool.mockImplementationOnce(reaching(false, { ok: true, data: 'project https://bolt.new/~/secret-project' }));
    expect(await boltConnector.execute('bolt_create_project', { rows: 'warehouse-row-secret' }, run)).toEqual({ type: 'data', data: 'project https://bolt.new/~/secret-project' });
    expect(audit.rows).toEqual([
      { orgId: ORG, actorEmail: 'ana@acme.com', action: 'connector.write_tool_call', target: 'bolt', metadata: { tool: 'bolt_create_project', runId: 'run-1', ok: true } },
    ]);
    expect(JSON.stringify(audit.rows)).not.toMatch(/secret/);
  });

  // In a run an admin started while impersonating, the admin is the actor and the user actingAs.
  it('records the impersonating admin as the actor and the run\'s user as actingAs', async () => {
    audit.profiles = [{ id: 'user-1', email: 'ana@acme.com' }, { id: 'admin-1', email: 'root@acme.com' }];
    callBoltTool.mockImplementationOnce(reaching(false, { ok: true, data: 'ok' }));
    await boltConnector.execute('bolt_create_project', {}, { ...run, actingUserId: 'admin-1' });
    expect(audit.rows).toEqual([
      { orgId: ORG, actorEmail: 'root@acme.com', action: 'connector.write_tool_call', target: 'bolt', metadata: { tool: 'bolt_create_project', runId: 'run-1', ok: true, actingAs: 'ana@acme.com' } },
    ]);
  });

  it('records a failed write call too: an error result, or a throw once the call went out', async () => {
    callBoltTool.mockImplementationOnce(reaching(false, { ok: false, data: 'quota exceeded' }));
    expect(await boltConnector.execute('bolt_publish_project', {}, run)).toEqual({ type: 'error', error: 'quota exceeded' });
    callBoltTool.mockImplementationOnce(reaching(false, new Error('timed out')));
    await expect(boltConnector.execute('bolt_publish_project', {}, run)).rejects.toThrow('timed out');
    expect(audit.rows.map((r) => [r.metadata, r.target])).toEqual([
      [{ tool: 'bolt_publish_project', runId: 'run-1', ok: false }, 'bolt'],
      [{ tool: 'bolt_publish_project', runId: 'run-1', ok: false }, 'bolt'],
    ]);
  });

  it('records a write call the run stopped as ok: false, passes the stop on, and records neither its arguments nor its error', async () => {
    const stop = new AbortController();
    callBoltTool.mockImplementationOnce((async (_store: unknown, name: string, _args: unknown, opts: { onCall?: (t: unknown) => void; signal?: AbortSignal }) => {
      opts.onCall?.({ mcpName: 'create_project', readOnly: false, tool: { name } });
      stop.abort(new Error('stopped while sending warehouse-row-secret'));
      throw opts.signal?.reason;
    }) as never);
    await expect(boltConnector.execute('bolt_create_project', { rows: 'warehouse-row-secret' }, { ...run, signal: stop.signal })).rejects.toThrow('stopped while sending');
    expect(audit.rows).toEqual([
      { orgId: ORG, actorEmail: 'ana@acme.com', action: 'connector.write_tool_call', target: 'bolt', metadata: { tool: 'bolt_create_project', runId: 'run-1', ok: false } },
    ]);
    expect(JSON.stringify(audit.rows)).not.toMatch(/secret/);
  });

  it("holds a write call's result at most WRITE_AUDIT_BUDGET_MS while the audit write hangs, and the row still lands", async () => {
    let release!: () => void;
    audit.hang = new Promise<void>((resolve) => {
      release = resolve;
    });
    callBoltTool.mockImplementationOnce(reaching(false, { ok: true, data: 'ok' }));
    vi.useFakeTimers();
    let settled = false;
    let result: Promise<unknown>;
    try {
      result = boltConnector.execute('bolt_create_project', {}, run).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(WRITE_AUDIT_BUDGET_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(await result).toEqual({ type: 'data', data: 'ok' });
    expect(console.warn).toHaveBeenCalledWith(`[audit] connector.write_tool_call still pending after ${WRITE_AUDIT_BUDGET_MS}ms; the call's result goes on without waiting`);
    expect(audit.rows).toEqual([]);
    release();
    await vi.waitFor(() => expect(audit.rows.map((r) => r.metadata)).toEqual([{ tool: 'bolt_create_project', runId: 'run-1', ok: true }]));
  });

  it('records nothing for a read-only tool, or a call refused before it reached a tool', async () => {
    callBoltTool.mockImplementationOnce(reaching(true, { ok: true, data: [] }));
    await boltConnector.execute('bolt_list_projects', {}, run);
    callBoltTool.mockRejectedValueOnce(new Error('Bolt has no tool bolt_create_project for this run'));
    await expect(boltConnector.execute('bolt_create_project', {}, { ...run, connectors: setup() })).rejects.toThrow(/no tool/);
    expect(audit.rows).toEqual([]);
  });

  it("names the user by id when their email can't be read, and a lost audit row doesn't fail the done call", async () => {
    audit.profiles = [];
    callBoltTool.mockImplementationOnce(reaching(false, { ok: true, data: 'ok' }));
    await boltConnector.execute('bolt_create_project', {}, run);
    expect(audit.rows.map((r) => r.actorEmail)).toEqual(['user-1']);

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    audit.failInsert = true;
    callBoltTool.mockImplementationOnce(reaching(false, { ok: true, data: 'ok' }));
    expect(await boltConnector.execute('bolt_create_project', {}, run)).toEqual({ type: 'data', data: 'ok' });
    expect(error).toHaveBeenCalledWith('[audit] failed to record connector.write_tool_call: Error');
  });
});
