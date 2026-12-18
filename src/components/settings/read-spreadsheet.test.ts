// @vitest-environment jsdom
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { SHEET_MAX_BYTES } from '@/lib/warehouse/spreadsheet';
import { readSpreadsheet } from './read-spreadsheet';

function file(name: string, data: string | Uint8Array) {
  const bytes = typeof data === 'string' ? strToU8(data) : data;
  return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer } as File;
}

function book(sheet: string) {
  const parts = {
    'xl/workbook.xml': '<workbook xmlns:r="urn:rel"><sheets><sheet name="Sales" r:id="s1"/><sheet name="Other" r:id="s2"/><sheet name="Private" state="hidden" r:id="s3"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="s1" Target="worksheets/sheet2.xml"/><Relationship Id="s2" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Code</t></is></c></row><row><c r="A2"><v>2</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': sheet,
    'xl/sharedStrings.xml': '<sst><si><t>Date</t></si><si><t>Amount</t></si></sst>',
    'xl/styles.xml': '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
  };
  const bytes = zipSync(Object.fromEntries(Object.entries(parts).map(([path, xml]) => [path, strToU8(xml)])));
  return file('Orders.xlsx', bytes);
}

describe('spreadsheet reader', () => {
  it('preserves UTF-8, quoted separators, line breaks, empty fields and literal formulas', async () => {
    const [tab] = await readSpreadsheet(file('Sales.CSV', '\ufeffProduct,Notes,Cost\r\n"Café, tea","one\ntwo",\r\nTea,,=2+3\r\n'));
    expect(tab.read()).toEqual({ headers: ['Product', 'Notes', 'Cost'], rows: [['Café, tea', 'one\ntwo', ''], ['Tea', '', '=2+3']] });
  });
  it.each(['', 'header', 'a,a\n1,2', 'a,b\n1', 'a,\n1,2', 'a\n"unterminated', 'a,b\nx,\0'])('rejects bad headers, quoting or rows, case %#', async (data) => {
    const [tab] = await readSpreadsheet(file('sales.csv', data));
    expect(() => tab.read()).toThrow();
  });
  it('rejects oversized, unsupported and invalid files', async () => {
    await expect(readSpreadsheet(file('bad.csv', 'a'.repeat(SHEET_MAX_BYTES + 1)))).rejects.toThrow('smaller');
    await expect(readSpreadsheet(file('bad.xls', 'text'))).rejects.toThrow('.xlsx');
    await expect(readSpreadsheet(file('bad.xlsx', 'text'))).rejects.toThrow('CSV');
    await expect(readSpreadsheet(book('x'.repeat(13 * 1024 * 1024)))).rejects.toThrow('smaller');
  });
  it('offers only visible tabs, honors relationships, spaces, dates and cached values without evaluating formula text', async () => {
    const tabs = await readSpreadsheet(book('<worksheet><sheetData>' +
      '<row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
      '<row><c r="A2" s="1"><v>45292</v></c><c r="B2"><f>1+1</f><v>789</v></c></row>' +
      '<row><c r="B3"><v>5</v></c></row></sheetData></worksheet>'));
    expect(tabs.map((t) => t.name)).toEqual(['Sales', 'Other']);
    expect(tabs[0].read()).toEqual({ headers: ['Date', 'Amount'], rows: [['2024-01-01', '789'], ['', '5']] });
    expect(tabs[1].read()).toEqual({ headers: ['Code'], rows: [['2']] });
  });
  it.each(['<!DOCTYPE x><worksheet/>', '<not-closed>', '<sheetData><row><c r="A1"><f>1</f></c></row></sheetData>', '<sheetData><row><c r="ZZZ1"><v>100</v></c></row></sheetData>'])('rejects unsafe or invalid sheet XML', async (xml) => {
    const [tab] = await readSpreadsheet(book(xml));
    expect(() => tab.read()).toThrow();
  });
});
