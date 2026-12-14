import { describe, expect, it } from 'vitest';
import type { AdapterCapabilities, BindStyle, WarehouseAdapter } from '../types';
import { bigqueryAdapter } from './bigquery';
import { clickhouseAdapter } from './clickhouse';
import { databricksAdapter } from './databricks';
import { motherDuckAdapter } from './motherduck';
import { mysqlAdapter } from './mysql';
import { postgresAdapter } from './postgres';
import { redshiftAdapter } from './redshift';
import { snowflakeAdapter } from './snowflake';

// What each adapter declares, against what its code does: the
// comments at the top of each adapter and its runQuery.

const none: AdapterCapabilities = { semanticViews: false, dryRun: false, serverRowLimit: false, readOnlySession: false, bytesUsage: false };

const expected: [Pick<WarehouseAdapter<unknown>, 'type' | 'capabilities' | 'binds'>, Partial<AdapterCapabilities>, BindStyle[]][] = [
  // Semantic views; LIMIT appended and the stream stopped; grants, no read-only session; duration only.
  [snowflakeAdapter, { semanticViews: true }, ['question']],
  // pg-cursor reads maxRows + 1 inside BEGIN READ ONLY.
  [postgresAdapter, { serverRowLimit: true, readOnlySession: true }, ['dollar']],
  // LIMIT in the SQL, no read-only transaction.
  [redshiftAdapter, {}, ['dollar']],
  // A dry run before each query, getQueryResults pages, bytes processed and billed.
  [bigqueryAdapter, { dryRun: true, serverRowLimit: true, bytesUsage: true }, ['at-name', 'question']],
  // row_limit on the statement; no bytes in the API's result.
  [databricksAdapter, { serverRowLimit: true }, ['colon-name']],
  // readonly=1 per request, LIMIT in the SQL, read_bytes from the summary.
  [clickhouseAdapter, { readOnlySession: true, bytesUsage: true }, ['brace-typed']],
  // Read-only only with a read scaling token, which the settings don't require.
  [motherDuckAdapter, {}, ['dollar']],
  // START TRANSACTION READ ONLY, LIMIT in the SQL.
  [mysqlAdapter, { readOnlySession: true }, ['question']],
];

describe('adapter capabilities and bind styles', () => {
  it('covers every adapter', () => {
    expect(expected.map(([adapter]) => adapter.type).sort()).toEqual(
      ['bigquery', 'clickhouse', 'databricks', 'motherduck', 'mysql', 'postgres', 'redshift', 'snowflake'],
    );
  });

  for (const [adapter, capabilities, binds] of expected) {
    it(`${adapter.type} declares what it does`, () => {
      expect(adapter.capabilities).toEqual({ ...none, ...capabilities });
      expect(adapter.binds).toEqual(binds);
    });
  }
});
