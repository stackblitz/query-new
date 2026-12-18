import { SpreadsheetSettingsSchema } from '../settings/spreadsheet.ts';
import { defineConnectionForm } from './form.ts';

export const spreadsheetForm = defineConnectionForm({
  type: 'spreadsheet',
  settingsSchema: SpreadsheetSettingsSchema,
  fields: [{ key: 'sheetRef', label: 'Spreadsheet', kind: 'secret', help: 'Choose a CSV or Excel file.' }],
  parse: () => null,
});
