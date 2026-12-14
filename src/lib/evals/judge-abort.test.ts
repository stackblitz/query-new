import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLlmProviderConfig, resolveLlmProviderConfig, type LlmProviderConfig } from '@/lib/agent/provider-config';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { gradeWithJudge } from './judge';
import type { EvalTrace, GradableCase } from './types';

vi.mock('@/lib/agent/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/provider-config')>()),
  getLlmProviderConfig: vi.fn(),
}));

/**
 * The judge's request through the real SDK, down to a provider that never
 * answers (a stubbed fetch): the caller's signal aborts it.
 */

const ORG = SINGLE_ORG_ID;
const evalCase: GradableCase = { id: 'c', mode: 'analytics', prompt: 'Revenue?', judgeRubric: 'States revenue.' };
const trace = { finalText: 'Revenue was 42.', toolCalls: [] } as unknown as EvalTrace;

describe('gradeWithJudge with a signal', () => {
  const hanging = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
      }),
  );

  beforeEach(() => {
    vi.stubEnv('LLM_PROVIDER', 'anthropic');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    const llm: LlmProviderConfig = { ...resolveLlmProviderConfig(undefined, ORG), judgeModel: 'claude-org-judge' };
    vi.mocked(getLlmProviderConfig).mockReset().mockResolvedValue(llm);
    hanging.mockClear();
    vi.stubGlobal('fetch', hanging);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('aborts the request in flight when the signal fires, without a retry', async () => {
    const controller = new AbortController();
    const verdict = gradeWithJudge({ orgId: ORG }, evalCase, trace, null, controller.signal);
    await vi.waitFor(() => expect(hanging).toHaveBeenCalledOnce());
    const init = hanging.mock.calls[0][1]!;
    expect(init.signal?.aborted).toBe(false);
    controller.abort();
    await expect(verdict).rejects.toBeInstanceOf(Anthropic.APIUserAbortError);
    expect(init.signal?.aborted).toBe(true);
    expect(hanging).toHaveBeenCalledOnce();
  });

  it('sends no request once the signal has fired', async () => {
    await expect(gradeWithJudge({ orgId: ORG }, evalCase, trace, null, AbortSignal.abort())).rejects.toBeInstanceOf(Anthropic.APIUserAbortError);
    expect(hanging).not.toHaveBeenCalled();
  });
});
