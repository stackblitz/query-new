import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ARR_SQL, CHAT_RUN_ANSWER, CHAT_RUN_EVENTS } from './__fixtures__/chat-run';
import { findKpiCandidates } from './answer-kpis';
import {
  appendCaseToEvalsYaml,
  buildDraftCase,
  caseToYaml,
  checkNewCase,
  defaultChoices,
  existingCaseIds,
  suggestCaseId,
  type ChatEvalDraft,
} from './case-draft';
import { kpiColumnPattern, parseEvalsYaml } from './case-schema';
import { runQueries } from './chat-draft';
import { extractKpiValue, withinTolerance } from './kpi';

const draft: ChatEvalDraft = {
  messageId: 'm-1',
  question: 'What is our ARR, and how many customers did we add?',
  steers: 0,
  history: [
    { role: 'user', content: 'Use finance numbers only.' },
    { role: 'assistant', content: 'Noted.' },
  ],
  kpis: findKpiCandidates(CHAT_RUN_ANSWER, runQueries(CHAT_RUN_EVENTS).queries),
  sqlRan: true,
  resultsKept: true,
};

const STORED = [
  '# Our key questions',
  'settings:',
  '  maxCasesPerRun: 5',
  'cases:',
  '  - id: arr-today',
  '    question: What is ARR?',
  '    expect:',
  '      kpis:',
  '        - name: arr',
  '        # Stays current: recomputed each run.',
  '          column: ARR',
  '          referenceSql: SELECT 1',
  '  - id: churn',
  '    question: Churn last month?',
  '    rubric: Gives a percentage.',
  '  # more to come',
  '',
].join('\n');

const MAX = 200_000;

describe('defaultChoices / buildDraftCase', () => {
  it('starts with every one-row figure by value, the query tool required, no history, and an unused id', () => {
    const choices = defaultChoices(draft, ['what-is-our-arr-and-how-many-customers-did-we']);
    expect(choices.id).toBe('what-is-our-arr-and-how-many-customers-did-we-2');
    expect(Object.values(choices.kpis).map((k) => k.include)).toEqual([true, true, true, false, false, false]);
    expect(buildDraftCase(draft, choices)).toEqual({
      id: choices.id,
      question: draft.question,
      expect: {
        kpis: [
          { name: 'arr', column: 'ARR', value: 24412345.67, tolerance: 0.01 },
          { name: 'growth', column: 'GROWTH', value: 0.1251, tolerance: 0.01 },
          { name: 'new customers', column: 'NEW_CUSTOMERS', value: 1234, tolerance: 0.01 },
        ],
        tools: { mustCall: ['run_sql'] },
      },
    });
  });

  it('takes the history, a referenceSql, an edited name and tolerance, and a rubric when chosen', () => {
    const choices = defaultChoices(draft, []);
    choices.includeHistory = true;
    choices.kpis['0:0:ARR'] = { include: true, name: 'ARR (USD)', source: 'referenceSql', tolerance: 0.02 };
    choices.kpis['0:0:GROWTH'].include = false;
    choices.kpis['1:0:NEW_CUSTOMERS'].include = false;
    choices.mustCallQuery = false;
    choices.rubric = '  Names the snapshot date.  ';
    const value = buildDraftCase(draft, choices);
    expect(value).toEqual({
      id: choices.id,
      question: draft.question,
      history: draft.history,
      expect: { kpis: [{ name: 'ARR (USD)', column: 'ARR', referenceSql: ARR_SQL.replace(/;$/, ''), tolerance: 0.02 }] },
      rubric: 'Names the snapshot date.',
    });
    // The YAML is a valid case on its own.
    const file = `cases:\n${caseToYaml(value).replace(/^/gm, '    ').replace(/^ {4}/, '  - ')}`;
    expect(parseEvalsYaml(file).ok).toBe(true);
  });

  it('falls back to the value for a figure with no referenceSql', () => {
    const choices = defaultChoices(draft, []);
    choices.kpis['2:2:REVENUE'] = { include: true, name: 'october revenue', source: 'referenceSql', tolerance: 0.01 };
    expect((buildDraftCase(draft, choices).expect as { kpis: unknown[] }).kpis).toContainEqual({ name: 'october revenue', column: 'REVENUE', value: 2050000, tolerance: 0.01 });
  });

  it('pins a referenceSql to the connection its query ran on, when the run named one (W.8)', () => {
    const events = [
      { type: 'tool_use', data: { toolName: 'run_sql', toolInput: { sql: 'SELECT 42 AS SEATS', connection: 'sales' }, callId: 'a' } },
      { type: 'tool_result', data: { toolName: 'run_sql', toolResult: { connection: 'sales', columns: ['SEATS'], rows: [{ SEATS: 42 }] }, callId: 'a' } },
      { type: 'tool_use', data: { toolName: 'run_sql', toolInput: { sql: 'SELECT 7 AS TEAMS' }, callId: 'b' } },
      { type: 'tool_result', data: { toolName: 'run_sql', toolResult: { columns: ['TEAMS'], rows: [{ TEAMS: 7 }] }, callId: 'b' } },
    ];
    const tagged: ChatEvalDraft = { ...draft, kpis: findKpiCandidates('42 seats in 7 teams.', runQueries(events).queries) };
    const choices = defaultChoices(tagged, []);
    for (const key of Object.keys(choices.kpis)) choices.kpis[key].source = 'referenceSql';
    const value = buildDraftCase(tagged, choices);
    expect((value.expect as { kpis: unknown[] }).kpis).toEqual([
      { name: 'seats', column: 'SEATS', referenceSql: 'SELECT 42 AS SEATS', connection: 'sales', tolerance: 0.01 },
      { name: 'teams', column: 'TEAMS', referenceSql: 'SELECT 7 AS TEAMS', tolerance: 0.01 },
    ]);
    const file = `cases:\n${caseToYaml(value).replace(/^/gm, '    ').replace(/^ {4}/, '  - ')}`;
    expect(parseEvalsYaml(file).ok).toBe(true);
  });

  it('leaves unticked a figure whose column a later one-row result shares, so the drafted case passes against its own run', () => {
    const query = (callId: string, total: number) => [
      { type: 'tool_use', data: { toolName: 'query_snowflake', toolInput: { sql: `SELECT ${total} AS TOTAL` }, callId } },
      { type: 'tool_result', data: { toolName: 'query_snowflake', toolResult: { columns: ['TOTAL'], rows: [{ TOTAL: total }] }, callId } },
    ];
    const events = [...query('a', 100), ...query('b', 200)];
    const { queries } = runQueries(events);
    const twoTotals: ChatEvalDraft = { ...draft, kpis: findKpiCandidates('Last year 100, this year 200.', queries) };
    expect(twoTotals.kpis.map((k) => [k.key, k.gradedFrom])).toEqual([
      ['0:0:TOTAL', 1],
      ['1:0:TOTAL', 1],
    ]);
    const choices = defaultChoices(twoTotals, []);
    expect(Object.values(choices.kpis).map((k) => k.include)).toEqual([false, true]);

    // Graded by the harness against a replay of the same run, every kept KPI passes.
    const kept = (buildDraftCase(twoTotals, choices).expect as { kpis: { column: string; value: number; tolerance: number }[] }).kpis;
    expect(kept).toHaveLength(1);
    const trace = {
      runId: 'r', sessionId: 's', status: 'completed' as const, finalText: '', artifacts: [], tokens: { input: 0, output: 0 }, durationMs: 0,
      toolCalls: queries.map((q) => ({ name: 'query_snowflake', input: { sql: q.sql }, result: { columns: q.columns, rows: q.rows } })),
    };
    for (const k of kept) {
      const read = extractKpiValue(trace, { name: 'k', column: kpiColumnPattern(k.column), value: k.value });
      expect('value' in read && withinTolerance(read.value, k.value, { rel: k.tolerance })).toBe(true);
    }
  });

  it('suggests a slug id, numbered past ids in use', () => {
    expect(suggestCaseId('  What was Q3 revenue — by region?? ', [])).toBe('what-was-q3-revenue-by-region');
    expect(suggestCaseId('!!!', ['case'])).toBe('case-2');
    expect(suggestCaseId('x'.repeat(60), [])).toBe('x'.repeat(48));
    expect(existingCaseIds(STORED)).toEqual(['arr-today', 'churn']);
    expect(existingCaseIds('cases: [')).toEqual([]);
  });
});

describe('appendCaseToEvalsYaml', () => {
  const caseText = caseToYaml({ id: 'new-one', question: 'Line one\nline two', rubric: 'ok' });

  it('adds the case after the last one, keeping the rest of the file as written', () => {
    const r = appendCaseToEvalsYaml(STORED, caseText);
    expect(r).toMatchObject({ ok: true, index: 2 });
    if (!r.ok) return;
    const [head, tail] = STORED.split('  # more to come\n');
    expect(r.text).toBe(`${head}  - id: new-one\n    question: |-\n      Line one\n      line two\n    rubric: ok\n  # more to come\n${tail}`);
    const parsed = parseEvalsYaml(r.text);
    expect(parsed.ok && parsed.value.cases.map((c) => c.id)).toEqual(['arr-today', 'churn', 'new-one']);
  });

  it('follows the file’s list indentation, and a file without a trailing newline', () => {
    const r = appendCaseToEvalsYaml('cases:\n- id: a\n  question: Q?\n  rubric: r', caseText);
    expect(r.ok && r.text).toBe('cases:\n- id: a\n  question: Q?\n  rubric: r\n- id: new-one\n  question: |-\n    Line one\n    line two\n  rubric: ok\n');
  });

  it('starts the list in an empty file, a comments-only file, and `cases: []`', () => {
    const block = '  - id: new-one\n    question: |-\n      Line one\n      line two\n    rubric: ok\n';
    expect(appendCaseToEvalsYaml('', caseText)).toEqual({ ok: true, index: 0, text: `cases:\n${block}` });
    expect(appendCaseToEvalsYaml('# notes\n', caseText)).toEqual({ ok: true, index: 0, text: `# notes\ncases:\n${block}` });
    const fromEmpty = appendCaseToEvalsYaml('settings:\n  maxCasesPerRun: 3\ncases: []\n', caseText);
    expect(fromEmpty.ok && parse(fromEmpty.text)).toEqual({ settings: { maxCasesPerRun: 3 }, cases: [{ id: 'new-one', question: 'Line one\nline two', rubric: 'ok' }] });
  });

  it('refuses a case that is not one mapping, and a stored file it cannot add to', () => {
    expect(appendCaseToEvalsYaml(STORED, '- id: x\n  question: q')).toMatchObject({ ok: false, message: expect.stringMatching(/one YAML mapping/) });
    expect(appendCaseToEvalsYaml(STORED, 'id: [x')).toMatchObject({ ok: false, message: expect.stringMatching(/^Case YAML, line \d+:/) });
    // Parses without errors; only converting it throws.
    expect(appendCaseToEvalsYaml(STORED, 'id: x\nquestion: *missing\n')).toMatchObject({ ok: false, message: expect.stringMatching(/^Case YAML: Unresolved alias/) });
    expect(appendCaseToEvalsYaml('cases: [', caseText)).toMatchObject({ ok: false, message: expect.stringMatching(/YAML errors/) });
    expect(appendCaseToEvalsYaml('cases: nope\n', caseText)).toMatchObject({ ok: false, message: expect.stringMatching(/not a list/) });
  });
});

describe('checkNewCase', () => {
  it('passes a valid new case', () => {
    const check = checkNewCase(STORED, caseToYaml({ id: 'fresh', question: 'Q?', expect: { kpis: [{ name: 'arr', column: 'ARR', value: 1 }] } }), MAX);
    expect(check.issues).toEqual([]);
    expect(check.text).toContain('- id: fresh');
  });

  it('reports a duplicate id against the stored cases', () => {
    const check = checkNewCase(STORED, 'id: churn\nquestion: Again?\nrubric: r\n', MAX);
    expect(check.issues).toEqual([{ where: 'id', message: 'Duplicate case id "churn"' }]);
  });

  it('reports an invalid regex and a write in referenceSql, relative to the case', () => {
    const text = caseToYaml({
      id: 'bad',
      question: 'Q?',
      expect: { kpis: [{ name: 'a', column: '/(unclosed/', value: 1 }, { name: 'b', column: 'B', referenceSql: 'DELETE FROM t' }] },
    });
    const check = checkNewCase(STORED, text, MAX);
    expect(check.issues).toEqual([
      { where: 'expect.kpis[0].column', message: expect.stringMatching(/^Invalid regex/) },
      { where: 'expect.kpis[1].referenceSql', message: 'Must be a single read-only query (SELECT or WITH)' },
    ]);
  });

  it("checks referenceSql in the dialect of the connection it names, given the org's", () => {
    // One SELECT in Snowflake, where a backslash escapes the quote; a SELECT and a DELETE in PostgreSQL.
    const named = (connection: string) =>
      caseToYaml({ id: 'n', question: 'Q?', expect: { kpis: [{ name: 'n', column: 'N', referenceSql: "SELECT 'x\\'; DELETE FROM t; --' AS n", connection }] } });
    const dialects = { app_db: 'postgres', finance: 'snowflake' } as const;
    expect(checkNewCase(STORED, named('app_db'), MAX, dialects).issues).toEqual([
      { where: 'expect.kpis[0].referenceSql', message: 'Must be a single read-only query (SELECT or WITH) in PostgreSQL SQL, the dialect of connection "app_db"' },
    ]);
    expect(checkNewCase(STORED, named('finance'), MAX, dialects).issues).toEqual([]);
    // A connection org.yaml lacks (an inherited key name included): no particular dialect, as the save checks it.
    expect(checkNewCase(STORED, named('constructor'), MAX, dialects).issues).toEqual([]);
    // Without the dialects, some dialect passes it: what the save then refused.
    expect(checkNewCase(STORED, named('app_db'), MAX).issues).toEqual([]);
  });

  it('reports a case with no check, and YAML that does not parse', () => {
    expect(checkNewCase(STORED, 'id: lone\nquestion: Q?\n', MAX).issues).toEqual([
      { where: 'this case', message: 'Needs at least one check: expect.facts, expect.kpis, expect.tools or rubric' },
    ]);
    const broken = checkNewCase(STORED, 'id: x\n  question: [', MAX);
    expect(broken.text).toBeNull();
    expect(broken.issues[0].message).toMatch(/^Case YAML/);
  });

  it('reports the file over its size limit', () => {
    expect(checkNewCase(STORED, 'id: fits\nquestion: Q?\nrubric: r\n', STORED.length + 10).issues).toEqual([
      { where: '', message: expect.stringMatching(/^evals\.yaml would be [\d,]+ characters; the limit is [\d,]+$/) },
    ]);
  });
});
