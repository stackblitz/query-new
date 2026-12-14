import { getEventListeners } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https from 'node:https';
import net, { type AddressInfo, type LookupFunction } from 'node:net';
import { join } from 'node:path';
import { pipeline, Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import tls, { type TLSSocket } from 'node:tls';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import zlib, { brotliCompressSync, gzipSync } from 'node:zlib';
import Anthropic from '@anthropic-ai/sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardResolving } from './__fixtures__/host-guard';
import { HostRefusedError, TENANT_HOST_POLICY } from './host-policy';
import { BODY_TIMEOUT_MS, BodyTooLargeError, HEADERS_TIMEOUT_MS, MAX_BODY_BYTES, pinnedFetch } from './pinned-fetch';

// Requests resolve through the given lookup only, so the host
// policy's checked answer is the address connected to.

let server: Server;
let port: number;
let handled = 0;

const MiB = 1024 * 1024;
const ZEROS = Buffer.alloc(MiB);
const GZIP_ZEROS = gzipSync(ZEROS, { level: 1 });

/** `n` zero bytes, as is or gzipped, a MiB at a time: gzip members concatenate into one body. */
function* zeros(n: number, gzip: boolean): Generator<Buffer> {
  for (let i = 0; i < Math.floor(n / MiB); i++) yield gzip ? GZIP_ZEROS : ZEROS;
  if (n % MiB) yield gzip ? gzipSync(Buffer.alloc(n % MiB)) : ZEROS.subarray(0, n % MiB);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const routes: Record<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>> = {
  '/echo': async (req, res) => {
    const body = await readBody(req);
    res.writeHead(201, { 'content-type': 'application/json', 'x-reply': 'yes' });
    res.end(JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], length: req.headers['content-length'], agent: req.headers['user-agent'], body }));
  },
  '/gzip': (_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' });
    res.end(gzipSync(JSON.stringify({ rows: [[1]] })));
  },
  '/redirect': (_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  },
  '/empty': (_req, res) => {
    res.writeHead(204);
    res.end();
  },
  '/slow-head': () => {},
  '/slow-body': (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('partial');
  },
  // A byte now and after each of two 200 s waits (on the test's clock), then silence.
  '/trickle': (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('a');
    setTimeout(() => {
      res.write('b');
      setTimeout(() => res.write('c'), 200_000);
    }, 200_000);
  },
  // CODED_JSON as raw deflate (no zlib wrapper) under Content-Encoding: deflate. ?framing=length|chunked
  '/raw-deflate': (req, res) => {
    const wire = zlib.deflateRawSync(CODED_JSON);
    const chunked = new URL(req.url!, 'http://x').searchParams.get('framing') === 'chunked';
    res.writeHead(200, { 'content-encoding': 'deflate', ...(chunked ? {} : { 'content-length': String(wire.length) }) });
    if (chunked) res.flushHeaders();
    res.end(wire);
  },
  // CODED_JSON as zlib deflate, then a byte past the end of its stream, in the same write or ?split=1 a later one.
  '/deflate-trailing': (req, res) => {
    const wire = zlib.deflateSync(CODED_JSON);
    res.writeHead(200, { 'content-encoding': 'deflate', 'content-length': String(wire.length + 1) });
    if (new URL(req.url!, 'http://x').searchParams.get('split') !== '1') return void res.end(Buffer.concat([wire, Buffer.from([0])]));
    res.write(wire);
    setTimeout(() => res.end(Buffer.from([0])), 50);
  },
  // ?n=<bytes> on the wire under content-encoding deflate: a zlib header, then empty stored blocks, which inflate to nothing.
  '/stored-empty': (req, res) => {
    const n = Number(new URL(req.url!, 'http://x').searchParams.get('n'));
    const blocks = Buffer.concat(Array<Buffer>(Math.floor(MiB / STORED_EMPTY.length)).fill(STORED_EMPTY));
    res.writeHead(200, { 'content-encoding': 'deflate' });
    pipeline(
      Readable.from(
        (function* () {
          yield Buffer.from([0x78, 0x01]);
          for (let sent = 2; sent < n; sent += blocks.length) yield blocks;
        })(),
      ),
      res,
      () => {},
    );
  },
  // ?depth=1..5: bomb(depth) under five gzip codings.
  '/bomb': (req, res) => {
    const wire = bomb(Number(new URL(req.url!, 'http://x').searchParams.get('depth')));
    res.writeHead(200, { 'content-encoding': 'gzip, gzip, gzip, gzip, gzip', 'content-length': String(wire.length) });
    res.end(wire);
  },
  '/slow-gzip': (_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
    const gzip = zlib.createGzip();
    gzip.pipe(res);
    gzip.write('partial');
    gzip.flush();
  },
  // A provider's rate limit, the whole short body in one write. ?encoding=gzip|identity
  '/rate-limited': (req, res) => {
    const body = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } });
    const gzip = new URL(req.url!, 'http://x').searchParams.get('encoding') === 'gzip';
    res.writeHead(429, { 'content-type': 'application/json', ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
    res.end(gzip ? gzipSync(body) : body);
  },
  // Anthropic's API: overloaded (529, a plain JSON error) on a test's first request, then an answer.
  '/v1/messages': (_req, res) => {
    if (handled === 1) {
      res.writeHead(529, { 'content-type': 'application/json', 'retry-after-ms': '1' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
  },
  // A few hundred bytes on the wire, all sent at once, that inflate to 16 MiB.
  '/br-16mib': (_req, res) => {
    res.writeHead(200, { 'content-encoding': 'br' });
    res.end(brotliCompressSync(Buffer.alloc(16 * 1024 * 1024), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }));
  },
  // An empty body that still names an encoding. ?encoding=gzip|deflate|br&status=<n>&framing=length|chunked
  '/empty-encoded': (req, res) => {
    const query = new URL(req.url!, 'http://x').searchParams;
    const chunked = query.get('framing') === 'chunked';
    res.writeHead(Number(query.get('status')), { 'content-encoding': query.get('encoding')!, ...(chunked ? {} : { 'content-length': '0' }) });
    // Sends the head before end(), which would otherwise add a Content-Length: 0.
    if (chunked) res.flushHeaders();
    res.end();
  },
  // CODED_JSON under ?coding=<content-encoding>, applied in its order; ?cut=trailer|half|1 sends only part of
  // the encoded bytes, with a Content-Length that matches them; ?headers=2 repeats the header instead.
  '/coded': (req, res) => {
    const query = new URL(req.url!, 'http://x').searchParams;
    const coding = query.get('coding')!;
    const wire = encoded(CODED_JSON, coding);
    const cut = query.get('cut');
    const sent = cut === 'trailer' ? wire.subarray(0, wire.length - TRAILER[coding]) : cut === 'half' ? wire.subarray(0, wire.length >> 1) : cut ? wire.subarray(0, Number(cut)) : wire;
    res.setHeader('content-encoding', query.get('headers') === '2' ? coding.split(',').map((c) => c.trim()) : coding);
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(sent.length) });
    res.end(sent);
  },
  // ?n=<bytes>&encoding=gzip|identity
  '/zeros': (req, res) => {
    const query = new URL(req.url!, 'http://x').searchParams;
    const gzip = query.get('encoding') === 'gzip';
    res.writeHead(200, gzip ? { 'content-encoding': 'gzip' } : {});
    pipeline(Readable.from(zeros(Number(query.get('n')), gzip)), res, () => {});
  },
};

const CODED_JSON = Buffer.from(JSON.stringify({ rows: Array.from({ length: 40 }, (_, i) => [i, `row ${i}`]) }));
/** Bytes cut by ?cut=trailer: gzip's CRC and length and deflate's Adler-32 (all the data is left), brotli's last byte. */
const TRAILER: Record<string, number> = { gzip: 8, deflate: 4, br: 1 };
const ENCODERS: Record<string, (b: Buffer) => Buffer> = { gzip: gzipSync, 'x-gzip': gzipSync, deflate: (b) => zlib.deflateSync(b), br: brotliCompressSync };

/** A deflate stored block of no bytes, not the last: inflates to nothing. */
const STORED_EMPTY = Buffer.from([0, 0, 0, 0xff, 0xff]);
/** A gzip member's header, and its end: a last empty stored block, then the CRC-32 and size of nothing. */
const NOTHING_HEAD = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
const NOTHING_TAIL = Buffer.from([1, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]);
const BOMB_MIB = 4096;

/**
 * A body for five gzip codings whose layer `depth` (1: the first undone)
 * inflates to 4 GiB. Above 5 that's one gzip member of empty stored blocks,
 * which the next layer turns into nothing, so no byte reaches the last; at 5 it's zeros.
 */
function bomb(depth: number): Buffer {
  const filler = depth === 5 ? ZEROS : Buffer.concat(Array<Buffer>(Math.floor(MiB / STORED_EMPTY.length)).fill(STORED_EMPTY));
  // gzip members concatenate: the 4 GiB is the same compressed MiB again and again.
  const member = gzipSync(filler, { level: 9 });
  const ends = depth === 5 ? [[], []] : [[gzipSync(NOTHING_HEAD)], [gzipSync(NOTHING_TAIL)]];
  let wire = Buffer.concat([...ends[0], ...Array<Buffer>(BOMB_MIB).fill(member), ...ends[1]]);
  for (let layer = 1; layer < depth; layer++) wire = gzipSync(wire, { level: 9 });
  return wire;
}

/** `body` under a Content-Encoding value, first coding applied first; one no encoder knows is left out. */
function encoded(body: Buffer, coding: string): Buffer {
  return coding.split(',').reduce((b, c) => ENCODERS[c.trim().toLowerCase()]?.(b) ?? b, body);
}

/** Reads a body to its end without keeping it: its length, or the error the read rejects with. */
async function drain(response: Response): Promise<unknown> {
  const reader = response.body!.getReader();
  let length = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) length += chunk.value.length;
    return length;
  } catch (error) {
    return error;
  }
}

/** Resolves to what `promise` settles to, or to 'pending' if it hasn't within `ms`. */
function within(promise: Promise<unknown>, ms = 1000): Promise<unknown> {
  return Promise.race([promise.catch((e: unknown) => e), sleep(ms, 'pending')]);
}

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** A few full GCs, each in its own task so WeakRefs made earlier can clear. */
async function collectGarbage(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await sleep(10);
    gc();
  }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    handled++;
    void routes[new URL(req.url!, 'http://x').pathname]?.(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  handled = 0;
});

/** Answers every name with the local server's address, recording the names asked. */
function loopbackLookup(): LookupFunction & { asked: string[] } {
  const asked: string[] = [];
  const lookup: LookupFunction = (hostname, options, callback) => {
    asked.push(hostname);
    if (options.all) return (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: '127.0.0.1', family: 4 }]);
    callback(null, '127.0.0.1', 4);
  };
  return Object.assign(lookup, { asked });
}

describe('pinnedFetch', () => {
  it('connects to the address its lookup gives, not what DNS says for the name', async () => {
    const lookup = loopbackLookup();
    // .test never resolves in DNS: only the lookup can have answered it.
    const response = await pinnedFetch(lookup)(`http://warehouse.test:${port}/echo?x=1`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ statement: 'SELECT 1' }),
    });
    expect(response.status).toBe(201);
    expect(response.ok).toBe(true);
    expect(response.headers.get('x-reply')).toBe('yes');
    expect(await response.json()).toEqual({ method: 'POST', url: '/echo?x=1', auth: 'Bearer t', type: 'application/json', length: '24', agent: 'query-new', body: '{"statement":"SELECT 1"}' });
    expect(lookup.asked).toEqual(['warehouse.test']);
  });

  it("sends a user-agent (a WAF may refuse a request without one); the caller's wins", async () => {
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/echo`, { headers: { 'User-Agent': 'caller/1' } });
    expect(await response.json()).toMatchObject({ agent: 'caller/1' });
  });

  it('refuses a name whose answer turned internal after the check (DNS rebinding)', async () => {
    let answers = 0;
    const guard = guardResolving({ 'rebind.example.com': () => (answers++ === 0 ? '203.0.113.10' : '127.0.0.1') });
    await guard.check('rebind.example.com', TENANT_HOST_POLICY);
    const error = await pinnedFetch(guard.lookup(TENANT_HOST_POLICY))(`http://rebind.example.com:${port}/echo`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe('fetch failed');
    expect((error as TypeError).cause).toBeInstanceOf(HostRefusedError);
    expect(guard.calls).toEqual(['rebind.example.com', 'rebind.example.com']);
    expect(handled).toBe(0);
  });

  it('decodes a gzip body', async () => {
    expect(await (await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/gzip`)).json()).toEqual({ rows: [[1]] });
  });

  // zlib errors on no input at all; global fetch reads such a body as ''.
  it.each(['gzip', 'deflate', 'br'].flatMap((encoding) => [200, 400].flatMap((status) => ['length', 'chunked'].map((framing) => [encoding, status, framing] as const))))(
    'reads an empty body with content-encoding %s as global fetch does: status %i, %s',
    async (encoding, status, framing) => {
      const path = `/empty-encoded?encoding=${encoding}&status=${status}&framing=${framing}`;
      const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}${path}`);
      expect(response.status).toBe(status);
      expect(response.headers.get('transfer-encoding')).toBe(framing === 'chunked' ? 'chunked' : null);
      expect(await response.text()).toBe('');
      expect(await (await fetch(`http://127.0.0.1:${port}${path}`)).text()).toBe('');
    },
  );

  // Global fetch flushes as curl does, so a body whole by its framing but cut
  // inside the compressed stream gives what was decoded; zlib's default rejects.
  it.each(['gzip', 'deflate', 'br'].flatMap((coding) => ['trailer', 'half'].map((cut) => [coding, cut] as const)))(
    'reads a %s body cut inside its compressed stream as global fetch does: %s',
    async (coding, cut) => {
      const path = `/coded?coding=${coding}&cut=${cut}`;
      const text = await (await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}${path}`)).text();
      expect(text).toBe(await (await fetch(`http://127.0.0.1:${port}${path}`)).text());
      if (cut === 'trailer' && coding !== 'br') expect(text).toBe(CODED_JSON.toString());
      else expect(CODED_JSON.toString().startsWith(text) && text.length > 0).toBe(true);
    },
  );

  it('reads a gzip body of its first byte only as global fetch does: empty', async () => {
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/coded?coding=gzip&cut=1`);
    expect(await response.text()).toBe('');
    expect(await (await fetch(`http://127.0.0.1:${port}/coded?coding=gzip&cut=1`)).text()).toBe('');
  });

  it.each([
    ['gzip, gzip', '1'],
    ['gzip,gzip', '1'],
    ['GZIP, x-gzip', '1'],
    ['deflate, gzip', '1'],
    ['gzip, br', '1'],
    ['gzip, gzip, gzip, gzip, gzip', '1'],
    ['gzip, gzip', '2'],
  ])('decodes every content coding as global fetch does: %s, in %s header(s)', async (coding, headers) => {
    const path = `/coded?coding=${encodeURIComponent(coding)}&headers=${headers}`;
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}${path}`);
    expect(await response.text()).toBe(CODED_JSON.toString());
    expect(await (await fetch(`http://127.0.0.1:${port}${path}`)).text()).toBe(CODED_JSON.toString());
  });

  // undici sniffs for it: some old servers send deflate without the zlib wrapper.
  it.each(['length', 'chunked'])('reads a raw deflate body under content-encoding deflate as global fetch does: %s', async (framing) => {
    const path = `/raw-deflate?framing=${framing}`;
    expect(await (await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}${path}`)).text()).toBe(CODED_JSON.toString());
    expect(await (await fetch(`http://127.0.0.1:${port}${path}`)).text()).toBe(CODED_JSON.toString());
  });

  // The inflater ends at the stream's end, before the bytes after it are through.
  it.each(['0', '1'])('reads a deflate body with a byte after its stream as global fetch does: split %s', async (split) => {
    const path = `/deflate-trailing?split=${split}`;
    expect(await within((await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}${path}`)).text())).toBe(CODED_JSON.toString());
    expect(await (await fetch(`http://127.0.0.1:${port}${path}`)).text()).toBe(CODED_JSON.toString());
  });

  it.each(['identity, gzip', 'gzip, zstd'])('passes a body through undecoded, as global fetch does, when a coding is unknown: %s', async (coding) => {
    const path = `/coded?coding=${encodeURIComponent(coding)}`;
    const body = Buffer.from(await (await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}${path}`)).arrayBuffer());
    expect(body.equals(encoded(CODED_JSON, coding))).toBe(true);
    expect(body.equals(Buffer.from(await (await fetch(`http://127.0.0.1:${port}${path}`)).arrayBuffer()))).toBe(true);
  });

  // Global fetch rejects these too on some Node releases but not others (24.2), so no comparison here.
  it('rejects more than five content codings, as fetch does', async () => {
    const error = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/coded?coding=${encodeURIComponent(Array(6).fill('gzip').join(', '))}`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe('fetch failed');
    expect(((error as TypeError).cause as Error).message).toMatch(/too many content-encodings/);
  });

  it("never follows a redirect: rejects as fetch's redirect: 'error', or hands it back with 'manual'", async () => {
    const send = pinnedFetch(loopbackLookup());
    for (const redirect of ['error', 'follow'] as const) {
      await expect(send(`http://warehouse.test:${port}/redirect`, { redirect }), redirect).rejects.toThrow('fetch failed');
    }
    const manual = await send(`http://warehouse.test:${port}/redirect`, { redirect: 'manual' });
    expect(manual.status).toBe(302);
    expect(handled).toBe(3);
  });

  it('gives a 204 a null body', async () => {
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/empty`);
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  it("rejects with the signal's reason, before the answer and while reading the body", async () => {
    const send = pinnedFetch(loopbackLookup());
    await expect(send(`http://warehouse.test:${port}/slow-head`, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ name: 'TimeoutError' });
    const controller = new AbortController();
    const response = await send(`http://warehouse.test:${port}/slow-body`, { signal: controller.signal });
    const reason = new Error('deadline');
    setTimeout(() => controller.abort(reason), 20);
    await expect(response.text()).rejects.toBe(reason);
    const aborted = new AbortController();
    aborted.abort(reason);
    await expect(send(`http://warehouse.test:${port}/echo`, { signal: aborted.signal })).rejects.toBe(reason);
  });

  // request.signal follows the caller's only weakly: once the socket is gone a
  // GC can drop it, and the caller's abort with it.
  it("listens for the abort on the signal the caller passed, and stops once the body closes", async () => {
    const send = pinnedFetch(loopbackLookup());
    const url = `http://warehouse.test:${port}/echo`;
    for (const how of ['init', 'Request'] as const) {
      const controller = new AbortController();
      const request = how === 'Request' ? new Request(url, { signal: controller.signal }) : undefined;
      const signal = request?.signal ?? controller.signal;
      const add = vi.spyOn(signal, 'addEventListener');
      const remove = vi.spyOn(signal, 'removeEventListener');
      await (await (request ? send(request) : send(url, { signal }))).text();
      // fetch's own Request links to the signal too, and never removes its listener: ours is the one removed.
      await vi.waitFor(() => expect(remove, how).toHaveBeenCalledWith('abort', expect.any(Function)));
      expect(add.mock.calls.map(([, listener]) => listener), how).toContain(remove.mock.calls[0][1]);
    }
  });

  // A Request's signal follows the caller's through a controller only that
  // Request holds; the caller here keeps no reference to it.
  it('still aborts on a Request input after a GC, before the answer and while reading the body', async () => {
    const send = pinnedFetch(loopbackLookup());
    const reason = new Error('deadline');
    const head = new AbortController();
    const answer = send(new Request(`http://warehouse.test:${port}/slow-head`, { signal: head.signal }));
    await collectGarbage();
    head.abort(reason);
    expect(await within(answer), 'head').toBe(reason);

    const body = new AbortController();
    const text = (await send(new Request(`http://warehouse.test:${port}/slow-body`, { signal: body.signal }))).text();
    await collectGarbage();
    body.abort(reason);
    expect(await within(text), 'body').toBe(reason);
  });

  it('stops inflating a body at the abort, after its socket has ended', async () => {
    const controller = new AbortController();
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/br-16mib`, { signal: controller.signal });
    const reader = response.body!.getReader();
    await reader.read();
    // Every compressed byte arrived in one write: the socket's side is done.
    await sleep(100);
    const reason = new Error('deadline');
    controller.abort(reason);
    const rest = (async () => {
      for (;;) if ((await reader.read()).done) return 'read to the end';
    })();
    expect(await within(rest)).toBe(reason);
  });

  // A decompression bomb, or the same bytes sent plain: both are capped, by one
  // limit sized over a legitimate Databricks INLINE result's JSON.
  it.each(['gzip', 'identity'])(
    `reads a body of MAX_BODY_BYTES with content-encoding %s, and errors one a byte longer with a BodyTooLargeError`,
    async (encoding) => {
      const send = pinnedFetch(loopbackLookup());
      const url = (n: number) => `http://warehouse.test:${port}/zeros?encoding=${encoding}&n=${n}`;
      expect(await drain(await send(url(MAX_BODY_BYTES)))).toBe(MAX_BODY_BYTES);
      const error = await drain(await send(url(MAX_BODY_BYTES + 1)));
      expect(error).toBeInstanceOf(BodyTooLargeError);
      expect(error).toMatchObject({ limit: MAX_BODY_BYTES, message: `response body over ${MAX_BODY_BYTES} bytes` });
    },
    30_000,
  );

  // A layer the next turns into nothing never reaches the last layer's cap: each is capped.
  // CPU, not wall time: uncapped, the 4 GiB takes ~15 s of it, on any machine's load.
  it.each([1, 2, 3, 4, 5])(
    'stops a decompression bomb in layer %i of five gzip codings fast, with a BodyTooLargeError',
    async (depth) => {
      const start = process.cpuUsage();
      const error = await drain(await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/bomb?depth=${depth}`));
      // Decoding stopped with the read, not merely the read.
      await sleep(200);
      const cpu = process.cpuUsage(start);
      expect(error).toBeInstanceOf(BodyTooLargeError);
      expect((cpu.user + cpu.system) / 1e6).toBeLessThan(5);
    },
    60_000,
  );

  // Empty stored blocks decode to nothing, so no decoded layer's cap would ever see them.
  it(
    'errors a body over MAX_BODY_BYTES on the wire that decodes to nothing with a BodyTooLargeError',
    async () => {
      const error = await drain(await pinnedFetch(loopbackLookup())(`http://warehouse.test:${port}/stored-empty?n=${MAX_BODY_BYTES + MiB}`));
      expect(error).toBeInstanceOf(BodyTooLargeError);
    },
    60_000,
  );

  // pinnedFetch keeps an input Request, but can't keep the one a Request was
  // made from: that shape is unsupported (see the comment in pinnedFetch).
  it('has no caller in the repo that makes a Request from another Request', () => {
    // Every directory of TS that runs: packs/ imports guardedFetch through the @/ alias.
    const callers = ['src', 'packs', 'evals', 'scripts']
      .flatMap((root) => readdirSync(join(process.cwd(), root), { recursive: true, encoding: 'utf8' }).map((file) => join(root, file)))
      .filter((file) => /\.[cm]?tsx?$/.test(file) && !/\.test\.tsx?$|__fixtures__|node_modules/.test(file) && file !== join('src', 'lib', 'net', 'pinned-fetch.ts'))
      .map((file) => ({ file, code: readFileSync(join(process.cwd(), file), 'utf8') }))
      // Through guardedFetch too: #691 routes it to pinnedFetch. Either quote: lib/auth imports with double.
      .filter(({ code }) => /from ['"][^'"]*\/(pinned|guarded)-fetch['"]/.test(code));
    // The scan finds callers of either import style. packs/ is scanned too, with none to pin here.
    expect(callers.map(({ file }) => file)).toEqual(
      expect.arrayContaining([join('src', 'lib', 'warehouse', 'adapters', 'databricks.ts'), join('src', 'lib', 'auth', 'providers.ts')]),
    );
    // Any clone but a Response's (openai-compat-fetch.ts reads a 400's text twice).
    const offenders = callers.filter(({ code }) => /new Request\(|(?:\b(?!res\b|response\b)[\w$]+|\))\.clone\(\)/.test(code)).map(({ file }) => file);
    expect(offenders).toEqual([]);
  });
});

/**
 * Runs `body` with the process's uncaughtException listeners (vitest's among
 * them) swapped for one that records, then waits `settleMs` for late ones: the
 * errors, so a test fails by itself on one.
 */
async function uncaughtDuring(body: () => Promise<void>, settleMs = 100): Promise<unknown[]> {
  const errors: unknown[] = [];
  const record = (error: unknown) => errors.push(error);
  const saved = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', record);
  try {
    await body();
    await sleep(settleMs);
  } finally {
    process.off('uncaughtException', record);
    for (const listener of saved) process.on('uncaughtException', listener);
  }
  return errors;
}

/** The ways a caller drops a body: fetch's, and the two of the Anthropic and OpenAI SDKs' CancelReadableStream. */
const CANCELS = {
  'body.cancel()': (body: ReadableStream<Uint8Array>) => body.cancel(),
  'reader.cancel()': async (body: ReadableStream<Uint8Array>) => {
    const reader = body.getReader();
    const cancelled = reader.cancel();
    reader.releaseLock();
    await cancelled;
  },
  'iterator.return()': async (body: ReadableStream<Uint8Array>) => {
    // Node's ReadableStream is async-iterable; the DOM lib's type doesn't say so.
    await (body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]().return?.();
  },
};

// The Anthropic and OpenAI SDKs cancel a failed answer's body before each
// retry. A plain body's first bytes sat in the cap, and Node's adapter
// enqueued them into the cancelled stream: an uncaught ERR_INVALID_STATE.
describe('cancelling a pinnedFetch body', () => {
  const send = pinnedFetch(loopbackLookup());
  const url = (path: string, encoding: string) => `http://warehouse.test:${port}${path}${path.includes('?') ? '&' : '?'}encoding=${encoding}`;
  const encodings = ['identity', 'gzip'] as const;
  const arriving = { identity: '/slow-body', gzip: '/slow-gzip' };

  it.each(encodings.flatMap((encoding) => (['all there', 'still arriving'] as const).flatMap((body) => Object.keys(CANCELS).map((how) => [encoding, body, how] as const))))(
    'before reading: content-encoding %s, body %s, %s',
    async (encoding, body, how) => {
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const errors = await uncaughtDuring(async () => {
        const response = await send(url(body === 'all there' ? '/rate-limited' : arriving[encoding], encoding), { signal: controller.signal });
        await CANCELS[how as keyof typeof CANCELS](response.body!);
      });
      expect(errors).toEqual([]);
      // The body's stream closed: the abort listener went with it.
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    },
  );

  it.each(encodings.flatMap((encoding) => (['all there', 'still arriving'] as const).map((body) => [encoding, body] as const)))(
    'mid-read: content-encoding %s, body %s',
    async (encoding, body) => {
      const errors = await uncaughtDuring(async () => {
        const response = await send(body === 'all there' ? url(`/zeros?n=${8 * MiB}`, encoding) : url(arriving[encoding], encoding));
        const reader = response.body!.getReader();
        expect((await reader.read()).done).toBe(false);
        await reader.cancel();
      });
      expect(errors).toEqual([]);
    },
  );

  it.each(encodings)('after the end: content-encoding %s', async (encoding) => {
    const errors = await uncaughtDuring(async () => {
      const response = await send(url('/rate-limited', encoding));
      const reader = response.body!.getReader();
      while (!(await reader.read()).done);
      await reader.cancel();
      reader.releaseLock();
      await response.body!.cancel();
    });
    expect(errors).toEqual([]);
  });

  // Fetch's cancel rejects with the reason here. This one may resolve: the
  // body's stream errors with the reason a tick after the abort.
  // A read between the abort and the cancel pulls, which resumes the destroyed
  // cap; Node 24.22 no longer hands it the held chunk, 20.20 and 24.2 do.
  const whens = ['before reading', 'mid-read', 'read, then cancel in the same turn', 'backed up, mid-read: read, then cancel in the same turn'] as const;
  it.each(encodings.flatMap((encoding) => whens.map((when) => [encoding, when] as const)))(
    'after an abort: content-encoding %s, %s',
    async (encoding, when) => {
      const errors = await uncaughtDuring(async () => {
        const controller = new AbortController();
        const backedUp = when.startsWith('backed up');
        const response = await send(backedUp ? url(`/zeros?n=${4 * MiB}`, encoding) : url(arriving[encoding], encoding), { signal: controller.signal });
        const reader = response.body!.getReader();
        if (backedUp) await sleep(30);
        if (when !== 'before reading' && when !== 'read, then cancel in the same turn') await reader.read();
        const reason = new Error('deadline');
        controller.abort(reason);
        const read = when.endsWith('same turn') ? reader.read().catch((e: unknown) => e) : undefined;
        expect([undefined, reason]).toContain(await within(reader.cancel()));
        await read;
      });
      expect(errors).toEqual([]);
    },
  );

  it("lets the Anthropic SDK retry an overloaded answer through it", async () => {
    const client = new Anthropic({ apiKey: 'test', baseURL: `http://provider.test:${port}`, maxRetries: 1, fetch: pinnedFetch(loopbackLookup()) });
    const errors = await uncaughtDuring(async () => {
      const message = await client.messages.create({ model: 'claude-test', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
      expect(message.content).toEqual([{ type: 'text', text: 'ok' }]);
    });
    expect(errors).toEqual([]);
    expect(handled).toBe(2);
  });
});

/**
 * A server that answers every request with the bytes `reply`, then closes (or,
 * with `hold`, keeps the socket open); for answers node:http can't write.
 */
async function rawServer(reply: string, { hold = false } = {}): Promise<net.Server & { port: number; sockets: net.Socket[] }> {
  const sockets: net.Socket[] = [];
  const raw = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    socket.once('data', () => (hold ? socket.write(Buffer.from(reply, 'latin1')) : socket.end(Buffer.from(reply, 'latin1'))));
  });
  await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
  return Object.assign(raw, { port: (raw.address() as AddressInfo).port, sockets });
}

describe('pinnedFetch on a hostile answer', () => {
  const servers: net.Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((s) => {
        for (const socket of (s as Awaited<ReturnType<typeof rawServer>>).sockets) socket.destroy();
        return new Promise((resolve) => s.close(resolve));
      }),
    );
  });

  // The workspace host is whatever an org admin typed, so its server can send
  // any of these. Each must settle the request by itself: no signal here, so a
  // request left pending fails on the test's timeout.
  it.each([
    ['a control byte in the status line', 'HTTP/1.1 200 O\x01K\r\nContent-Length: 2\r\n\r\n{}'],
    ['an unsolicited 101 upgrade', 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: foo\r\nConnection: Upgrade\r\n\r\n'],
    ['a 101 without an Upgrade header', 'HTTP/1.1 101 Switching Protocols\r\n\r\n'],
    ['a 1xx and then no answer', 'HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n'],
    ['headers cut short', 'HTTP/1.1 200 OK\r\nContent-Le'],
    ['a malformed status line', 'HTTP/1.1 2x0 OK\r\n\r\n'],
  ])('rejects %s', async (_name, reply) => {
    const raw = await rawServer(reply);
    servers.push(raw);
    await expect(pinnedFetch(loopbackLookup())(`http://warehouse.test:${raw.port}/`)).rejects.toThrow('fetch failed');
  });

  it('errors a body cut short', async () => {
    const raw = await rawServer('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc');
    servers.push(raw);
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${raw.port}/`);
    await expect(response.text()).rejects.toThrow();
  });

  // The lenient flush covers a stream cut inside a whole body, not a body the socket cut short.
  it.each(['length', 'chunked'])('errors a gzip body the socket cut short: %s', async (framing) => {
    const gzip = gzipSync(CODED_JSON);
    const half = gzip.subarray(0, gzip.length >> 1);
    const body = framing === 'length' ? `Content-Length: ${gzip.length}\r\n\r\n${half.toString('latin1')}` : `Transfer-Encoding: chunked\r\n\r\n${half.length.toString(16)}\r\n${half.toString('latin1')}\r\n`;
    const raw = await rawServer(`HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n${body}`);
    servers.push(raw);
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${raw.port}/`);
    await expect(response.text()).rejects.toThrow();
  });

  // Node's parser reads a body for a 205; one never finished would hold the
  // socket and the abort listener after the request resolved.
  it('lets go of the socket and the abort listener of a null-body answer whose body never ends', async () => {
    const raw = await rawServer('HTTP/1.1 205 Reset Content\r\nContent-Length: 10\r\n\r\nabc', { hold: true });
    servers.push(raw);
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const response = await pinnedFetch(loopbackLookup())(`http://warehouse.test:${raw.port}/`, { signal: controller.signal });
    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
    const [socket] = raw.sockets;
    expect(await within(new Promise((resolve) => (socket.closed ? resolve('closed') : socket.once('close', () => resolve('closed')))))).toBe('closed');
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

/** Resolves once `condition` holds, polling on the real clock. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(5);
}

// Global fetch's headersTimeout and bodyTimeout, 300 s each: Auth.js passes
// no signal, and the SDKs' timers stop at the head. Only setTimeout is faked:
// sockets and `within` keep the real clock.
describe('pinnedFetch on a silent host', () => {
  const send = pinnedFetch(loopbackLookup());
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects once no head has arrived for 300 s, as global fetch does', async () => {
    const answer = send(`http://warehouse.test:${port}/slow-head`).catch((e: unknown) => e);
    await until(() => handled === 1);
    await vi.advanceTimersByTimeAsync(HEADERS_TIMEOUT_MS - 1);
    expect(await within(answer, 50)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const error = await within(answer);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toMatchObject({ message: 'fetch failed', cause: { name: 'HeadersTimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT' } });
  });

  it('errors a body once no byte has arrived for 300 s, counted from the last byte, as global fetch does', async () => {
    const reader = (await send(`http://warehouse.test:${port}/trickle`)).body!.getReader();
    const text = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await text()).toBe('a');
    for (const byte of ['b', 'c']) {
      await vi.advanceTimersByTimeAsync(200_000);
      expect(await text()).toBe(byte);
    }
    // 400 s since the head, none since the last byte.
    const rest = reader.read().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(BODY_TIMEOUT_MS - 1);
    expect(await within(rest, 50)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await within(rest)).toMatchObject({ name: 'BodyTimeoutError', code: 'UND_ERR_BODY_TIMEOUT' });
  });

  it("doesn't count the time a body waits on a reader that's behind", async () => {
    const response = await send(`http://warehouse.test:${port}/zeros?n=${8 * MiB}`);
    // The socket's paused once the streams fill.
    await sleep(100);
    await vi.advanceTimersByTimeAsync(2 * BODY_TIMEOUT_MS);
    expect(await drain(response)).toBe(8 * MiB);
  });

  it("rejects with the caller's signal when it aborts first", async () => {
    const controller = new AbortController();
    const answer = send(`http://warehouse.test:${port}/slow-head`, { signal: controller.signal }).catch((e: unknown) => e);
    await until(() => handled === 1);
    await vi.advanceTimersByTimeAsync(HEADERS_TIMEOUT_MS / 2);
    const reason = new Error('deadline');
    controller.abort(reason);
    expect(await within(answer)).toBe(reason);
  });

  // Request takes a control byte in a header value; Node's http.request throws
  // ERR_INVALID_CHAR before any request exists (a bad org secret, an OAuth token).
  it.each(['the deadline, then an abort', 'an abort, then the deadline'])('leaves no timer or abort listener when Node refuses a header Request accepts: %s', async (order) => {
    const url = `http://warehouse.test:${port}/echo`;
    const init = () => ({ headers: { authorization: 'Bearer bad\x01token' }, signal: controller.signal });
    const controller = new AbortController();
    let error: unknown;
    let left = 0;
    let perRequest = 0;
    const errors = await uncaughtDuring(async () => {
      error = await send(url, init()).catch((e: unknown) => e);
      // Each Request adds one listener to its init's signal: count one to tell them from pinnedFetch's.
      left = getEventListeners(controller.signal, 'abort').length;
      new Request(url, init());
      perRequest = getEventListeners(controller.signal, 'abort').length - left;
      const deadline = () => vi.advanceTimersByTimeAsync(HEADERS_TIMEOUT_MS);
      const abort = () => controller.abort(new Error('late'));
      if (order.startsWith('the deadline')) {
        await deadline();
        abort();
      } else {
        abort();
        await deadline();
      }
    });
    expect(errors).toEqual([]);
    expect(left).toBe(perRequest);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toMatchObject({ message: 'fetch failed', cause: { code: 'ERR_INVALID_CHAR' } });
    expect(handled).toBe(0);
  });
});

/** Self-signed for DNS:warehouse.test (valid to 2126), test-only. */
const WAREHOUSE_TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBgzCCASmgAwIBAgIUfYauGnQt6UkyXecMSjtDmHxLQYowCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOd2FyZWhvdXNlLnRlc3QwIBcNMjYxMTI2MDM1NzQyWhgPMjEy
NjExMDIwMzU3NDJaMBkxFzAVBgNVBAMMDndhcmVob3VzZS50ZXN0MFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAENi+rRbJRRQzA2fpcXuRpqapNByWcuxfQYs0LwE9H
zDntZbbOrk2EquFnZHuJLj+I0sq88tpSw8pXEF+9K6QVTKNNMEswHQYDVR0OBBYE
FAF9SA42FBXPr87VjX8yOlSI0r1lMA8GA1UdEwEB/wQFMAMBAf8wGQYDVR0RBBIw
EIIOd2FyZWhvdXNlLnRlc3QwCgYIKoZIzj0EAwIDSAAwRQIgWDRvNvcgEiSpvvbL
lEV6oK7CYgpUggZLP47B/sexJiUCIQCt0tjIO2cXwiauhs0gRbxXQSlxKeijcE1I
xRTY3oiAPA==
-----END CERTIFICATE-----
`;

const WAREHOUSE_TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgh+wvmT00LY6mHSXn
bRSsKsk3iVzCx1a17xKWiFKGF6ChRANCAAQ2L6tFslFFDMDZ+lxe5Gmpqk0HJZy7
F9BizQvAT0fMOe1lts6uTYSq4Wdke4kuP4jSyrzy2lLDylcQX70rpBVM
-----END PRIVATE KEY-----
`;

// Production is always https://<host>: the socket dials the pinned address,
// while SNI and the certificate check must still use the URL's name.
describe('pinnedFetch over https', () => {
  let tlsServer: https.Server;
  let tlsPort: number;
  const servernames: (string | false | null)[] = [];

  beforeAll(async () => {
    tlsServer = https.createServer({ cert: WAREHOUSE_TEST_CERT, key: WAREHOUSE_TEST_KEY }, (req, res) => {
      servernames.push((req.socket as TLSSocket).servername);
      res.end('ok');
    });
    tlsServer.on('tlsClientError', () => {});
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    tlsPort = (tlsServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    tlsServer.closeAllConnections();
    await new Promise((resolve) => tlsServer.close(resolve));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    servernames.length = 0;
  });

  /** Trusts WAREHOUSE_TEST_CERT as a root, as if a CA had signed it; the chain and name checks stay on. */
  function trustTestCert(): void {
    const connect = tls.connect;
    vi.spyOn(tls, 'connect').mockImplementation(((options: tls.ConnectionOptions) => connect({ ...options, ca: WAREHOUSE_TEST_CERT })) as never);
  }

  it("connects to the pinned address with the URL's name as SNI", async () => {
    trustTestCert();
    const lookup = loopbackLookup();
    const response = await pinnedFetch(lookup)(`https://warehouse.test:${tlsPort}/`);
    expect(await response.text()).toBe('ok');
    expect(servernames).toEqual(['warehouse.test']);
    expect(lookup.asked).toEqual(['warehouse.test']);
  });

  it('refuses a certificate no trusted CA signed', async () => {
    const error = await pinnedFetch(loopbackLookup())(`https://warehouse.test:${tlsPort}/`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe('fetch failed');
    expect((error as TypeError).cause).toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    expect(servernames).toEqual([]);
  });

  it("refuses a trusted certificate for another name, though the pinned address is the server's", async () => {
    trustTestCert();
    for (const host of ['other.test', '127.0.0.1']) {
      const error = await pinnedFetch(loopbackLookup())(`https://${host}:${tlsPort}/`).catch((e: unknown) => e);
      expect((error as TypeError).message, host).toBe('fetch failed');
      expect((error as TypeError).cause, host).toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    }
    expect(servernames).toEqual([]);
  });
});
