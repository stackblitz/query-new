import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyStreamError,
  effortAfterRefusal,
  maxTokensFieldFor,
  OpenAICompatMidStreamError,
  openAiCompatFetch,
  toAnthropicMessage,
  toChatCompletionsRequest,
  withMaxCompletionTokens,
  withStreamErrors,
} from './openai-compat-fetch';

const BASE = 'https://llm.acme.internal/v1';

function clientWith(upstream: (url: string, init: RequestInit) => Promise<Response>) {
  const spy = vi.fn(upstream);
  const client = new Anthropic({ apiKey: 'sk-test', authToken: null, maxRetries: 0, fetch: openAiCompatFetch(BASE, 'sk-test', spy as unknown as typeof fetch) });
  return { client, spy };
}

const completion = (over: Record<string, unknown> = {}) => ({
  id: 'chatcmpl-1',
  model: 'served',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } },
  ...over,
});

describe('toChatCompletionsRequest', () => {
  it('maps system, messages and sampling fields, and drops Messages-only ones', () => {
    expect(
      toChatCompletionsRequest({
        model: 'm',
        max_tokens: 100,
        system: [{ type: 'text', text: 'Be brief.' }],
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
          { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
        ],
        temperature: 0,
        stop_sequences: ['END'],
        thinking: { type: 'disabled' },
        output_config: { format: { type: 'json_schema', schema: {} } },
        metadata: { user_id: 'u' },
      }),
    ).toEqual({
      model: 'm',
      max_tokens: 100,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: 'ab' },
      ],
      temperature: 0,
      stop: ['END'],
    });
  });

  it('refuses content it would lose: images, tools, streaming', () => {
    const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: '' } };
    expect(() => toChatCompletionsRequest({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: [image] }] })).toThrow(/"image" content/);
    expect(() =>
      toChatCompletionsRequest({ model: 'm', max_tokens: 1, messages: [], tools: [{ name: 't', input_schema: { type: 'object' } }] }),
    ).toThrow(/Tools/);
    expect(() => toChatCompletionsRequest({ model: 'm', max_tokens: 1, messages: [], stream: true })).toThrow(/Streaming/);
  });
});

describe('toAnthropicMessage', () => {
  it('maps text, usage (cached tokens out of input) and stop reasons', () => {
    const msg = toAnthropicMessage(completion(), 'asked');
    expect(msg).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'served',
      content: [{ type: 'text', text: 'hello' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 6, output_tokens: 3, cache_read_input_tokens: 4 },
    });
    const finish = (finish_reason: string) =>
      toAnthropicMessage(completion({ choices: [{ message: { content: 'x' }, finish_reason }] }), 'asked').stop_reason;
    expect(finish('length')).toBe('max_tokens');
    expect(finish('content_filter')).toBe('refusal');
    expect(finish('tool_calls')).toBe('tool_use');
  });

  it('has no content for an empty or refused reply, and falls back to the asked model', () => {
    const refused = toAnthropicMessage({ choices: [{ message: { content: null, refusal: 'no' }, finish_reason: 'stop' }] }, 'asked');
    expect(refused).toMatchObject({ content: [], stop_reason: 'refusal', model: 'asked', usage: { input_tokens: 0, output_tokens: 0 } });
  });
});

describe('the output cap field', () => {
  it('is max_completion_tokens on OpenAI\'s own API, whose reasoning models reject max_tokens, and max_tokens elsewhere', () => {
    expect(maxTokensFieldFor('https://api.openai.com/v1')).toBe('max_completion_tokens');
    expect(maxTokensFieldFor('https://API.openai.com/v1/')).toBe('max_completion_tokens');
    for (const other of ['https://llm.acme.internal/v1', 'https://openrouter.ai/api/v1', 'https://api.openai.com.evil.test/v1']) {
      expect(maxTokensFieldFor(other), other).toBe('max_tokens');
    }
  });

  it('sends max_completion_tokens and the lightest reasoning effort from the helper client on api.openai.com', async () => {
    const spy = vi.fn(async () => Response.json(completion()));
    const client = new Anthropic({ apiKey: 'sk-test', authToken: null, maxRetries: 0, fetch: openAiCompatFetch('https://api.openai.com/v1', 'sk-test', spy as unknown as typeof fetch) });
    await client.messages.create({ model: 'gpt-6-luna', max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK.' }] });
    const body = JSON.parse(String((spy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).toEqual({ model: 'gpt-6-luna', max_completion_tokens: 16, reasoning_effort: 'none', messages: [{ role: 'user', content: 'Reply with OK.' }] });
  });

  it('learns the lightest effort a model takes from its refusal, once', async () => {
    const sent: unknown[] = [];
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push([body.model, body.reasoning_effort]);
      if (body.model === 'gpt-5-mini' && body.reasoning_effort === 'none') {
        return Response.json({ error: { message: "Unsupported value: 'reasoning_effort' does not support 'none' with this model. Supported values are: 'low', 'medium', 'high', and 'minimal'.", param: 'reasoning_effort' } }, { status: 400 });
      }
      if (body.model === 'gpt-4.1-learn' && 'reasoning_effort' in body) {
        return Response.json({ error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model.", param: 'reasoning_effort' } }, { status: 400 });
      }
      return Response.json(completion());
    });
    const client = new Anthropic({ apiKey: 'sk-test', authToken: null, maxRetries: 0, fetch: openAiCompatFetch('https://api.openai.com/v1', 'sk-test', upstream as unknown as typeof fetch) });
    const ask = (model: string) => client.messages.create({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] });
    await ask('gpt-5-mini');
    await ask('gpt-5-mini');
    await ask('gpt-4.1-learn');
    await ask('gpt-4.1-learn');
    expect(sent).toEqual([
      ['gpt-5-mini', 'none'],
      ['gpt-5-mini', 'minimal'],
      ['gpt-5-mini', 'minimal'],
      ['gpt-4.1-learn', 'none'],
      ['gpt-4.1-learn', undefined],
      ['gpt-4.1-learn', undefined],
    ]);
  });

  it('reads the refusal: the lightest listed value, none at all, or not about the effort', () => {
    expect(effortAfterRefusal("Supported values are: 'high', 'low' and 'minimal'. reasoning_effort")).toBe('minimal');
    expect(effortAfterRefusal("Unsupported parameter: 'reasoning_effort' is not supported with this model.")).toBeNull();
    expect(effortAfterRefusal("Unsupported parameter: 'max_tokens' is not supported with this model.")).toBeUndefined();
    expect(effortAfterRefusal('Reasoning is mandatory for this endpoint and cannot be disabled.', 'openrouter', 'none')).toBe('low');
    expect(effortAfterRefusal('Reasoning is mandatory for this endpoint and cannot be disabled.', 'openrouter', 'low')).toBeNull();
    expect(effortAfterRefusal('Invalid model', 'openrouter', 'none')).toBeUndefined();
  });

  it('sends no reasoning control to other compatible servers, whose parameter is unknown', async () => {
    const spy = vi.fn(async () => Response.json(completion()));
    const client = new Anthropic({ apiKey: 'sk-test', authToken: null, maxRetries: 0, fetch: openAiCompatFetch('https://llm.acme.internal/v1', 'sk-test', spy as unknown as typeof fetch) });
    await client.messages.create({ model: 'gpt-6-luna', max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] });
    const body = JSON.parse(String((spy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect('reasoning_effort' in body || 'reasoning' in body).toBe(false);
  });

  // The refusal text is OpenRouter's, recorded live for anthropic/claude-opus-5.5.
  it('turns reasoning off on OpenRouter, and for a model that requires it asks for low, then nothing', async () => {
    const sent: unknown[] = [];
    const mandatory = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Reasoning is mandatory for this endpoint and cannot be disabled.' } });
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push([body.model, body.reasoning?.effort, 'max_tokens' in body]);
      if (body.model === 'anthropic/claude-opus-5.5' && body.reasoning?.effort === 'none') return new Response(mandatory, { status: 400 });
      if (body.model === 'weird/always-refuses' && body.reasoning) return new Response(mandatory, { status: 400 });
      return Response.json(completion());
    });
    const client = new Anthropic({ apiKey: 'sk-or', authToken: null, maxRetries: 0, fetch: openAiCompatFetch('https://openrouter.ai/api/v1', 'sk-or', upstream as unknown as typeof fetch) });
    const ask = (model: string) => client.messages.create({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] });
    await ask('openai/gpt-6-luna');
    await ask('anthropic/claude-opus-5.5');
    await ask('anthropic/claude-opus-5.5');
    await ask('weird/always-refuses');
    expect(sent).toEqual([
      ['openai/gpt-6-luna', 'none', true],
      ['anthropic/claude-opus-5.5', 'none', true],
      ['anthropic/claude-opus-5.5', 'low', true],
      ['anthropic/claude-opus-5.5', 'low', true],
      ['weird/always-refuses', 'none', true],
      ['weird/always-refuses', 'low', true],
      ['weird/always-refuses', undefined, true],
    ]);
  });

  it('renames max_tokens in the agent\'s requests, and leaves other bodies alone', async () => {
    const seen: (string | undefined)[] = [];
    const send = withMaxCompletionTokens(async (_input, init) => {
      seen.push(init?.body as string | undefined);
      return new Response('{}');
    });
    await send('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', max_tokens: 5, stream: true }) });
    await send('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm' }) });
    await send('https://api.openai.com/v1/models');
    expect(seen.map((b) => (b ? JSON.parse(b) : b))).toEqual([{ model: 'm', stream: true, max_completion_tokens: 5 }, { model: 'm' }, undefined]);
  });
});

describe('openAiCompatFetch through the Anthropic SDK', () => {
  it('posts to <baseURL>/chat/completions with only a Bearer key and returns a Message', async () => {
    const { client, spy } = clientWith(async () => Response.json(completion()));
    const msg = await client.messages.create({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] });

    expect(msg.content).toEqual([{ type: 'text', text: 'hello', citations: null }]);
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe(`${BASE}/chat/completions`);
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-test');
    expect([...headers.keys()].sort()).toEqual(['authorization', 'content-type']);
    expect(JSON.parse(String(init.body))).toEqual({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] });
  });

  it('passes error statuses through, so the SDK raises its own error classes', async () => {
    const { client } = clientWith(async () => Response.json({ error: { message: 'Incorrect API key', type: 'invalid_request_error' } }, { status: 401 }));
    await expect(client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] })).rejects.toBeInstanceOf(
      Anthropic.AuthenticationError,
    );

    const notFound = clientWith(async () => Response.json({ error: { message: 'The model `m` does not exist' } }, { status: 404 }));
    await expect(notFound.client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] })).rejects.toBeInstanceOf(
      Anthropic.NotFoundError,
    );
  });

  // Review of #647: OpenRouter may report an error in a 200 body, which became a successful empty answer.
  it('turns an error in a 200 body into an error status, so the SDK raises and retries it', async () => {
    const ask = (client: Anthropic) => client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] });
    const topLevel = clientWith(async () => Response.json({ error: { code: 429, message: 'Rate limit exceeded' } }));
    await expect(ask(topLevel.client)).rejects.toBeInstanceOf(Anthropic.RateLimitError);

    // A choice that ended in error, next to partial content; no HTTP code, so a retried 502.
    const choiceError = { finish_reason: 'error', message: { role: 'assistant', content: 'par' }, error: { code: 'server_error', message: 'upstream died' } };
    const spy = vi.fn(async () => Response.json(completion({ choices: [choiceError] })));
    const client = new Anthropic({ apiKey: 'sk-test', authToken: null, maxRetries: 1, fetch: openAiCompatFetch(BASE, 'sk-test', spy as unknown as typeof fetch) });
    const err = await ask(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.InternalServerError);
    expect(err).toMatchObject({ status: 502, message: expect.stringContaining('upstream died') });
    expect(spy).toHaveBeenCalledTimes(2);

    // finish_reason "error" alone is an error too.
    const bare = clientWith(async () => Response.json(completion({ choices: [{ ...choiceError, error: undefined }] })));
    await expect(ask(bare.client)).rejects.toMatchObject({ status: 502 });
  });

  // Review of #647: the request id must survive a 200-with-error, to match it to the provider's log.
  it("keeps the upstream x-request-id as the SDK error's requestID on a 200 with an error", async () => {
    const { client } = clientWith(async () => Response.json({ error: { code: 429, message: 'Rate limit exceeded' } }, { headers: { 'x-request-id': 'req-or-1' } }));
    const err = await client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.RateLimitError);
    expect(err).toMatchObject({ requestID: 'req-or-1' });
  });

  it('answers an unsupported request with a 400 and sends nothing upstream', async () => {
    const { client, spy } = clientWith(async () => Response.json(completion()));
    const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: '' } };
    await expect(client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: [image] }] })).rejects.toBeInstanceOf(
      Anthropic.BadRequestError,
    );
    await expect(client.messages.countTokens({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] })).rejects.toBeInstanceOf(Anthropic.NotFoundError);
    expect(spy).not.toHaveBeenCalled();
  });
});

// OpenRouter reports an error after a stream started as a chunk with
// `error` and `finish_reason: "error"`, under the 200; zidane ended the turn on it.
describe('withStreamErrors', () => {
  const encoder = new TextEncoder();
  const data = (chunk: unknown) => `data: ${JSON.stringify(chunk)}\n\n`;
  const PARTIAL = data({ choices: [{ index: 0, delta: { content: 'Partial ans' }, finish_reason: null }] });
  const ERROR = data({ error: { code: 'server_error', message: 'Provider disconnected' }, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] });
  const DONE = `${data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}data: [DONE]\n\n`;

  /** A 200 SSE response whose body arrives as `parts`, one read each. */
  function streamed(parts: string[], onCancel = () => {}) {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
      cancel: onCancel,
    });
    return withStreamErrors(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))('https://openrouter.ai/api/v1/chat/completions');
  }

  /** What a reader of the body gets: the text read, and the error it ended with. */
  async function read(res: Response) {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { text, error: null };
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      return { text, error };
    }
  }

  it('passes a stream without an error through unchanged', async () => {
    const res = await streamed([PARTIAL, DONE.slice(0, 7), DONE.slice(7)]);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(await read(res)).toEqual({ text: PARTIAL + DONE, error: null });
  });

  it('fails on the chunk that reports an error, after the lines before it, and cancels the upstream body', async () => {
    const cancel = vi.fn();
    // The error chunk shares a read with the partial text and is split across two.
    const joined = PARTIAL + ERROR;
    const { text, error } = await read(await streamed([joined.slice(0, PARTIAL.length + 20), joined.slice(PARTIAL.length + 20), DONE], cancel));
    expect(text).toBe(PARTIAL + ERROR.slice(0, 20));
    expect(error).toBeInstanceOf(OpenAICompatMidStreamError);
    expect(error).toMatchObject({ code: 'server_error', message: 'The endpoint reported an error mid-stream: Provider disconnected' });
    expect(cancel).toHaveBeenCalledOnce();

    // In one read with the lines before it: those lines first, then the error.
    const oneRead = await read(await streamed([PARTIAL + ERROR + DONE]));
    expect(oneRead.text).toBe(PARTIAL);
    expect(oneRead.error).toBeInstanceOf(OpenAICompatMidStreamError);
  });

  // Review of #741: the lines before the error were re-encoded from decoded text,
  // which resent the start of a character the previous read had split.
  it('forwards a multi-byte character split across reads once, before an error in the next read', async () => {
    const line = data({ choices: [{ index: 0, delta: { content: 'a€b' }, finish_reason: null }] });
    const bytes = encoder.encode(line + ERROR);
    const cut = encoder.encode(line.slice(0, line.indexOf('€'))).length + 2;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut));
        controller.enqueue(bytes.slice(cut));
        controller.close();
      },
    });
    const res = await withStreamErrors(async () => new Response(body))('https://openrouter.ai/api/v1/chat/completions');
    const { text, error } = await read(res);
    expect(text).toBe(line);
    expect(error).toBeInstanceOf(OpenAICompatMidStreamError);
  });

  it.each([
    ['a top-level error alone', { error: { code: 502, message: 'Upstream error' } }, 502, 'Upstream error'],
    ["the choice's error", { choices: [{ index: 0, delta: {}, error: { message: 'boom' } }] }, undefined, 'boom'],
    ['finish_reason "error" with no error object', { choices: [{ index: 0, delta: {}, finish_reason: 'error' }] }, undefined, 'no message'],
  ])('fails on %s', async (_name, chunk, code, message) => {
    const { text, error } = await read(await streamed([data(chunk).replace(/\n/g, '\r\n')]));
    expect(text).toBe('');
    expect(error).toMatchObject({ code, message: `The endpoint reported an error mid-stream: ${message}` });
  });

  it('leaves error statuses, other lines and an unterminated last line alone', async () => {
    const failed = Response.json({ error: { message: 'bad key' } }, { status: 401 });
    expect(await withStreamErrors(async () => failed)('https://openrouter.ai/api/v1/chat/completions')).toBe(failed);
    const other = [': OPENROUTER PROCESSING\n', 'event: error\n', 'data: not json\n', `data: {"error":null,"choices":[{"delta":{"content":"x"}}]}\n`, ERROR.trimEnd()];
    expect(await read(await streamed(other))).toEqual({ text: other.join(''), error: null });
  });

  it('classifies its error as a retryable provider error, and anything else as the provider does', () => {
    const fallback = vi.fn(() => ({ kind: 'aborted' as const }));
    const classify = classifyStreamError(fallback);
    expect(classify(new OpenAICompatMidStreamError('server_error', 'Provider disconnected'))).toEqual({
      kind: 'provider_error',
      providerCode: 'server_error',
      message: 'The endpoint reported an error mid-stream: Provider disconnected',
      retryable: true,
    });
    expect(classify(new OpenAICompatMidStreamError(undefined, undefined))).toMatchObject({ providerCode: 'stream_error', retryable: true });
    expect(fallback).not.toHaveBeenCalled();
    const other = new Error('x');
    expect(classify(other)).toEqual({ kind: 'aborted' });
    expect(fallback).toHaveBeenCalledWith(other);
    expect(classifyStreamError(undefined)(other)).toBeNull();
  });
});
