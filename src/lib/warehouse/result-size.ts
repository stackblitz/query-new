import { ResultTooLargeError } from './errors';

// How much of a result runQuery reads into memory (RunQueryOptions.maxBytes).
// A row cap alone doesn't bound it: one cell can hold a gigabyte, and a
// connection's host can be a server the org runs itself, which can send
// whatever it likes. Each adapter counts the result where it first lands in
// this process and stops reading past the budget: the socket's bytes for
// drivers that buffer a whole protocol message before they hand over a row
// (pg, mysql2), the response body's for HTTP answers read raw (ClickHouse,
// Databricks), the rows' estimated size for SDKs that hand over a row or a
// page at a time (Snowflake, BigQuery). Past the budget the query fails with
// ResultTooLargeError rather than coming back cut: `truncated` means "the
// first maxRows rows", and a cut by bytes could leave no whole row at all.

/** RunQueryOptions.maxBytes when the caller sets none: what the agent, a paper block or a chart reads, at most a few thousand rows. */
export const DEFAULT_RESULT_MAX_BYTES = 16 * 1024 * 1024;

/** For the reads of up to 100,000 rows: CSV downloads (DOWNLOAD_ROW_LIMIT) and saved SQL read whole (SAVED_SQL_MAX_ROWS). */
export const LARGE_RESULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * About how many bytes `value` takes, cheaply (no serialisation): a string
 * its length, bytes their byteLength, a number 8; arrays and objects their
 * parts, plus their keys and a little for the punctuation.
 */
export function estimateBytes(value: unknown): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'string':
      return value.length;
    case 'number':
    case 'bigint':
      return 8;
    case 'boolean':
      return 4;
    case 'function':
    case 'symbol':
      return 0;
  }
  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof Date) return 24;
  if (Array.isArray(value)) {
    let bytes = 2;
    for (const item of value) bytes += estimateBytes(item) + 1;
    return bytes;
  }
  let bytes = 2;
  for (const [key, item] of Object.entries(value)) bytes += key.length + estimateBytes(item) + 2;
  return bytes;
}

/** A query's byte budget: what has been read so far, against `maxBytes`. */
export class ResultBudget {
  private used = 0;

  constructor(readonly maxBytes: number = DEFAULT_RESULT_MAX_BYTES) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error(`Invalid maxBytes: ${maxBytes}`);
  }

  /** Counts `bytes` more; throws ResultTooLargeError once the total is past maxBytes. */
  add(bytes: number): void {
    this.used += bytes;
    if (this.used > this.maxBytes) throw new ResultTooLargeError(this.maxBytes);
  }

  /** Counts a row (or a value) by estimateBytes. */
  addRow(row: unknown): void {
    this.add(estimateBytes(row));
  }
}

/** What emits the bytes it receives as 'data' events: a socket, a response body. */
export interface ByteSource {
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  off(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
}

/**
 * `read()`, with every chunk `source` emits meanwhile counted against
 * `budget`. Past it the call rejects at once with ResultTooLargeError and
 * `stop` drops the transfer (destroy the socket, abort the request), so the
 * driver buffers nothing more; how `read` then ends is ignored, as a driver
 * may never settle a command whose connection went away. For drivers that
 * buffer a whole message before they parse it: a server can announce one of
 * any length, so counting parsed rows would come too late. `source` must
 * already be flowing (a socket the driver reads, a stream already piped), as a
 * 'data' listener starts a paused one.
 */
export function readWithinBudget<T>(source: ByteSource, budget: ResultBudget, stop: () => void, read: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const count = (chunk: Uint8Array) => {
      try {
        budget.add(chunk.byteLength);
      } catch (error) {
        source.off('data', count);
        reject(error);
        stop();
      }
    };
    source.on('data', count);
    const settle = <V>(done: (value: V) => void) => (value: V) => {
      source.off('data', count);
      done(value);
    };
    read().then(settle(resolve), settle(reject));
  });
}

/**
 * `response`'s body as text, its bytes counted against `budget` as they
 * arrive: past it the body is cancelled and the read rejects with
 * ResultTooLargeError. An error of the body itself (pinnedFetch's
 * BodyTooLargeError) rejects as it is.
 */
export async function readTextWithinBudget(response: Response, budget: ResultBudget): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    try {
      budget.add(value.byteLength);
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
    text += decoder.decode(value, { stream: true });
  }
}
