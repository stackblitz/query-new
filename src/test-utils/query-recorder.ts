import { getTableName, is, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * A mock `db` that records the shape of every query it runs: the builder
 * calls in order, tables by name, conditions as SQL text, with their bound
 * params kept apart. Each awaited query resolves to the next queued rows, or
 * none. For tests that assert two inputs make the same queries, e.g. that an
 * answer can't be told apart by the work done.
 *
 *   vi.mock('@/lib/db', async () => ({ db: (await import('@/test-utils/query-recorder')).recordingDb }));
 */

export interface RecordedQuery {
  shape: string;
  params: unknown[];
}

const dialect = new PgDialect();
const recorded: RecordedQuery[] = [];
const queued: unknown[][] = [];

function render(arg: unknown, params: unknown[]): string {
  if (is(arg, Table)) return getTableName(arg);
  if (is(arg, SQL)) {
    const q = dialect.sqlToQuery(arg);
    params.push(...q.params);
    return q.sql;
  }
  if (typeof arg === 'function') return 'fn';
  if (arg && typeof arg === 'object') return `{${Object.keys(arg).join(',')}}`;
  return JSON.stringify(arg) ?? 'undefined';
}

function builder(start: string): unknown {
  const calls = [start];
  const params: unknown[] = [];
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void) => {
          recorded.push({ shape: calls.join('.'), params });
          resolve(queued.shift() ?? []);
        };
      }
      return (...args: unknown[]) => {
        calls.push(`${String(prop)}(${args.map((a) => render(a, params)).join(', ')})`);
        return proxy;
      };
    },
  });
  return proxy;
}

export const recordingDb = {
  select: (fields?: unknown) => builder(`select(${render(fields, [])})`),
  insert: (table: unknown) => builder(`insert(${render(table, [])})`),
  update: (table: unknown) => builder(`update(${render(table, [])})`),
  delete: (table: unknown) => builder(`delete(${render(table, [])})`),
};

export const queries = {
  /** Every query run since the last reset, in order. */
  get recorded(): readonly RecordedQuery[] {
    return recorded;
  },
  /** Queues the rows the next awaited queries resolve to, in order. */
  queue(...rows: unknown[][]) {
    queued.push(...rows);
  },
  reset() {
    recorded.length = 0;
    queued.length = 0;
  },
};
