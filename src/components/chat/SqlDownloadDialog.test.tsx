// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** The session SQL editor over a fake GET and POST /api/download/query. */

// CodeMirror needs layout jsdom doesn't have; a textarea stands in for it,
// calling onRun on Mod+Enter as SqlEditor does.
vi.mock('@/components/sql/SqlEditor', () => ({
  SqlEditor: ({
    value,
    onChange,
    onRun,
    ariaLabel,
  }: {
    value: string;
    onChange?: (v: string) => void;
    onRun?: () => void;
    ariaLabel?: string;
  }) => (
    <textarea
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange?.(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onRun?.();
      }}
    />
  ),
}));
const downloadFile = vi.fn();
vi.mock('@/lib/charts/export', () => ({ downloadFile }));

const { SqlDownloadDialog } = await import('./SqlDownloadDialog');

function csv(headers: Record<string, string> = {}) {
  return new Response('A\r\n1', { status: 200, headers: { 'Content-Type': 'text/csv', 'X-Row-Count': '1', ...headers } });
}

let response: Response;
// The org's enabled connections, as GET lists them; one: no picker.
let listed: () => Response;
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST') as [string, RequestInit][];
const choice = (id: string, isDefault = false) => ({ id, label: id.toUpperCase(), type: 'postgres', default: isDefault });
const connections = (...list: ReturnType<typeof choice>[]) => () => Response.json({ connections: list });

beforeEach(() => {
  response = csv();
  listed = connections(choice('finance', true));
  fetchMock.mockReset().mockImplementation(async (_url, init) => (init?.method === 'POST' ? response : listed()));
  downloadFile.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openEditor(sql?: string, connectionId?: string) {
  render(<SqlDownloadDialog sessionId="s1" connectionId={connectionId} />);
  fireEvent.click(screen.getByRole('button', { name: 'SQL' }));
  if (sql !== undefined) fireEvent.change(screen.getByLabelText('SQL to download'), { target: { value: sql } });
  return screen.getByRole('button', { name: /Download CSV/ });
}

describe('SqlDownloadDialog', () => {
  it('names the download row cap', () => {
    openEditor();
    expect(screen.getByText(/up to 100,000 rows/)).toBeTruthy();
  });

  it('keeps Download disabled until there is SQL', () => {
    expect((openEditor('   ') as HTMLButtonElement).disabled).toBe(true);
  });

  it('posts the SQL with the session to the download route', async () => {
    fireEvent.click(openEditor('SELECT a FROM t'));
    await screen.findByRole('status');
    const [url, init] = posts()[0];
    expect(url).toBe('/api/download/query');
    expect(init.method).toBe('POST');
    // On the default: without useDefault, the route reads it as an answer from before answers named their connection.
    expect(JSON.parse(init.body as string)).toEqual({ sql: 'SELECT a FROM t', sessionId: 's1', useDefault: true });
  });

  it("posts the connection the session's answers ran on, when it has one", async () => {
    fireEvent.click(openEditor('SELECT a FROM t', 'finance'));
    await screen.findByRole('status');
    expect(JSON.parse(posts()[0][1].body as string)).toEqual({ sql: 'SELECT a FROM t', sessionId: 's1', connectionId: 'finance' });
  });

  describe('connection picker', () => {
    const picker = () => screen.findByLabelText('Connection') as Promise<HTMLSelectElement>;

    it("lists the session's connections when the editor opens", async () => {
      openEditor();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/download/query?sessionId=s1'));
    });

    it('offers none with one connection, and posts as before', async () => {
      fireEvent.click(openEditor('SELECT a FROM t'));
      await screen.findByRole('status');
      expect(screen.queryByLabelText('Connection')).toBeNull();
      expect(JSON.parse(posts()[0][1].body as string)).toEqual({ sql: 'SELECT a FROM t', sessionId: 's1', useDefault: true });
    });

    it('offers none when the list cannot be read, and posts as before', async () => {
      listed = () => Response.json({ error: 'Forbidden' }, { status: 403 });
      fireEvent.click(openEditor('SELECT a FROM t', 'finance'));
      await screen.findByRole('status');
      expect(screen.queryByLabelText('Connection')).toBeNull();
      expect(JSON.parse(posts()[0][1].body as string)).toEqual({ sql: 'SELECT a FROM t', sessionId: 's1', connectionId: 'finance' });
    });

    it("starts on the latest answer's connection, and posts the one picked", async () => {
      listed = connections(choice('finance', true), choice('sales'), choice('app_db'));
      const download = openEditor('SELECT a FROM t', 'sales');
      const select = await picker();
      expect(select.value).toBe('sales');
      expect([...select.options].map((o) => o.textContent)).toEqual(['FINANCE (postgres, default)', 'SALES (postgres)', 'APP_DB (postgres)']);
      fireEvent.change(select, { target: { value: 'app_db' } });
      fireEvent.click(download);
      await screen.findByRole('status');
      expect(JSON.parse(posts()[0][1].body as string)).toEqual({ sql: 'SELECT a FROM t', sessionId: 's1', connectionId: 'app_db' });
    });

    it("starts on the default when no answer names a connection, or the answer's is no longer listed", async () => {
      listed = connections(choice('finance', true), choice('sales'));
      openEditor(undefined, 'gone');
      expect((await picker()).value).toBe('finance');
      cleanup();
      openEditor();
      expect((await picker()).value).toBe('finance');
    });

    it('names the connection the SQL runs on in place of the warehouse, following the pick', async () => {
      listed = connections(choice('finance', true), choice('sales'));
      openEditor('SELECT 1', 'sales');
      const select = await picker();
      expect(screen.getByText(/^Run one read-only SELECT on/).textContent).toBe('Run one read-only SELECT on SALES and download up to 100,000 rows, whatever its own LIMIT.');
      fireEvent.change(select, { target: { value: 'finance' } });
      expect(screen.getByText(/^Run one read-only SELECT on/).textContent).toBe('Run one read-only SELECT on FINANCE and download up to 100,000 rows, whatever its own LIMIT.');
    });

    it('says the warehouse, as before, with one connection', async () => {
      openEditor('SELECT 1');
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 0));
      expect(screen.getByText(/^Run one read-only SELECT on/).textContent).toBe('Run one read-only SELECT on the warehouse and download up to 100,000 rows, whatever its own LIMIT.');
    });

    it('keeps the pick, and does not list again, when the editor is closed and opened', async () => {
      listed = connections(choice('finance', true), choice('sales'));
      openEditor();
      fireEvent.change(await picker(), { target: { value: 'sales' } });
      fireEvent.keyDown(screen.getByLabelText('SQL to download'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByLabelText('Connection')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'SQL' }));
      expect((await picker()).value).toBe('sales');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('saves the CSV it gets back as query-results.csv', async () => {
    fireEvent.click(openEditor('SELECT a FROM t'));
    await screen.findByRole('status');
    const [file, name] = downloadFile.mock.calls[0] as [Blob, string];
    expect(name).toBe('query-results.csv');
    expect(await file.text()).toBe('A\r\n1');
  });

  it('says how many rows it downloaded', async () => {
    fireEvent.click(openEditor('SELECT a FROM t'));
    expect((await screen.findByRole('status')).textContent).toBe('Downloaded 1 row');
  });

  it("downloads on the editor's run shortcut", async () => {
    openEditor('SELECT 1');
    fireEvent.keyDown(screen.getByLabelText('SQL to download'), { key: 'Enter', metaKey: true });
    await screen.findByRole('status');
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });

  it('says when the file stops at the row cap', async () => {
    response = csv({ 'X-Row-Count': '100000', 'X-Truncated': 'true' });
    fireEvent.click(openEditor('SELECT * FROM big'));
    expect((await screen.findByRole('status')).textContent).toBe('Downloaded the first 100,000 rows: the query returned more');
  });

  it("shows the server's error when the query is refused", async () => {
    response = new Response(JSON.stringify({ error: 'Only SELECT queries are allowed' }), { status: 400 });
    fireEvent.click(openEditor('DELETE FROM t'));
    expect((await screen.findByRole('alert')).textContent).toBe('Only SELECT queries are allowed');
  });

  it('saves nothing when the query is refused', async () => {
    response = new Response(JSON.stringify({ error: 'Only SELECT queries are allowed' }), { status: 400 });
    fireEvent.click(openEditor('DELETE FROM t'));
    await screen.findByRole('alert');
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('shows the status code when a failure has no JSON error', async () => {
    response = new Response('Bad Gateway', { status: 502 });
    fireEvent.click(openEditor('SELECT 1'));
    expect((await screen.findByRole('alert')).textContent).toBe('The query failed (502)');
  });

  it('shows an error when the server cannot be reached', async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') throw new TypeError('Failed to fetch');
      return listed();
    });
    fireEvent.click(openEditor('SELECT 1'));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not download the result');
  });

  it('allows another download once one finishes', async () => {
    const button = openEditor('SELECT 1') as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(posts()).toHaveLength(2));
  });
});
