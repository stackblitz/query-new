import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorSetup } from './types';

/**
 * The generic MCP connector: each server's tools named mcp_<slug>_*, the
 * same access rules as Bolt's per server (read-only in web chat by default,
 * Slack and /mcp with allowSlackAndMcp, writes with allowWrites in web chat
 * only), one server failing without taking the others' tools, and calls
 * routed to the server the tool name names.
 */

const listServerTools = vi.hoisted(() => vi.fn());
const callServerTool = vi.hoisted(() => vi.fn(async () => ({ ok: true, data: 'done' })));
vi.mock('../tools/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/mcp')>()),
  listServerTools,
  callServerTool,
}));
const audited = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [{ id: 'user-1', email: 'ana@acme.com' }, { id: 'admin-1', email: 'root@acme.com' }] }) }),
    insert: () => ({ values: async (rows: Record<string, unknown>[]) => void audited.push(...rows) }),
  },
}));

const { forgetMcpTools, MAX_RUN_TOOLS, mcpAccess, mcpConnector } = await import('./mcp');
const { connectorForTool } = await import('./registry');
const { McpRunSessions } = await import('../tools/mcp');

const ORG = 'org-1';
const object = { type: 'object' as const, properties: {} };
const TOOLS = [
  { name: 'search', inputSchema: object, annotations: { readOnlyHint: true } },
  { name: 'create-ticket', inputSchema: object },
];
const DOCS = { name: 'Acme Docs', url: 'https://docs.acme.com/mcp', enabled: true };
const TICKETS = { name: 'Tickets', url: 'https://tickets.acme.com/mcp', enabled: true, tokenRef: 'secret:TICKETS' };

function setup(servers: Record<string, unknown>[]): ConnectorSetup {
  return { enabled: new Set(['mcp']), secrets: async () => 'token', config: { integrations: { mcp: { enabled: true, servers } } } } as never;
}

const names = async (s: ConnectorSetup, surface?: string) => (await mcpConnector.loadTools!(s, ORG, { surface })).map((t) => t.name);

beforeEach(() => {
  forgetMcpTools();
  listServerTools.mockReset().mockResolvedValue(TOOLS);
  callServerTool.mockClear();
  audited.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('mcpAccess', () => {
  it.each([
    ['chat', {}, { reads: true, writes: false }],
    ['paper', { allowWrites: true }, { reads: true, writes: true }],
    ['slack', { allowWrites: true }, { reads: false, writes: false }],
    ['slack', { allowSlackAndMcp: true, allowWrites: true }, { reads: true, writes: false }],
    ['mcp', { allowSlackAndMcp: true }, { reads: true, writes: false }],
    ['eval', { allowSlackAndMcp: true, allowWrites: true }, { reads: false, writes: false }],
    [undefined, {}, { reads: false, writes: false }],
  ])('%s with %j', (surface, server, access) => {
    expect(mcpAccess(server, surface)).toEqual(access);
  });
});

describe('mcpConnector.loadTools', () => {
  it("gives a web chat run every server's read-only tools, each under its own name", async () => {
    expect(await names(setup([DOCS, TICKETS]), 'chat')).toEqual(['mcp_acmedocs_search', 'mcp_tickets_search']);
    expect(listServerTools).toHaveBeenCalledTimes(2);
  });

  it('gives write tools only for a server that allows them, and only in web chat', async () => {
    const s = setup([DOCS, { ...TICKETS, allowWrites: true, allowSlackAndMcp: true }]);
    expect(await names(s, 'chat')).toEqual(['mcp_acmedocs_search', 'mcp_tickets_create_ticket', 'mcp_tickets_search']);
    expect(await names(s, 'slack')).toEqual(['mcp_tickets_search']);
  });

  it('skips a disabled server without asking it', async () => {
    expect(await names(setup([{ ...DOCS, enabled: false }, TICKETS]), 'chat')).toEqual(['mcp_tickets_search']);
    expect(listServerTools).toHaveBeenCalledTimes(1);
  });

  it("costs a failing server its tools, not the other servers' or the run", async () => {
    listServerTools.mockImplementation(async ({ server }: { server: { name: string } }) => {
      if (server.name === 'Tickets') throw new Error('HTTP 503');
      return TOOLS;
    });
    expect(await names(setup([DOCS, TICKETS]), 'chat')).toEqual(['mcp_acmedocs_search']);
  });

  it('serves the last list after a failure, without asking again for a minute', async () => {
    vi.useFakeTimers();
    const s = setup([DOCS]);
    expect(await names(s, 'chat')).toEqual(['mcp_acmedocs_search']);
    vi.advanceTimersByTime(6 * 60_000);
    listServerTools.mockRejectedValue(new Error('down'));
    expect(await names(s, 'chat')).toEqual(['mcp_acmedocs_search']);
    expect(await names(s, 'chat')).toEqual(['mcp_acmedocs_search']);
    expect(listServerTools).toHaveBeenCalledTimes(2);
  });

  it("holds all servers together to the run's tool budget, first servers first", async () => {
    const many = Array.from({ length: 64 }, (_, i) => ({ name: `t${String(i).padStart(2, '0')}`, inputSchema: object, annotations: { readOnlyHint: true } }));
    listServerTools.mockResolvedValue(many);
    const servers = ['One', 'Two', 'Three'].map((name) => ({ ...DOCS, name }));
    const got = await names(setup(servers), 'chat');
    expect(got).toHaveLength(MAX_RUN_TOOLS);
    expect(got.filter((n) => n.startsWith('mcp_three_'))).toEqual([]);
  });
});

describe('mcpConnector.execute', () => {
  it('owns mcp_* tools and calls the server the name names, with the run\'s write access and sessions', async () => {
    expect(connectorForTool('mcp_tickets_search')?.type).toBe('mcp');
    const s = setup([DOCS, { ...TICKETS, allowWrites: true }]);
    const mcpSessions = new McpRunSessions();
    expect(await mcpConnector.execute('mcp_tickets_create_ticket', { title: 'x' }, { connectors: s, orgId: ORG, surface: 'chat', mcpSessions })).toEqual({ type: 'data', data: 'done' });
    expect(callServerTool).toHaveBeenCalledWith(
      expect.objectContaining({ server: expect.objectContaining({ name: 'Tickets' }) }),
      'mcp_tickets_create_ticket',
      { title: 'x' },
      expect.objectContaining({ writes: true, sessions: mcpSessions }),
    );
  });

  it('refuses a surface the server is not given to, and a name no enabled server has', async () => {
    const s = setup([DOCS, { ...TICKETS, enabled: false }]);
    await expect(mcpConnector.execute('mcp_acmedocs_search', {}, { connectors: s, orgId: ORG, surface: 'slack' })).rejects.toThrow("Acme Docs's tools are not available in this run");
    await expect(mcpConnector.execute('mcp_tickets_search', {}, { connectors: s, orgId: ORG, surface: 'chat' })).rejects.toThrow('No enabled MCP server has the tool mcp_tickets_search');
    expect(callServerTool).not.toHaveBeenCalled();
  });

  it("turns the server's error result into an error", async () => {
    callServerTool.mockResolvedValueOnce({ ok: false, data: 'bad query' });
    expect(await mcpConnector.execute('mcp_acmedocs_search', {}, { connectors: setup([DOCS]), orgId: ORG, surface: 'chat' })).toEqual({ type: 'error', error: 'bad query' });
  });

  it("records a write tool's call in the run's org with the user, run, server and tool, and nothing for a read-only one", async () => {
    const reaching = (readOnly: boolean) =>
      (async (_conn: unknown, name: string, _args: unknown, opts: { onCall?: (t: unknown) => void }) => {
        opts.onCall?.({ mcpName: name, readOnly, tool: { name } });
        return { ok: true, data: 'done' };
      }) as never;
    const run = { connectors: setup([DOCS, { ...TICKETS, allowWrites: true }]), orgId: ORG, userId: 'user-1', runId: 'run-1', surface: 'chat' };
    callServerTool.mockImplementationOnce(reaching(true));
    await mcpConnector.execute('mcp_tickets_search', { q: 'x' }, run);
    callServerTool.mockImplementationOnce(reaching(false));
    await mcpConnector.execute('mcp_tickets_create_ticket', { title: 'secret title' }, run);
    expect(audited).toEqual([
      { orgId: ORG, actorEmail: 'ana@acme.com', action: 'connector.write_tool_call', target: 'mcp', metadata: { tool: 'mcp_tickets_create_ticket', server: 'Tickets', runId: 'run-1', ok: true } },
    ]);
  });

  // In a run an admin started while impersonating, the admin is the actor and the user actingAs.
  it("records the impersonating admin as the actor and the run's user as actingAs", async () => {
    callServerTool.mockImplementationOnce((async (_conn: unknown, name: string, _args: unknown, opts: { onCall?: (t: unknown) => void }) => {
      opts.onCall?.({ mcpName: name, readOnly: false, tool: { name } });
      return { ok: true, data: 'done' };
    }) as never);
    const run = { connectors: setup([{ ...TICKETS, allowWrites: true }]), orgId: ORG, userId: 'user-1', actingUserId: 'admin-1', runId: 'run-1', surface: 'chat' };
    await mcpConnector.execute('mcp_tickets_create_ticket', {}, run);
    expect(audited).toEqual([
      { orgId: ORG, actorEmail: 'root@acme.com', action: 'connector.write_tool_call', target: 'mcp', metadata: { tool: 'mcp_tickets_create_ticket', server: 'Tickets', runId: 'run-1', ok: true, actingAs: 'ana@acme.com' } },
    ]);
  });

  it('records a call the run\'s session retried once, with its final outcome', async () => {
    callServerTool.mockImplementationOnce((async (_conn: unknown, name: string, _args: unknown, opts: { onCall?: (t: unknown) => void }) => {
      for (let attempt = 0; attempt < 2; attempt++) opts.onCall?.({ mcpName: name, readOnly: false, tool: { name } });
      return { ok: false, data: 'title taken' };
    }) as never);
    const run = { connectors: setup([{ ...TICKETS, allowWrites: true }]), orgId: ORG, userId: 'user-1', runId: 'run-1', surface: 'chat' };
    expect(await mcpConnector.execute('mcp_tickets_create_ticket', {}, run)).toEqual({ type: 'error', error: 'title taken' });
    expect(audited.map((r) => r.metadata)).toEqual([{ tool: 'mcp_tickets_create_ticket', server: 'Tickets', runId: 'run-1', ok: false }]);
  });
});
