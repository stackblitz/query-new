import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { pipeline, Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import type { FetchLike } from './guarded-fetch';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
/** Node's global agent's: a request outlasting it only emits 'timeout', which nothing here acts on. */
const IDLE_SOCKET_MS = 5000;
/**
 * Global fetch's (undici's headersTimeout and bodyTimeout): a host silent this
 * long before the head, or between two body bytes, fails the request, whatever
 * the caller's signal. Auth.js passes no signal, and the SDKs' timers stop at the head.
 */
export const HEADERS_TIMEOUT_MS = 300_000;
export const BODY_TIMEOUT_MS = 300_000;
/**
 * The most body any answer may have, decoded or sent as is: a few
 * hundred compressed bytes can inflate to GiBs, and a host can send them plain.
 *
 * The largest legitimate answer is a Databricks INLINE result. Its docs cap one
 * at 25 MiB, counted on the engine's internal representation, not the JSON.
 * JSON_ARRAY writes every value as a quoted string, so the JSON runs larger:
 * about 3.5x for a DOUBLE or TIMESTAMP, 6x for an ARRAY of BOOLEAN (a byte an
 * element, as Spark stores one), 7x for a control character escaped twice
 * inside an ARRAY or STRUCT. The adapter's row_limit (at most 10,001 rows, for
 * introspection; run_sql's is 1,001) adds 3 bytes a row and a cell: 3 MiB at
 * 100 columns. So 7 x 25 + 3 = 178 MiB, under 256 (an estimate: no real
 * workspace measured).
 * It also stays under half of V8's longest string (~512 MiB), which
 * response.text() must still build. Far over any LLM or auth answer.
 */
export const MAX_BODY_BYTES = 256 * 1024 * 1024;

/** A body over MAX_BODY_BYTES: the read errors with this. */
export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`response body over ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** undici's errors for its two timeouts, by the same codes. */
function timeoutError(name: 'HeadersTimeoutError' | 'BodyTimeoutError'): Error {
  const error = new Error(name === 'HeadersTimeoutError' ? 'Headers Timeout Error' : 'Body Timeout Error');
  return Object.assign(error, { name, code: name === 'HeadersTimeoutError' ? 'UND_ERR_HEADERS_TIMEOUT' : 'UND_ERR_BODY_TIMEOUT' });
}

/** Errors the body once more than `limit` bytes pass. */
function capped(limit: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > limit) return callback(new BodyTooLargeError(limit));
      callback(null, chunk);
    },
    // A destroyed stream still hands out what it holds while flowing, and
    // Readable.toWeb enqueues that into a cancelled stream: an uncaught
    // ERR_INVALID_STATE. A plain body's first bytes are here before the caller
    // can cancel, as the SDKs do before a retry. Pausing isn't
    // enough: a read after an abort pulls, and toWeb's pull resumes the cap.
    destroy(error, callback) {
      this.pause();
      this.removeAllListeners('data'); // only Readable.toWeb listens
      callback(error);
    },
  });
}

/**
 * Passes the encoded body on, or `empty` (no content, encoded) if it had no
 * bytes: zlib errors on no input, where global fetch reads such a body as ''.
 */
function orEmpty(empty: Buffer): Transform {
  let seen = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen ||= chunk.length > 0;
      callback(null, chunk);
    },
    flush(callback) {
      callback(null, seen ? undefined : empty);
    },
  });
}

const EMPTY = { gzip: zlib.gzipSync(Buffer.alloc(0)), deflate: zlib.deflateSync(Buffer.alloc(0)), br: zlib.brotliCompressSync(Buffer.alloc(0)) };

// fetch's (undici's) flushes: a body whole by its framing but cut inside the
// compressed stream ends with what it decoded, where zlib's default rejects (Z_BUF_ERROR).
const ZLIB_AS_FETCH = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
const BROTLI_AS_FETCH = { flush: zlib.constants.BROTLI_OPERATION_FLUSH, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH };

/**
 * fetch's (undici's) inflate for `deflate`: zlib-wrapped as the coding says
 * when the first byte is a zlib header's, else raw, which some servers send.
 */
function inflateAsFetch(): Transform {
  let inflate: zlib.Inflate | zlib.InflateRaw | undefined;
  // The inflater ends at its stream's end, before flush if any byte follows it.
  let ended = false;
  const out = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!inflate) {
        if (chunk.length === 0) return callback();
        const zlibInflate = (chunk[0] & 0x0f) === 0x08 ? zlib.createInflate(ZLIB_AS_FETCH) : zlib.createInflateRaw(ZLIB_AS_FETCH);
        // Backpressure goes through to the inflater, so an unread bomb stops inflating.
        zlibInflate.on('data', (data: Buffer) => {
          if (!out.push(data)) zlibInflate.pause();
        });
        zlibInflate.on('error', (error) => out.destroy(error));
        zlibInflate.once('end', () => (ended = true));
        inflate = zlibInflate;
      }
      inflate.write(chunk, () => callback());
    },
    flush(callback) {
      if (!inflate || ended) return callback();
      inflate.once('end', () => callback());
      inflate.end();
    },
    destroy(error, callback) {
      inflate?.destroy();
      callback(error);
    },
  });
  const read = out._read.bind(out);
  out._read = (size) => {
    inflate?.resume();
    read(size);
  };
  return out;
}

const DECODERS: Record<string, () => NodeJS.ReadWriteStream[]> = {
  gzip: () => [orEmpty(EMPTY.gzip), zlib.createGunzip(ZLIB_AS_FETCH)],
  'x-gzip': () => [orEmpty(EMPTY.gzip), zlib.createGunzip(ZLIB_AS_FETCH)],
  deflate: () => [orEmpty(EMPTY.deflate), inflateAsFetch()],
  br: () => [orEmpty(EMPTY.br), zlib.createBrotliDecompress(BROTLI_AS_FETCH)],
};
/** fetch's limit: each coding is another decoder in the pipeline. */
const MAX_CODINGS = 5;

/**
 * The streams that read the body, in order, as fetch decodes it: every coding
 * (`gzip, gzip`, or two headers, which Node joins), undone last first; none
 * for identity or if one coding is one fetch doesn't know. The bytes off the
 * socket and each layer's output are capped, not only the last's: a bomb in a
 * middle layer can inflate to GiBs that the layer under it turns into nothing
 * (empty stored blocks), and the socket can send those endlessly.
 */
function decoder(encoding: string | undefined): NodeJS.ReadWriteStream[] {
  const codings = encoding ? encoding.toLowerCase().split(',').map((coding) => coding.trim()) : [];
  if (codings.length > MAX_CODINGS) throw new Error(`too many content-encodings in response: ${codings.length}, maximum allowed is ${MAX_CODINGS}`);
  if (codings.length === 0 || !codings.every((coding) => Object.hasOwn(DECODERS, coding))) return [capped(MAX_BODY_BYTES)];
  return [capped(MAX_BODY_BYTES), ...codings.reverse().flatMap((coding) => [...DECODERS[coding](), capped(MAX_BODY_BYTES)])];
}

function fetchFailed(cause: unknown): TypeError {
  return new TypeError('fetch failed', { cause });
}

/**
 * fetch over node:http(s) whose sockets resolve names only through `lookup`
 * (HostGuard.lookup), so the address the host policy checked is the one
 * connected to (DNS rebinding). Global fetch takes no lookup (that
 * needs undici's Agent, not a dependency) and resolves the name again itself.
 * IP literals skip lookup: check those first (HostGuard.check).
 *
 * Its own keep-alive agents hold only sockets opened through `lookup`, so
 * reusing one never skips the check; an idle one closes after 5 s, as in
 * Node's global agent. An explicit agent also keeps an env-configured proxy
 * (NODE_USE_ENV_PROXY) from routing around `lookup`.
 *
 * It never follows a redirect: one rejects as fetch's `redirect: 'error'`
 * does, unless the request asks for 'manual'. Failures reject as fetch's do: a
 * TypeError('fetch failed') whose cause is the socket's error (a
 * HostRefusedError from `lookup` included), or the signal's reason once it aborts.
 *
 * The host is whatever an org admin typed, so every answer settles the
 * request: one that can't be made a Response (a control byte in the status
 * line), an upgrade or 101, or a socket closed before the head all reject,
 * as do more content codings than fetch takes. A body past
 * MAX_BODY_BYTES, decoded or not, errors with a BodyTooLargeError, as does
 * any one layer of stacked codings decoding past it.
 *
 * As in global fetch, a host silent for HEADERS_TIMEOUT_MS before the head
 * rejects, and one silent for BODY_TIMEOUT_MS mid-body errors the body; a
 * caller's signal that aborts first wins.
 */
export function pinnedFetch(lookup: LookupFunction): FetchLike {
  const agents = {
    'http:': new http.Agent({ keepAlive: true, timeout: IDLE_SOCKET_MS, lookup }),
    'https:': new https.Agent({ keepAlive: true, timeout: IDLE_SOCKET_MS, lookup }),
  };

  return async (input, init) => {
    const request = new Request(input, init);
    // The caller's own signal, not request.signal: that copy follows it only
    // weakly, so once the socket is gone a GC can drop the abort.
    // An input Request's signal is such a copy too, whose controller only that
    // Request holds: the listeners below read the signal through its owner, so
    // they keep the Request, and the abort, for as long as they listen.
    // Unsupported: a Request made from another (new Request(request),
    // request.clone()). Its signal follows the first Request's, which only the
    // caller held, so a GC can still drop the abort. No caller in this repo
    // makes one (pinned-fetch.test.ts checks).
    const owner: { readonly signal: AbortSignal } = init?.signal ? { signal: init.signal } : input instanceof Request ? input : request;
    const url = new URL(request.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw fetchFailed(new Error(`unsupported scheme ${url.protocol}`));
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    // A front door may refuse a request with no user-agent; global fetch sent 'node'.
    const headers: Record<string, string> = { accept: '*/*', 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'query-new', ...Object.fromEntries(request.headers) };
    if (body) headers['content-length'] = String(body.length);

    return new Promise<Response>((resolve, reject) => {
      if (owner.signal.aborted) return reject(owner.signal.reason);
      let response: http.IncomingMessage | undefined;
      // The body's stream: the cap at the pipeline's end, which still inflates after the socket ends.
      let stream: Readable | undefined;
      let resolved = false;
      // The head's timeout, then the body's, re-armed on every byte from the socket.
      let timer: NodeJS.Timeout | undefined;
      // Unset if client.request throws: the timer and the abort listener must not touch it.
      let req: http.ClientRequest | undefined;
      const onAbort = () => {
        clearTimeout(timer);
        const reason: unknown = owner.signal.reason;
        // Errors a body still being read with the reason, as fetch does.
        (stream ?? response)?.destroy(reason instanceof Error ? reason : new Error(String(reason)));
        req?.destroy();
        reject(reason);
      };
      const done = () => {
        clearTimeout(timer);
        owner.signal.removeEventListener('abort', onAbort);
      };
      owner.signal.addEventListener('abort', onAbort, { once: true });
      const fail = (error: unknown) => {
        // Once resolved, the body's stream reports errors, and the abort listener stays until it closes.
        if (resolved) return;
        done();
        response?.destroy();
        req?.destroy();
        reject(fetchFailed(error));
      };

      const client = url.protocol === 'https:' ? https : http;
      timer = setTimeout(() => fail(timeoutError('HeadersTimeoutError')), HEADERS_TIMEOUT_MS).unref();
      const onResponse = (res: http.IncomingMessage) => {
        response = res;
        clearTimeout(timer);
        try {
          const status = res.statusCode ?? 0;
          if (REDIRECT_STATUSES.has(status) && request.redirect !== 'manual') return fail(new Error('unexpected redirect'));
          if (status < 200 || status > 599) return fail(new Error(`invalid status ${status}`));
          const responseHeaders = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          if (NULL_BODY_STATUSES.has(status) || request.method === 'HEAD') {
            const empty = new Response(null, { status, statusText: res.statusMessage, headers: responseHeaders });
            res.once('close', done);
            res.resume();
            // Node reads a body for a 205; nobody can read or cancel this one, so one
            // still unfinished once the parser is through this chunk holds the socket for nothing.
            setImmediate(() => {
              if (!res.complete) res.destroy();
            });
            resolved = true;
            return resolve(empty);
          }
          const streams = decoder(res.headers['content-encoding']);
          // pipeline passes the socket's errors and an abort on to the decoders and the caps.
          pipeline([res, ...streams], () => {});
          const body = streams.at(-1) as Transform;
          stream = body;
          const idle = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              // Held back by a reader that's behind, not by the host: undici doesn't count that either.
              if (res.readableFlowing === false) idle();
              else body.destroy(timeoutError('BodyTimeoutError'));
            }, BODY_TIMEOUT_MS).unref();
          };
          idle();
          res.on('data', idle);
          res.once('end', () => clearTimeout(timer));
          const answer = new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, { status, statusText: res.statusMessage, headers: responseHeaders });
          stream.once('close', done);
          resolved = true;
          resolve(answer);
        } catch (error) {
          // e.g. new Response refusing a status text with a control byte, which Node's parser accepts
          fail(error);
        }
      };
      try {
        req = client.request(url, { method: request.method, headers, agent: agents[url.protocol as 'http:' | 'https:'], lookup }, onResponse);
      } catch (error) {
        // A header value Request accepts but Node's http refuses (ERR_INVALID_CHAR,
        // e.g. a control byte in a token): reject as fetch does, timer and listener gone.
        return fail(error);
      }
      // Node destroys the socket of an upgrade nothing listens for, with no 'error'.
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        fail(new Error('unexpected upgrade'));
      });
      req.on('error', fail);
      // Any other way the socket goes before the head arrives (a no-op once settled).
      req.once('close', () => {
        if (!response) fail(new Error('closed without a response'));
      });
      req.end(body);
    });
  };
}
