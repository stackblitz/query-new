// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { exampleCatalog } from '@/lib/evals/__fixtures__/example-catalog';
import type { EvalOverrideListItem } from '@/lib/evals/override-store';
import { repoCasesResponse } from '@/lib/evals/repo-cases';

/**
 * Settings → Admin → Evals → Repository cases over a fake
 * /api/admin/evals/repo-cases whose GET is the real repoCasesResponse of the
 * neutral example catalog: the list and each override state, the editor
 * (save, live checks, the API's 400 and 409, fields written as code, the off
 * switch), a stale override's re-apply and discard, and copy as code.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { RepoCasesPanel } = await import('./EvalRepoCases');
const { EvalsWorkspace } = await import('./EvalsWorkspace');

const catalog = exampleCatalog;
const entry = (id: string) => catalog.cases.find((c) => c.id === id)!;
const LIST_TABLES = entry('analytics-list-tables');
const CHART = entry('analytics-generate-chart');
const KPI_CASE = entry('dashboard-current-arr-kpi');
const NOT_EDITABLE = catalog.cases.find((c) => !c.editable && !c.mirrorOf)!;

function override(caseId: string, over: Partial<EvalOverrideListItem> = {}): EvalOverrideListItem {
  return {
    id: `o-${caseId}`,
    orgId: '00000000-0000-0000-0000-000000000001',
    pack: 'example',
    caseId,
    baseHash: entry(caseId)?.hash ?? 'gone',
    patch: {},
    disabled: false,
    createdBy: 'p-1',
    updatedBy: 'p-1',
    createdAt: new Date('2026-11-18T15:00:00Z'),
    updatedAt: new Date('2026-11-18T15:00:00Z'),
    updatedByEmail: 'ann@example.com',
    ...over,
  };
}

let overrides: EvalOverrideListItem[];
let calls: { method: string; path: string; body?: unknown }[];
let replies: Record<string, { status: number; body: unknown }[]>;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  overrides = [];
  calls = [];
  replies = {};
  toast.success.mockReset();
  toast.error.mockReset();
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://localhost');
      const method = init?.method ?? 'GET';
      const path = decodeURIComponent(url.pathname);
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const queued = replies[`${method} ${path}`]?.shift();
      if (queued) return json(queued.status, queued.body);
      if (method === 'GET' && path === '/api/admin/evals/repo-cases') return json(200, JSON.parse(JSON.stringify(repoCasesResponse(catalog, overrides))));
      const m = path.match(/^\/api\/admin\/evals\/repo-cases\/([^/]+)\/override(\/reapply)?$/);
      if (m) {
        const caseId = m[1];
        if (method === 'PUT') {
          const body = JSON.parse(String(init!.body));
          overrides = [...overrides.filter((o) => o.caseId !== caseId), override(caseId, { patch: body.patch, disabled: body.disabled, baseHash: body.baseHash, updatedAt: new Date() })];
          return json(200, { override: {} });
        }
        if (method === 'DELETE') {
          overrides = overrides.filter((o) => o.caseId !== caseId);
          return json(200, { discarded: true });
        }
        if (method === 'POST' && m[2]) {
          overrides = overrides.map((o) => (o.caseId === caseId ? { ...o, baseHash: entry(caseId).hash, updatedAt: new Date() } : o));
          return json(200, { override: {} });
        }
      }
      return json(404, { error: `no route ${method} ${path}` });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const rowOf = (id: string) => screen.getByRole('button', { name: `Open ${id}` });
const openTab = (name: string) => fireEvent.mouseDown(screen.getByRole('tab', { name }));

async function openCase(id: string) {
  render(<RepoCasesPanel />);
  fireEvent.click(await screen.findByRole('button', { name: `Open ${id}` }));
  return screen.findByRole('dialog');
}

const puts = () => calls.filter((c) => c.method === 'PUT');

describe('the Repository cases tab', () => {
  it('shows only for the deployment org', async () => {
    const { unmount } = render(<EvalsWorkspace />);
    expect(screen.queryByRole('tab', { name: 'Repository cases' })).toBeNull();
    unmount();
    render(<EvalsWorkspace repoCases />);
    openTab('Repository cases');
    expect(await screen.findByRole('list', { name: 'Repository cases' })).toBeTruthy();
  });
});

describe('the case list', () => {
  it('lists every catalog case with its file, mode, checks and override state, and the other suites by count', async () => {
    overrides = [
      override(LIST_TABLES.id, { patch: { passThreshold: 0.5 } }),
      override(CHART.id, { patch: { passThreshold: 0.5 }, baseHash: 'before-the-repo-changed' }),
      override(KPI_CASE.id, { patch: { passThreshold: KPI_CASE.passThreshold ?? 0.7 } }),
      override('analytics-metrics-docs', { disabled: true }),
      override('a-removed-case', { patch: { passThreshold: 0.5 } }),
    ];
    render(<RepoCasesPanel />);
    const list = await screen.findByRole('list', { name: 'Repository cases' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(catalog.cases.length);
    expect(screen.getByText(/These cases come from the repo/).textContent).toContain('packs/example/evals');

    const row = rowOf(LIST_TABLES.id);
    expect(row.textContent).toContain(LIST_TABLES.prompt);
    expect(row.textContent).toContain('packs/example/evals/cases/analytics.eval.ts');
    expect(row.textContent).toContain('analytics');
    expect(within(row).getByText('tools')).toBeTruthy();
    expect(within(row).getByText('Active')).toBeTruthy();
    expect(within(rowOf(CHART.id)).getByText('Stale')).toBeTruthy();
    expect(within(rowOf(KPI_CASE.id)).getByText('In repo')).toBeTruthy();
    expect(within(rowOf(KPI_CASE.id)).getByText('1 KPI')).toBeTruthy();
    expect(within(rowOf('analytics-metrics-docs')).getByText('Off')).toBeTruthy();
    expect(within(rowOf('analytics-no-needless-query')).getByText('No override')).toBeTruthy();
    // A mirror shows its chat case's override, which applies to it.
    expect(within(rowOf(`${LIST_TABLES.id}@dashboard`)).getByText('Active')).toBeTruthy();
    expect(rowOf(NOT_EDITABLE.id).textContent).toContain(`Not editable: ${NOT_EDITABLE.notEditableReason}`);

    const orphaned = screen.getByRole('list', { name: 'Orphaned overrides' });
    expect(within(orphaned).getByText('a-removed-case')).toBeTruthy();
    expect(within(orphaned).getByText('Orphaned')).toBeTruthy();

    const suites = within(screen.getByRole('list', { name: 'Other suites' })).getAllByRole('listitem');
    expect(suites.map((li) => li.textContent)).toEqual(catalog.otherSuites.map((s) => expect.stringContaining(`${s.file}${s.caseCount} cases`)));
    expect(screen.getByText(/Not editable here/)).toBeTruthy();
    // The repo is private: files are plain text.
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('discards an orphaned override', async () => {
    overrides = [override('a-removed-case', { patch: { passThreshold: 0.5 } })];
    render(<RepoCasesPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard the override of a-removed-case' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Orphaned overrides' })).toBeNull());
    expect(calls).toContainEqual({ method: 'DELETE', path: '/api/admin/evals/repo-cases/a-removed-case/override', body: undefined });
  });

  it('filters by id, question or file', async () => {
    render(<RepoCasesPanel />);
    await screen.findByRole('list', { name: 'Repository cases' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter repository cases' }), { target: { value: 'builder.eval' } });
    expect(within(screen.getByRole('list', { name: 'Repository cases' })).getAllByRole('listitem')).toHaveLength(1);
  });
});

describe('the case editor', () => {
  it('starts from the repo version and saves only the edited fields, with the hash it opened', async () => {
    const dialog = await openCase(LIST_TABLES.id);
    const threshold = within(dialog).getByLabelText('Pass threshold') as HTMLInputElement;
    expect(threshold.value).toBe(String(LIST_TABLES.passThreshold));
    expect((within(dialog).getByLabelText('Question') as HTMLTextAreaElement).value).toBe(LIST_TABLES.prompt);
    expect((within(dialog).getByLabelText('Must call (comma-separated)') as HTMLInputElement).value).toBe('list_tables');
    const save = () => within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);

    fireEvent.change(threshold, { target: { value: '0.5' } });
    fireEvent.change(within(dialog).getByLabelText('Must call (comma-separated)'), { target: { value: 'list_tables, describe_table' } });
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(save());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]).toEqual({
      method: 'PUT',
      path: `/api/admin/evals/repo-cases/${LIST_TABLES.id}/override`,
      body: { patch: { expectTools: { mustCall: ['list_tables', 'describe_table'] }, passThreshold: 0.5 }, disabled: false, baseHash: LIST_TABLES.hash },
    });
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('Active')).toBeTruthy());
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('next nightly run'));
    // Reopened from the saved override.
    expect((within(screen.getByRole('dialog')).getByLabelText('Pass threshold') as HTMLInputElement).value).toBe('0.5');
  });

  // The heaviest case here, all synchronous: 14 label and role queries (jsdom walks the whole document
  // for each control's labels) and 13 edits, each re-rendering and re-checking the editor. About 0.2 s
  // alone, but the full parallel suite has stretched it past vitest's 5 s default.
  it('edits facts, KPIs, history and rubric, and a field set back to the repo value leaves the patch', async () => {
    const dialog = await openCase(LIST_TABLES.id);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add fact' }));
    fireEvent.change(within(dialog).getByLabelText('Fact 1'), { target: { value: '/\\btables?\\b/i' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add KPI' }));
    fireEvent.change(within(dialog).getByLabelText('KPI 1 name'), { target: { value: 'table count' } });
    fireEvent.change(within(dialog).getByLabelText('KPI 1 column pattern'), { target: { value: '/^TABLE_COUNT$/i' } });
    fireEvent.click(within(dialog).getByLabelText('Reference SQL'));
    fireEvent.change(within(dialog).getByLabelText('KPI 1 reference SQL'), { target: { value: 'SELECT COUNT(*) AS TABLE_COUNT FROM INFORMATION_SCHEMA.TABLES' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add turn' }));
    fireEvent.change(within(dialog).getByLabelText('Turn 1 content'), { target: { value: 'Only the marts schema.' } });
    fireEvent.change(within(dialog).getByLabelText('Rubric'), { target: { value: 'Lists the tables.' } });
    const threshold = within(dialog).getByLabelText('Pass threshold');
    fireEvent.change(threshold, { target: { value: '0.5' } });
    fireEvent.change(threshold, { target: { value: String(LIST_TABLES.passThreshold) } });
    const save = within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect((puts()[0].body as { patch: unknown }).patch).toEqual({
      history: [{ role: 'user', content: 'Only the marts schema.' }],
      expectedFacts: ['/\\btables?\\b/i'],
      expectKpis: [{ name: 'table count', column: '/^TABLE_COUNT$/i', referenceSql: { sql: 'SELECT COUNT(*) AS TABLE_COUNT FROM INFORMATION_SCHEMA.TABLES' }, tolerance: 0.01 }],
      judgeRubric: 'Lists the tables.',
    });
  }, 15_000);

  it("keeps a KPI's reference connection when another field of the KPI is edited", async () => {
    const kpi = { name: 'table count', column: '/^TABLE_COUNT$/i', referenceSql: { sql: 'SELECT COUNT(*) AS TABLE_COUNT FROM INFORMATION_SCHEMA.TABLES', connection: 'sales' }, tolerance: 0.01 };
    overrides = [override(LIST_TABLES.id, { patch: { expectKpis: [kpi] } })];
    const dialog = await openCase(LIST_TABLES.id);
    fireEvent.change(within(dialog).getByLabelText('KPI 1 tolerance'), { target: { value: '0.05' } });
    const save = within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect((puts()[0].body as { patch: { expectKpis: unknown } }).patch.expectKpis).toEqual([{ ...kpi, tolerance: 0.05 }]);
  });

  it('compares fields as the API stores them: a whitespace-only edit is no edit, and never goes in the patch', async () => {
    const dialog = await openCase(LIST_TABLES.id);
    const save = () => within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement;
    fireEvent.change(within(dialog).getByLabelText('Question'), { target: { value: `${LIST_TABLES.prompt}  \n` } });
    fireEvent.change(within(dialog).getByLabelText('Must call (comma-separated)'), { target: { value: ' list_tables ,' } });
    await waitFor(() => expect(within(dialog).queryByText('Checking…')).toBeNull());
    expect(within(dialog).getByText('No edits: the repo version runs.')).toBeTruthy();
    expect(save().disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText('Pass threshold'), { target: { value: '0.5' } });
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(save());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect((puts()[0].body as { patch: unknown }).patch).toEqual({ passThreshold: 0.5 });
  });

  it('checks the edit live with the API rules and blocks the save', async () => {
    const dialog = await openCase(LIST_TABLES.id);
    const save = () => within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement;
    fireEvent.change(within(dialog).getByLabelText('Pass threshold'), { target: { value: '2' } });
    await waitFor(() => expect(within(dialog).getByText(/^passThreshold:/)).toBeTruthy());
    expect(save().disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Pass threshold'), { target: { value: '0.5' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add fact' }));
    fireEvent.change(within(dialog).getByLabelText('Fact 1'), { target: { value: '/(unclosed/' } });
    await waitFor(() => expect(within(dialog).getByText(/^expectedFacts\.0:/)).toBeTruthy());
    expect(save().disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove fact 1' }));
    fireEvent.change(within(dialog).getByLabelText('Must call (comma-separated)'), { target: { value: '' } });
    await waitFor(() => expect(within(dialog).getByText(/The case would check nothing/)).toBeTruthy());
    expect(save().disabled).toBe(true);
  });

  it("shows the API's refusal and its issues inline", async () => {
    replies[`PUT /api/admin/evals/repo-cases/${LIST_TABLES.id}/override`] = [
      { status: 400, body: { error: 'Invalid override', issues: [{ path: 'passThreshold', message: 'Too big' }] } },
    ];
    const dialog = await openCase(LIST_TABLES.id);
    fireEvent.change(within(dialog).getByLabelText('Pass threshold'), { target: { value: '0.5' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save override' }));
    expect(await within(dialog).findByText('passThreshold: Too big')).toBeTruthy();
    expect(within(dialog).getByText('Invalid override')).toBeTruthy();
  });

  it('on a 409 says the repo changed the case, and Reload reads it again', async () => {
    replies[`PUT /api/admin/evals/repo-cases/${LIST_TABLES.id}/override`] = [{ status: 409, body: { error: 'The repo changed this case since you opened it; reload.' } }];
    const dialog = await openCase(LIST_TABLES.id);
    fireEvent.change(within(dialog).getByLabelText('Pass threshold'), { target: { value: '0.5' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save override' }));
    expect(await within(dialog).findByText('The repo changed this case since you opened it.')).toBeTruthy();
    const gets = calls.filter((c) => c.method === 'GET').length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET').length).toBe(gets + 1));
    await waitFor(() => expect(within(dialog).queryByText('The repo changed this case since you opened it.')).toBeNull());
  });

  it('shows fields written as code read-only, and never puts them in the patch', async () => {
    const dialog = await openCase(KPI_CASE.id);
    expect(within(dialog).queryByLabelText('KPI 1 name')).toBeNull();
    const kpis = within(dialog).getByRole('heading', { name: 'KPIs' }).closest('section')!;
    expect(kpis.textContent).toContain(`Read-only: edit in ${KPI_CASE.file}`);
    expect(kpis.textContent).toContain(`expectKpis is written as code in ${KPI_CASE.file}`);
    expect(kpis.textContent).toContain('current total ARR');
    const widgets = within(dialog).getByRole('heading', { name: 'Widget checks' }).closest('section')!;
    expect(widgets.textContent).toContain('expectWidgets is written as code');

    fireEvent.change(within(dialog).getByLabelText('Rubric'), { target: { value: 'A KPI card of current total ARR.' } });
    const save = within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect((puts()[0].body as { patch: unknown }).patch).toEqual({ judgeRubric: 'A KPI card of current total ARR.' });
  });

  it('turns a case off for nightly runs with no field edits', async () => {
    const dialog = await openCase(LIST_TABLES.id);
    const off = within(dialog).getByRole('switch', { name: 'Off for nightly runs' });
    expect(off.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(off);
    expect(off.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save override' }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0].body).toEqual({ patch: {}, disabled: true, baseHash: LIST_TABLES.hash });
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('Off')).toBeTruthy());
    expect(within(screen.getByRole('dialog')).getByRole('switch', { name: 'Off for nightly runs' }).getAttribute('aria-checked')).toBe('true');
  });

  it('sends a mirror to its chat case, and shows a case that is not editable read-only with why', async () => {
    let dialog = await openCase(`${LIST_TABLES.id}@dashboard`);
    expect(within(dialog).queryByRole('button', { name: 'Save override' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: `Open ${LIST_TABLES.id}` }));
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save override' })).toBeTruthy());
    cleanup();

    dialog = await openCase(NOT_EDITABLE.id);
    expect(within(dialog).getByText(`Not editable here: ${NOT_EDITABLE.notEditableReason}.`)).toBeTruthy();
    expect(within(dialog).queryByRole('tab', { name: 'Override' })).toBeNull();
    expect(within(dialog).getByRole('tab', { name: 'Repo version' }).getAttribute('aria-selected')).toBe('true');
    expect(within(dialog).getByText(`From the environment at run time`)).toBeTruthy();
  });
});

describe('a stale or in-repo override', () => {
  it('re-applies a stale override, or shows the refusal', async () => {
    overrides = [override(LIST_TABLES.id, { patch: { passThreshold: 0.5 }, baseHash: 'before-the-repo-changed' })];
    replies[`POST /api/admin/evals/repo-cases/${LIST_TABLES.id}/override/reapply`] = [
      { status: 400, body: { error: 'expectKpis is written as code in packs/example/evals/cases/analytics.eval.ts; edit it in the repo.' } },
    ];
    const dialog = await openCase(LIST_TABLES.id);
    expect(within(dialog).getByText('The repo changed this case; the repo version runs.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Re-apply' }));
    expect(await within(dialog).findByText(/expectKpis is written as code/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Re-apply' }));
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('Active')).toBeTruthy());
    expect(screen.queryByText('The repo changed this case; the repo version runs.')).toBeNull();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
  });

  it('disables Re-apply while there are unsaved edits, which it would drop', async () => {
    overrides = [override(LIST_TABLES.id, { patch: { passThreshold: 0.5 }, baseHash: 'before-the-repo-changed' })];
    const dialog = await openCase(LIST_TABLES.id);
    const reapply = () => within(dialog).getByRole('button', { name: 'Re-apply' }) as HTMLButtonElement;
    const note = () => within(dialog).queryByText(/Re-apply keeps the saved override and would drop them/);
    expect(reapply().disabled).toBe(false);
    expect(note()).toBeNull();

    const threshold = within(dialog).getByLabelText('Pass threshold');
    fireEvent.change(threshold, { target: { value: '0.6' } });
    await waitFor(() => expect(reapply().disabled).toBe(true));
    expect(note()).toBeTruthy();
    fireEvent.change(threshold, { target: { value: '0.5' } });
    await waitFor(() => expect(reapply().disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Off for nightly runs' }));
    await waitFor(() => expect(reapply().disabled).toBe(true));
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Off for nightly runs' }));
    await waitFor(() => expect(reapply().disabled).toBe(false));

    fireEvent.click(reapply());
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('Active')).toBeTruthy());
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('refuses to save a stale override whose field the repo now writes as code, rather than drop that edit', async () => {
    const kpi = { name: 'current total ARR', column: '/^TOTAL_ARR$/i', value: 1_000_000, tolerance: 0.01 };
    overrides = [override(KPI_CASE.id, { patch: { expectKpis: [kpi], judgeRubric: 'Old rubric.' }, baseHash: 'before-the-repo-changed' })];
    const dialog = await openCase(KPI_CASE.id);
    expect(within(dialog).getByText('The repo changed this case; the repo version runs.')).toBeTruthy();
    const refusal = `expectKpis is written as code in ${KPI_CASE.file}; edit it in the repo.`;
    await waitFor(() => expect(within(dialog).getAllByRole('alert').some((a) => a.textContent === refusal)).toBe(true));
    expect((within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('discards a stale override: the repo version runs', async () => {
    overrides = [override(LIST_TABLES.id, { patch: { passThreshold: 0.5 }, baseHash: 'before-the-repo-changed' })];
    const dialog = await openCase(LIST_TABLES.id);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('No override')).toBeTruthy());
    expect(calls).toContainEqual({ method: 'DELETE', path: `/api/admin/evals/repo-cases/${LIST_TABLES.id}/override`, body: undefined });
    expect((within(screen.getByRole('dialog')).getByLabelText('Pass threshold') as HTMLInputElement).value).toBe(String(LIST_TABLES.passThreshold));
  });

  it('says when the repo now matches, with a discard to clean up', async () => {
    overrides = [override(LIST_TABLES.id, { patch: { passThreshold: LIST_TABLES.passThreshold! } })];
    const dialog = await openCase(LIST_TABLES.id);
    expect(within(dialog).getByText(/The repo now matches this override/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('No override')).toBeTruthy());
  });
});

describe('copy as code', () => {
  it("shows the saved override as the case file's TypeScript, with its path, and copies it", async () => {
    overrides = [override(LIST_TABLES.id, { patch: { passThreshold: 0.5 } })];
    const dialog = await openCase(LIST_TABLES.id);
    openTab('Copy as code');
    const code = await within(dialog).findByLabelText('Override as code');
    expect(code.textContent).toBe(`// ${LIST_TABLES.file}: in the case with id '${LIST_TABLES.id}', replace these fields.\npassThreshold: 0.5,\n`);
    expect(within(dialog).getByText(LIST_TABLES.file, { selector: 'code' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy code' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(code.textContent));
  });

  it('is absent without a saved override', async () => {
    const dialog = await openCase(LIST_TABLES.id);
    expect(within(dialog).queryByRole('tab', { name: 'Copy as code' })).toBeNull();
  });
});
