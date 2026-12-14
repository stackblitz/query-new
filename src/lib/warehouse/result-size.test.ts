import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ResultTooLargeError } from './errors';
import { DEFAULT_RESULT_MAX_BYTES, estimateBytes, readTextWithinBudget, readWithinBudget, ResultBudget } from './result-size';

describe('estimateBytes', () => {
  it('counts strings by length, bytes by byteLength, and scalars as a few bytes', () => {
    expect(estimateBytes('x'.repeat(1_000))).toBe(1_000);
    expect(estimateBytes(Buffer.alloc(300))).toBe(300);
    expect(estimateBytes(42)).toBe(8);
    expect(estimateBytes(BigInt('9007199254740993'))).toBe(8);
    expect(estimateBytes(true)).toBe(4);
    expect(estimateBytes(null)).toBe(4);
  });

  it('counts arrays and objects by their parts, keys included', () => {
    expect(estimateBytes(['ab', 'cd'])).toBe(2 + (2 + 1) * 2);
    expect(estimateBytes({ name: 'x'.repeat(100) })).toBe(2 + 'name'.length + 100 + 2);
    // A row with a nested JSON column: the big string inside is what counts.
    expect(estimateBytes({ id: 1, doc: { items: ['y'.repeat(5_000)] } })).toBeGreaterThan(5_000);
  });
});

describe('ResultBudget', () => {
  it('defaults to DEFAULT_RESULT_MAX_BYTES', () => {
    expect(new ResultBudget().maxBytes).toBe(DEFAULT_RESULT_MAX_BYTES);
    expect(new ResultBudget(undefined).maxBytes).toBe(DEFAULT_RESULT_MAX_BYTES);
  });

  it('takes the budget exactly, and throws ResultTooLargeError past it', () => {
    const budget = new ResultBudget(100);
    budget.add(60);
    budget.add(40);
    const error = (() => {
      try {
        budget.add(1);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(ResultTooLargeError);
    expect(error).toMatchObject({ maxBytes: 100, message: 'The result is too large to read (over 100 bytes). Narrow the query: select fewer columns or rows, or aggregate.' });
  });

  it('counts rows by estimateBytes, so one huge cell is enough', () => {
    expect(() => new ResultBudget(1_000).addRow({ big: 'x'.repeat(2_000) })).toThrow(ResultTooLargeError);
    expect(() => new ResultBudget(1_000).addRow({ small: 'x'.repeat(10) })).not.toThrow();
  });

  it('names a budget of a MiB or more in MiB', () => {
    expect(new ResultTooLargeError(DEFAULT_RESULT_MAX_BYTES).message).toContain('(over 16 MiB)');
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity])('refuses a budget of %s', (maxBytes) => {
    expect(() => new ResultBudget(maxBytes)).toThrow(`Invalid maxBytes: ${maxBytes}`);
  });
});

describe('readWithinBudget', () => {
  it("resolves with read's result while the bytes stay within the budget, and stops listening", async () => {
    const socket = new EventEmitter();
    const reading = readWithinBudget(socket, new ResultBudget(1_000), vi.fn(), async () => {
      socket.emit('data', Buffer.alloc(600));
      socket.emit('data', Buffer.alloc(400));
      return 'rows';
    });
    expect(await reading).toBe('rows');
    expect(socket.listenerCount('data')).toBe(0);
  });

  it('rejects at once past the budget and stops the transfer once, though read never settles', async () => {
    const socket = new EventEmitter();
    const stop = vi.fn();
    const reading = readWithinBudget(socket, new ResultBudget(1_000), stop, () => new Promise<never>(() => {}));
    for (let i = 0; i < 5; i++) socket.emit('data', Buffer.alloc(400));
    await expect(reading).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount('data')).toBe(0);
  });

  it("rejects with read's own error within the budget", async () => {
    const socket = new EventEmitter();
    await expect(readWithinBudget(socket, new ResultBudget(), vi.fn(), () => Promise.reject(new Error('syntax error')))).rejects.toThrow('syntax error');
    expect(socket.listenerCount('data')).toBe(0);
  });
});

describe('readTextWithinBudget', () => {
  /** A body of `chunks` chunks of `size` bytes, made as they are read; `pulled` counts them. */
  function body(chunks: number, size: number) {
    const state = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulled === chunks) return controller.close();
        state.pulled++;
        controller.enqueue(new TextEncoder().encode('a'.repeat(size)));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { response: new Response(stream), state };
  }

  it('reads a body within the budget whole', async () => {
    const { response } = body(3, 100);
    expect(await readTextWithinBudget(response, new ResultBudget(300))).toBe('a'.repeat(300));
  });

  it('keeps a character split across chunks whole', async () => {
    const bytes = new TextEncoder().encode('héllo');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      },
    });
    expect(await readTextWithinBudget(new Response(stream), new ResultBudget(100))).toBe('héllo');
  });

  it('cancels an endless body once past the budget', async () => {
    const { response, state } = body(Number.MAX_SAFE_INTEGER, 1_000);
    await expect(readTextWithinBudget(response, new ResultBudget(10_000))).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(state.pulled).toBeLessThan(20);
    expect(state.cancelled).toBe(true);
  });

  it('reads no body as empty', async () => {
    expect(await readTextWithinBudget(new Response(null, { status: 204 }), new ResultBudget(1))).toBe('');
  });
});
