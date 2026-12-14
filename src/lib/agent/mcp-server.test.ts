import { afterEach, describe, it, expect, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { executeTool, formatToolResult, getCertificationReviewTools, getDashboardTools } from './mcp-server';
import { ALL_CONNECTOR_TYPES } from './connectors/registry';

// The org.yaml sections as the loader parses them.
const orgSections = (orgYaml: string) => parseOrgConfigFiles({ orgYaml }).org;

// Every connector on, no org config stored.
const ctx = { connectors: { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: ALL_CONNECTOR_TYPES } };

// Deterministic routing tests for executeTool — no DB/network/LLM. Covers the
// guardrails that protect data quality: visualization rejection in Python and
// the "needs a connection" errors for Snowflake tools.
describe('executeTool routing', () => {
  it('routes generate_chart to a chart result', async () => {
    const res = await executeTool('generate_chart', {
      data: [{ x: 'a', y: 1 }],
      chart_type: 'bar',
      x_axis: 'x',
      y_axis: 'y',
    }, ctx);
    expect(res.type).toBe('chart');
  });

  it('rejects matplotlib/visualization code in execute_python', async () => {
    const res = await executeTool('execute_python', {
      code: 'import matplotlib.pyplot as plt\nplt.bar([1,2],[3,4])',
    }, ctx);
    expect(res.type).toBe('error');
    if (res.type === 'error') {
      expect(res.error.toLowerCase()).toContain('generate_chart');
    }
  });

  // query_snowflake: the SQL tool's old name still runs it (tool-names.ts).
  it.each(['run_sql', 'query_snowflake'])('errors when %s is called without a connection', async (name) => {
    const res = await executeTool(name, { sql: 'SELECT 1' }, ctx);
    expect(res.type).toBe('error');
    if (res.type === 'error') {
      expect(res.error).toMatch(/no snowflake connection/i);
    }
  });

  it('routes check_data_availability to its own no-connection guard (not the unknown-tool branch)', async () => {
    const res = await executeTool('check_data_availability', {}, ctx);
    expect(res.type).toBe('error');
    if (res.type === 'error') {
      expect(res.error).not.toMatch(/unknown tool/i);
      expect(res.error).toMatch(/no snowflake connection/i);
    }
  });

  it('routes create_data_team_request to its executor (not the unknown-tool branch)', async () => {
    const res = await executeTool('create_data_team_request', { draft_id: 'draft-test' }, ctx);
    expect(res.type).toBe('error');
    if (res.type === 'error') {
      expect(res.error).not.toMatch(/unknown tool/i);
      expect(res.error).toMatch(/userid and runid required/i);
    }
  });
});

describe('executeTool dispatch', () => {
  it('answers an unknown tool with an error result', async () => {
    expect(await executeTool('not_a_tool', {}, ctx)).toEqual({ type: 'error', error: 'Unknown tool: not_a_tool' });
  });

  it('turns invalid input into an error result instead of throwing', async () => {
    const res = await executeTool('get_dbt_file', {}, ctx);
    expect(res.type).toBe('error');
  });

  it('requires a user for builder writes', async () => {
    expect(await executeTool('write_app_files', {}, ctx)).toEqual({ type: 'error', error: 'userId required for write_app_files' });
  });
});

describe('executeTool gating', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('refuses a tool whose connector the org config leaves off, as if it did not exist, without running it', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'lin_env');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const enabled = new Set([...ALL_CONNECTOR_TYPES].filter((c) => c !== 'linear'));
    const res = await executeTool('list_linear_teams', {}, { connectors: { ...ctx.connectors, enabled } });
    expect(res).toEqual({ type: 'error', error: 'Unknown tool: list_linear_teams' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses create_data_team_request when data requests are off, even with Linear on', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const connectors = await (await import('./connectors/setup')).enabledConnectors(
      orgSections('integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n'),
      true,
    );
    expect(connectors.has('linear')).toBe(true);
    const res = await executeTool('create_data_team_request', { draft_id: 'd' }, {
      connectors: { ...ctx.connectors, enabled: connectors },
      userId: 'u1',
      runId: 'r1',
    });
    expect(res).toEqual({ type: 'error', error: 'Unknown tool: create_data_team_request' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('runs a stored integration with the secret its config references, not the env', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'lin_env');
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: { teams: { nodes: [] } } })));
    vi.stubGlobal('fetch', fetchSpy);
    const connectors = {
      config: orgSections('integrations:\n  linear:\n    apiKeyRef: secret:LINEAR\n'),
      deploymentEnv: true,
      secrets: async (ref: string) => `resolved ${ref}`,
      enabled: ALL_CONNECTOR_TYPES,
    };
    const res = await executeTool('list_linear_teams', {}, { connectors });
    expect(res.type).toBe('data');
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe('resolved secret:LINEAR');
  });
});

// fetch's own header check (undici) quotes the value it refuses: a key with a line break in it
// would reach the model and the run's record.
describe('executeTool takes the secrets a tool read out of its error', () => {
  const headerCheckingFetch = async (_url: string, init?: RequestInit) => {
    new Headers(init?.headers);
    return new Response('{}');
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('read from the env, with no stored config', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'zz_key_FIRSTLINE\nSECONDLINE');
    vi.stubGlobal('fetch', headerCheckingFetch);
    expect(await executeTool('list_linear_teams', {}, ctx)).toEqual({
      type: 'error',
      error: 'Headers.append: "[redacted]" is an invalid header value.',
    });
  });

  it('resolved from the stored config', async () => {
    vi.stubGlobal('fetch', headerCheckingFetch);
    const connectors = {
      config: orgSections('integrations:\n  front:\n    tokenRef: secret:FRONT\n    inboxIds: [inb_1]\n'),
      deploymentEnv: true,
      secrets: async () => 'zz_key_FIRSTLINE\r\nSECONDLINE',
      enabled: ALL_CONNECTOR_TYPES,
    };
    expect(await executeTool('list_recent_conversations', {}, { connectors })).toEqual({
      type: 'error',
      error: 'Headers.append: "Bearer [redacted]" is an invalid header value.',
    });
  });
});

describe('certification review tools', () => {
  it('can read and submit, but never write to the dashboard', () => {
    const names = getCertificationReviewTools(ALL_CONNECTOR_TYPES).map((t) => t.name);
    expect(names).toContain('submit_certification_review');
    expect(names).toContain('run_sql');
    const mutators = getDashboardTools(ALL_CONNECTOR_TYPES)
      .map((t) => t.name)
      .filter((n) => /^(add|update|remove|set)_dashboard_/.test(n));
    expect(mutators.length).toBeGreaterThan(0);
    for (const m of mutators) expect(names).not.toContain(m);
  });

  it('keeps the submit tool out of the dashboard builder', () => {
    expect(getDashboardTools(ALL_CONNECTOR_TYPES).map((t) => t.name)).not.toContain('submit_certification_review');
  });

  it('refuses a submission outside a review run', async () => {
    const res = await executeTool('submit_certification_review', {
      summary: 's',
      widgets: [],
      fix_plan: { steps: [], combined_prompt: '' },
    }, ctx);
    expect(res.type).toBe('error');
    if (res.type === 'error') expect(res.error).toMatch(/certification review run/);
  });
});

describe('formatToolResult', () => {
  it('sends text as-is instead of JSON-escaping it', () => {
    const doc = '# Metrics\n\n| a | "b" |\nSELECT \'x\' FROM t;';
    expect(formatToolResult({ type: 'data', data: doc })).toBe(doc);
  });

  it('keeps line-numbered text intact (memory view)', () => {
    const view = '     1\t# Notes\n     2\t- use cube_revenue_daily';
    expect(formatToolResult({ type: 'data', data: view })).toBe(view);
  });

  it('encodes objects as compact JSON', () => {
    const out = formatToolResult({ type: 'data', data: { rows: [{ a: 1 }], row_count: 1 } });
    expect(out).toBe('{"rows":[{"a":1}],"row_count":1}');
  });

  it('prefers modelData over the raw data', () => {
    const out = formatToolResult({
      type: 'data',
      data: { rows: [{ a: 1, b: 2 }], execution_time_ms: 12 },
      modelData: { columns: ['a', 'b'], rows: [[1, 2]] },
    });
    expect(out).toBe('{"columns":["a","b"],"rows":[[1,2]]}');
  });

  it('truncates past the cap with a note', () => {
    const out = formatToolResult({ type: 'data', data: 'x'.repeat(250_000) });
    expect(out.startsWith('x'.repeat(200_000))).toBe(true);
    expect(out).toContain('[TRUNCATED: result was 250,000 chars, showing first 200,000.');
  });

  it('keeps the Error: prefix and the chart line', () => {
    expect(formatToolResult({ type: 'error', error: 'boom' })).toBe('Error: boom');
    expect(
      formatToolResult({ type: 'chart', chart: { type: 'bar', data: [], xAxis: 'x', yAxis: ['y'] } }),
    ).toBe('Chart generated successfully: bar chart with title "Untitled"');
  });
});
