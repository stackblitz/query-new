// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * A connection's edit page over a fake API: the form under
 * Connection, kept mounted; Data's last refresh and Refresh, which lists the
 * tables by schema; Usage over 7 and 30 days; the Danger zone's dependents,
 * Disable and Delete (with its secrets).
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const { DatabaseTabs } = await import('./DatabaseTabs');

let connection: Record<string, unknown>;
let refreshResponse: { status: number; body: unknown };
let actionResponse: { status: number; body: unknown };
let requests: { method: string; url: string; body?: unknown }[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const NONE = { savedSql: { artifacts: 0, widgets: 0, scheduledQueries: 0, workflowApps: 0 }, evalCases: [], secrets: [] };

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (url === '/api/admin/databases/app_db' && method === 'GET') return json(connection);
  if (url === '/api/admin/databases/app_db/refresh') return json(refreshResponse.body, refreshResponse.status);
  if (url === '/api/admin/databases/app_db/usage') return json({ last7d: { queries: 412, failed: 2, durationMs: 98_000 }, last30d: { queries: 1200, failed: 7, durationMs: 340_250 } });
  if (url === '/api/admin/databases/app_db/impact') return json({ ...NONE, savedSql: { ...NONE.savedSql, widgets: 4 }, secrets: ['DB_APP_DB_PASSWORD'] });
  if (url === '/api/admin/org-secrets') return json({ available: true, secrets: [] });
  if (url.startsWith('/api/admin/databases/app_db')) return json(actionResponse.body, actionResponse.status);
  throw new Error(`unexpected ${method} ${url}`);
}

beforeEach(() => {
  connection = {
    version: 7,
    packOwned: false,
    connection: { id: 'app_db', type: 'postgres', label: 'App', description: 'App tables.', default: false, enabled: true },
    state: { connectionId: 'app_db', lastTest: null, lastSchemaRefresh: null, health: {} },
    values: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password', 'auth.secretRef': 'secret:DB_APP_DB_PASSWORD' },
  };
  refreshResponse = {
    status: 200,
    body: {
      at: '2026-12-01T10:00:00.000Z',
      tableCount: 3,
      schemas: [
        { name: 'marts', tables: [{ name: 'arr', kind: 'TABLE', description: 'ARR by month.' }, { name: 'orders_v', kind: 'VIEW', description: null }] },
        { name: 'public', tables: [{ name: 'users', kind: 'TABLE', description: null }] },
      ],
    },
  };
  actionResponse = { status: 200, body: { version: 8 } };
  requests = [];
  vi.stubGlobal('fetch', vi.fn(fakeApi));
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const open = (name: string) => fireEvent.mouseDown(screen.getByRole('tab', { name }));

describe('DatabaseTabs', () => {
  it('opens on the form, and keeps it mounted while another tab shows', async () => {
    render(<DatabaseTabs connectionId="app_db" />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Connection', 'Data', 'Usage', 'Danger zone']);
    const host = (await screen.findByLabelText('Host')) as HTMLInputElement;
    fireEvent.change(host, { target: { value: 'db2.example.com' } });
    open('Usage');
    await screen.findByRole('table', { name: 'Usage' });
    open('Connection');
    expect((screen.getByLabelText('Host') as HTMLInputElement).value).toBe('db2.example.com');
    // Data, Usage and Danger zone load only when opened.
    expect(requests.some((r) => r.url.endsWith('/refresh') || r.url.endsWith('/impact'))).toBe(false);
  });

  it('Data: says it was never refreshed, then Refresh lists the tables by schema with counts', async () => {
    render(<DatabaseTabs connectionId="app_db" />);
    open('Data');
    expect(await screen.findByText('Not refreshed since its settings last changed.')).toBeTruthy();
    connection = { ...connection, state: { ...(connection.state as object), lastSchemaRefresh: { at: '2026-12-01T10:00:00.000Z', ok: true, error: null, tableCount: 3 } } };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const schemas = await screen.findByRole('list', { name: 'Schemas' });
    expect(within(schemas).getByText('marts')).toBeTruthy();
    expect(within(schemas).getByText(/2 tables, 1 described/)).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Tables in marts' })).getByText('· ARR by month.')).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Tables in marts' })).getByText('view')).toBeTruthy();
    expect(await screen.findByText(/^Last refreshed .*: 3 tables\.$/)).toBeTruthy();
    expect(requests.find((r) => r.url.endsWith('/refresh'))?.method).toBe('POST');
  });

  it("Data: shows a failed refresh's reason", async () => {
    refreshResponse = { status: 502, body: { error: 'Could not list the tables: timed out' } };
    connection = { ...connection, state: { ...(connection.state as object), lastSchemaRefresh: { at: '2026-12-01T10:00:00.000Z', ok: false, error: 'timed out', tableCount: null } } };
    render(<DatabaseTabs connectionId="app_db" />);
    open('Data');
    expect(await screen.findByText(/^Last refresh failed .*: timed out$/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Could not list the tables: timed out')).toBeTruthy();
  });

  it('Usage: queries, failures and query time over 7 and 30 days', async () => {
    render(<DatabaseTabs connectionId="app_db" />);
    open('Usage');
    const table = await screen.findByRole('table', { name: 'Usage' });
    const row = (period: string) => within(table).getByRole('rowheader', { name: period }).closest('tr')!;
    expect([...row('Last 7 days').querySelectorAll('td')].map((td) => td.textContent)).toEqual(['412', '2', '98 s']);
    expect([...row('Last 30 days').querySelectorAll('td')].map((td) => td.textContent)).toEqual(['1,200', '7', '340.3 s']);
  });

  it('Danger zone: lists what depends on it, disables, and deletes with its secrets', async () => {
    render(<DatabaseTabs connectionId="app_db" />);
    open('Danger zone');
    expect(await screen.findByText('Used by 4 dashboard widgets.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"App" is disabled.'));
    expect(requests.find((r) => r.method === 'PATCH')).toEqual({ method: 'PATCH', url: '/api/admin/databases/app_db', body: { expectedVersion: 7, enabled: false } });
    // The toast comes before the reload after it, and Delete… stays disabled until that lands.
    await waitFor(() => expect((screen.getByRole('button', { name: 'Delete…' }) as HTMLButtonElement).disabled).toBe(false));

    actionResponse = { status: 200, body: { version: 9, deletedSecrets: ['DB_APP_DB_PASSWORD'] } };
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /DB_APP_DB_PASSWORD/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/settings/admin/databases'));
    expect(requests.find((r) => r.method === 'DELETE')?.url).toBe('/api/admin/databases/app_db?expectedVersion=7&deleteSecrets=1');
    expect(toast.success).toHaveBeenCalledWith('"App" is deleted. Deleted its secrets DB_APP_DB_PASSWORD.');
  });

  it('saves a form edit on the version Danger zone toggles made, keeping the draft', async () => {
    render(<DatabaseTabs connectionId="app_db" />);
    fireEvent.change(await screen.findByLabelText('Host'), { target: { value: 'db2.example.com' } });
    open('Danger zone');
    fireEvent.click(await screen.findByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"App" is disabled.'));
    // The Danger zone reloads version 8 and enables it again: 8 → 9.
    connection = { ...connection, version: 8, connection: { ...(connection.connection as object), enabled: false } };
    actionResponse = { status: 200, body: { version: 9 } };
    open('Usage');
    open('Danger zone');
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"App" is enabled.'));

    open('Connection');
    expect((screen.getByLabelText('Host') as HTMLInputElement).value).toBe('db2.example.com');
    actionResponse = { status: 200, body: { version: 10 } };
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(requests.some((r) => r.method === 'PUT')).toBe(true));
    expect(requests.find((r) => r.method === 'PUT')?.body).toMatchObject({ expectedVersion: 9, values: expect.objectContaining({ host: 'db2.example.com' }) });
    // The save's answer navigates away: let it land here rather than in the next test.
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/settings/admin/databases'));
  });

  it('keeps the version the form loaded when a Danger zone toggle started from another one', async () => {
    render(<DatabaseTabs connectionId="app_db" />);
    await screen.findByLabelText('Host');
    // Someone else saved version 8 after the form loaded 7; the Danger zone loads 8 and toggles to 9.
    connection = { ...connection, version: 8 };
    actionResponse = { status: 200, body: { version: 9 } };
    open('Danger zone');
    fireEvent.click(await screen.findByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"App" is disabled.'));
    open('Connection');
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(requests.some((r) => r.method === 'PUT')).toBe(true));
    expect(requests.find((r) => r.method === 'PUT')?.body).toMatchObject({ expectedVersion: 7 });
    // The save's answer navigates away: let it land here rather than in the next test.
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/settings/admin/databases'));
  });

  it("Danger zone: the default can't be disabled, and a refused delete says why", async () => {
    connection = { ...connection, connection: { ...(connection.connection as object), default: true } };
    actionResponse = { status: 400, body: { error: "The default connection can't be deleted while there are others. Make another connection the default first." } };
    render(<DatabaseTabs connectionId="app_db" />);
    open('Danger zone');
    expect(((await screen.findByRole('button', { name: 'Disable' })) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText(/can't be deleted while there are others/)).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });
});
