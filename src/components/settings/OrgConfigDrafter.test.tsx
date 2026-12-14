// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** Settings → Onboarding over a fake /api/admin/onboarding/drafts. */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { OrgConfigDrafter, POLL_MS } = await import('./OrgConfigDrafter');
const { resetOrgConnectionsCache } = await import('@/hooks/useOrgConnections');

const READY = {
  id: 'd-1',
  status: 'ready',
  progress: null,
  error: null,
  createdAt: '2026-11-02T12:00:00.000Z',
  createdBy: 'admin@acme.com',
  files: { orgYaml: 'catalog:\n  answerSurface:\n    database: ANALYTICS\n', semanticYaml: 'cubes: []\n', knowledgeMd: '' },
  annotations: {
    items: [
      { file: 'semantic.yaml', path: ['metrics', 0, 'kind'], source: 'semantic_view', confidence: 'guess', note: 'needs confirmation' },
      { file: 'org.yaml', path: ['catalog', 'answerSurface', 'database'], source: 'information_schema', confidence: 'high' },
    ],
    dropped: [{ file: 'semantic.yaml', item: 'routingRules: prefer "X"', reason: 'not a table' }],
    notes: ['No dbt integration is configured, so no dbt manifest was read.'],
  },
};
const RUNNING = { ...READY, id: 'd-2', status: 'running', progress: 'Listing tables', files: null, annotations: null };

let list: unknown[];
let drafts: Record<string, unknown[]>;
let post: { status: number; body: unknown };
let requests: string[];
let review: unknown;
let dismissed: { id: string; label: string }[];
// GET /api/connections: the org's enabled connections.
let orgConnections: { id: string; label: string; type: string; engine: string; default: boolean }[];
const REFRESH_CHANGES = [
  { id: 'c-1', file: 'semantic.yaml', group: 'cubes', action: 'add', path: ['cubes'], value: { name: 'ANALYTICS.MARTS.SV_RENTALS' }, label: 'New cube ANALYTICS.MARTS.SV_RENTALS', guesses: [] },
  { id: 'm-1', file: 'semantic.yaml', group: 'metrics', action: 'add', path: ['metrics'], value: { name: 'NEW_RENTALS', kind: 'flow' }, label: 'New metric NEW_RENTALS', guesses: [] },
];
const ONBOARDING_REVIEW = { kind: 'onboarding', version: null, packOwned: false, sections: [], details: { displayName: '', allowedEmailDomains: [], providers: [] } };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  requests.push(`${method} ${url}`);
  if (url === '/api/admin/onboarding/drafts' || url === '/api/admin/onboarding/manifest') return method === 'POST' ? json(post.body, post.status) : json({ drafts: list });
  // The review a ready draft shows (OrgConfigReview and RefreshReview have their own tests).
  if (url.endsWith('/review')) return json(review);
  if (url === '/api/admin/org-secrets') return json({ secrets: [] });
  if (url === '/api/connections') return json({ connections: orgConnections });
  // DismissedProposals has its own tests.
  if (url === '/api/admin/onboarding/dismissed') {
    if (method === 'POST') dismissed = [];
    return json({ version: method === 'POST' ? 5 : 4, dismissed });
  }
  const id = url.replace('/api/admin/onboarding/drafts/', '');
  // Each GET returns the next state of the draft, staying on the last.
  const states = drafts[id];
  const draft = states.length > 1 ? states.shift() : states[0];
  return json({ draft });
}

beforeEach(() => {
  // Time moves only when a test advances it, so the poll can't fire early on a
  // slow run. Testing Library advances fake timers itself when `jest` exists.
  vi.useFakeTimers();
  vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });
  list = [];
  drafts = {};
  requests = [];
  review = ONBOARDING_REVIEW;
  dismissed = [];
  orgConnections = [{ id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake', default: true }];
  resetOrgConnectionsCache();
  post = { status: 202, body: { id: 'd-2' } };
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('OrgConfigDrafter', () => {
  const intro = () => screen.getByText(/^Reads /).textContent;

  it('says it reads the warehouse with one connection, and names the default it reads with two or more', async () => {
    render(<OrgConfigDrafter />);
    await waitFor(() => expect(requests).toContain('GET /api/connections'));
    await act(async () => {});
    expect(intro()).toBe(
      "Reads the warehouse's schemas, tables, comments and semantic views (and the dbt manifest, when the dbt integration is set up) and drafts org.yaml's catalog, semantic.yaml and knowledge.md. The live config is not changed.",
    );
    cleanup();
    resetOrgConnectionsCache();
    orgConnections = [{ ...orgConnections[0], default: false }, { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL', default: true }];
    render(<OrgConfigDrafter />);
    await waitFor(() => expect(intro()).toMatch(/^Reads the schemas, tables, comments and semantic views of the default connection, App database \(and the dbt manifest/));
  });

  it('says the default database when two or more are listed and none is the default', async () => {
    orgConnections = [{ ...orgConnections[0], default: false }, { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL', default: false }];
    render(<OrgConfigDrafter />);
    await waitFor(() => expect(intro()).toMatch(/^Reads the default database's schemas, tables, comments and semantic views \(and the dbt manifest/));
  });

  it('shows the latest draft: its files, what needs confirmation, what was left out, and the notes', async () => {
    list = [{ id: 'd-1', status: 'ready' }];
    drafts = { 'd-1': [READY] };
    render(<OrgConfigDrafter />);
    await screen.findByText('org.yaml');
    expect(screen.getByTestId('draft-status').textContent).toContain('ready');
    expect(screen.getByText(/database: ANALYTICS/)).toBeTruthy();
    expect(screen.getByText('Needs confirmation (1)')).toBeTruthy();
    expect(screen.getByText('semantic.yaml metrics.0.kind')).toBeTruthy();
    expect(screen.getByText('Left out (1)')).toBeTruthy();
    expect(screen.getByText('No dbt integration is configured, so no dbt manifest was read.')).toBeTruthy();
    expect(screen.getByText('(empty)')).toBeTruthy();
    await screen.findByText('Company details');
    expect(requests).toContain('GET /api/admin/onboarding/drafts/d-1/review');
  });

  it('starts a draft and follows it until it is ready', async () => {
    drafts = { 'd-2': [RUNNING, { ...READY, id: 'd-2' }] };
    render(<OrgConfigDrafter />);
    await waitFor(() => expect(requests).toContain('GET /api/admin/onboarding/drafts'));
    fireEvent.click(screen.getByRole('button', { name: /Draft from warehouse/ }));
    await waitFor(() => expect(screen.getByTestId('draft-status').textContent).toContain('Listing tables'));
    expect((screen.getByRole('button', { name: /Draft from warehouse/ }) as HTMLButtonElement).disabled).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
    await waitFor(() => expect(screen.getByTestId('draft-status').textContent).toContain('ready'));
    expect(requests).toContain('POST /api/admin/onboarding/drafts');
    expect(screen.getByText('knowledge.md')).toBeTruthy();
  });

  it('shows the running draft when one is already running', async () => {
    post = { status: 409, body: { error: 'A draft is already running.', id: 'd-2' } };
    drafts = { 'd-2': [RUNNING] };
    render(<OrgConfigDrafter />);
    await waitFor(() => expect(requests).toContain('GET /api/admin/onboarding/drafts'));
    fireEvent.click(screen.getByRole('button', { name: /Draft from warehouse/ }));
    await waitFor(() => expect(screen.getByTestId('draft-status').textContent).toContain('Listing tables'));
    expect(toast.info).toHaveBeenCalledWith('A draft is already running; showing it.');
  });

  it('starts a refresh with Check for new tables, and reviews a ready one item by item', async () => {
    drafts = { 'd-2': [{ ...READY, id: 'd-2', kind: 'refresh' }] };
    review = { kind: 'refresh', version: 4, baseVersion: 4, changes: [] };
    render(<OrgConfigDrafter />);
    await waitFor(() => expect(requests).toContain('GET /api/admin/onboarding/drafts'));
    fireEvent.click(screen.getByRole('button', { name: /Check for new tables/ }));
    await waitFor(() => expect(screen.getByTestId('draft-status').textContent).toMatch(/^Refresh started .*: ready$/));
    const [, init] = vi.mocked(fetch).mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(JSON.parse(String(init!.body))).toEqual({ kind: 'refresh' });
    // The refresh's own review, not the whole files.
    expect(screen.queryByText('(empty)')).toBeNull();
    await screen.findByText(/^Nothing new/);
    expect(screen.queryByText('Company details')).toBeNull();
  });

  it('uploads a dbt manifest as a draft and says where its manifest came from', async () => {
    drafts = { 'd-2': [{ ...READY, id: 'd-2', kind: 'refresh', source: { warehouse: 'ANALYTICS', manifest: { from: 'upload', name: 'manifest.json.gz', bytes: 10 } } }] };
    review = { kind: 'refresh', version: 4, baseVersion: 4, changes: [] };
    render(<OrgConfigDrafter />);
    await waitFor(() => expect(requests).toContain('GET /api/admin/onboarding/drafts'));
    const file = new File(['{"nodes":{}}'], 'manifest.json.gz');
    fireEvent.change(screen.getByTestId('manifest-file'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByTestId('draft-source').textContent).toBe('dbt manifest: manifest.json.gz (uploaded, not kept)'));
    const [url, init] = vi.mocked(fetch).mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(url).toBe('/api/admin/onboarding/manifest');
    expect((init!.body as FormData).get('file')).toBe(file);
  });

  it('lists the refresh proposals dismissed earlier', async () => {
    dismissed = [{ id: 'semantic.yaml:metrics+RENTALS', label: 'New metric RENTALS' }];
    render(<OrgConfigDrafter />);
    expect(await screen.findByText('Dismissed proposals (1)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Bring back New metric RENTALS' })).toBeTruthy();
  });

  it('reloads an open refresh review after a dismissal is brought back, keeping what was left out', async () => {
    list = [{ id: 'd-2' }];
    drafts = { 'd-2': [{ ...READY, id: 'd-2', kind: 'refresh' }] };
    review = { kind: 'refresh', version: 4, baseVersion: 4, changes: REFRESH_CHANGES };
    dismissed = [{ id: 'semantic.yaml:metrics+RENTALS', label: 'New metric RENTALS' }];
    render(<OrgConfigDrafter />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /New metric NEW_RENTALS/ }));
    // The bring-back saves version 5; the reloaded review shows it moved on.
    review = { ...(review as object), version: 5 };
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back New metric RENTALS' }));
    await screen.findByTestId('refresh-moved-on');
    expect((screen.getByRole('checkbox', { name: /New metric NEW_RENTALS/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: /New cube/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('reloads an open onboarding review after a dismissal is brought back, keeping its edits', async () => {
    list = [{ id: 'd-1' }];
    drafts = { 'd-1': [READY] };
    review = { ...ONBOARDING_REVIEW, version: 4, packOwned: true };
    dismissed = [{ id: 'semantic.yaml:metrics+RENTALS', label: 'New metric RENTALS' }];
    render(<OrgConfigDrafter />);
    fireEvent.change(await screen.findByLabelText('Company name'), { target: { value: 'Acme' } });
    // The bring-back saves version 5, admin-owned; the reloaded review shows it.
    review = { ...ONBOARDING_REVIEW, version: 5, packOwned: false };
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back New metric RENTALS' }));
    await waitFor(() => expect(screen.queryByTestId('pack-owned')).toBeNull());
    expect((screen.getByLabelText('Company name') as HTMLInputElement).value).toBe('Acme');
  });

  it('reports a refusal and a failed draft', async () => {
    post = { status: 409, body: { error: 'No warehouse is configured. Set one up in Settings → Warehouse first.' } };
    list = [{ id: 'd-3' }];
    drafts = { 'd-3': [{ ...RUNNING, id: 'd-3', status: 'failed', error: 'Query execution failed: insufficient privileges' }] };
    render(<OrgConfigDrafter />);
    await screen.findByText('Query execution failed: insufficient privileges');
    fireEvent.click(screen.getByRole('button', { name: /Draft from warehouse/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No warehouse is configured. Set one up in Settings → Warehouse first.'));
  });
});
