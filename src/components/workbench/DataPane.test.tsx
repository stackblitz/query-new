// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { resetOrgConnectionsCache, type OrgConnectionInfo } from '@/hooks/useOrgConnections';
import type { WorkflowApp } from '@/hooks/useWorkflowApp';
import type { AppQueries } from '@/lib/workflow-app/types';
import { DataPane } from './DataPane';

/** The workflow app's saved-query list names the connection each query runs on, over a fake GET /api/connections. */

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

const app = (queries: AppQueries, canEdit = true) => ({ queries, canEdit }) as unknown as WorkflowApp;

// As GET /api/workflows/[id]/app gives them: a viewer's have no SQL (publicQueryView).
const EDITOR_QUERIES: AppQueries = {
  arr: { sql: 'SELECT arr FROM finance.arr', connectionId: 'finance' },
  signups: { sql: 'SELECT n FROM signups', connectionId: 'app_db' },
  legacy: { sql: 'SELECT 1' },
};
const VIEWER_QUERIES: AppQueries = Object.fromEntries(Object.entries(EDITOR_QUERIES).map(([n, q]) => [n, { ...q, sql: '' }]));

describe('DataPane connection', () => {
  it("names each saved query's connection in the list, in an org with two or more", async () => {
    render(<DataPane app={app(EDITOR_QUERIES)} workflowId="w1" />);
    expect((await screen.findByTitle('Runs on Finance (Snowflake)')).closest('button')?.textContent).toBe('arrFinance');
    expect((await screen.findByTitle('Runs on App database (PostgreSQL)')).closest('button')?.textContent).toBe('signupsApp database');
    // Saved by an older build: runs on the default, not named.
    expect(screen.getByText('legacy').closest('button')?.querySelector('[data-connection-id]')).toBeNull();
  });

  it('names it for a viewer too, who still sees no SQL', async () => {
    render(<DataPane app={app(VIEWER_QUERIES, false)} workflowId="w1" />);
    await screen.findByTitle('Runs on Finance (Snowflake)');
    expect(document.querySelector('pre')).toBeNull();
    expect(document.body.textContent).not.toContain('SELECT');
  });

  it('names none in a single-connection org', async () => {
    listed = () => Response.json({ connections: [FINANCE] });
    render(<DataPane app={app(EDITOR_QUERIES)} workflowId="w1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(document.querySelector('[data-connection-id]')).toBeNull();
  });
});
