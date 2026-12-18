import { afterEach, describe, expect, it, vi } from 'vitest';

// src/lib/app-url.ts: the deployment names the public URL, not the app.

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

async function appUrl(env: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const { getAppUrl } = await import('./app-url');
  return getAppUrl;
}

describe('getAppUrl', () => {
  it('is APP_URL, without a trailing slash', async () => {
    expect((await appUrl({ APP_URL: 'https://query.example.com/', QN_DEFAULT_APP_URL: 'https://other.example.com' }))()).toBe('https://query.example.com');
  });

  it("falls back to QN_DEFAULT_APP_URL, a base for links that isn't an accepted origin", async () => {
    expect((await appUrl({ APP_URL: undefined, QN_DEFAULT_APP_URL: ' https://links.example.com/ ' }))()).toBe('https://links.example.com');
    expect((await appUrl({ APP_URL: '  ', QN_DEFAULT_APP_URL: 'https://links.example.com' }))()).toBe('https://links.example.com');
  });

  it('is localhost on the configured port when neither is set, and says so once in production', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getAppUrl = await appUrl({ APP_URL: undefined, QN_DEFAULT_APP_URL: undefined, NODE_ENV: 'production', PORT: '4317' });
    expect(getAppUrl()).toBe('http://localhost:4317');
    expect(getAppUrl()).toBe('http://localhost:4317');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['http://127.0.0.1:4317', true],
    ['http://localhost:3000', true],
    ['http://[::1]:3000', true],
    ['http://query.localhost', true],
    ['https://query.example.com', false],
    ['http://192.168.1.20:3000', false],
    ['https://127.0.0.1.example.com', false],
    ['not a url', false],
  ])('knows an address only its own computer can open: %s', async (url, local) => {
    // Whatever APP_URL says: a server without one is still reached at its public host.
    vi.stubEnv('APP_URL', local ? 'https://query.example.com' : undefined);
    const { isLocalOnly } = await import('./app-url');
    expect(isLocalOnly(url)).toBe(local);
  });

  it('stays quiet in development, on port 3000 by default', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await appUrl({ APP_URL: undefined, QN_DEFAULT_APP_URL: undefined, NODE_ENV: 'development', PORT: undefined }))()).toBe('http://localhost:3000');
    expect(warn).not.toHaveBeenCalled();
  });
});
