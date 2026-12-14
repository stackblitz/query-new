// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { resetOrgConnectionsCache } from '@/hooks/useOrgConnections';
import { toPublicDashboardWidget, withoutConnectionIds } from '@/lib/dashboards/public-dto';
import type { DashboardWidget } from '@/types';

/**
 * A widget's card and SQL view name the connection the SQL runs on and the SQL view formats
 * the SQL in its dialect, over a fake GET /api/connections.
 */

vi.mock('@dnd-kit/sortable', () => ({
  useSortable: () => ({ attributes: {}, listeners: {}, setNodeRef: () => {}, transform: null, transition: undefined, isDragging: false }),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('@/components/document/ChartView', () => ({ ChartView: () => null }));

const { DashboardWidgetCard } = await import('./DashboardWidget');
const { format } = await import('sql-formatter');

const WIDGET: DashboardWidget = {
  id: 'w1',
  dashboard_id: 'd1',
  type: 'kpi',
  title: 'Users',
  config: { label: 'Users', value: 3 },
  position: { x: 0, y: 0, w: 3, h: 2 },
  dataset_id: null,
  query: 'select 3 as value',
  query_params: null,
  data_source: null,
  connection_id: 'finance',
  sort_order: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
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

function renderWidget(widget: DashboardWidget) {
  return render(<DashboardWidgetCard widget={widget} rowHeight={80} readOnly onRemove={() => {}} onResize={() => {}} />);
}

const badges = (container: HTMLElement) => [...container.querySelectorAll('[data-connection-id]')].map((e) => e.getAttribute('data-connection-id'));

describe('DashboardWidgetCard connection badge', () => {
  it('names the connection on the card and in the SQL view, in an org with two or more', async () => {
    const { container } = renderWidget(WIDGET);
    expect((await screen.findByTitle('Runs on Finance (Snowflake)')).textContent).toBe('Finance');
    fireEvent.click(screen.getByTitle('View SQL'));
    expect((await screen.findByTitle('Ran on Finance (Snowflake)')).textContent).toBe('Finance');
    expect(badges(container)).toEqual(['finance', 'finance']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("names a widget's connection on its card in a read-only view and an editor's alike", async () => {
    render(<DashboardWidgetCard widget={{ ...WIDGET, connection_id: 'app_db' }} rowHeight={80} onRemove={() => {}} onResize={() => {}} />);
    expect((await screen.findByTitle('Runs on App database (PostgreSQL)')).textContent).toBe('App database');
  });

  it("names the org's default on the card of a widget that records no connection", async () => {
    const { container } = renderWidget({ ...WIDGET, connection_id: null });
    expect((await screen.findByTitle('Runs on Finance (Snowflake)')).textContent).toBe('Finance');
    expect(badges(container)).toEqual(['finance']);
  });

  it("shows no badge, and asks for no list, for a widget that runs no SQL", () => {
    const { container } = renderWidget({ ...WIDGET, query: null, connection_id: null, data_source: { kind: 'tool', tool: 'list_linear_issues', args: {} } });
    expect(badges(container)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names a 'sql' data source's own connection over the column, as refresh runs it", async () => {
    renderWidget({ ...WIDGET, data_source: { kind: 'sql', connectionId: 'app_db', query: 'select 3 as value' } });
    fireEvent.click(screen.getByTitle('View SQL'));
    expect((await screen.findByTitle('Ran on App database (PostgreSQL)')).textContent).toBe('App database');
  });

  it('shows no badge, and asks for no list, for an unbound widget (its header says where it came from)', () => {
    const { container } = renderWidget({ ...WIDGET, connection_id: 'unbound:snowflake:finance' });
    fireEvent.click(screen.getByTitle('View SQL'));
    expect(badges(container)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows no badge in the SQL view of a widget on the default (no connection recorded), only on its card', async () => {
    const { container } = renderWidget({ ...WIDGET, connection_id: null });
    fireEvent.click(screen.getByTitle('View SQL'));
    await screen.findByTitle('Runs on Finance (Snowflake)');
    expect(badges(container)).toEqual(['finance']);
    expect(screen.queryByTitle('Ran on Finance (Snowflake)')).toBeNull();
  });

  it.each([
    ['its connection', 'finance'],
    ['the org default, no connection recorded', null],
  ])('shows no badge on the card or in the SQL view in a single-connection org (%s)', async (_case, connectionId) => {
    listed = () => Response.json({ connections: [FINANCE] });
    const { container } = renderWidget({ ...WIDGET, connection_id: connectionId });
    fireEvent.click(screen.getByTitle('View SQL'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(badges(container)).toEqual([]);
    expect(screen.getByText(/select 3 as value/i)).toBeTruthy();
  });

  it("gives a signed-out viewer's copy, which has no SQL, no SQL view and no badge", () => {
    const { container } = renderWidget(toPublicDashboardWidget(WIDGET) as DashboardWidget);
    expect(screen.queryByTitle('View SQL')).toBeNull();
    expect(badges(container)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Postgres's ->> is one operator; Snowflake's formatter splits it into "-> >", which changes the SQL.
const JSON_SQL = "select d->>'k' as k from t where b = :region";
const AS_POSTGRES = "select\n  d ->> 'k' as k\nfrom\n  t\nwhere\n  b = :region";
// What the SQL view showed every query as before it used the connection's dialect.
const AS_BEFORE = format(JSON_SQL, { language: 'snowflake', tabWidth: 2, paramTypes: { named: [':'] } });

describe('DashboardWidgetCard SQL view formatting', () => {
  const sqlText = (container: HTMLElement) => container.querySelector('pre')?.textContent;
  function viewSql(over: Partial<DashboardWidget>) {
    const view = renderWidget({ ...WIDGET, query: JSON_SQL, ...over });
    fireEvent.click(screen.getByTitle('View SQL'));
    return view.container;
  }

  it("formats a Postgres widget's SQL as PostgreSQL", async () => {
    const container = viewSql({ connection_id: 'app_db' });
    await waitFor(() => expect(sqlText(container)).toBe(AS_POSTGRES));
  });

  it("formats a 'sql' data source's SQL in its own connection's dialect", async () => {
    const container = viewSql({ data_source: { kind: 'sql', connectionId: 'app_db', query: JSON_SQL } });
    await waitFor(() => expect(sqlText(container)).toBe(AS_POSTGRES));
  });

  it("formats a widget on the default (no connection recorded) in the default's dialect", async () => {
    listed = () => Response.json({ connections: [{ ...FINANCE, default: false }, { ...APP_DB, default: true }] });
    const container = viewSql({ connection_id: null });
    await waitFor(() => expect(sqlText(container)).toBe(AS_POSTGRES));
  });

  it.each([
    ['its connection', 'finance'],
    ['the org default, no connection recorded', null],
  ])('shows SQL on a Snowflake connection exactly as before, in a single-connection org (%s)', async (_case, connectionId) => {
    listed = () => Response.json({ connections: [FINANCE] });
    const container = viewSql({ connection_id: connectionId });
    expect(sqlText(container)).toBe(AS_BEFORE);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(sqlText(container)).toBe(AS_BEFORE);
    expect(sqlText(container)).toContain("d -> > 'k'");
  });

  it('formats an unbound widget as before, without the list', () => {
    const container = viewSql({ connection_id: 'unbound:postgres:app_db' });
    expect(sqlText(container)).toBe(AS_BEFORE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("formats a viewer from another org's copy, which names no connection, as before: not in the viewer's own default", () => {
    listed = () => Response.json({ connections: [{ ...FINANCE, default: false }, { ...APP_DB, default: true }] });
    const { container } = renderWidget(withoutConnectionIds({ ...WIDGET, query: JSON_SQL, data_source: { kind: 'sql', connectionId: 'app_db', query: JSON_SQL } }));
    fireEvent.click(screen.getByTitle('View SQL'));
    expect(sqlText(container)).toBe(AS_BEFORE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("formats as before when the org's connections can't be read", async () => {
    listed = () => new Response('{}', { status: 503 });
    const container = viewSql({ connection_id: 'app_db' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(sqlText(container)).toBe(AS_BEFORE);
  });
});
