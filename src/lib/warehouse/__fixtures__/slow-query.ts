import { vi } from 'vitest';
import type { QueryDeadline } from '../deadlines';
import { QueryTimeoutError } from '../errors';

// Fake slow queries for the deadline tests.

/**
 * A stand-in for snowflake-sdk's Connection whose statements never finish on
 * their own: one ends only when cancelled. `inFlight` is the statements still
 * running on the "warehouse"; 0 once each was cancelled. `destroy` is the pool
 * losing the connection, which a deadline must not cause. `connection` is typed
 * `never` so it passes for the SDK's (only the adapter names that type).
 * SHOW PARAMETERS for the session's STATEMENT_TIMEOUT_IN_SECONDS answers at
 * once with Snowflake's default, and isn't in `execute`.
 */
export function hangingSnowflakeConnection() {
  const state = { inFlight: 0 };
  const cancel = vi.fn();
  const execute = vi.fn((_options: { sqlText: string }) => {
    state.inFlight++;
    let running = true;
    return {
      cancel: (callback?: () => void) => {
        cancel();
        if (running) state.inFlight--;
        running = false;
        callback?.();
      },
    };
  });
  const destroy = vi.fn((callback: (err?: Error) => void) => callback());
  const connection = {
    execute: (options: { sqlText: string; complete?: (err: Error | null, stmt?: unknown, rows?: unknown[]) => void }) => {
      if (!options.sqlText.startsWith('SHOW PARAMETERS')) return execute(options);
      queueMicrotask(() => options.complete?.(null, {}, [{ value: '172800' }]));
      return { cancel: () => {} };
    },
    destroy,
  };
  return { connection: connection as never, execute, cancel, destroy, state };
}

/**
 * A query function above the SDK (executeQuerySnowflake, runBoundAppQuery) that
 * never finishes, stopped as the adapter stops one: at `deadline.timeoutMs`, or
 * when its signal aborts, it rejects with QueryTimeoutError and records the
 * cancel. Run without a deadline it fails at once, so a path that passes none
 * fails its test rather than hanging it.
 */
export function slowQueries() {
  const state = { inFlight: 0, cancelled: [] as ('timeout' | 'aborted')[], deadlines: [] as QueryDeadline[] };
  const run = (deadline: QueryDeadline | undefined): Promise<never> =>
    new Promise((_resolve, reject) => {
      if (!deadline) return reject(new Error('The query ran without a deadline'));
      state.deadlines.push(deadline);
      if (deadline.signal?.aborted) return reject(new QueryTimeoutError('aborted', deadline.timeoutMs));
      state.inFlight++;
      const stop = (reason: 'timeout' | 'aborted') => {
        clearTimeout(timer);
        deadline.signal?.removeEventListener('abort', onAbort);
        state.inFlight--;
        state.cancelled.push(reason);
        reject(new QueryTimeoutError(reason, deadline.timeoutMs));
      };
      const onAbort = () => stop('aborted');
      const timer = setTimeout(() => stop('timeout'), deadline.timeoutMs);
      deadline.signal?.addEventListener('abort', onAbort, { once: true });
    });
  return { run, state };
}
