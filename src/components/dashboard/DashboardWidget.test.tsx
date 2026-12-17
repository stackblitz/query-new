// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChartConfig, DashboardWidget } from '@/types';
import { toPublicDashboardWidget } from '@/lib/dashboards/public-dto';

/**
 * A signed-out viewer's copy of a widget has no SQL, only has_query flags
 * (toPublicDashboardWidget). Drill-down must be offered exactly where the
 * signed-in copy would offer it: per grain for a granular chart.
 */

vi.mock('@dnd-kit/sortable', () => ({
  useSortable: () => ({ attributes: {}, listeners: {}, setNodeRef: () => {}, transform: null, transition: undefined, isDragging: false }),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('@/components/document/ChartView', () => ({ ChartView: () => null }));

const { DashboardWidgetCard } = await import('./DashboardWidget');

const KPI: DashboardWidget = {
  id: 'w1',
  dashboard_id: 'd1',
  type: 'kpi',
  title: 'Users',
  config: { label: 'Users', value: 3 },
  position: { x: 0, y: 0, w: 3, h: 2 },
  dataset_id: null,
  query: null,
  query_params: null,
  data_source: null,
  sort_order: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  has_query: true,
};

function chart(active: string): DashboardWidget {
  const config: ChartConfig = {
    type: 'bar',
    data: [],
    xAxis: 'day',
    yAxis: 'n',
    granularity: {
      active,
      options: [
        { key: 'day', label: 'Daily', data: [{ day: '2026-01-01', n: 1 }], has_query: true },
        { key: 'week', label: 'Weekly', data: [{ day: '2026-01-01', n: 7 }], has_query: false },
      ],
    },
  };
  return { ...KPI, id: 'w2', type: 'chart', title: 'Revenue', config, has_query: false };
}

function renderWidget(widget: DashboardWidget) {
  render(<DashboardWidgetCard widget={widget} rowHeight={80} readOnly onRemove={() => {}} onResize={() => {}} />);
}

/** The offered drill-down: its button in a form. The one not offered is a disabled button with the same name. */
function drilldownForm(): HTMLFormElement | null {
  return screen.queryByRole('button', { name: 'Ask about this widget' })?.closest('form') ?? null;
}

afterEach(cleanup);

// A GET (a prefetch, a cross-site link) writes nothing, so the chat starts on a POST.
describe('DashboardWidgetCard drill-down request', () => {
  it('POSTs to the widget chat route, in a new tab', () => {
    renderWidget(KPI);
    const form = drilldownForm()!;
    expect(form.getAttribute('method')).toBe('post');
    expect(form.getAttribute('action')).toBe('/api/dashboards/d1/widgets/w1/chat');
    expect(form.getAttribute('target')).toBe('_blank');
    expect(form.getAttribute('rel')).toBe('noopener');
    expect(screen.queryByRole('link', { name: 'Ask about this widget' })).toBeNull();
  });

  // The new tab leaves this page open: a double-click must not start two chats, a later click may start another.
  it('takes one submit, then comes back after a few seconds', () => {
    vi.useFakeTimers();
    try {
      renderWidget(KPI);
      const form = drilldownForm()!;
      const button = screen.getByRole('button', { name: 'Ask about this widget' });
      expect(fireEvent.submit(form)).toBe(true);
      expect(button).toHaveProperty('disabled', true);
      expect(fireEvent.submit(form)).toBe(false);
      act(() => vi.advanceTimersByTime(3000));
      expect(button).toHaveProperty('disabled', false);
      expect(fireEvent.submit(form)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DashboardWidgetCard drill-down, signed out', () => {
  it('is offered for a widget flagged as having a query', () => {
    renderWidget(KPI);
    expect(drilldownForm()).toBeTruthy();
  });

  it('is not offered for a widget flagged as having none', () => {
    renderWidget({ ...KPI, has_query: false });
    expect(drilldownForm()).toBeNull();
  });

  it("is offered on a chart's grain that has a query", () => {
    renderWidget(chart('day'));
    expect(drilldownForm()).toBeTruthy();
  });

  it("is not offered on a chart's grain without one", () => {
    renderWidget(chart('week'));
    expect(drilldownForm()).toBeNull();
  });

  it("falls back to the widget's query on a chart's grain without one", () => {
    renderWidget({ ...chart('week'), has_query: true });
    expect(drilldownForm()).toBeTruthy();
  });
});

describe('DashboardWidgetCard drill-down, signed in and signed out alike', () => {
  // SQL only on its grain, none on the widget: the shape refresh.ts writes for a granular chart.
  const grainOnly: DashboardWidget = {
    ...chart('day'),
    config: {
      type: 'bar',
      data: [],
      xAxis: 'day',
      yAxis: 'n',
      granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [{ day: '2026-01-01', n: 1 }], query: 'select 1' }] },
    },
    query: null,
    has_query: undefined,
  };

  it.each([
    ['signed-in', grainOnly],
    ['signed-out', toPublicDashboardWidget(grainOnly) as DashboardWidget],
  ])("is offered on a chart's grain-only SQL in the %s copy", (_viewer, widget) => {
    renderWidget(widget);
    expect(drilldownForm()).toBeTruthy();
  });
});

// A refresh that failed in part (a grain, the aggregate) says so on the widget.
describe("DashboardWidgetCard and the last refresh's partial_error", () => {
  it('flags a widget whose last refresh failed in part', () => {
    renderWidget({ ...chart('day'), partial_error: 'aggregate: boom' });
    expect(screen.getByLabelText('Not fully refreshed')).toBeTruthy();
  });

  it('shows no flag when the refresh succeeded whole', () => {
    renderWidget(chart('day'));
    expect(screen.queryByLabelText('Not fully refreshed')).toBeNull();
  });
});

// A widget a shared refresh failed whole shows its previous data, flagged.
describe("DashboardWidgetCard and the last shared refresh's error", () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
  afterEach(() => vi.unstubAllGlobals());

  it('flags the widget, with the error and without the private refresh\'s wording', async () => {
    renderWidget({ ...KPI, stale_error: 'The query failed. Someone who can edit it can see why.' });
    const flag = screen.getByLabelText('Not refreshed');
    expect(screen.queryByLabelText('Not showing your filters')).toBeNull();
    expect(screen.queryByLabelText('Not fully refreshed')).toBeNull();
    fireEvent.pointerMove(flag);
    fireEvent.focus(flag);
    const hint = await screen.findByRole('tooltip');
    expect(hint.textContent).toBe("This widget's last refresh failed, so it shows its previous data: The query failed. Someone who can edit it can see why.");
  });

  it('shows no flag when the refresh succeeded', () => {
    renderWidget(KPI);
    expect(screen.queryByLabelText('Not refreshed')).toBeNull();
  });
});

// Each flag's text is only in its tooltip, so the flag must take keyboard focus.
describe('DashboardWidgetCard refresh flags, by keyboard', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['refresh_error', 'Not showing your filters', { refresh_error: 'boom' }, "Showing the dashboard's saved view, not your filters: boom"],
    ['partial_error', 'Not fully refreshed', { partial_error: 'boom' }, "Part of this widget wasn't refreshed and shows its previous data: boom"],
    ['stale_error', 'Not refreshed', { stale_error: 'boom' }, "This widget's last refresh failed, so it shows its previous data: boom"],
  ])('shows the %s tooltip when its flag takes focus', async (_field, label, error, text) => {
    renderWidget({ ...KPI, ...error });
    // getByRole('img') proves the flag carries role="img" with its aria-label as name.
    const flag = screen.getByRole('img', { name: label });
    // A real focus(), not a synthetic event: it does nothing on an element that can't take focus.
    act(() => flag.focus());
    expect(document.activeElement).toBe(flag);
    const hint = await screen.findByRole('tooltip');
    expect(hint.textContent).toBe(text);
  });
});

// Radix Tooltip closes on press and opens only on hover or focus, so on a phone a flag's text never showed.
describe('DashboardWidgetCard header flags, on touch', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
  afterEach(() => vi.unstubAllGlobals());

  /** A tap as a phone sends it: the press, then the focus and click the browser derives from it after the release. */
  function tap(el: HTMLElement) {
    fireEvent.pointerDown(el, { pointerType: 'touch' });
    fireEvent.pointerUp(el, { pointerType: 'touch' });
    act(() => el.focus());
    fireEvent.click(el);
  }

  const unbound: DashboardWidget = { ...KPI, query: 'select 3 as value', has_query: undefined, connection_id: 'unbound:snowflake:finance' };

  it.each([
    ['refresh_error', () => screen.getByRole('img', { name: 'Not showing your filters' }), { ...KPI, refresh_error: 'boom' }, "Showing the dashboard's saved view, not your filters: boom"],
    ['partial_error', () => screen.getByRole('img', { name: 'Not fully refreshed' }), { ...KPI, partial_error: 'boom' }, "Part of this widget wasn't refreshed and shows its previous data: boom"],
    ['stale_error', () => screen.getByRole('img', { name: 'Not refreshed' }), { ...KPI, stale_error: 'boom' }, "This widget's last refresh failed, so it shows its previous data: boom"],
    ['Unbound', () => screen.getByText('Unbound').closest('[data-slot=tooltip-trigger]') as HTMLElement, unbound, 'Unbound from the connection "finance" (snowflake)'],
  ])('shows the %s text when its flag is tapped', async (_flag, flagOf, widget, text) => {
    render(<DashboardWidgetCard widget={widget} rowHeight={80} readOnly={false} onRemove={() => {}} onResize={() => {}} />);
    tap(flagOf());
    const hint = await screen.findByRole('tooltip');
    expect(hint.textContent).toContain(text);
  });

  it('hides the text again on a second tap', async () => {
    renderWidget({ ...KPI, stale_error: 'boom' });
    const flag = screen.getByRole('img', { name: 'Not refreshed' });
    tap(flag);
    await screen.findByRole('tooltip');
    tap(flag);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('DashboardWidgetCard drill-down on a data source, as refresh reads it', () => {
  const sqlOnly: DashboardWidget = {
    ...KPI,
    query: null,
    data_source: { kind: 'sql', connectionId: 'finance', query: 'select 3 as value' },
    has_query: undefined,
  };
  // A stale query column under a tool source: refresh runs the tool, not this SQL.
  const toolOverQuery: DashboardWidget = {
    ...KPI,
    query: 'select 3 as value',
    data_source: { kind: 'tool', tool: 'get_cloud_spend', args: {} },
    has_query: undefined,
  };

  it.each([
    ['signed-in', sqlOnly],
    ['signed-out', toPublicDashboardWidget(sqlOnly) as DashboardWidget],
  ])('is offered on SQL that lives only in data_source in the %s copy', (_viewer, widget) => {
    renderWidget(widget);
    expect(drilldownForm()).toBeTruthy();
  });

  it.each([
    ['signed-in', toolOverQuery],
    ['signed-out', toPublicDashboardWidget(toolOverQuery) as DashboardWidget],
  ])("isn't offered on a tool source's stale query column in the %s copy", (_viewer, widget) => {
    renderWidget(widget);
    expect(drilldownForm()).toBeNull();
  });
});

describe('DashboardWidgetCard unbound badge', () => {
  // Radix measures its popper; jsdom has no ResizeObserver.
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
  afterEach(() => vi.unstubAllGlobals());

  const unbound: DashboardWidget = { ...KPI, query: 'select 3 as value', has_query: undefined, connection_id: 'unbound:snowflake:finance' };
  const renderAs = (widget: DashboardWidget, readOnly: boolean) =>
    render(<DashboardWidgetCard widget={widget} rowHeight={80} readOnly={readOnly} onRemove={() => {}} onResize={() => {}} />);

  it('shows an editor the badge, with a hint naming the connection to rebind', async () => {
    renderAs(unbound, false);
    const badge = screen.getByText('Unbound');
    fireEvent.focus(badge);
    const hint = await screen.findByRole('tooltip');
    expect(hint.textContent).toContain('Unbound from the connection "finance" (snowflake)');
    expect(hint.textContent).toContain('had no enabled connection matching it when it was unbound');
    expect(hint.textContent).toContain("Rebind it to one of this org's connections, or, if a version saved before then exists, enable the connection and restore that version");
    expect(hint.textContent).not.toContain('has no enabled connection');
  });

  it("keeps the badge out of the thumbnail and image export, which viewers see", () => {
    renderAs(unbound, false);
    expect(screen.getByText('Unbound').closest('.no-capture')).not.toBeNull();
  });

  it("doesn't name the unknown Snowflake default as a connection, nor advise a restore", async () => {
    renderAs({ ...unbound, connection_id: 'unbound:snowflake:(default)' }, false);
    fireEvent.focus(screen.getByText('Unbound'));
    const hint = await screen.findByRole('tooltip');
    expect(hint.textContent).toContain("ran on its source org's default Snowflake connection");
    expect(hint.textContent).toContain("Rebind it to one of this org's connections");
    expect(hint.textContent).not.toContain('(default)');
    expect(hint.textContent).not.toContain('restore');
  });

  it("doesn't show a viewer the badge or its hint", () => {
    renderAs(unbound, true);
    expect(screen.queryByText('Unbound')).toBeNull();
    expect(screen.queryByText(/Rebind it/)).toBeNull();
  });

  it.each([
    ['a connection', { ...unbound, connection_id: 'finance' }],
    ['no connection id', { ...unbound, connection_id: undefined }],
    ["a 'sql' source's own connection over an unbound column", { ...unbound, data_source: { kind: 'sql' as const, connectionId: 'finance', query: 'select 3 as value' } }],
    ['a tool source, whose refresh runs no SQL', { ...unbound, data_source: { kind: 'tool' as const, tool: 'stripe_list_charges', args: {} } }],
    ["a legacy 'sql' source with a non-string connectionId", { ...unbound, data_source: { kind: 'sql' as const, connectionId: 5 as never, query: 'select 3 as value' } }],
    ["a legacy 'sql' source with a null connectionId", { ...unbound, data_source: { kind: 'sql' as const, connectionId: null as never, query: 'select 3 as value' } }],
  ])("isn't shown on a widget on %s", (_case, widget) => {
    renderAs(widget, false);
    expect(screen.queryByText('Unbound')).toBeNull();
  });
});

// An editor fixes an unbound widget in place, on one of the org's enabled connections the server lists.
describe('DashboardWidgetCard rebind', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
  afterEach(() => vi.unstubAllGlobals());

  const unbound: DashboardWidget = { ...KPI, query: 'select 3 as value', has_query: undefined, connection_id: 'unbound:snowflake:finance' };
  const CHOICES = [
    { id: 'warehouse', label: 'Warehouse', type: 'snowflake', default: true },
    { id: 'app_db', label: 'App DB', type: 'postgres', default: false },
  ];
  const renderAs = (widget: DashboardWidget, readOnly: boolean, onRebound?: (id: string) => void) =>
    render(<DashboardWidgetCard widget={widget} rowHeight={80} readOnly={readOnly} onRemove={() => {}} onResize={() => {}} onRebound={onRebound} />);
  /** Answers the GET with CHOICES and the PUT with `put`; returns the mock. */
  function server(put: () => Response = () => new Response(JSON.stringify({ id: 'w1', connection_id: 'app_db' }))) {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? put() : new Response(JSON.stringify({ connections: CHOICES })));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it("lists the org's connections, PUTs the picked one and reports the widget rebound", async () => {
    const fetch = server();
    const onRebound = vi.fn();
    renderAs(unbound, false, onRebound);
    fireEvent.click(screen.getByRole('button', { name: 'Rebind to a connection' }));
    expect(fetch).toHaveBeenCalledWith('/api/dashboards/d1/widgets/w1/connection');
    const select = await screen.findByLabelText('Connection');
    await screen.findByRole('option', { name: 'App DB (postgres)' });
    expect(screen.getByRole('option', { name: 'Warehouse (snowflake, default)' })).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain('The SQL was written for snowflake');
    const rebind = screen.getByRole('button', { name: 'Rebind' });
    expect(rebind).toHaveProperty('disabled', true);
    fireEvent.change(select, { target: { value: 'app_db' } });
    fireEvent.click(rebind);
    await waitFor(() => expect(onRebound).toHaveBeenCalledWith('w1'));
    expect(fetch).toHaveBeenLastCalledWith('/api/dashboards/d1/widgets/w1/connection', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ connection_id: 'app_db' }),
    }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it("shows the server's refusal and keeps the dialog open, not reporting a rebind", async () => {
    server(() => new Response(JSON.stringify({ error: '"app_db" is not an enabled connection of this org.' }), { status: 400 }));
    const onRebound = vi.fn();
    renderAs(unbound, false, onRebound);
    fireEvent.click(screen.getByRole('button', { name: 'Rebind to a connection' }));
    await screen.findByRole('option', { name: 'App DB (postgres)' });
    fireEvent.change(screen.getByLabelText('Connection'), { target: { value: 'app_db' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rebind' }));
    expect((await screen.findByRole('alert')).textContent).toBe('"app_db" is not an enabled connection of this org.');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onRebound).not.toHaveBeenCalled();
  });

  it.each([
    ['a viewer', unbound, true],
    ['a bound widget', { ...unbound, connection_id: 'finance' }, false],
  ])('offers no rebind to %s', (_case, widget, readOnly) => {
    renderAs(widget, readOnly, () => {});
    expect(screen.queryByRole('button', { name: 'Rebind to a connection' })).toBeNull();
  });

  it('keeps the rebind button out of the thumbnail and image export, as the badge', () => {
    renderAs(unbound, false, () => {});
    expect(screen.getByRole('button', { name: 'Rebind to a connection' }).closest('.no-capture')).not.toBeNull();
  });
});

// PATCH refuses a fractional position, so a resize that sent the stored one back silently failed.
describe('DashboardWidgetCard resize, on a widget stored off the grid', () => {
  it('sends the stored position rounded to grid cells, with the next width or height step', () => {
    const onResize = vi.fn();
    render(<DashboardWidgetCard widget={{ ...KPI, position: { x: 0.4, y: 2.6, w: 3.7, h: 2.2 } }} rowHeight={80} readOnly={false} onRemove={() => {}} onResize={onResize} />);
    fireEvent.click(screen.getByTitle('Change width'));
    fireEvent.click(screen.getByTitle('Change height'));
    expect(onResize.mock.calls).toEqual([
      ['w1', { x: 0, y: 3, w: 6, h: 2 }],
      ['w1', { x: 0, y: 3, w: 4, h: 3 }],
    ]);
  });
});
