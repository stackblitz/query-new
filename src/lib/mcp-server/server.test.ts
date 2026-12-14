import { describe, expect, it, vi } from 'vitest';

// The server factory pulls in both tool modules, which reach the database and
// the agent runtime at import time. Registration is what this file checks; no
// tool is invoked.
vi.mock('@/lib/db', () => ({ db: {}, getPool: () => ({}) }));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun: vi.fn() }));
vi.mock('@/lib/agent/run-admission', () => ({ admitRun: vi.fn(), notifyQueueChanged: vi.fn() }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  resolveWarehouse: vi.fn(),
}));
// For the create_paper call below: everything after the SDK's parse but the block's own checks.
vi.mock('@/lib/db/org-context', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db/org-context')>()), runWithOrg: (_org: string, fn: () => unknown) => fn() }));
vi.mock('./rate-limit', () => ({ admitMcpCall: vi.fn(async () => ({ allowed: true, auditId: 'audit1' })) }));
vi.mock('./audit', () => ({ recordInvocation: vi.fn(async () => {}), settleInvocation: vi.fn(async () => {}) }));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort: vi.fn(async () => {}) }));
vi.mock('@/lib/paper/service', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/paper/service')>()), createPaper: vi.fn(async () => ({ id: 'p1', title: 'T', viewAccess: 'private' })) }));
const executeInsertPaperBlock = vi.hoisted(() => vi.fn(async () => ({ result: { ok: true, blockIds: ['b1'] } })));
vi.mock('@/lib/agent/tools/paper', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/agent/tools/paper')>()), executeInsertPaperBlock }));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from './server';

// Minified inputSchema sizes, a little above today's (14.5 KB and 3.9 KB): raise them on purpose, not by accident.
// create_paper's grew with content: its full block shapes, plus the legacy blocks pointing at them; then from_session_id (its uuid pattern is most of it) and its note that the session's SQL is published;
// then chart series, in content's chart and in a slide's chart (about 0.6 KB each).
const CREATE_LIMIT = 14_600;
const EDIT_LIMIT = 4_200;

const AUTH = { userId: 'u-1', tokenId: 'tok-1', email: 'a@example.com', orgId: 'org-1' } as never;

async function listTools() {
  const server = buildMcpServer(AUTH, 'https://example.test');
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  await client.close();

  return tools;
}

describe('server name', () => {
  async function serverName(name?: string) {
    const server = buildMcpServer(AUTH, 'https://example.test', undefined, name);
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const info = client.getServerVersion();
    await client.close();
    return info?.name;
  }

  it("is the org's product name, query.new by default", async () => {
    expect(await serverName()).toBe('query.new');
    expect(await serverName('Acme Insights')).toBe('Acme Insights');
  });
});

describe('tools/list', () => {
  it('advertises analysis as potentially mutating and destructive', async () => {
    const run = (await listTools()).find((t) => t.name === 'run_analysis')!;
    expect(run.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
  });
  it('advertises the analysis and paper tools', async () => {
    const names = (await listTools()).map((t) => t.name).sort();

    expect(names).toEqual(['create_paper', 'edit_paper', 'get_analysis_result', 'list_connections', 'list_papers', 'read_paper', 'run_analysis']);
  });

  // The fetch tool is only reachable if the model can tell it apart from
  // run_analysis, and the difference that matters is cost: one re-runs the
  // warehouse, the other reads a row.
  it('tells the model that fetching a result does not re-run the analysis', async () => {
    const fetchTool = (await listTools()).find((t) => t.name === 'get_analysis_result')!;

    expect(fetchTool.description).toMatch(/does NOT re-run/i);
    expect(fetchTool.description).toMatch(/session id/i);
    expect(fetchTool.annotations?.readOnlyHint).toBe(true);
    // Safe to poll, which is exactly how the timeout path uses it.
    expect(fetchTool.annotations?.idempotentHint).toBe(true);
  });

  // A follow-up is refused greenfield, so it runs with memory and could save the greenfield answer into it.
  it('tells greenfield callers that a follow-up has memory again, so independent runs start fresh', async () => {
    const run = (await listTools()).find((t) => t.name === 'run_analysis')!;

    expect(run.description).toContain("A follow-up with a greenfield analysis's Session ID is not greenfield");
    expect(run.description).toContain("For independent runs, start each one greenfield; don't follow up.");
  });

  // What MCP clients see. The agent's connector registry (src/lib/agent/connectors)
  // must not leak into this list.
  it('advertises the same tool definitions', async () => {
    await expect(JSON.stringify(await listTools(), null, 2) + '\n').toMatchFileSnapshot('./__snapshots__/tools-list.json');
  });

  it('points the server instructions at list_connections for a block\'s connection id', async () => {
    const server = buildMcpServer(AUTH, 'https://example.test');
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const instructions = client.getInstructions();
    await client.close();

    expect(instructions).toMatch(/list_connections/);
  });

  // Sent "compile a paper", run_analysis re-ran the analysis for minutes and made none.
  it('sends a paper to create_paper with from_session_id, not to run_analysis', async () => {
    const server = buildMcpServer(AUTH, 'https://example.test');
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const instructions = client.getInstructions();
    const run = (await client.listTools()).tools.find((t) => t.name === 'run_analysis')!;
    await client.close();

    expect(run.description).toContain('This tool does not create papers.');
    expect(run.description).toContain('call create_paper with from_session_id');
    expect(instructions).toContain('run_analysis itself makes no paper');
  });

  // A client that can't see a tile's delta shape sends "+4%".
  it("advertises the paper blocks' real shapes, a kpis tile's delta included", async () => {
    type Variant = { properties: Record<string, { anyOf?: unknown[]; oneOf?: unknown[]; properties?: Record<string, unknown>; description?: string }>; required: string[] };
    const properties = async (name: string) => (await listTools()).find((t) => t.name === name)!.inputSchema.properties as Record<string, { items: { oneOf: Variant[] } }>;
    const [, chart, story] = (await properties('create_paper')).content.items.oneOf;
    expect(chart.required).toEqual(expect.arrayContaining(['kind', 'chart']));
    expect(story.required).toEqual(expect.arrayContaining(['kind', 'story']));
    expect(chart.properties).not.toHaveProperty('after_block_id');
    // The input side of the data transform: row objects or a run_sql result.
    expect(chart.properties.chart.properties).toHaveProperty('data.anyOf');
    const kpis = (story.properties.story.oneOf as { properties: { kind: { const: string }; tiles?: { items: { properties: Record<string, unknown> } } } }[]).find((o) => o.properties.kind.const === 'kpis')!;
    expect(kpis.properties.tiles!.items.properties.delta).toMatchObject({
      type: 'object',
      properties: { value: { type: 'number' }, unit: { enum: ['percent', 'points', 'absolute'] } },
      required: ['value', 'unit'],
    });
    // create_paper's blocks and edit_paper's point at content's rather than repeat them.
    expect((await properties('create_paper')).blocks.items).toMatchObject({ description: "Same shape as content's blocks." });
    const [editChart, editStory] = (await properties('edit_paper')).blocks.items.oneOf;
    expect(editChart.properties.chart.description).toBe("Same shape as create_paper's content[].chart.");
    expect(editStory.properties.story.description).toBe("Same shape as create_paper's content[].story.");
    expect(editChart.properties).toHaveProperty('after_block_id');
  });

  // The block schemas are large; a new field or a second copy shouldn't land unnoticed.
  it("keeps the paper tools' schemas within their size", async () => {
    const size = (name: string, tools: Awaited<ReturnType<typeof listTools>>) => JSON.stringify(tools.find((t) => t.name === name)!.inputSchema).length;
    const tools = await listTools();
    expect(size('create_paper', tools)).toBeLessThan(CREATE_LIMIT);
    expect(size('edit_paper', tools)).toBeLessThan(EDIT_LIMIT);
  });

  it('turns columnar chart and table data into the rows the insert gets', async () => {
    const server = buildMcpServer(AUTH, 'https://example.test');
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const data = { columns: ['m', 'n'], rows: [['Jan', 1], ['Feb', 2]] };
    const res = await client.callTool({
      name: 'create_paper',
      arguments: { title: 'T', content: [{ kind: 'chart', chart: { data, chart_type: 'bar', x_axis: 'm', y_axis: 'n' } }, { kind: 'story', story: { kind: 'table', table: { data } } }] },
    });
    await client.close();
    expect(res.isError).toBeFalsy();
    const rows = [{ m: 'Jan', n: 1 }, { m: 'Feb', n: 2 }];
    const inputs = executeInsertPaperBlock.mock.calls.map((c) => (c as unknown[])[0]);
    expect(inputs).toMatchObject([{ kind: 'chart', chart: { data: rows } }, { kind: 'story', story: { kind: 'table', table: { data: rows } } }]);
  });

  it('refuses a bad block at the boundary, before create_paper runs', async () => {
    const server = buildMcpServer(AUTH, 'https://example.test');
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tile = { label: 'MRR', value: 1, delta: '+4%' };
    const res = await client.callTool({ name: 'create_paper', arguments: { title: 'T', content: [{ markdown: 'x' }, { kind: 'story', story: { kind: 'kpis', tiles: [tile] } }] } });
    await client.close();
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0].text).toContain('expected object, received string at content[1].story.tiles[0].delta');
  });

  it('requires session_id to fetch, but leaves it optional to run', async () => {
    const tools = await listTools();
    const fetchTool = tools.find((t) => t.name === 'get_analysis_result')!;
    const runTool = tools.find((t) => t.name === 'run_analysis')!;

    expect(fetchTool.inputSchema.required).toEqual(['session_id']);
    expect(runTool.inputSchema.required).toEqual(['query']);
  });
});

describe("the org's connections in the copy (W.9)", () => {
  async function copy(connections?: Parameters<typeof buildMcpServer>[4]) {
    const server = buildMcpServer(AUTH, 'https://example.test', undefined, undefined, connections);
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    const instructions = client.getInstructions();
    await client.close();
    return { instructions: instructions ?? '', run: tools.find((t) => t.name === 'run_analysis')!.description ?? '' };
  }

  it('names Snowflake with one Snowflake connection or none stored, as before', async () => {
    for (const connections of [undefined, [{ label: 'Warehouse', dialect: 'snowflake' as const }]]) {
      const { instructions, run } = await copy(connections);
      expect(instructions).toMatch(/^query\.new is the company's analytics agent, connected to the Snowflake data warehouse\.\n/);
      expect(run).toMatch(/^Run a data analysis against the company's data warehouse \(Snowflake\) and return the findings\./);
    }
  });

  it("names another engine's, or lists every connection", async () => {
    const bigquery = await copy([{ label: 'Public data', dialect: 'bigquery' }]);
    expect(bigquery.instructions).toContain('connected to the BigQuery data warehouse.');
    expect(bigquery.run).toContain("against the company's data warehouse (BigQuery)");
    const two = await copy([
      { label: 'Finance', dialect: 'snowflake' },
      { label: 'App database', dialect: 'postgres' },
    ]);
    expect(two.instructions).toContain("connected to the company's databases: Finance (Snowflake) and App database (PostgreSQL).");
    expect(two.run).toMatch(/^Run a data analysis against the company's databases: Finance \(Snowflake\) and App database \(PostgreSQL\) and return/);
    expect(`${two.instructions}${two.run}`).not.toContain('data warehouse (Snowflake)');
  });
});
