// A finished chat run as run_events stores it, and the answer it saved, for
// the "Save as eval" tests. Three queries: two one-row results the
// answer quotes (one figure as a string, as Snowflake returns NUMBER), and a
// monthly trend; one parallel pair finishes out of order, one query fails.

export const ARR_SQL = 'SELECT SUM(arr) AS ARR, SUM(arr) / SUM(prev_arr) - 1 AS GROWTH\nFROM finance.arr_snapshot;';
export const CUSTOMERS_SQL = 'SELECT COUNT(*) AS NEW_CUSTOMERS FROM crm.accounts WHERE created_at >= :q';
export const TREND_SQL = 'SELECT month AS MONTH, revenue AS REVENUE FROM finance.monthly ORDER BY month';

export const CHAT_RUN_EVENTS: { type: string; data: Record<string, unknown> }[] = [
  { type: 'text', data: { type: 'text', content: 'Looking at ARR.' } },
  { type: 'tool_use', data: { type: 'tool_use', toolName: 'search_tables', toolInput: { query: 'arr' }, callId: 'c0' } },
  { type: 'tool_result', data: { type: 'tool_result', toolName: 'search_tables', toolResult: { tables: ['finance.arr_snapshot'] }, callId: 'c0' } },
  { type: 'tool_use', data: { type: 'tool_use', toolName: 'query_snowflake', toolInput: { sql: 'SELECT nope' }, callId: 'c1' } },
  { type: 'tool_result', data: { type: 'tool_result', toolName: 'query_snowflake', toolResult: 'Error: invalid identifier NOPE', toolIsError: true, callId: 'c1' } },
  { type: 'tool_use', data: { type: 'tool_use', toolName: 'query_snowflake', toolInput: { sql: ARR_SQL }, callId: 'c2' } },
  { type: 'tool_use', data: { type: 'tool_use', toolName: 'query_snowflake', toolInput: { sql: CUSTOMERS_SQL }, callId: 'c3' } },
  // Parallel calls: the second one's result lands first.
  { type: 'tool_result', data: { type: 'tool_result', toolName: 'query_snowflake', toolResult: { columns: ['NEW_CUSTOMERS'], rows: [{ NEW_CUSTOMERS: '1234' }], row_count: 1 }, callId: 'c3' } },
  {
    type: 'tool_result',
    data: { type: 'tool_result', toolName: 'query_snowflake', toolResult: { columns: ['ARR', 'GROWTH'], rows: [{ ARR: 24412345.67, GROWTH: 0.1251 }], row_count: 1 }, callId: 'c2' },
  },
  { type: 'tool_use', data: { type: 'tool_use', toolName: 'query_snowflake', toolInput: { sql: TREND_SQL }, callId: 'c4' } },
  {
    type: 'tool_result',
    data: {
      type: 'tool_result',
      toolName: 'query_snowflake',
      toolResult: {
        columns: ['MONTH', 'REVENUE'],
        rows: [
          { MONTH: '2026-08', REVENUE: 1810000 },
          { MONTH: '2026-09', REVENUE: 1920000 },
          { MONTH: '2026-10', REVENUE: 2050000 },
        ],
        row_count: 3,
      },
      callId: 'c4',
    },
  },
  { type: 'text', data: { type: 'text', content: 'ARR is $24.4M.' } },
];

export const CHAT_RUN_ANSWER = [
  'ARR is **$24.4M**, up 12.5% on last year. We added 1,234 new customers this quarter, the best of the top 5 quarters since 2024.',
  '',
  '1. October revenue was 2.05M.',
  '2. Revenue grew every month:',
  '',
  '| Month | Revenue |',
  '|---|---|',
  '| 2026-08 | 1.81M |',
  '| 2026-09 | 1.92M |',
  '',
  '<details>',
  '<summary>View SQL Query</summary>',
  '',
  '```sql',
  'SELECT 24412345.67 AS ARR, 1234 AS N',
  '```',
  '</details>',
].join('\n');
