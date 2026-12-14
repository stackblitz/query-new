import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/** LLM test route: admin-only, validated, limited per admin. The test itself is mocked (test-llm-connection.test.ts covers it). */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin') }));
const testLlmConnection = vi.fn();
vi.mock('@/lib/agent/test-llm-connection', () => ({ testLlmConnection: (...args: unknown[]) => testLlmConnection(...args) }));
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn() }));

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const BEDROCK = { provider: 'bedrock', region: 'us-east-1', inferenceProfile: 'us', apiKeyRef: 'secret:BEDROCK', models: [{ id: 'claude-opus-5-5' }], defaultModel: 'claude-opus-5-5' };
const ANTHROPIC = { provider: 'anthropic', defaultModel: 'claude-opus-5-5' };
const RESULT = { ok: true, outcome: 'ok', message: 'fine', model: 'm', endpoint: 'api.anthropic.com' };

// A stored config whose llm section sends secret:GATEWAY to gateway.acme.com.
const STORED_GATEWAY = { orgYaml: 'llm:\n  baseUrl: https://gateway.acme.com\n  apiKeyRef: secret:GATEWAY\n  defaultModel: claude-opus-5-5\n', semanticYaml: '', knowledgeMd: '' };

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}
const post = (body: unknown) =>
  new Request('http://localhost/api/admin/llm/test', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

let adminCount = 0;
beforeEach(() => {
  globalThis._llmTestLimits = undefined;
  testLlmConnection.mockReset();
  testLlmConnection.mockResolvedValue(RESULT);
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(STORED_GATEWAY as never);
  signIn(`admin${++adminCount}@acme.com`);
});

describe('POST /api/admin/llm/test', () => {
  it('returns 401 signed out and 403 for non-admins, without testing', async () => {
    signIn(null);
    expect((await POST(post({ llm: ANTHROPIC }))).status).toBe(401);
    signIn('user@acme.com');
    expect((await POST(post({ llm: ANTHROPIC }))).status).toBe(403);
    expect(testLlmConnection).not.toHaveBeenCalled();
  });

  it.each([
    ['anthropic', ANTHROPIC, { provider: 'anthropic', models: [], defaultModel: 'claude-opus-5-5' }],
    ['bedrock', BEDROCK, { ...BEDROCK, models: [{ id: 'claude-opus-5-5', adminOnly: false, enabled: true }] }],
  ])('tests the submitted %s settings as a full section and returns the verdict', async (_name, llm, section) => {
    const res = await POST(post({ llm }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(RESULT);
    expect(testLlmConnection).toHaveBeenCalledWith(SINGLE_ORG_ID, section);
  });

  it('rejects invalid settings without echoing a pasted key', async () => {
    expect((await POST(post('nope'))).status).toBe(400);
    const res = await POST(post({ llm: { ...ANTHROPIC, apiKeyRef: 'sk-ant-raw-key-xyz' } }));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('sk-ant-raw-key-xyz');
    // The schema's rule: an off-Anthropic/AWS host never gets an env key.
    const offHost = await POST(post({ llm: { ...ANTHROPIC, baseUrl: 'https://gateway.acme.com' } }));
    expect(offHost.status).toBe(400);
    expect((await offHost.json()).issues[0].path).toBe('llm.apiKeyRef');
    expect(testLlmConnection).not.toHaveBeenCalled();
  });

  it('sends a key off Anthropic and Bedrock only to where the stored config already sends it', async () => {
    const gateway = { ...ANTHROPIC, baseUrl: 'https://gateway.acme.com', apiKeyRef: 'secret:GATEWAY' };
    expect((await POST(post({ llm: gateway }))).status).toBe(200);
    for (const llm of [
      { ...gateway, apiKeyRef: 'secret:SNOWFLAKE' },
      { ...gateway, baseUrl: 'https://evil.example.com' },
      { ...gateway, baseUrl: 'https://127.0.0.1:8443' },
    ]) {
      const res = await POST(post({ llm }));
      expect(res.status).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'llm.baseUrl', message: expect.stringContaining('org config import') }]);
    }
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await POST(post({ llm: gateway }))).status).toBe(400);
    expect(testLlmConnection).toHaveBeenCalledTimes(1);
    // First-party hosts take any key, as runs do.
    const bedrockRuntime = { ...BEDROCK, apiKeyRef: 'secret:SNOWFLAKE', baseUrl: 'https://bedrock-runtime.us-west-2.amazonaws.com/anthropic' };
    expect((await POST(post({ llm: bedrockRuntime }))).status).toBe(200);
  });

  it("never sends one provider's deployment key to the other provider", async () => {
    for (const llm of [
      { ...ANTHROPIC, apiKeyRef: 'env:AWS_BEARER_TOKEN_BEDROCK' },
      { ...BEDROCK, apiKeyRef: 'env:ANTHROPIC_API_KEY' },
    ]) {
      const res = await POST(post({ llm }));
      expect(res.status).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'llm.apiKeyRef', message: expect.stringContaining("deployment's") }]);
    }
    expect(testLlmConnection).not.toHaveBeenCalled();
    expect((await POST(post({ llm: { ...ANTHROPIC, apiKeyRef: 'env:ANTHROPIC_API_KEY' } }))).status).toBe(200);
    expect((await POST(post({ llm: { ...BEDROCK, apiKeyRef: 'env:AWS_BEARER_TOKEN_BEDROCK' } }))).status).toBe(200);
  });

  it('logs every test by profile id, without the key or the email', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await POST(post({ llm: BEDROCK }));
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[llm-test\] profile p-1: ok from api\.anthropic\.com \(m, key secret:BEDROCK\)$/));
      expect(JSON.stringify(log.mock.calls)).not.toContain('@acme.com');
    } finally {
      log.mockRestore();
    }
  });

  it('logs a refusal by host', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const llm = { ...ANTHROPIC, baseUrl: 'https://evil.example.com/anthropic', apiKeyRef: 'secret:GATEWAY' };
      expect((await POST(post({ llm }))).status).toBe(400);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[llm-test\] refused for profile p-1: evil\.example\.com with secret:GATEWAY$/));
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a base URL with credentials in it before sending or logging anything', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const llm = { ...ANTHROPIC, baseUrl: 'https://user:hunter2@evil.example.com/anthropic', apiKeyRef: 'secret:GATEWAY' };
      const res = await POST(post({ llm }));
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.issues).toEqual([{ path: 'llm.baseUrl', message: expect.stringContaining('username or password') }]);
      expect(JSON.stringify(json)).not.toContain('hunter2');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('hunter2');
    } finally {
      warn.mockRestore();
    }
  });

  it('runs one test at a time per admin', async () => {
    let release!: () => void;
    testLlmConnection.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(RESULT); }));
    const first = POST(post({ llm: ANTHROPIC }));
    await vi.waitFor(() => expect(testLlmConnection).toHaveBeenCalledTimes(1));
    expect((await POST(post({ llm: ANTHROPIC }))).status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    expect((await POST(post({ llm: ANTHROPIC }))).status).toBe(200);
  });

  it('allows six tests a minute per admin, and frees the slot when a test throws', async () => {
    testLlmConnection.mockRejectedValueOnce(new Error('boom'));
    await expect(POST(post({ llm: ANTHROPIC }))).rejects.toThrow('boom');
    for (let i = 0; i < 5; i++) expect((await POST(post({ llm: ANTHROPIC }))).status).toBe(200);
    const limited = await POST(post({ llm: ANTHROPIC }));
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toContain('6 a minute');
    signIn('admin-other@acme.com');
    expect((await POST(post({ llm: ANTHROPIC }))).status).toBe(200);
  });
});
