// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * Settings → Databases' list over a fake API: status as text, the default
 * and not-health-checked badges, and the row menu's make default, disable and delete (after a
 * confirm), each sent with the version the page loaded.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { DatabasesList } = await import('./DatabasesList');

let listed: Record<string, unknown>;
let actionResponse: { status: number; body: unknown };
let impact: { status: number; body: unknown };
let testResponse: { status: number; body: unknown };
const APP_VALUES = { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password', 'auth.secretRef': 'secret:DB_APP_DB_PASSWORD' };
let requests: { method: string; url: string; body?: unknown }[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (url === '/api/admin/databases' && method === 'GET') return json(listed);
  if (url.endsWith('/impact') && method === 'GET') return json(impact.body, impact.status);
  if (url === '/api/admin/databases/test-connection') return json(testResponse.body, testResponse.status);
  if (url === '/api/admin/databases/app_db' && method === 'GET') return json({ version: 7, connection: { id: 'app_db' }, values: APP_VALUES });
  if (url.startsWith('/api/admin/databases/')) return json(actionResponse.body, actionResponse.status);
  throw new Error(`unexpected ${method} ${url}`);
}

const health = { consecutiveFailures: 0, failingSince: null, lastQueryOkAt: null, lastQueryErrorAt: null, lastQueryError: null, failureNotifiedAt: null };

beforeEach(() => {
  listed = {
    version: 7,
    packOwned: false,
    error: null,
    envFallback: false,
    unbindPending: false,
    connections: [
      { id: 'finance', type: 'snowflake', label: 'Finance', description: 'Revenue marts.', default: true, enabled: true, state: { connectionId: 'finance', lastTest: { at: '2026-11-23T09:00:00Z', ok: true, latencyMs: 80, error: null }, lastSchemaRefresh: null, health } },
      { id: 'app_db', type: 'postgres', label: 'App', description: 'App tables.', default: false, enabled: true, state: { connectionId: 'app_db', lastTest: null, lastSchemaRefresh: null, health } },
      { id: 'old', type: 'mysql', label: 'Old', description: 'Retired.', default: false, enabled: false, state: null },
      { id: 'lake', type: 'snowflake', label: 'Lake', description: 'Events.', default: false, enabled: true, state: null },
    ],
  };
  actionResponse = { status: 200, body: { version: 8 } };
  impact = { status: 200, body: { savedSql: { artifacts: 0, widgets: 0, scheduledQueries: 0, workflowApps: 0 }, evalCases: [], secrets: [] } };
  testResponse = { status: 200, body: { ok: true, checks: [{ id: 'signIn', label: 'Sign in', status: 'pass', message: 'Signed in.' }] } };
  requests = [];
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const row = (label: string) => screen.getByText(label, { selector: 'span.font-medium' }).closest('li')!;
const actions = () => requests.filter((r) => r.method !== 'GET');

async function openMenu(label: string) {
  const trigger = within(row(label)).getByRole('button', { name: `Actions for ${label}` });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return screen.findByRole('menu');
}

describe('DatabasesList', () => {
  it('shows each connection with its engine, status text and the default badge', async () => {
    render(<DatabasesList />);
    await screen.findByText('Finance', { selector: 'span.font-medium' });
    expect(within(row('Finance')).getByText('Connected')).toBeTruthy();
    expect(within(row('Finance')).getByText('Default')).toBeTruthy();
    expect(within(row('Finance')).getByText('Snowflake')).toBeTruthy();
    expect(within(row('App')).getByText('Not tested')).toBeTruthy();
    expect(within(row('App')).queryByText('Default')).toBeNull();
    expect(within(row('Old')).getByText('Disabled')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Add database/ }).getAttribute('href')).toBe('/settings/admin/databases/add-database');
  });

  it('shows a banner naming each failing connection, its engine, since when and why', async () => {
    const [finance, app, old, lake] = listed.connections as Record<string, Record<string, unknown>>[];
    const failing = (failingSince: string, lastQueryError: string) => ({ ...health, consecutiveFailures: 3, failingSince, lastQueryError });
    listed = {
      ...listed,
      connections: [
        // A test passed since it started failing: not in the banner, as its row says connected.
        { ...finance, state: { ...finance.state, health: failing('2026-11-23T08:00:00Z', 'code 390100') } },
        { ...app, state: { ...app.state, health: failing('2026-11-23T09:12:00Z', 'SQLSTATE 28P01') } },
        old,
        lake,
      ],
    };
    render(<DatabasesList />);
    const banner = await screen.findByRole('alert', { name: 'Failing databases' });
    expect(within(banner).getByText(/^App \(PostgreSQL\) failing since .+: credentials rejected \(SQLSTATE 28P01\)$/)).toBeTruthy();
    expect(within(banner).queryByText(/Finance/)).toBeNull();
    expect(within(row('App')).getByText(/^Failing since /)).toBeTruthy();
    expect(within(row('Finance')).getByText('Connected')).toBeTruthy();
  });

  it('shows no failing banner while every connection answers', async () => {
    render(<DatabasesList />);
    await screen.findByText('Finance', { selector: 'span.font-medium' });
    expect(screen.queryByRole('alert', { name: 'Failing databases' })).toBeNull();
  });

  it('shows the table count of the last refresh and the queries in the last 7 days', async () => {
    const [finance, app, old, lake] = listed.connections as Record<string, Record<string, unknown>>[];
    listed = {
      ...listed,
      connections: [
        { ...finance, state: { ...finance.state, lastSchemaRefresh: { at: '2026-11-23T09:00:00Z', ok: true, error: null, tableCount: 143 } }, usage7d: { queries: 2310 } },
        { ...app, usage7d: { queries: 1 } },
        { ...old, usage7d: null },
        lake,
      ],
    };
    render(<DatabasesList />);
    await screen.findByText('Finance', { selector: 'span.font-medium' });
    expect(within(row('Finance')).getByText('143 tables · 2,310 queries in 7 days')).toBeTruthy();
    expect(within(row('App')).getByText('1 query in 7 days')).toBeTruthy();
    expect(within(row('Old')).queryByText(/in 7 days|tables/)).toBeNull();
  });

  it("tests a row's saved settings, toasts the outcome and reloads its status", async () => {
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    const gets = () => requests.filter((r) => r.url === '/api/admin/databases' && r.method === 'GET').length;
    const before = gets();
    fireEvent.click(within(row('App')).getByRole('button', { name: 'Test App' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"App": connection works.'));
    const test = requests.find((r) => r.url === '/api/admin/databases/test-connection')!;
    expect(test).toEqual({ method: 'POST', url: '/api/admin/databases/test-connection', body: { type: 'postgres', connection: 'app_db', values: APP_VALUES } });
    await waitFor(() => expect(gets()).toBe(before + 1));
  });

  it('says which check failed, and runs one test at a time', async () => {
    testResponse = { status: 200, body: { ok: false, checks: [{ id: 'signIn', label: 'Sign in', status: 'fail', message: 'Password rejected.' }] } };
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(row('App')).getByRole('button', { name: 'Test App' }));
    expect((within(row('Finance')).getByRole('button', { name: 'Test Finance' }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('"App": Sign in: Password rejected.'));
    await waitFor(() => expect((within(row('Finance')).getByRole('button', { name: 'Test Finance' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("shows the test route's refusal (the per-admin limit)", async () => {
    testResponse = { status: 429, body: { error: 'Too many connection tests. Wait a minute.' } };
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(row('App')).getByRole('button', { name: 'Test App' }));
    expect(await screen.findByText('Too many connection tests. Wait a minute.')).toBeTruthy();
  });

  it('badges a connection whose health check is off, next to Default', async () => {
    const [finance, app, ...rest] = listed.connections as Record<string, unknown>[];
    listed = { ...listed, connections: [{ ...finance, healthCheck: false }, { ...app, healthCheck: true }, ...rest] };
    render(<DatabasesList />);
    await screen.findByText('Finance', { selector: 'span.font-medium' });
    expect(within(row('Finance')).getByText('Default')).toBeTruthy();
    expect(within(row('Finance')).getByText('Not health-checked')).toBeTruthy();
    expect(within(row('App')).queryByText('Not health-checked')).toBeNull();
    expect(within(row('Lake')).queryByText('Not health-checked')).toBeNull();
  });

  it('makes a connection the default from its menu', async () => {
    render(<DatabasesList />);
    await screen.findByText('Lake', { selector: 'span.font-medium' });
    const menu = await openMenu('Lake');
    expect(within(menu).getByRole('menuitem', { name: 'Edit' }).getAttribute('href')).toBe('/settings/admin/databases/lake');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Make default' }));
    await waitFor(() => expect(actions()).toHaveLength(1));
    expect(actions()[0]).toEqual({ method: 'PATCH', url: '/api/admin/databases/lake', body: { expectedVersion: 7, default: true } });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"Lake" is now the default.'));
  });

  it('offers Make default for a database of any engine', async () => {
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(await openMenu('App')).getByRole('menuitem', { name: 'Make default' }));
    await waitFor(() => expect(actions()).toHaveLength(1));
    expect(actions()[0].body).toEqual({ expectedVersion: 7, default: true });
  });

  it("doesn't offer to disable or delete the default while there are others", async () => {
    render(<DatabasesList />);
    await screen.findByText('Finance', { selector: 'span.font-medium' });
    const menu = await openMenu('Finance');
    expect(within(menu).queryByRole('menuitem', { name: 'Make default' })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'Disable' }).getAttribute('aria-disabled')).toBe('true');
    expect(within(menu).getByRole('menuitem', { name: 'Delete…' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('disables, and enables a disabled one', async () => {
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(await openMenu('App')).getByRole('menuitem', { name: 'Disable' }));
    await waitFor(() => expect(actions()).toHaveLength(1));
    expect(actions()[0].body).toEqual({ expectedVersion: 7, enabled: false });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(within(await openMenu('Old')).getByRole('menuitem', { name: 'Enable' }));
    await waitFor(() => expect(actions()).toHaveLength(2));
    expect(actions()[1]).toEqual({ method: 'PATCH', url: '/api/admin/databases/old', body: { expectedVersion: 7, enabled: true } });
  });

  it('deletes only after the confirm, with the loaded version', async () => {
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(await openMenu('App')).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Delete “App”?')).toBeTruthy();
    expect(actions()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(actions()).toHaveLength(1));
    expect(actions()[0]).toEqual({ method: 'DELETE', url: '/api/admin/databases/app_db?expectedVersion=7', body: undefined });
  });

  it('lists what depends on it in the confirm, and offers to delete the secrets saved for it', async () => {
    impact = { status: 200, body: { savedSql: { artifacts: 0, widgets: 11, scheduledQueries: 2, workflowApps: 1 }, evalCases: ['arr'], secrets: ['DB_APP_DB_PASSWORD'] } };
    actionResponse = { status: 200, body: { version: 8, deletedSecrets: ['DB_APP_DB_PASSWORD'] } };
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(await openMenu('App')).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText(/Used by 11 dashboard widgets, 2 scheduled queries, 1 workflow app and 1 eval case \(arr\)\./)).toBeTruthy();
    expect(requests.find((r) => r.url.endsWith('/impact'))?.url).toBe('/api/admin/databases/app_db/impact');
    const box = within(dialog).getByRole('checkbox', { name: /Also delete the secrets saved for it: DB_APP_DB_PASSWORD/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(actions()).toHaveLength(1));
    expect(actions()[0].url).toBe('/api/admin/databases/app_db?expectedVersion=7&deleteSecrets=1');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"App" is deleted. Deleted its secrets DB_APP_DB_PASSWORD.'));
  });

  it("says nothing depends on it, and that its secrets stay, when there are none to take along", async () => {
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(await openMenu('App')).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('Nothing saved runs on it.')).toBeTruthy();
    expect(within(dialog).getByText('Any secrets it uses stay under Secrets.')).toBeTruthy();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
  });

  it('still deletes when what depends on it cannot be read', async () => {
    impact = { status: 500, body: { error: 'boom' } };
    render(<DatabasesList />);
    await screen.findByText('App', { selector: 'span.font-medium' });
    fireEvent.click(within(await openMenu('App')).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText("Couldn't check what uses it.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(actions()).toHaveLength(1));
    expect(actions()[0].url).toBe('/api/admin/databases/app_db?expectedVersion=7');
  });

  it('shows a refusal with its issues, and offers a reload when the page is stale', async () => {
    actionResponse = { status: 409, body: { error: 'The org config was saved by someone else since you opened this page. Reload to see their changes.', issues: [] } };
    render(<DatabasesList />);
    await screen.findByText('Lake', { selector: 'span.font-medium' });
    fireEvent.click(within(await openMenu('Lake')).getByRole('menuitem', { name: 'Make default' }));
    expect(await screen.findByText(/saved by someone else/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  it("says while the one-time widget unbind still waits on the org's connections, next to the unreadable-section error", async () => {
    listed = { ...listed, error: 'connections.finance: Required', unbindPending: true };
    render(<DatabasesList />);
    expect(await screen.findByText(/Dashboard widgets here haven.t been checked yet/)).toBeTruthy();
    // A save that makes them read runs it: no restart to wait for.
    expect(screen.getByText(/The check runs when the fixed connections are saved\.$/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('connections.finance: Required');
  });

  it('keeps the notice once the connections read again, until the unbind has revisited the org', async () => {
    listed = { ...listed, unbindPending: true };
    render(<DatabasesList />);
    expect(await screen.findByText(/The check runs the next time the connections are saved, or the app starts\.$/)).toBeTruthy();
    cleanup();
    listed = { ...listed, unbindPending: false };
    render(<DatabasesList />);
    await screen.findByText('Finance', { selector: 'span.font-medium' });
    expect(screen.queryByText(/haven.t been checked yet/)).toBeNull();
  });

  it('shows the engine grid when there is no database yet', async () => {
    listed = { ...listed, connections: [] };
    render(<DatabasesList />);
    expect(await screen.findByText('Connect your first database')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'PostgreSQL' }).getAttribute('href')).toBe('/settings/admin/databases/add-database?type=postgres');
  });

  it("searches the empty state's engines by alias", async () => {
    listed = { ...listed, connections: [] };
    render(<DatabasesList />);
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search engines' }), { target: { value: 'Neon' } });
    const links = within(screen.getByRole('list', { name: 'Engines' })).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([['PostgreSQLNeon', '/settings/admin/databases/add-database?type=postgres']]);
  });
});
