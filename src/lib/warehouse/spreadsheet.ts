// Browser and server agree on the snapshot. No workbook bytes, paths, executable
// formulas or arbitrary SQL types enter the adapter. Blank cells become NULL.
export const SHEET_MAX_BYTES = 2 * 1024 * 1024;
export const SHEET_MAX_COLUMNS = 100;
export const SHEET_MAX_ROWS = 20000;
export const SHEET_MAX_CELLS = 100000;
export const SHEET_LIMIT = 'Choose a smaller sheet (2 MB of data, up to 20,000 rows, 100 columns and 100,000 cells).';

export interface Sheet {
  headers: string[];
  rows: string[][];
}

export function validateSheet({ headers, rows }: Sheet): void {
  if (!Array.isArray(headers) || !headers.length || !Array.isArray(rows) || !rows.length) throw new Error('Include a header row and at least one row of data.');
  if (headers.length > SHEET_MAX_COLUMNS || rows.length > SHEET_MAX_ROWS || headers.length * rows.length > SHEET_MAX_CELLS) throw new Error(SHEET_LIMIT);
  if (headers.some((h) => typeof h !== 'string' || !h.trim() || h.length > 128 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(h))) {
    throw new Error('Give each column a short name in the first row (up to 128 characters, no line breaks).');
  }
  if (new Set(headers.map((h) => h.trim().toLowerCase())).size !== headers.length) throw new Error('Give each column a different name in the first row.');
  if (rows.some((row) => !Array.isArray(row) || row.length !== headers.length || row.some((v) => typeof v !== 'string' || v.includes('\0')))) {
    throw new Error('Check that each row has the same number of columns and your file is UTF-8.');
  }
}

export function readSheet(value: string): Sheet {
  try {
    if (!value || value.length > SHEET_MAX_BYTES || new TextEncoder().encode(value).length > SHEET_MAX_BYTES) throw new Error();
    const { headers, rows } = JSON.parse(value);
    validateSheet({ headers, rows });
    return { headers, rows };
  } catch {
    // Never return a parser error: it can quote the input.
    throw new Error('Invalid spreadsheet data. Check the format and size, then upload it again.');
  }
}

// Preserve codes with leading zeroes, large identifiers and mixed columns as
// text. Do not turn partial numbers, currency strings or dates into amounts.
export function sheetTypes({ headers, rows }: Sheet): ('REAL' | 'TEXT')[] {
  return headers.map((_, i) => {
    let numeric = false;
    for (const row of rows) {
      const v = row[i];
      if (!v) continue;
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v) || v.replace(/[-.]/g, '').length > 15) return 'TEXT';
      numeric = true;
    }
    return numeric ? 'REAL' : 'TEXT';
  });
}
