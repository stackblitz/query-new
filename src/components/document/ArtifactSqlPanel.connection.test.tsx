// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { resetOrgConnectionsCache } from '@/hooks/useOrgConnections';
import type { Artifact } from '@/types';

/**
 * The artifact SQL panel names the connection its SQL ran on and formats the SQL in its dialect,
 * over a fake GET /api/connections.
 */

vi.mock('@/components/sql/SqlEditor', () => ({
  SqlEditor: ({ value, readOnly, ariaLabel }: { value: string; readOnly?: boolean; ariaLabel?: string }) => (
    <textarea aria-label={ariaLabel} value={value} readOnly={readOnly} onChange={() => {}} />
  ),
}));

const { format } = await import('sql-formatter');

const { ArtifactSqlPanel } = await import('./ArtifactSqlPanel');

const ARTIFACT: Artifact = {
  id: 'a1',
  session_id: 's1',
  message_id: 'm1',
  type: 'chart',
  title: 'ARR',
  data: { type: 'bar', data: [], xAxis: 'MONTH', yAxis: 'ARR' },
  query: 'SELECT month, arr FROM t',
  query_params: { limit: 500 },
  connection_id: 'app_db',
  created_at: '2026-01-15T12:00:00Z',
};

const FINANCE = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake', default: true, formatter: 'snowflake' };
const APP_DB = { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL', default: false, formatter: 'postgresql' };

let listed: () => Response;
const fetchMock = vi.fn<(url: string) => Promise<Response>>();

beforeEach(() => {
  resetOrgConnectionsCache();
  listed = () => Response.json({ connections: [FINANCE, APP_DB] });
  fetchMock.mockReset().mockImplementation(async () => listed());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const editor = () => screen.queryByLabelText('SQL for ARR');

describe('ArtifactSqlPanel connection badge', () => {
  it('names the connection on the collapsed panel, in an org with two or more', async () => {
    render(<ArtifactSqlPanel sessionId="s1" artifact={ARTIFACT} canEdit />);
    expect((await screen.findByTitle('Ran on App database (PostgreSQL)')).textContent).toBe('App database');
    expect(editor()).toBeNull();
  });

  // The badge names a connection, not the SQL: a viewer sees the SQL read-only, as before, and only on opening it.
  it("shows a viewer the connection, the SQL still collapsed and read-only", async () => {
    render(<ArtifactSqlPanel sessionId="s1" artifact={ARTIFACT} canEdit={false} />);
    await screen.findByTitle('Ran on App database (PostgreSQL)');
    expect(editor()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /SQL/ }));
    expect((editor() as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
  });

  it('shows no badge in a single-connection org', async () => {
    listed = () => Response.json({ connections: [APP_DB] });
    const { container } = render(<ArtifactSqlPanel sessionId="s1" artifact={ARTIFACT} canEdit />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(container.querySelector('[data-connection-id]')).toBeNull();
    expect(screen.getByRole('button', { name: 'SQL View / edit' })).toBeTruthy();
  });

  it('shows no badge, and asks for no list, for an artifact with no connection recorded', () => {
    const { container } = render(<ArtifactSqlPanel sessionId="s1" artifact={{ ...ARTIFACT, connection_id: null }} canEdit />);
    expect(container.querySelector('[data-connection-id]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders nothing for an artifact without SQL, badge included', () => {
    const { container } = render(<ArtifactSqlPanel sessionId="s1" artifact={{ ...ARTIFACT, query: null }} canEdit />);
    expect(container.innerHTML).toBe('');
  });
});

// Postgres's ->> is one operator; Snowflake's formatter splits it into "-> >", which changes the SQL.
const JSON_SQL = "select d->>'k' as k from t where b = :region";
const AS_POSTGRES = "select\n  d ->> 'k' as k\nfrom\n  t\nwhere\n  b = :region";
// What the panel formatted every query as before it used the connection's dialect.
const AS_BEFORE = format(JSON_SQL, { language: 'snowflake', tabWidth: 2, paramTypes: { named: [':'] } });

describe('ArtifactSqlPanel Format', () => {
  function formatted(artifact: Partial<Artifact>) {
    render(<ArtifactSqlPanel sessionId="s1" artifact={{ ...ARTIFACT, query: JSON_SQL, ...artifact }} canEdit />);
    fireEvent.click(screen.getByRole('button', { name: /SQL/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Format' }));
    return editor() as HTMLTextAreaElement;
  }

  it("formats a Postgres artifact's SQL as PostgreSQL", async () => {
    const sql = formatted({ connection_id: 'app_db' });
    await waitFor(() => expect(sql.value).toBe(AS_POSTGRES));
  });

  it.each([
    ['its connection', 'finance'],
    ['the org default, no connection recorded', null],
  ])('formats SQL on a Snowflake connection exactly as before, in a single-connection org (%s)', async (_case, connectionId) => {
    listed = () => Response.json({ connections: [FINANCE] });
    const sql = formatted({ connection_id: connectionId });
    await waitFor(() => expect(sql.value).not.toBe(JSON_SQL));
    expect(sql.value).toBe(AS_BEFORE);
    expect(sql.value).toContain("d -> > 'k'");
  });

  it("formats SQL that records no connection in the org default's dialect, asking for the list only on Format", async () => {
    listed = () => Response.json({ connections: [{ ...FINANCE, default: false }, { ...APP_DB, default: true }] });
    render(<ArtifactSqlPanel sessionId="s1" artifact={{ ...ARTIFACT, query: JSON_SQL, connection_id: null }} canEdit />);
    fireEvent.click(screen.getByRole('button', { name: /SQL/ }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Format' }));
    await waitFor(() => expect((editor() as HTMLTextAreaElement).value).toBe(AS_POSTGRES));
    expect(fetchMock).toHaveBeenCalledWith('/api/connections');
  });

  it("formats as before when the org's connections can't be read", async () => {
    listed = () => new Response('{}', { status: 503 });
    const sql = formatted({ connection_id: 'app_db' });
    await waitFor(() => expect(sql.value).toBe(AS_BEFORE));
  });
});
