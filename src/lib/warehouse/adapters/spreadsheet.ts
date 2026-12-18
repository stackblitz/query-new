import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { filterTables } from '../checks';
import { DIALECTS } from '../dialects';
import { QueryTimeoutError, ResultTooLargeError } from '../errors';
import { spreadsheetForm } from '../forms/spreadsheet';
import { SETUP_GUIDES } from '../guides';
import { dedupeColumnNames, toJsonSafe } from '../normalize';
import { QueryRefusedError } from '../query-errors';
import { assertReadOnlySql } from '../read-only';
import { DEFAULT_RESULT_MAX_BYTES } from '../result-size';
import type { ConnectionSettings } from '../settings';
import { spreadsheetConnection } from '../settings/spreadsheet';
import { introspectionSnapshot } from '../snapshot';
import { readSheet, sheetTypes, type Sheet } from '../spreadsheet';
import type { QueryResult, RunQueryOptions, WarehouseAdapter, WarehouseClient } from '../types';

type Reply = { error: 'size' | 'query' } | { names: string[]; rows: unknown[][]; truncated: boolean };
export class SheetQueryError extends Error {}

let active = 0;
async function querySheet(sheet: Sheet, types: string[], sql: string, options: RunQueryOptions): Promise<QueryResult> {
  const started = Date.now();
  const { maxRows, timeoutMs, signal, params = [], maxBytes = DEFAULT_RESULT_MAX_BYTES } = options;
  if (signal?.aborted) throw new QueryTimeoutError('aborted', timeoutMs);
  assertReadOnlySql(sql, DIALECTS.sqlite);
  if (sql.includes('\0') || !Array.isArray(params) || params.some(Array.isArray)) throw new SheetQueryError('Use a single SELECT and positional ? parameters.');
  if (active >= 4) throw new Error('Several spreadsheet queries are running. Try again shortly.');
  const worker = new Worker(path.join(process.cwd(), 'src/lib/warehouse/adapters/spreadsheet-worker.mjs'), {
    workerData: { sheet, types, sql, params, maxRows, maxBytes },
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 96 },
  });
  active++;
  const listeners = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const reply = await new Promise<Reply>((resolve, reject) => {
      const failed = () => reject(new Error('The spreadsheet reader stopped. Try a smaller sheet or a simpler query.'));
      worker.once('message', resolve);
      worker.once('error', failed);
      worker.once('exit', failed);
      timer = setTimeout(() => reject(new QueryTimeoutError('timeout', timeoutMs)), timeoutMs);
      signal?.addEventListener('abort', () => reject(new QueryTimeoutError('aborted', timeoutMs)), { signal: listeners.signal });
    });
    if ('error' in reply) {
      if (reply.error === 'size') throw new ResultTooLargeError(maxBytes);
      throw new SheetQueryError('Use a read-only SQLite SELECT on main.sheet. Check column names, double quotes and parameters.');
    }
    const columns = dedupeColumnNames(reply.names);
    const rows = reply.rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, toJsonSafe(row[i])])));
    return { columns, rows, truncated: reply.truncated, usage: { durationMs: Date.now() - started, rowsRead: rows.length } };
  } finally {
    clearTimeout(timer);
    listeners.abort();
    try {
      await worker.terminate();
    } finally {
      active--;
    }
  }
}

function clientFor(sheet: Sheet): WarehouseClient {
  const types = sheetTypes(sheet);
  const table = { schema: 'main', name: 'sheet', kind: 'TABLE' as const, rowEstimate: sheet.rows.length };
  let open = true;
  return {
    async runQuery(sql, options) {
      if (!open) throw new Error('Spreadsheet connection closed');
      return querySheet(sheet, types, sql, options);
    },
    async listSchemas() {
      return { schemas: [{ name: 'main', tableCount: 1 }], complete: true };
    },
    async listTables(filter = {}) {
      if (filter.schemas && !filter.schemas.some((s) => s.toLowerCase() === 'main')) return [];
      return filterTables([table], filter.pattern);
    },
    async describeTable(ref) {
      if (ref.schema.toLowerCase() !== 'main' || ref.name.toLowerCase() !== 'sheet') throw new SheetQueryError('Use main.sheet for this spreadsheet.');
      const columns = sheet.headers.map((name, i) => ({ name, type: types[i], nullable: true }));
      return { table, kind: 'TABLE', columns, rowCount: sheet.rows.length };
    },
    snapshot(options) {
      return introspectionSnapshot(this, { engine: 'spreadsheet', database: 'spreadsheet', defaultSchema: 'main' }, options);
    },
    isOpen: () => open,
    errorCode: (error) => spreadsheetAdapter.errorCode(error),
    async close() { open = false; },
  };
}

export const spreadsheetAdapter: WarehouseAdapter<ConnectionSettings<'spreadsheet'>> = {
  ...spreadsheetConnection,
  dialect: 'sqlite',
  form: spreadsheetForm,
  setupGuide: SETUP_GUIDES.spreadsheet,
  capabilities: { semanticViews: false, dryRun: false, serverRowLimit: true, readOnlySession: true, bytesUsage: false },
  binds: ['question'],
  async connect(_settings, secrets) {
    return clientFor(readSheet(secrets.sheet));
  },
  async test(_settings, secrets, options) {
    const check = { id: 'sheet', label: 'Read spreadsheet' };
    try {
      const client = clientFor(readSheet(secrets.sheet));
      await client.runQuery('SELECT count(*) FROM main.sheet', { maxRows: 1, timeoutMs: options?.timeoutMs ?? 10000 });
      return { ok: true, checks: [{ ...check, status: 'pass', message: 'Ready for read-only questions.' }] };
    } catch {
      return { ok: false, checks: [{ ...check, status: 'fail', message: 'Could not read this spreadsheet. Check the file or try a smaller export.' }] };
    }
  },
  errorCode: (error) => error instanceof SheetQueryError ? 'SPREADSHEET_QUERY' : 'SPREADSHEET_ERROR',
  isInputError: (error) => error instanceof SheetQueryError || error instanceof QueryRefusedError || error instanceof ResultTooLargeError,
};
