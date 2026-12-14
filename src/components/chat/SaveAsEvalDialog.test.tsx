// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { parse } from 'yaml';
import { ARR_SQL, CHAT_RUN_ANSWER, CHAT_RUN_EVENTS } from '@/lib/evals/__fixtures__/chat-run';
import { findKpiCandidates } from '@/lib/evals/answer-kpis';
import { runQueries } from '@/lib/evals/chat-draft';
import type { ChatEvalDraft } from '@/lib/evals/case-draft';

/**
 * "Save as eval" over a fake API: the draft prefilled from a fixture run, the
 * live check against the stored evals.yaml, and the save through the Config
 * files PUT with its review and conflict handling.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
// chat-draft.ts reads the database; only its pure runQueries is used here.
vi.mock('@/lib/db', () => ({ db: {} }));

const { SaveAsEvalDialog } = await import('./SaveAsEvalDialog');
const { resetOrgConnectionsCache } = await import('@/hooks/useOrgConnections');

const MESSAGE = 'reply-1';
const STORED = '# Key questions\ncases:\n  - id: churn\n    question: Churn last month?\n    rubric: Gives a percentage.\n';
const MEANWHILE = `${STORED}  - id: added-meanwhile\n    question: Pipeline?\n    rubric: Gives a number.\n`;

const draft: ChatEvalDraft = {
  messageId: MESSAGE,
  question: 'What is our ARR?',
  steers: 0,
  history: [{ role: 'user', content: 'Use finance numbers only.' }],
  kpis: findKpiCandidates(CHAT_RUN_ANSWER, runQueries(CHAT_RUN_EVENTS).queries),
  sqlRan: true,
  resultsKept: true,
};

let files: { version: number | null; packManaged: boolean; newerSchema: boolean; files: Record<string, string>; maxChars: Record<string, number> };
let draftReply: { status: number; body: unknown };
let puts: Record<string, unknown>[];
let putReplies: { status: number; body: unknown }[];
// GET /api/connections: the org's enabled connections.
let orgConnections: { id: string; label: string; type: string; engine: string; default: boolean }[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url === `/api/admin/evals/draft?messageId=${MESSAGE}`) return json(draftReply.body, draftReply.status);
  if (url === '/api/admin/org-config/files') return json(files);
  if (url === '/api/connections') return json({ connections: orgConnections });
  if (url === '/api/admin/org-config/files/evals.yaml' && init?.method === 'PUT') {
    puts.push(JSON.parse(String(init.body)));
    const reply = putReplies.shift() ?? { status: 200, body: { version: 99 } };
    return json(reply.body, reply.status);
  }
  return json({ error: `unexpected ${url}` }, 500);
}

const onClose = vi.fn();

beforeEach(() => {
  files = { version: 7, packManaged: false, newerSchema: false, files: { 'evals.yaml': STORED }, maxChars: { 'evals.yaml': 200_000 } };
  draftReply = { status: 200, body: draft };
  puts = [];
  putReplies = [];
  orgConnections = [{ id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake', default: true }];
  resetOrgConnectionsCache();
  onClose.mockReset();
  toast.success.mockReset();
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open() {
  render(<SaveAsEvalDialog messageId={MESSAGE} onClose={onClose} />);
  return (await screen.findByLabelText('Case YAML')) as HTMLTextAreaElement;
}

const caseOf = (yamlText: string) => parse(yamlText) as Record<string, unknown>;

describe('SaveAsEvalDialog', () => {
  it('prefills the case from the run: the question, its one-row figures by value, and the query tool', async () => {
    const yamlBox = await open();
    expect(screen.getByText('What is our ARR?')).toBeTruthy();
    expect(caseOf(yamlBox.value)).toEqual({
      id: 'what-is-our-arr',
      question: 'What is our ARR?',
      expect: {
        kpis: [
          { name: 'arr', column: 'ARR', value: 24412345.67, tolerance: 0.01 },
          { name: 'growth', column: 'GROWTH', value: 0.1251, tolerance: 0.01 },
          { name: 'new customers', column: 'NEW_CUSTOMERS', value: 1234, tolerance: 0.01 },
        ],
        tools: { mustCall: ['run_sql'] },
      },
    });
    expect(screen.getByText('The case is valid with the rest of evals.yaml.')).toBeTruthy();
    // A multi-row figure is offered, unticked, and can't use referenceSql.
    expect((screen.getAllByLabelText('Include REVENUE')[0] as HTMLInputElement).checked).toBe(false);
  });

  it('says the answer must query the warehouse with one connection, and a database with two or more', async () => {
    await open();
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/connections'));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByLabelText('The answer must query the warehouse (run_sql)')).toBeTruthy();
    cleanup();
    resetOrgConnectionsCache();
    orgConnections = [...orgConnections, { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL', default: false }];
    await open();
    expect(await screen.findByLabelText('The answer must query a database (run_sql)')).toBeTruthy();
    expect(screen.queryByText(/must query the warehouse/)).toBeNull();
  });

  it('follows the choices: history, referenceSql, a rubric', async () => {
    const yamlBox = await open();
    fireEvent.click(screen.getByLabelText(/Include the earlier message of this chat as history/));
    const arrRow = screen.getByLabelText('Include ARR').closest('li')!;
    fireEvent.click(within(arrRow).getByLabelText(/Reference SQL/));
    fireEvent.change(screen.getByLabelText('Rubric (optional)'), { target: { value: 'Names the snapshot date.' } });
    const value = caseOf(yamlBox.value);
    expect(value.history).toEqual(draft.history);
    expect((value.expect as { kpis: unknown[] }).kpis[0]).toEqual({ name: 'arr', column: 'ARR', referenceSql: ARR_SQL.replace(/;$/, ''), tolerance: 0.01 });
    expect(value.rubric).toBe('Names the snapshot date.');
  });

  it('blocks a duplicate id and an invalid regex, live', async () => {
    const yamlBox = await open();
    const review = screen.getByRole('button', { name: 'Review and save' });
    fireEvent.change(yamlBox, { target: { value: 'id: churn\nquestion: Again?\nrubric: r\n' } });
    expect(await screen.findByText('id: Duplicate case id "churn"')).toBeTruthy();
    expect(review.hasAttribute('disabled')).toBe(true);

    fireEvent.change(yamlBox, { target: { value: 'id: new\nquestion: Q?\nexpect:\n  kpis:\n    - name: a\n      column: /(x/\n      value: 1\n' } });
    expect(await screen.findByText(/^expect\.kpis\[0\]\.column: Invalid regex/)).toBeTruthy();
    expect(review.hasAttribute('disabled')).toBe(true);

    // Converting an unresolved alias throws: shown inline, not thrown during render.
    fireEvent.change(yamlBox, { target: { value: 'id: new\nquestion: *missing\nrubric: r\n' } });
    expect(await screen.findByText(/^Case YAML: Unresolved alias/)).toBeTruthy();
    expect(review.hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate from the choices above' }));
    await waitFor(() => expect(review.hasAttribute('disabled')).toBe(false));
  });

  it("checks a KPI's reference SQL in its connection's dialect, as the evals.yaml save does", async () => {
    // One SELECT in Snowflake, where a backslash escapes the quote; a SELECT and a DELETE in PostgreSQL.
    const escaped = "SELECT 'x\\'; DELETE FROM t; --' AS N";
    const events = [
      { type: 'tool_use', data: { toolName: 'query_snowflake', toolInput: { sql: escaped }, callId: 'a' } },
      { type: 'tool_result', data: { toolName: 'query_snowflake', toolResult: { columns: ['N'], rows: [{ N: 1234 }], connection: 'app_db' }, callId: 'a' } },
    ];
    const kpis = findKpiCandidates('We have 1,234 customers.', runQueries(events).queries);
    draftReply = { status: 200, body: { ...draft, kpis, connectionDialects: { app_db: 'postgres', finance: 'snowflake' } } };
    const yamlBox = await open();
    const review = screen.getByRole('button', { name: 'Review and save' });
    fireEvent.click(within(screen.getByLabelText('Include N').closest('li')!).getByLabelText(/Reference SQL/));
    expect((caseOf(yamlBox.value).expect as { kpis: unknown[] }).kpis[0]).toMatchObject({ referenceSql: escaped, connection: 'app_db' });
    expect(
      await screen.findByText('expect.kpis[0].referenceSql: Must be a single read-only query (SELECT or WITH) in PostgreSQL SQL, the dialect of connection "app_db"'),
    ).toBeTruthy();
    expect(review.hasAttribute('disabled')).toBe(true);

    // The same SQL on a Snowflake connection is one query.
    fireEvent.change(yamlBox, { target: { value: yamlBox.value.replace('connection: app_db', 'connection: finance') } });
    expect(await screen.findByText('The case is valid with the rest of evals.yaml.')).toBeTruthy();
    expect(review.hasAttribute('disabled')).toBe(false);
  });

  it('says why a figure a later one-row result shadows is unticked, and that a steered question ends with its steers', async () => {
    const total = (callId: string, value: number) => [
      { type: 'tool_use', data: { toolName: 'query_snowflake', toolInput: { sql: `SELECT ${value} AS TOTAL` }, callId } },
      { type: 'tool_result', data: { toolName: 'query_snowflake', toolResult: { columns: ['TOTAL'], rows: [{ TOTAL: value }] }, callId } },
    ];
    const kpis = findKpiCandidates('Last year 100, this year 200.', runQueries([...total('a', 100), ...total('b', 200)]).queries);
    draftReply = { status: 200, body: { ...draft, question: 'Revenue by region?\n\nOnly Europe', steers: 1, kpis } };
    const yamlBox = await open();
    expect(screen.getByText(/^Ends with the message sent while the run was working/)).toBeTruthy();
    expect(caseOf(yamlBox.value).question).toBe('Revenue by region?\n\nOnly Europe');
    const [first, second] = screen.getAllByLabelText('Include TOTAL') as HTMLInputElement[];
    expect([first.checked, second.checked]).toEqual([false, true]);
    expect(within(first.closest('li')!).getByText(/^Not ticked: query 2, run later, also returns one row with TOTAL/)).toBeTruthy();
    expect(within(second.closest('li')!).queryByText(/^Not ticked/)).toBeNull();
  });

  it('saves by appending the case to evals.yaml on the version it was checked against, after the review', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Review and save' }));
    expect(await screen.findByText('Review changes to evals.yaml')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ expectedVersion: 7, note: 'Added an eval case from a chat answer' });
    const content = String(puts[0].content);
    // The stored file is kept as written, the case added after it.
    expect(content.startsWith(STORED)).toBe(true);
    expect((parse(content) as { cases: { id: string }[] }).cases.map((c) => c.id)).toEqual(['churn', 'what-is-our-arr']);
    expect(toast.success).toHaveBeenCalledWith('Saved to evals.yaml as org config version 99');
  });

  it('on a conflict, keeps theirs and adds the case to it, or drops it', async () => {
    putReplies = [{ status: 409, body: { reason: 'conflict', version: 8, createdBy: 'ana@example.com', theirs: MEANWHILE, base: STORED } }];
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Review and save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save new version' }));
    expect(await screen.findByText('evals.yaml changed while you were editing')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].expectedVersion).toBe(8);
    expect(String(puts[1].content).startsWith(MEANWHILE)).toBe(true);
    expect((parse(String(puts[1].content)) as { cases: { id: string }[] }).cases.map((c) => c.id)).toEqual(['churn', 'added-meanwhile', 'what-is-our-arr']);
  });

  it('closes without saving when the admin discards on a conflict', async () => {
    putReplies = [{ status: 409, body: { reason: 'conflict', version: 8, createdBy: null, theirs: MEANWHILE, base: STORED } }];
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Review and save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save new version' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard mine' }));
    expect(onClose).toHaveBeenCalled();
    expect(puts).toHaveLength(1);
  });

  it("shows why it can't draft: an unreadable answer, or no org config yet", async () => {
    draftReply = { status: 404, body: { error: 'This answer has no run to build a case from' } };
    render(<SaveAsEvalDialog messageId={MESSAGE} onClose={onClose} />);
    expect((await screen.findByRole('alert')).textContent).toBe('This answer has no run to build a case from');
    cleanup();

    draftReply = { status: 200, body: draft };
    files.version = null;
    render(<SaveAsEvalDialog messageId={MESSAGE} onClose={onClose} />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/^No org config is saved yet/);
  });
});
