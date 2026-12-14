import type { Page } from '@/lib/keyset';

// CSV export of the admin audit log and query history: the rows the
// list shows for the same filters, fetched with the list's keyset paging a
// batch at a time as the response is read, so the file is never held whole.

/** The most rows one export returns: the newest ones matching the filters. */
export const EXPORT_ROW_CAP = 100_000;
/** Rows fetched per keyset page. */
export const EXPORT_BATCH_SIZE = 1_000;

// Excel reads a CSV without a byte-order mark as the system code page.
const BOM = '\uFEFF';

// A spreadsheet runs a cell starting with one of these as a formula.
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * One CSV cell: quoted when it holds a comma, quote or line break, and a text
 * cell that a spreadsheet would read as a formula (`=`, `+`, `-`, `@`, tab, CR)
 * prefixed with `'`. Numbers and booleans as they are; objects as JSON.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str: string;
  if (typeof value === 'number' || typeof value === 'boolean') str = String(value);
  else if (typeof value === 'object') str = JSON.stringify(value);
  else str = String(value);
  if (typeof value !== 'number' && typeof value !== 'boolean' && FORMULA_START.test(str)) str = `'${str}`;
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export interface ExportSpec<T> {
  /** Header row, one name per cell of `toRow`. */
  columns: string[];
  toRow: (row: T) => unknown[];
  /** One keyset page from `cursor` (null = the first). */
  fetchPage: (limit: number, cursor: string | null) => Promise<Page<T>>;
  /** Defaults to EXPORT_ROW_CAP and EXPORT_BATCH_SIZE. */
  cap?: number;
  batchSize?: number;
}

/**
 * The CSV body (BOM, header line, CRLF between lines): pages fetched on
 * demand from the first, following nextCursor, stopping at the last page or
 * after `cap` rows.
 */
export function keysetCsvStream<T>({ columns, toRow, fetchPage, cap = EXPORT_ROW_CAP, batchSize = EXPORT_BATCH_SIZE }: ExportSpec<T>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let cursor: string | null = null;
  let sent = 0;
  let done = false;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(BOM + columns.map(csvCell).join(',')));
    },
    async pull(controller) {
      if (done || sent >= cap) {
        controller.close();
        return;
      }
      const page = await fetchPage(Math.min(batchSize, cap - sent), cursor);
      let chunk = '';
      for (const row of page.items) chunk += '\r\n' + toRow(row).map(csvCell).join(',');
      sent += page.items.length;
      cursor = page.nextCursor;
      done = cursor === null;
      if (chunk) controller.enqueue(encoder.encode(chunk));
    },
  });
}

/** The CSV response for `stream`, downloaded as `<name>-<UTC date>.csv`. */
export function csvResponse(stream: ReadableStream<Uint8Array>, name: string, now: Date = new Date()): Response {
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}-${now.toISOString().slice(0, 10)}.csv"`,
      'Cache-Control': 'no-store',
      'X-Export-Row-Cap': String(EXPORT_ROW_CAP),
    },
  });
}
