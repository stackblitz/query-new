import { parse } from 'csv-parse/browser/esm/sync';
import { Unzip, UnzipInflate } from 'fflate';
import { SHEET_LIMIT, SHEET_MAX_BYTES, SHEET_MAX_CELLS, SHEET_MAX_COLUMNS, SHEET_MAX_ROWS, validateSheet, type Sheet } from '@/lib/warehouse/spreadsheet';

// Only the selected sheet's values go to the server, never the source file.
export interface Worksheet {
  name: string;
  read: () => Sheet;
}

const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const invalid = 'Could not read this workbook. Try exporting the tab as CSV (UTF-8).';

function checked([headers, ...rows]: string[][]): Sheet {
  const sheet = { headers, rows };
  validateSheet(sheet);
  if (new TextEncoder().encode(JSON.stringify(sheet)).length > SHEET_MAX_BYTES) throw new Error(SHEET_LIMIT);
  return sheet;
}

function csv(bytes: Uint8Array): Sheet {
  let rows: string[][];
  try {
    rows = parse(text(bytes), {
      bom: true, skip_empty_lines: true, to: SHEET_MAX_ROWS + 2,
      on_record(row: string[], info) {
        if (row.length > SHEET_MAX_COLUMNS || (info.records - 1) * row.length > SHEET_MAX_CELLS) throw new Error(SHEET_LIMIT);
        return row;
      },
    });
  } catch (err) {
    if (err instanceof Error && err.message === SHEET_LIMIT) throw err;
    throw new Error('Save as CSV (UTF-8) with commas between columns. Check the quotes and column count on each row.');
  }
  return checked(rows);
}

// Bound actual inflated bytes, not the sizes advertised by the ZIP. Never
// unpack files to disk, follow external links, or load macros and drawings.
function workbook(bytes: Uint8Array) {
  const parts = new Map<string, Uint8Array[]>();
  let unfinished = 0;
  let remaining = 12 * 1024 * 1024;
  let entries = 0;
  const zip = new Unzip((file) => {
    if (++entries > 512) throw new Error(SHEET_LIMIT);
    if (!/^xl\/(?:workbook|_rels\/workbook\.xml\.rels|sharedStrings|styles|worksheets\/sheet\d+)(?:\.xml)?$/.test(file.name)) return;
    if (parts.has(file.name)) throw new Error(invalid);
    if (file.originalSize !== undefined && file.originalSize > remaining) throw new Error(SHEET_LIMIT);
    unfinished++;
    const chunks: Uint8Array[] = [];
    parts.set(file.name, chunks);
    file.ondata = (error, chunk, final) => {
      if (final) unfinished--;
      if (error) throw new Error(remaining < 0 ? SHEET_LIMIT : invalid);
      remaining -= chunk.length;
      if (remaining < 0) throw new Error(SHEET_LIMIT);
      chunks.push(chunk);
    };
    file.start();
  });
  zip.register(UnzipInflate);
  for (let i = 0; i < bytes.length; i += 1024) zip.push(bytes.subarray(i, i + 1024), i + 1024 >= bytes.length);
  if (unfinished) throw new Error(invalid);
  return (name: string) => {
    const chunks = parts.get('xl/' + name);
    if (!chunks) return null;
    const data = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
    let pos = 0;
    for (const chunk of chunks) { data.set(chunk, pos); pos += chunk.length; }
    const xml = text(data);
    if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml)) throw new Error(invalid);
    // Refuse markup floods before asking the browser to allocate a DOM.
    let elements = 0;
    for (let i = 0; i < xml.length; i++) {
      if (xml[i] === '<' && xml[i + 1] !== '/' && ++elements > 350000) throw new Error(SHEET_LIMIT);
    }
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error(invalid);
    return doc;
  };
}

function dateStyles(styles: Document | null) {
  const custom = new Set(Array.from(styles?.querySelectorAll('numFmt') ?? [])
    .filter((f) => /[ymdhis]/i.test((f.getAttribute('formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')))
    .map((f) => Number(f.getAttribute('numFmtId'))));
  return Array.from(styles?.querySelectorAll('cellXfs > xf') ?? [], (f) => {
    const id = Number(f.getAttribute('numFmtId'));
    return (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || custom.has(id);
  });
}

function excel(bytes: Uint8Array): Worksheet[] {
  const part = workbook(bytes);
  const book = part('workbook.xml');
  const rels = part('_rels/workbook.xml.rels');
  if (!book || !rels) throw new Error(invalid);
  const date1904 = /^(1|true)$/.test(book.querySelector('workbookPr')?.getAttribute('date1904') ?? '');
  const dates = dateStyles(part('styles.xml'));
  const string = (cell: Element) => Array.from(cell.querySelectorAll('t'), (node) => node.textContent ?? '').join('');
  const strings = Array.from(part('sharedStrings.xml')?.querySelectorAll('si') ?? [], string);
  function value(cell: Element): string {
    const type = cell.getAttribute('t');
    if (type === 'inlineStr') return string(cell);
    const raw = cell.querySelector('v')?.textContent;
    if (type === 'e' || (cell.querySelector('f') && !raw)) throw new Error('Fix formula errors and save the workbook with calculated values, or export as CSV.');
    if (!raw) return '';
    if (type === 's') {
      if (strings[Number(raw)] == null) throw new Error(invalid);
      return strings[Number(raw)];
    }
    if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
    if ((!type || type === 'n') && dates[Number(cell.getAttribute('s'))]) {
      const n = Number(raw);
      const epoch = date1904 ? 24107 : n < 60 ? 25568 : 25569;
      const iso = new Date(Math.round((n - epoch) * 86400000)).toISOString();
      return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
    }
    return raw;
  }
  const tabs = Array.from(book.querySelectorAll('sheets > sheet')).filter((s) => !s.hasAttribute('state') || s.getAttribute('state') === 'visible');
  if (!tabs.length) throw new Error(invalid);
  return tabs.map((tab) => {
    const link = Array.from(rels.querySelectorAll('Relationship')).find((r) => r.getAttribute('Id') === tab.getAttribute('r:id'));
    const path = link?.getAttribute('Target')?.replace(/^\/?xl\//, '') ?? '';
    return { name: tab.getAttribute('name') ?? 'Sheet', read() {
      if (!/^worksheets\/sheet\d+\.xml$/.test(path)) throw new Error(invalid);
      const doc = part(path);
      if (!doc) throw new Error(invalid);
      const rows: string[][] = [];
      let size = 0;
      for (const row of doc.querySelectorAll('sheetData > row')) {
        const cells: string[] = [];
        for (const cell of row.querySelectorAll('c')) {
          const letters = /^([A-Z]+)\d+$/.exec(cell.getAttribute('r') ?? '')?.[1];
          if (!letters) throw new Error(invalid);
          const index = Array.from(letters).reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
          const val = value(cell);
          if (!val) continue;
          size += val.length;
          if (index >= SHEET_MAX_COLUMNS || size > SHEET_MAX_BYTES) throw new Error(SHEET_LIMIT);
          if (cells[index] !== undefined) throw new Error(invalid);
          cells[index] = val;
        }
        if (!cells.length) continue;
        const width = rows[0]?.length ?? cells.length;
        if (cells.length > width) throw new Error('Give every column a header in the first row.');
        if (rows.length * width > SHEET_MAX_CELLS || rows.length > SHEET_MAX_ROWS) throw new Error(SHEET_LIMIT);
        rows.push(Array.from({ length: width }, (_, i) => cells[i] ?? ''));
      }
      return checked(rows);
    } };
  });
}

export async function readSpreadsheet(file: File): Promise<Worksheet[]> {
  if (file.size > SHEET_MAX_BYTES) throw new Error(SHEET_LIMIT);
  if (!/\.(csv|xlsx)$/i.test(file.name)) throw new Error('Choose a .csv or .xlsx file. For Google Sheets, use File → Download.');
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (/\.csv$/i.test(file.name)) return [{ name: file.name, read: () => csv(bytes) }];
    return excel(bytes);
  } catch (err) {
    throw new Error(err instanceof Error && err.message === SHEET_LIMIT ? SHEET_LIMIT : invalid);
  }
}
