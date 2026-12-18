'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Label } from '@/components/ui/label';
import { sheetTypes, type Sheet } from '@/lib/warehouse/spreadsheet';
import type { Worksheet } from './read-spreadsheet';

export function SpreadsheetInput({ editing, disabled, onChange }: {
  editing: boolean;
  disabled: boolean;
  onChange: (value: string, name: string) => void;
}) {
  const uid = useId();
  const read = useRef(0);
  useEffect(() => () => { read.current++; }, []);
  const [tabs, setTabs] = useState<Worksheet[]>([]);
  const [selected, setSelected] = useState('');
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const choose = (choices: Worksheet[], index: string, name?: string) => {
    setSelected(index);
    setError('');
    setSheet(null);
    onChange('', '');
    if (index === '') return;
    const tab = choices[Number(index)];
    try {
      const next = tab.read();
      setSheet(next);
      onChange(JSON.stringify(next), name || tab.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Try exporting the tab as CSV.');
    }
  };

  const load = async (file: File) => {
    const attempt = ++read.current;
    choose([], '');
    setTabs([]);
    setBusy(true);
    try {
      const { readSpreadsheet } = await import('./read-spreadsheet');
      const choices = await readSpreadsheet(file);
      if (attempt !== read.current) return;
      if (choices.length === 1) choose(choices, '0', file.name.replace(/\.[^.]+$/, ''));
      else setTabs(choices);
    } catch (err) {
      if (attempt === read.current) setError(err instanceof Error ? err.message : 'Could not open the spreadsheet.');
    } finally {
      if (attempt === read.current) setBusy(false);
    }
  };

  const types = sheet && sheetTypes(sheet);
  return (
    <div className="min-w-0 space-y-3 text-sm">
      <Label htmlFor={uid}>{editing ? 'Replace spreadsheet (optional)' : 'Choose a CSV or Excel file'}</Label>
      <p className="text-muted-foreground">Use .csv or .xlsx with column names in the first row. In Google Sheets, choose File → Download. Up to 2 MB of data.</p>
      <Input id={uid} type="file" disabled={disabled} accept=".csv,.xlsx" onChange={(e) => {
        const file = e.target.files?.[0];
        if (file) {
          e.target.value = ''; // Allow selecting the same file after correcting it.
          void load(file);
        }
      }} />
      {busy && <p role="status">Reading file…</p>}
      {tabs.length > 1 && (
        <NativeSelect aria-label="Worksheet" disabled={disabled} value={selected} onChange={(e) => choose(tabs, e.target.value)}>
          <option value="">Choose a tab to import</option>
          {tabs.map((tab, i) => <option key={i} value={i}>{tab.name}</option>)}
        </NativeSelect>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {sheet && (
        <>
          <p role="status">Preview · {sheet.rows.length.toLocaleString()} {sheet.rows.length === 1 ? 'row' : 'rows'} · {sheet.headers.length} {sheet.headers.length === 1 ? 'column' : 'columns'}</p>
          <div className="overflow-x-auto rounded border">
            <table className="w-full text-left text-xs">
              <thead><tr>{sheet.headers.map((h, i) => (
                <th key={h} className="p-2">{h}<span className="block font-normal text-muted-foreground">{types?.[i] === 'REAL' ? 'Number' : 'Text'}</span></th>
              ))}</tr></thead>
              <tbody>{sheet.rows.slice(0, 5).map((row, i) => (
                <tr key={i} className="border-t">{row.map((cell, j) => <td key={j} className="max-w-48 truncate p-2">{cell}</td>)}</tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
      <p className="text-xs text-muted-foreground">
        {editing && 'Saving a new file replaces the current copy. '}
        Saving stores an encrypted, read-only copy of this tab, including hidden rows and columns. It won’t update when the file changes.
        Anyone with access to this source can ask about it. Answers can send data to your AI provider. Remove sensitive columns first.
      </p>
    </div>
  );
}
