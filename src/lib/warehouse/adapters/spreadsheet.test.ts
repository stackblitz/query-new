import { describe, expect, it } from 'vitest';
import { QueryTimeoutError, ResultTooLargeError } from '../errors';
import { SpreadsheetSettingsSchema } from '../settings/spreadsheet';
import { readSheet, SHEET_MAX_BYTES, sheetTypes } from '../spreadsheet';
import { spreadsheetAdapter } from './spreadsheet';

const settings = { sheetRef: 'secret:DB_SALES_SHEET' };
const snapshot = {
  headers: ['Code', 'Net sales', 'Item', 'Tax'],
  rows: [['001', '12.5', 'Bag', ''], ['002', '19', 'Coat', '3'], ['003', '-1', 'Bag', '1']],
};
const secrets = { sheet: JSON.stringify(snapshot) };
const client = () => spreadsheetAdapter.connect(settings, secrets);
const bounds = { maxRows: 20, timeoutMs: 8000 };

describe('spreadsheet adapter', () => {
  it('checks the real engine and discovers just this source and its column types', async () => {
    expect((await spreadsheetAdapter.test(settings, secrets)).ok).toBe(true);
    const db = await client();
    expect(await db.listTables({ schemas: ['other'] })).toEqual([]);
    expect(await db.listTables({ pattern: 'sh%' })).toEqual([expect.objectContaining({ schema: 'main', name: 'sheet' })]);
    expect((await db.describeTable({ schema: 'main', name: 'sheet' })).columns.map((c) => c.type)).toEqual(['TEXT', 'REAL', 'TEXT', 'REAL']);
    expect(await db.snapshot()).toMatchObject({ engine: 'spreadsheet' });
    await db.close();
    await expect(db.runQuery('SELECT 1', bounds)).rejects.toThrow('closed');
  });

  it('answers aggregate questions and binds filters without losing codes or missing values', async () => {
    const db = await client();
    const result = await db.runQuery('SELECT sum("Net sales") AS total, count(Tax) AS taxed FROM main.sheet WHERE Item = ?', { ...bounds, params: ['Bag'] });
    expect(result.rows).toEqual([{ total: 11.5, taxed: 1 }]);
    expect(await db.runQuery('SELECT Code, Tax FROM sheet ORDER BY Code', { ...bounds, maxRows: 1 })).toMatchObject({ rows: [{ Code: '001', Tax: null }], truncated: true });
    expect((await db.runQuery('SELECT count(*) AS n FROM sheet WHERE Code = ?', { ...bounds, params: ["' OR 1=1 --"] })).rows).toEqual([{ n: 0 }]);
  });

  it('does not evaluate formulas or interpolate values and column names into SQL', async () => {
    const sheet = JSON.stringify({ headers: ['a" text); DROP TABLE sheet; --'], rows: [['=1+2'], ["'); DELETE FROM sheet;"]] });
    const db = await spreadsheetAdapter.connect(settings, { sheet });
    expect((await db.runQuery('SELECT * FROM sheet', bounds)).rows).toEqual(JSON.parse(sheet).rows.map(([value]: string[]) => ({ [JSON.parse(sheet).headers[0]]: value })));
  });

  it.each(['DELETE FROM sheet', 'SELECT * FROM sheet; SELECT 1', 'PRAGMA database_list', 'ATTACH DATABASE x AS y', "SELECT load_extension('x')", "SELECT readfile('x')", 'SELECT * FROM sqlite_master', "SELECT * FROM pragma_table_info('sheet')"])('refuses %s', async (sql) => {
    await expect((await client()).runQuery(sql, bounds)).rejects.toThrow();
  });

  it('stops on byte limits, cancellation and timeout', async () => {
    const db = await client();
    await expect(db.runQuery('SELECT * FROM sheet', { ...bounds, maxBytes: 5 })).rejects.toBeInstanceOf(ResultTooLargeError);
    const controller = new AbortController();
    const query = db.runQuery('SELECT * FROM sheet', { ...bounds, signal: controller.signal });
    controller.abort();
    await expect(query).rejects.toBeInstanceOf(QueryTimeoutError);
    await expect(db.runQuery('SELECT * FROM sheet', { ...bounds, timeoutMs: 1 })).rejects.toBeInstanceOf(QueryTimeoutError);
  });

  it('accepts only spreadsheet references and does not echo invalid secrets', async () => {
    for (const sheetRef of ['env:HOME', 'secret:DB_SALES_PASSWORD', 'secret:ANTHROPIC_API_KEY']) {
      expect(SpreadsheetSettingsSchema.safeParse({ sheetRef }).success).toBe(false);
    }
    expect(JSON.stringify(await spreadsheetAdapter.test(settings, { sheet: 'bad-private-cell' }))).not.toContain('bad-private-cell');
    for (const value of ['{}', 'x'.repeat(SHEET_MAX_BYTES + 1), JSON.stringify({ headers: ['one', 'ONE'], rows: [['a', 'b']] }), JSON.stringify({ headers: ['one'], rows: [[1]] })]) {
      expect(() => readSheet(value)).toThrow('Invalid spreadsheet');
    }
    expect(sheetTypes({ headers: ['id', 'missing', 'mixed'], rows: [['9007199254740993', '', '12'], ['1', '', 'unknown']] })).toEqual(['TEXT', 'TEXT', 'TEXT']);
  });
});
