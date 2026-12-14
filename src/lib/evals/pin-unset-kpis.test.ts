import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { parseEvalsYaml } from './case-schema';
import { pinUnsetEvalKpis } from './pin-unset-kpis';

describe('pinUnsetEvalKpis', () => {
  const kpis = (text: string) =>
    (parseDocument(text).toJS() as { cases: { expect?: { kpis?: Record<string, unknown>[] } }[] }).cases.map((c) => (c.expect?.kpis ?? []).map((k) => k.connection ?? null));

  it('adds the connection to each KPI with referenceSql and none, keeping the text around it', () => {
    const file = [
      '# Our KPIs.',
      'settings:',
      '  maxCasesPerRun: 5',
      'cases:',
      '  - id: arr # flow KPIs',
      '    question: ARR?',
      '    expect:',
      '      kpis:',
      '        - { name: ARR, column: ARR, referenceSql: "SELECT 1 AS arr" }',
      '        - { name: Old, column: OLD, referenceSql: "SELECT 2", connection: finance }',
      '        - { name: Seats, column: SEATS, value: 3, }',
      '  - id: churn',
      '    question: Churn?',
      '    expect:',
      '      kpis:',
      '        - name: Churn',
      '          column: CHURN',
      '          referenceSql: |',
      '            SELECT 0.1 AS churn',
      '',
      '          tolerance: 0.05 # loose',
      '        - referenceSql: SELECT 3',
      '          name: Three',
      '          column: N',
      '  - id: facts',
      '    question: Who?',
      '    expect: { facts: [Ada] }',
      '',
    ].join('\n');
    const pinned = pinUnsetEvalKpis(file, 'warehouse', 'snowflake');
    expect(pinned).toBe(
      file
        .replace('referenceSql: "SELECT 1 AS arr" }', 'referenceSql: "SELECT 1 AS arr", connection: warehouse }')
        .replace('            SELECT 0.1 AS churn\n', '            SELECT 0.1 AS churn\n          connection: warehouse\n')
        .replace('        - referenceSql: SELECT 3\n', '        - referenceSql: SELECT 3\n          connection: warehouse\n'),
    );
    expect(kpis(pinned)).toEqual([['warehouse', 'finance', null], ['warehouse', 'warehouse'], []]);
    expect(parseEvalsYaml(pinned).ok).toBe(true);
    // Pinned again (the default moves on): each KPI keeps the connection it has.
    expect(pinUnsetEvalKpis(pinned, 'app_db', 'snowflake')).toBe(pinned);
  });

  // Pinned, a later save would check it in that dialect and refuse the file over it (found in review).
  it("leaves a KPI whose SQL isn't a query in the connection's dialect", () => {
    const file = (sql: string) => `cases:\n  - id: a\n    question: A?\n    expect:\n      kpis:\n        - { name: A, column: A, referenceSql: SELECT 1 }\n        - { name: N, column: N, referenceSql: ${JSON.stringify(sql)} }\n`;
    for (const [sql, dialect] of [["SELECT 'it\\'s' AS n", 'postgres'], ['SELECT $$a;b$$ AS n', 'bigquery']] as const) {
      expect(parseEvalsYaml(file(sql)).ok).toBe(true);
      expect(kpis(pinUnsetEvalKpis(file(sql), 'app_db', dialect))).toEqual([['app_db', null]]);
      expect(kpis(pinUnsetEvalKpis(file(sql), 'finance', 'snowflake'))).toEqual([['finance', 'finance']]);
    }
  });

  it('pins a KPI on the last line of a file without a final newline, and after a trailing comma', () => {
    const file = 'cases:\n  - id: a\n    question: A?\n    expect:\n      kpis:\n        - name: A\n          column: A\n          referenceSql: SELECT 1';
    expect(pinUnsetEvalKpis(file, 'app_db', 'snowflake')).toBe(`${file}\n          connection: app_db`);
    const flow = 'cases:\n  - { id: b, question: B?, expect: { kpis: [{ name: B, column: B, referenceSql: SELECT 1, }] } }\n';
    expect(pinUnsetEvalKpis(flow, 'app_db', 'snowflake')).toBe(flow.replace('SELECT 1, }', 'SELECT 1, connection: app_db }'));
  });

  it('keeps a CRLF file CRLF', () => {
    const file = 'cases:\r\n  - id: a\r\n    question: A?\r\n    expect:\r\n      kpis:\r\n        - name: A\r\n          column: A\r\n          referenceSql: SELECT 1\r\n          tolerance: 0.1\r\n';
    expect(pinUnsetEvalKpis(file, 'warehouse', 'snowflake')).toBe(file.replace('SELECT 1\r\n', 'SELECT 1\r\n          connection: warehouse\r\n'));
    const last = 'cases:\r\n  - id: a\r\n    question: A?\r\n    expect:\r\n      kpis:\r\n        - name: A\r\n          column: A\r\n          referenceSql: SELECT 1';
    expect(pinUnsetEvalKpis(last, 'warehouse', 'snowflake')).toBe(`${last}\r\n          connection: warehouse`);
  });

  it('pins an anchored KPI in place, which pins its aliases, keeping the comments', () => {
    const file = [
      '# Our KPIs',
      'cases:',
      '  - id: a # first',
      '    question: A?',
      '    expect:',
      '      kpis:',
      '        - &k { name: A, column: A, referenceSql: SELECT 1 }',
      '  - id: b',
      '    question: B?',
      '    expect:',
      '      kpis: [*k]',
      '',
    ].join('\n');
    const pinned = pinUnsetEvalKpis(file, 'warehouse', 'snowflake');
    expect(pinned).toBe(file.replace('SELECT 1 }', 'SELECT 1, connection: warehouse }'));
    expect(kpis(pinned)).toEqual([['warehouse'], ['warehouse']]);
  });

  it('quotes an id YAML would read as another type', () => {
    const file = 'cases:\n  - id: a\n    question: A?\n    expect:\n      kpis:\n        - { name: A, column: A, referenceSql: SELECT 1 }\n';
    const pinned = pinUnsetEvalKpis(file, 'null', 'snowflake');
    expect(kpis(pinned)).toEqual([['null']]);
    expect(parseEvalsYaml(pinned).ok).toBe(true);
  });

  it('re-renders the file when the text can\'t be spliced, keeping its comments', () => {
    // A comment before the closing brace: the key can't go at the end of the text.
    const file = 'cases:\n  - id: a\n    question: A?\n    expect:\n      kpis:\n        - { name: A, column: A, referenceSql: SELECT 1 # why\n          }\n# end\n';
    const pinned = pinUnsetEvalKpis(file, 'warehouse', 'snowflake');
    expect(kpis(pinned)).toEqual([['warehouse']]);
    expect(pinned).toContain('# end');
  });

  it('leaves a file alone when no KPI follows the default, or when it does not parse here', () => {
    const none = 'cases:\n  - id: a\n    question: A?\n    expect:\n      kpis:\n        - { name: A, column: A, value: 1 }\n';
    expect(pinUnsetEvalKpis(none, 'warehouse', 'snowflake')).toBe(none);
    expect(pinUnsetEvalKpis('', 'warehouse', 'snowflake')).toBe('');
    // A newer build's key: which KPIs follow the default isn't known.
    const unknown = 'cases:\n  - id: a\n    question: A?\n    later: 1\n    expect:\n      kpis:\n        - { name: A, column: A, referenceSql: SELECT 1 }\n';
    expect(pinUnsetEvalKpis(unknown, 'warehouse', 'snowflake')).toBe(unknown);
  });
});
