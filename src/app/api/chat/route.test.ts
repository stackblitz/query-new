import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * POST /api/chat must refuse a dashboardId / workflowId the caller cannot use
 * before it writes anything or starts a run. The access rules themselves are
 * covered in run-target-access.test.ts; this pins that the route enforces them.
 */

const USER = { id: 'user-1', email: 'test@example.com' };

const dbCalls: string[] = [];

vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      dbCalls.push('select');
      throw new Error('unexpected select');
    },
    insert: () => {
      dbCalls.push('insert');
      throw new Error('unexpected insert');
    },
  },
}));

vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => USER),
}));

vi.mock('@/lib/admin', () => ({ isAdmin: async () => false }));
// The org the caller acts in: the deployment's own unless a test says otherwise.
const acting = vi.hoisted(() => ({ orgId: '00000000-0000-0000-0000-000000000001' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => acting.orgId) }));
// No stored org config: the provider (and so Fable availability) comes from env.
const getOrgLlmSection = vi.fn(async (): Promise<undefined> => undefined);
vi.mock('@/lib/org-config/current', () => ({
  getOrgLlmSection: () => getOrgLlmSection(),
}));

vi.mock('@/lib/agent/run-target-access', () => ({
  checkRunTargetAccess: vi.fn(async () => ({ error: 'Forbidden', status: 403 })),
}));

vi.mock('@/lib/agent/run-manager', () => ({ executeRun: vi.fn(async () => {}) }));
vi.mock('@/lib/agent/run-admission', () => ({
  checkOrgRunLimits: vi.fn(async (): Promise<unknown> => null),
  admitRun: vi.fn(async () => 'pending'),
  notifyQueueChanged: vi.fn(async () => {}),
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null) }));

const { POST } = await import('./route');
const { checkRunTargetAccess } = await import('@/lib/agent/run-target-access');
const { executeRun } = await import('@/lib/agent/run-manager');
const { admitRun, checkOrgRunLimits } = await import('@/lib/agent/run-admission');
const { resolveWarehouse } = await import('@/lib/warehouse/adapters/snowflake/resolve');

function chat(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  dbCalls.length = 0;
  vi.mocked(executeRun).mockClear();
  vi.mocked(checkRunTargetAccess).mockClear();
  vi.mocked(admitRun).mockClear();
  vi.mocked(checkOrgRunLimits).mockClear();
  vi.mocked(resolveWarehouse).mockClear();
});

describe('POST /api/chat body limits', () => {
  it('cancels an oversized chunked body before whole-body parsing or model work', async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const request = new NextRequest('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'content-length': '1' },
      body: new ReadableStream({ pull: (c) => c.enqueue(chunk), cancel: () => { cancelled = true; } }),
      duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1]);
    const json = vi.spyOn(request, 'json').mockRejectedValue(new Error('whole-body parser called'));
    expect((await POST(request)).status).toBe(413);
    expect(cancelled).toBe(true);
    expect(json).not.toHaveBeenCalled();
    expect(checkRunTargetAccess).not.toHaveBeenCalled();
    expect(dbCalls).toEqual([]);
  });

  it.each([
    { message: 'x'.repeat(100_001) },
    { message: 123 },
    { message: 'hi', images: Array.from({ length: 6 }, () => ({ id: 'i', mediaType: 'image/png', base64: 'YQ==' })) },
    { message: 'hi', files: Array.from({ length: 6 }, () => ({ id: 'f', name: 'a', mediaType: 'text/plain', encoding: 'text', content: '' })) },
    { message: 'hi', files: {} },
  ])('refuses invalid or oversized fields before downstream work', async (body) => {
    expect((await POST(chat(body))).status).toBe(400);
    expect(checkRunTargetAccess).not.toHaveBeenCalled();
    expect(dbCalls).toEqual([]);
  });

  it('returns 400 for malformed JSON', async () => {
    expect((await POST(new NextRequest('http://localhost/api/chat', { method: 'POST', body: '{' }))).status).toBe(400);
  });
});

describe('POST /api/chat run target access', () => {
  it('checks the requested dashboard, workflow and session for the caller', async () => {
    await POST(chat({ message: 'hi', dashboardId: 'd1', workflowId: 'w1', sessionId: 's1' }));
    expect(checkRunTargetAccess).toHaveBeenCalledWith(
      { dashboardId: 'd1', workflowId: 'w1', sessionId: 's1' },
      USER.id,
      SINGLE_ORG_ID,
    );
  });

  it('refuses a denied target before touching the DB or starting a run', async () => {
    const res = await POST(chat({ message: 'hi', dashboardId: 'someone-elses-dashboard' }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(dbCalls).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });

  // The run, not the request, reports a bad stored llm section (run.ts resolves
  // it inside its try and records the error).
  it('gets past model selection when the provider config cannot be resolved', async () => {
    getOrgLlmSection.mockRejectedValueOnce(new Error('Invalid org config:\n  org.yaml:2 llm.provider: Invalid option'));
    const res = await POST(chat({ message: 'hi', dashboardId: 'd1' }));
    expect(res.status).toBe(403);
    expect(checkRunTargetAccess).toHaveBeenCalled();
  });
});

// An org limit (src/lib/agent/org-run-limits.ts) refuses the run with its
// message, which the chat shows as a normal error (useChat reads `error`).
describe('POST /api/chat past an org limit', () => {
  it('answers 429 with the message before connecting or writing anything', async () => {
    vi.mocked(checkRunTargetAccess).mockResolvedValueOnce(null);
    const refusal = { refused: 'dailyLlmTokens' as const, message: 'Your organization has used its LLM token budget.' };
    vi.mocked(checkOrgRunLimits).mockResolvedValueOnce(refusal);

    const res = await POST(chat({ message: 'hi' }));

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: refusal.message });
    expect(checkOrgRunLimits).toHaveBeenCalledWith(SINGLE_ORG_ID);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(admitRun).not.toHaveBeenCalled();
    expect(dbCalls).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });

  // The warehouse caps are part of the same check.
  it('answers 429 with a warehouse cap message, connecting nothing', async () => {
    vi.mocked(checkRunTargetAccess).mockResolvedValueOnce(null);
    const refusal = {
      refused: 'warehouseQuerySecondsPerDay' as const,
      message: 'Your organization has used its warehouse query time for the last 24 hours (14,400 of 14,400 seconds). Queries can run again as earlier ones pass 24 hours old.',
    };
    vi.mocked(checkOrgRunLimits).mockResolvedValueOnce(refusal);

    const res = await POST(chat({ message: 'hi' }));

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: refusal.message });
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(dbCalls).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });
});

// An org other than the deployment's with no LLM set up gets nothing
// from env; the chat shows the message that names the settings page.
describe('POST /api/chat in an org with no LLM set up', () => {
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

  it.each([
    { name: 'no llm section', section: undefined },
    { name: 'a section without apiKeyRef', section: { provider: 'anthropic', models: [], defaultModel: 'claude-opus-5-5' } },
  ])('answers 409 naming Settings → Admin → LLM with $name, before connecting or writing anything', async ({ section }) => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-deployment');
    acting.orgId = OTHER_ORG;
    vi.mocked(checkRunTargetAccess).mockResolvedValueOnce(null);
    getOrgLlmSection.mockImplementation(async () => section as undefined);

    const res = await POST(chat({ message: 'hi' }));

    expect(res.status).toBe(409);
    const { error } = await res.json();
    expect(error).toBe('No LLM is set up for this organization. An admin can set one up in Settings → Admin → LLM, with its API key saved as an org secret in Settings → Admin → Secrets.');
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(admitRun).not.toHaveBeenCalled();
    expect(dbCalls).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
    getOrgLlmSection.mockReset().mockResolvedValue(undefined);
    vi.unstubAllEnvs();
  });

  it("lets the deployment's own org through on the env, as before", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-deployment');
    vi.mocked(checkRunTargetAccess).mockResolvedValueOnce(null);
    // Past the limits and the LLM check, it connects the warehouse; the first
    // write (the session insert) then hits the db stub, which throws.
    const res = await POST(chat({ message: 'hi' })).catch(() => null);
    expect(res?.status).not.toBe(409);
    expect(resolveWarehouse).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'agent-run', orgId: SINGLE_ORG_ID }), undefined, {}, { quietOtherEngine: true });
    vi.unstubAllEnvs();
  });
});

// The composer's Sources picks: the route checks their shape; the run keeps the enabled ones.
describe('POST /api/chat with picked connections', () => {
  it.each([['a string', 'app_db'], ['a non-id', ['App DB']], ['a number', [1]]])('answers 400 for %s, before checking access or writing anything', async (_name, connectionIds) => {
    const res = await POST(chat({ message: 'hi', connectionIds }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'connectionIds must be a list of connection ids' });
    expect(checkRunTargetAccess).not.toHaveBeenCalled();
    expect(dbCalls).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('lets a list of ids through', async () => {
    const res = await POST(chat({ message: 'hi', connectionIds: ['app_db'] }));
    expect(res.status).toBe(403);
    expect(checkRunTargetAccess).toHaveBeenCalled();
  });
});
