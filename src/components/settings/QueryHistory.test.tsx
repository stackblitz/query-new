// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** Query history (and the paging hook it shares with the audit log) over a fake /api/admin/query-history. */

const { QueryHistory } = await import('./QueryHistory');

const row = (id: string, sqlText: string, extra: Record<string, unknown> = {}) => ({
  id,
  createdAt: '2026-11-12T10:00:00Z',
  userId: 'u-1',
  userEmail: 'ann@acme.com',
  actingUserEmail: null,
  purpose: 'download',
  sessionId: 's-1',
  runId: null,
  dashboardId: null,
  scheduledQueryId: null,
  workflowId: null,
  connectionId: 'finance',
  sqlText,
  sqlTruncated: false,
  sqlDigest: 'abc',
  rowCount: 3,
  durationMs: 42,
  errorCode: null,
  ...extra,
});

let requests: string[];
// The org's enabled connections: one by default, as most orgs have.
let connections: { id: string; label: string; type: string; engine: string }[];
const FINANCE = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake' };
const MARKETING = { id: 'marketing', label: 'Marketing', type: 'bigquery', engine: 'BigQuery' };
// What GET /api/admin/query-history/connections lists: by default, the enabled ones above.
let historyConnections: { id: string; label: string; engine?: string; type?: string; status: string }[] | null;

beforeEach(() => {
  requests = [];
  connections = [FINANCE];
  historyConnections = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/admin/query-history/connections') {
      const options = historyConnections ?? connections.map(({ id, label, engine, type }) => ({ id, label, engine, type, status: 'enabled' }));
      return new Response(JSON.stringify({ connections: options }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    requests.push(url);
    const params = new URL(url, 'http://localhost').searchParams;
    const body = params.get('cursor')
      ? { items: [row('q2', 'SELECT 2', { connectionId: 'marketing', userEmail: null, purpose: 'scheduled-query', errorCode: 'SQLSTATE 42S02', rowCount: null })], nextCursor: null }
      : { items: [row('q1', params.get('purpose') ? 'SELECT filtered' : 'SELECT 1', { actingUserEmail: 'admin@acme.com', sqlTruncated: true })], nextCursor: 'c1' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('QueryHistory', () => {
  it('shows the full SQL, who ran it and where from, and loads the next page', async () => {
    render(<QueryHistory />);
    expect(await screen.findByText('SELECT 1')).toBeTruthy();
    expect(screen.getByText('admin admin@acme.com as ann@acme.com')).toBeTruthy();
    expect(screen.getByText(/Truncated: only the first 64 KB/)).toBeTruthy();
    expect(screen.getByText('session s-1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('SELECT 2')).toBeTruthy();
    expect(screen.getByText('SELECT 1')).toBeTruthy();
    expect(screen.getByText('System')).toBeTruthy();
    expect(screen.getByText('Failed: SQLSTATE 42S02')).toBeTruthy();
    expect(requests[1]).toContain('cursor=c1');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('shows a refused statement as not stored, with its digest', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ items: [row('q3', '[refused statement not stored]', { errorCode: 'refused', rowCount: null, sqlDigest: 'd1g3st' })], nextCursor: null }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
    render(<QueryHistory />);
    expect(await screen.findByText('Refused statement, not run: its SQL is not stored (digest d1g3st).')).toBeTruthy();
    expect(screen.queryByText('[refused statement not stored]')).toBeNull();
    expect(screen.getByText('Failed: refused')).toBeTruthy();
  });

  // BigQuery's byte cap refuses before running (recorded under its own code, 'refused-bytes').
  it("shows a query refused by the byte cap as not run, its SQL not stored", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ items: [row('q4', '[refused statement not stored]', { errorCode: 'refused-bytes', rowCount: null, sqlDigest: 'b1g' })], nextCursor: null }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
    render(<QueryHistory />);
    expect(await screen.findByText('Not run: it would have scanned more bytes than the connection allows. Its SQL is not stored (digest b1g).')).toBeTruthy();
    expect(screen.queryByText('[refused statement not stored]')).toBeNull();
  });

  it('exports the applied filters, not the unsubmitted draft', async () => {
    render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    const link = () => screen.getByRole('link', { name: 'Export CSV' });
    expect(link().getAttribute('href')).toBe('/api/admin/query-history/export');
    expect(link().hasAttribute('download')).toBe(true);
    fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'download' } });
    expect(link().getAttribute('href')).toBe('/api/admin/query-history/export');
    fireEvent.change(screen.getByLabelText('User email'), { target: { value: ' Ann@acme.com ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await screen.findByText('SELECT filtered');
    expect(link().getAttribute('href')).toBe('/api/admin/query-history/export?user=Ann%40acme.com&purpose=download');
  });

  it('refetches from the first page with the filters', async () => {
    render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'download' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(await screen.findByText('SELECT filtered')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('SELECT 1')).toBeNull());
    const last = new URL(requests.at(-1)!, 'http://localhost').searchParams;
    expect(last.get('purpose')).toBe('download');
    expect(last.get('from')).toBe(new Date('2026-11-01T00:00:00').toISOString());
    expect(last.get('cursor')).toBeNull();
  });

  it('with one connection, shows neither the connection nor its filter', async () => {
    const { container } = render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    // Hidden once the list has loaded, not just while it loads: wait for the answer, then let it render.
    const answered = vi.mocked(fetch).mock.results.filter((_, i) => vi.mocked(fetch).mock.calls[i][0] === '/api/admin/query-history/connections');
    expect(answered).toHaveLength(1);
    await act(async () => {
      await Promise.all(answered.map((a) => a.value));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByLabelText('Connection')).toBeNull();
    expect(container.querySelector('[data-connection-id]')).toBeNull();
  });

  it('with two connections, names each row\'s connection and filters by one, from the first page', async () => {
    connections = [FINANCE, MARKETING];
    const { container } = render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    const select = await screen.findByLabelText('Connection');
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Any connection', 'Finance (Snowflake)', 'Marketing (BigQuery)']);
    expect(container.querySelector('[data-connection-id="finance"]')?.textContent).toBe('Finance (Snowflake)');

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText('SELECT 2');
    fireEvent.change(select, { target: { value: 'marketing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await waitFor(() => expect(screen.queryByText('SELECT 2')).toBeNull());
    const last = new URL(requests.at(-1)!, 'http://localhost').searchParams;
    expect(last.get('connection')).toBe('marketing');
    expect(last.get('cursor')).toBeNull();
    expect(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')).toBe('/api/admin/query-history/export?connection=marketing');
  });

  it('also offers a disabled connection and one only history still names, and lists and exports by either', async () => {
    historyConnections = [
      { id: 'finance', label: 'Finance', engine: 'Snowflake', status: 'enabled' },
      { id: 'marketing', label: 'Marketing', engine: 'BigQuery', status: 'disabled' },
      { id: 'old_ledger', label: 'old_ledger', status: 'removed' },
    ];
    render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    const select = await screen.findByLabelText('Connection');
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'Any connection',
      'Finance (Snowflake)',
      'Marketing (BigQuery), disabled',
      'old_ledger (removed)',
    ]);

    for (const id of ['marketing', 'old_ledger']) {
      const before = requests.length;
      fireEvent.change(select, { target: { value: id } });
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      await waitFor(() => expect(requests.length).toBeGreaterThan(before));
      expect(new URL(requests.at(-1)!, 'http://localhost').searchParams.get('connection')).toBe(id);
      expect(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')).toBe(`/api/admin/query-history/export?connection=${id}`);
    }
  });

  // The rows read the filter's list, not the enabled-only /api/connections.
  it('with one enabled and one disabled connection, names each row\'s connection, the disabled one marked', async () => {
    historyConnections = [
      { id: 'finance', label: 'Finance', engine: 'Snowflake', type: 'snowflake', status: 'enabled' },
      { id: 'marketing', label: 'Marketing', engine: 'BigQuery', type: 'bigquery', status: 'disabled' },
    ];
    const { container } = render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    await waitFor(() => expect(container.querySelector('[data-connection-id="finance"]')?.textContent).toBe('Finance (Snowflake)'));
    expect(container.querySelector('[data-connection-id="finance"]')?.getAttribute('title')).toBe('Ran on Finance (Snowflake)');

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText('SELECT 2');
    const disabled = container.querySelector('[data-connection-id="marketing"]');
    expect(disabled?.textContent).toBe('Marketing (BigQuery), disabled');
    expect(disabled?.getAttribute('title')).toBe('Ran on Marketing (BigQuery), disabled in this org');
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).not.toContain('/api/connections');
  });

  it('names a removed connection by its id, marked', async () => {
    historyConnections = [
      { id: 'marketing', label: 'Marketing', engine: 'BigQuery', type: 'bigquery', status: 'enabled' },
      { id: 'finance', label: 'finance', status: 'removed' },
    ];
    const { container } = render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    await waitFor(() => expect(container.querySelector('[data-connection-id="finance"]')?.textContent).toBe('finance (removed)'));
    expect(container.querySelector('[data-connection-id="finance"]')?.getAttribute('title')).toBe('Ran on the connection "finance", since removed from this org');
  });

  it('shows the filter for one enabled connection when history names another', async () => {
    historyConnections = [
      { id: 'finance', label: 'Finance', engine: 'Snowflake', status: 'enabled' },
      { id: 'old_ledger', label: 'old_ledger', status: 'removed' },
    ];
    render(<QueryHistory />);
    await screen.findByText('SELECT 1');
    expect(await screen.findByLabelText('Connection')).toBeTruthy();
  });
});
