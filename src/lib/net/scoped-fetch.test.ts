import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withOriginFetch } from './scoped-fetch';

const base = vi.fn(async (input: string | URL | Request) => new Response(`base ${String(input)}`));
const routed = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
  // What the routed fetch calls (guardedFetch's late-bound global fetch) is the wrapped one, not the route again.
  await globalThis.fetch(input);
  return new Response('routed');
});

beforeEach(() => {
  base.mockClear();
  routed.mockClear();
  vi.stubGlobal('fetch', base);
});
afterEach(() => vi.unstubAllGlobals());

describe('withOriginFetch', () => {
  it("sends the scope's requests to its origin through the route, and nothing else", async () => {
    const texts = await withOriginFetch('https://llm.acme.dev', routed, async () => [
      await (await fetch('https://llm.acme.dev/v1/messages')).text(),
      await (await fetch('https://hooks.slack.com/x')).text(),
    ]);
    expect(texts).toEqual(['routed', 'base https://hooks.slack.com/x']);
    expect(routed).toHaveBeenCalledOnce();
    expect(base.mock.calls.map(([url]) => String(url))).toEqual(['https://llm.acme.dev/v1/messages', 'https://hooks.slack.com/x']);
  });

  it('leaves requests outside the scope alone, though the global fetch stays wrapped', async () => {
    await withOriginFetch('https://llm.acme.dev', routed, async () => {});
    await fetch('https://llm.acme.dev/v1/messages');
    expect(routed).not.toHaveBeenCalled();
    expect(base).toHaveBeenCalledOnce();
  });

  it('routes the scope of a second copy of this module too (a bundler may load it twice)', async () => {
    await withOriginFetch('https://llm.acme.dev', routed, async () => {});
    vi.resetModules();
    const copy = await import('./scoped-fetch');
    expect(copy.withOriginFetch).not.toBe(withOriginFetch);
    await copy.withOriginFetch('https://llm.acme.dev', routed, () => fetch('https://llm.acme.dev/v1/messages'));
    expect(routed).toHaveBeenCalledOnce();
  });

  it('wraps once, and again only over a fetch that replaced it', async () => {
    await withOriginFetch('https://llm.acme.dev', routed, async () => {});
    const wrapped = globalThis.fetch;
    await withOriginFetch('https://llm.acme.dev', routed, async () => {});
    expect(globalThis.fetch).toBe(wrapped);

    // As Next.js does once: a patch over the wrapper. Wrapped again, and the inner layer stays inert.
    const patched = vi.fn((input: string | URL | Request, init?: RequestInit) => wrapped(input, init));
    globalThis.fetch = patched as typeof fetch;
    await withOriginFetch('https://llm.acme.dev', routed, () => fetch('https://llm.acme.dev/v1/messages'));
    expect(globalThis.fetch).not.toBe(patched);
    expect(routed).toHaveBeenCalledOnce();
    expect(patched).toHaveBeenCalledOnce();
  });
});
