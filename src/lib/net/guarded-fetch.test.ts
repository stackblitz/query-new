import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGzip } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { ANY_HOST, guardResolving } from './__fixtures__/host-guard';
import { redirectingFetch, redirectTo } from './__fixtures__/redirecting-fetch';
import { guardedFetch } from './guarded-fetch';
import { HostRefusedError, TENANT_HOST_POLICY } from './host-policy';

describe('guardedFetch', () => {
  const ok = () => vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('ok'));

  it('checks the host of every request, a Request or URL included, before fetching', async () => {
    let address = '203.0.113.10';
    const guard = guardResolving({ 'api.acme.dev': () => address });
    const fetch = ok();
    const guarded = guardedFetch(TENANT_HOST_POLICY, { guard, fetch });
    await guarded('https://api.acme.dev/a');
    await guarded(new URL('https://api.acme.dev/b'));
    await guarded(new Request('https://api.acme.dev/c'));
    expect(guard.calls).toEqual(['api.acme.dev', 'api.acme.dev', 'api.acme.dev']);
    address = '10.0.0.5';
    await expect(guarded('https://api.acme.dev/d')).rejects.toThrow('"api.acme.dev" could not be reached. Check the host and use a public endpoint.');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('refuses IP literals without DNS', async () => {
    const guard = guardResolving({});
    const fetch = ok();
    const guarded = guardedFetch({ allowPrivate: true }, { guard, fetch });
    await expect(guarded('https://[::ffff:169.254.169.254]/')).rejects.toThrow(/cloud metadata/);
    await expect(guarded('https://0x7f.1/')).rejects.toThrow(/loopback/);
    await guarded('https://10.0.0.5/');
    expect(guard.calls).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('refuses redirects whatever the caller asked for', async () => {
    const fetch = ok();
    await guardedFetch(TENANT_HOST_POLICY, { guard: guardResolving({ 'api.acme.dev': '203.0.113.10' }), fetch })('https://api.acme.dev/', { method: 'POST', redirect: 'follow' });
    expect(fetch.mock.calls[0][1]).toEqual({ method: 'POST', redirect: 'error' });
  });

  // Without the pin, global fetch resolved the name again after the check.
  it('connects only to an address that passed: a name that turns loopback after the check is refused at connect', async () => {
    let accepted = 0;
    const server = createServer((_req, res) => {
      accepted++;
      res.end('internal');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const global = vi.fn(async () => new Response('global'));
    vi.stubGlobal('fetch', global);
    try {
      let answers = 0;
      const guard = guardResolving({ 'rebind.acme.dev': () => (answers++ === 0 ? '203.0.113.10' : '127.0.0.1') });
      const error = await guardedFetch(TENANT_HOST_POLICY, { guard })(`http://rebind.acme.dev:${port}/`).catch((e: unknown) => e);
      expect((error as TypeError).cause).toBeInstanceOf(HostRefusedError);
      expect(guard.calls).toEqual(['rebind.acme.dev', 'rebind.acme.dev']);
      expect(accepted).toBe(0);
      expect(global).not.toHaveBeenCalled();
      // An exempt (vendor) host still goes through global fetch.
      expect(await (await guardedFetch(TENANT_HOST_POLICY, { guard, exempt: () => true })('https://api.vendor.dev/')).text()).toBe('global');
    } finally {
      vi.unstubAllGlobals();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each(['identity', 'gzip'])('streams a checked host\'s answer as it arrives (server-sent events from an LLM gateway): content-encoding %s', async (encoding) => {
    let finish = () => {};
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', ...(encoding === 'gzip' ? { 'content-encoding': 'gzip' } : {}) });
      if (encoding === 'gzip') {
        const gzip = createGzip();
        gzip.pipe(res);
        gzip.write('data: first\n\n');
        gzip.flush();
        finish = () => gzip.end('data: last\n\n');
        return;
      }
      res.write('data: first\n\n');
      finish = () => res.end('data: last\n\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const response = await guardedFetch(TENANT_HOST_POLICY, { guard: ANY_HOST })(`http://127.0.0.1:${port}/`);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      // The server holds the rest back until the first event was read.
      expect((await reader.read()).value).toBe('data: first\n\n');
      finish();
      expect((await reader.read()).value).toBe('data: last\n\n');
      expect((await reader.read()).done).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('skips only the address check for an exempt host: a 3xx from it to a refused host is not followed', async () => {
    const guard = guardResolving({});
    const fetch = redirectingFetch({ 'https://a.vendor.dev/': redirectTo('http://10.0.0.5/') });
    const guarded = guardedFetch(TENANT_HOST_POLICY, { guard, fetch, exempt: (host) => host.endsWith('.vendor.dev') });
    await expect(guarded('https://A.Vendor.dev/', { redirect: 'follow' })).rejects.toThrow(/fetch failed/);
    expect(fetch.visited).toEqual(['https://a.vendor.dev/']);
    expect(guard.calls).toEqual([]);
    await expect(guarded('https://other.dev/')).rejects.toThrow('"other.dev" could not be reached. Check the host and use a public endpoint.');
    expect(guard.calls).toEqual(['other.dev']);
  });
});
