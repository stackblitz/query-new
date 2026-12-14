// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { resetOrgConnectionsCache, type OrgConnectionInfo } from '@/hooks/useOrgConnections';

/** The connection badge over a fake GET /api/connections. */

const { ConnectionBadge } = await import('./ConnectionBadge');

const FINANCE: OrgConnectionInfo = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake' };
const APP_DB: OrgConnectionInfo = { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL' };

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

describe('ConnectionBadge', () => {
  it('names the connection and its engine in an org with two or more', async () => {
    render(<ConnectionBadge connectionId="app_db" />);
    const badge = await screen.findByTitle('Ran on App database (PostgreSQL)');
    expect(badge.textContent).toBe('App database');
    expect(fetchMock).toHaveBeenCalledWith('/api/connections');
  });

  it('renders nothing in a single-connection org', async () => {
    listed = () => Response.json({ connections: [FINANCE] });
    const { container } = render(<ConnectionBadge connectionId="finance" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Let the list land and render.
    await new Promise((r) => setTimeout(r, 0));
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing, and asks for nothing, without a connection', () => {
    const { container } = render(<><ConnectionBadge connectionId={null} /><ConnectionBadge /></>);
    expect(container.innerHTML).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the id of a connection the org doesn't list (disabled or removed since)", async () => {
    render(<ConnectionBadge connectionId="legacy" />);
    const badge = await screen.findByTitle('Ran on the connection "legacy", not enabled in this org');
    expect(badge.textContent).toBe('legacy');
  });

  it("renders nothing when the list can't be read, and asks again next time", async () => {
    listed = () => new Response('{}', { status: 503 });
    const { container } = render(<ConnectionBadge connectionId="finance" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(container.innerHTML).toBe('');
    cleanup();

    listed = () => Response.json({ connections: [FINANCE, APP_DB] });
    render(<ConnectionBadge connectionId="finance" />);
    expect((await screen.findByTitle('Ran on Finance (Snowflake)')).textContent).toBe('Finance');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('names the engine after the label, and says where a saved query runs, when asked', async () => {
    render(<><ConnectionBadge connectionId="app_db" withEngine /><ConnectionBadge connectionId="finance" verb="Runs on" /></>);
    expect((await screen.findByTitle('Ran on App database (PostgreSQL)')).textContent).toBe('App database (PostgreSQL)');
    expect((await screen.findByTitle('Runs on Finance (Snowflake)')).textContent).toBe('Finance');
  });

  it('asks once for every badge on the page', async () => {
    render(<><ConnectionBadge connectionId="finance" /><ConnectionBadge connectionId="app_db" /></>);
    await screen.findByTitle('Ran on Finance (Snowflake)');
    await screen.findByTitle('Ran on App database (PostgreSQL)');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
