import { z } from 'zod';
import type { ConnectionSpec } from './spec.ts';

// The encrypted snapshot is a connection secret, never inline in config or
// history. Only a sheet slot (or the test route's placeholder), never an env
// variable or another kind of credential, can be exposed as queryable data.
export const SpreadsheetSettingsSchema = z.strictObject({
  sheetRef: z.string().regex(/^secret:(DB_[A-Z0-9_]+_SHEET(_[2-5])?|__typed_sheetRef)$/).describe('Reference to the encrypted spreadsheet snapshot.'),
});

export const spreadsheetConnection = {
  type: 'spreadsheet',
  label: 'Spreadsheet',
  settingsSchema: SpreadsheetSettingsSchema,
  secretRefs: (settings) => ({ sheet: settings.sheetRef }),
  host: () => null,
  hostKey: null,
} satisfies ConnectionSpec<typeof SpreadsheetSettingsSchema>;
