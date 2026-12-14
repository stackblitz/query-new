// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { formatDistanceToNow } from 'date-fns';
import { check, scheduledQuery, scheduledQueryRun, stubScheduledQueriesFetch } from './__fixtures__/scheduled-queries';
import { resetOrgConnectionsCache } from '@/hooks/useOrgConnections';

/**
 * The list opens a query's run history when a notification links to it, and
 * pauses and resumes queries. fetch is stubbed per URL.
 */

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }), usePathname: () => '/settings/scheduled-queries' }));

/** Every committed frame of the drawer as "<title> => <run list text>", read before the browser could paint it. */
const drawerFrames = vi.hoisted(() => [] as string[]);
vi.mock('@/components/ui/scroll-area', async () => {
  const { useLayoutEffect, useRef } = await import('react');
  return {
    ScrollArea: ({ children }: { children: React.ReactNode }) => {
      const ref = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        drawerFrames.push(`${screen.queryByText(/Run History:/)?.textContent} => ${ref.current?.textContent}`);
      });
      return <div ref={ref}>{children}</div>;
    },
  };
});

const { ScheduledQueryList } = await import('./ScheduledQueryList');

beforeEach(() => {
  replace.mockReset();
  drawerFrames.length = 0;
  stubScheduledQueriesFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openLinkedHistoryThenClose(openHistoryFor: string) {
  const view = render(<ScheduledQueryList openHistoryFor={openHistoryFor} />);
  await screen.findByText('Run History: Weekly churn');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  return view;
}

describe('ScheduledQueryList', () => {
  it('opens the run history of the query a notification links to', async () => {
    render(<ScheduledQueryList openHistoryFor="q2" />);
    expect(await screen.findByText('Run History: Weekly churn')).toBeTruthy();
  });

  it('lists a job whose GET came from a pod that predates checks (no checks key)', async () => {
    const { checks: _checks, ...old } = scheduledQuery('q1', 'Daily signups');
    stubScheduledQueriesFetch([old as unknown as ReturnType<typeof scheduledQuery>]);
    render(<ScheduledQueryList />);
    expect(await screen.findByText('Daily signups')).toBeTruthy();
  });

  it('opens no run history without a linked query', async () => {
    render(<ScheduledQueryList />);
    await screen.findByText('Daily signups');
    expect(screen.queryByText(/Run History:/)).toBeNull();
  });

  it('opens no run history when the linked query no longer exists', async () => {
    render(<ScheduledQueryList openHistoryFor="deleted" />);
    await screen.findByText('Daily signups');
    expect(screen.queryByText(/Run History:/)).toBeNull();
  });

  it('removes ?history= from the URL when the linked run history is closed', async () => {
    await openLinkedHistoryThenClose('q2');
    expect(replace).toHaveBeenCalledWith('/settings/scheduled-queries', { scroll: false });
  });

  it('keeps a closed linked run history closed when the list reloads', async () => {
    await openLinkedHistoryThenClose('q2');
    stubScheduledQueriesFetch([scheduledQuery('q1', 'Daily signups', { isActive: false }), scheduledQuery('q2', 'Weekly churn')]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Pause' })[0]);
    await screen.findByText('Paused');
    expect(screen.queryByText(/Run History:/)).toBeNull();
  });

  it('shows n checks and the soonest next run', async () => {
    const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const agoHours = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    stubScheduledQueriesFetch([
      scheduledQuery('q1', 'Revenue', {
        checks: [
          check('c1', 'Daily', { nextRunAt: inHours(10), lastRunAt: agoHours(30) }),
          check('c2', 'Hourly', { nextRunAt: inHours(2), lastRunAt: agoHours(1) }),
          check('c3', 'Weekly', { nextRunAt: inHours(50), lastRunAt: null }),
        ],
      }),
    ]);
    render(<ScheduledQueryList />);

    expect(await screen.findByText('3 checks')).toBeTruthy();
    const soonest = formatDistanceToNow(new Date(inHours(2)), { addSuffix: true });
    const newest = formatDistanceToNow(new Date(agoHours(1)), { addSuffix: true });
    expect(screen.getByText(`Next run: ${soonest}`)).toBeTruthy();
    expect(screen.getByText(`Last run: ${newest}`)).toBeTruthy();
    expect(screen.queryByText('Daily at 9:00')).toBeNull();
  });

  it('renders a job with no checks', async () => {
    stubScheduledQueriesFetch([scheduledQuery('q1', 'Not reconciled yet', { checks: [] })]);
    render(<ScheduledQueryList />);

    expect(await screen.findByText('Not reconciled yet')).toBeTruthy();
    expect(screen.getByText('Daily at 9:00')).toBeTruthy();
  });

  it('reopens the run history when the same notification is followed again after closing', async () => {
    const { rerender } = await openLinkedHistoryThenClose('q2');
    rerender(<ScheduledQueryList />);
    rerender(<ScheduledQueryList openHistoryFor="q2" />);
    expect(await screen.findByText('Run History: Weekly churn')).toBeTruthy();
  });

  describe('when notifications are followed faster than run history loads', () => {
    type Answer = { rowCount: number } | 'network error' | 'html 502' | 'json 500';

    /** Each query's run history answers only when its test settles it, in any order. */
    function stubDeferredRunHistories() {
      const queries = [scheduledQuery('q1', 'Daily signups'), scheduledQuery('q2', 'Weekly churn')];
      const pending = new Map<string, (answer: Answer) => void>();
      vi.stubGlobal('fetch', vi.fn((url: string) => {
        if (url === '/api/scheduled-queries') return Promise.resolve(new Response(JSON.stringify({ scheduledQueries: queries })));
        return new Promise<Response>((resolve, reject) => {
          pending.set(url, (answer) => {
            if (answer === 'network error') reject(new TypeError('Failed to fetch'));
            else if (answer === 'html 502') resolve(new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));
            else if (answer === 'json 500') resolve(new Response(JSON.stringify({ error: 'Internal error' }), { status: 500, headers: { 'Content-Type': 'application/json' } }));
            else resolve(new Response(JSON.stringify({ runs: [scheduledQueryRun(`run-${answer.rowCount}`, answer.rowCount)] })));
          });
        });
      }));
      return async (queryId: string, answer: number | Answer) => {
        const settle = pending.get(`/api/scheduled-queries/${queryId}/runs?limit=25`);
        if (!settle) throw new Error(`no pending run history for ${queryId}`);
        pending.delete(`/api/scheduled-queries/${queryId}/runs?limit=25`);
        await act(async () => { settle(typeof answer === 'number' ? { rowCount: answer } : answer); });
      };
    }

    async function followAThenB(beforeB?: (resolveRuns: ReturnType<typeof stubDeferredRunHistories>) => Promise<void>) {
      const resolveRuns = stubDeferredRunHistories();
      const view = render(<ScheduledQueryList openHistoryFor="q1" />);
      await screen.findByText('Run History: Daily signups');
      await beforeB?.(resolveRuns);
      view.rerender(<ScheduledQueryList openHistoryFor="q2" />);
      await screen.findByText('Run History: Weekly churn');
      return { resolveRuns, view };
    }

    /** A's runs loaded and shown before B is followed. */
    const aLoaded = async (resolveRuns: ReturnType<typeof stubDeferredRunHistories>) => {
      await resolveRuns('q1', 111);
      expect(screen.getByText('111 rows')).toBeTruthy();
    };

    it("keeps the first query's late run history out of the second's drawer", async () => {
      const { resolveRuns } = await followAThenB();
      await resolveRuns('q2', 222);
      await resolveRuns('q1', 111);
      expect(screen.getByText('222 rows')).toBeTruthy();
      expect(screen.queryByText('111 rows')).toBeNull();
    });

    it("keeps loading the second query's run history when the first answers before it", async () => {
      const { resolveRuns } = await followAThenB();
      await resolveRuns('q1', 111);
      expect(screen.getByText('Loading runs…')).toBeTruthy();
      expect(screen.queryByText('111 rows')).toBeNull();
      await resolveRuns('q2', 222);
      expect(screen.getByText('222 rows')).toBeTruthy();
    });

    it("never shows the first query's loaded runs under the second's title, not even for one frame", async () => {
      const { resolveRuns } = await followAThenB(aLoaded);
      await resolveRuns('q2', 222);
      const bFrames = drawerFrames.filter((f) => f.startsWith('Run History: Weekly churn'));
      expect(bFrames.length).toBeGreaterThan(0);
      expect(bFrames.filter((f) => f.includes('111 rows'))).toEqual([]);
      expect(screen.getByText('222 rows')).toBeTruthy();
    });

    it.each(['network error', 'html 502', 'json 500'] as const)(
      "shows an error, not the first query's runs, when the second's run history fails with a %s",
      async (failure) => {
        const { resolveRuns } = await followAThenB(aLoaded);
        await resolveRuns('q2', failure);
        expect(screen.getByText('Run History: Weekly churn')).toBeTruthy();
        expect(screen.getByText("Couldn't load run history")).toBeTruthy();
        expect(screen.queryByText('111 rows')).toBeNull();
        expect(screen.queryByText('No runs yet')).toBeNull();
      },
    );

    it('loads the run history afresh when its notification is followed again after a failed load', async () => {
      const { resolveRuns, view } = await followAThenB(aLoaded);
      await resolveRuns('q2', 'network error');
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      view.rerender(<ScheduledQueryList />);
      view.rerender(<ScheduledQueryList openHistoryFor="q2" />);
      expect(await screen.findByText('Loading runs…')).toBeTruthy();
      expect(screen.queryByText("Couldn't load run history")).toBeNull();
      await resolveRuns('q2', 222);
      expect(screen.getByText('222 rows')).toBeTruthy();
    });
  });
});

/** Pause/Resume over a fake /api/scheduled-queries holding one row. */

const ROW = {
  id: 'sq-1',
  name: 'Daily signups',
  description: null,
  sqlQuery: 'SELECT 1',
  cronExpression: '0 9 * * *',
  scheduleLabel: 'Daily at 9am',
  timezone: 'UTC',
  isActive: false,
  thresholdEnabled: false,
  thresholdMetric: 'row_count',
  thresholdColumn: null,
  thresholdOperator: 'gt',
  thresholdValue: '0',
  alertMessage: null,
  notifyEmail: false,
  slackChannels: [],
  slackMentionUserIds: [],
  slackNotifyAlways: false,
  slackNotifyOnThreshold: false,
  slackThreadingEnabled: false,
  slackIncludeData: false,
  slackAttachCsv: false,
  analysisInstructions: null,
  reportSqlQuery: null,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: null,
  checks: [],
};

/** A paused row whose stored zone the scheduler can't use, so Resume is refused. */
const INVALID_ZONE_ROW = { ...ROW, timezone: 'Mars/Olympus' };
const ZONE_ERROR = 'Invalid time zone specified: Mars/Olympus';

let row: typeof ROW;
let patchResponse: () => Response;
let lists: number;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  if (url === '/api/scheduled-queries' && method === 'GET') {
    lists++;
    return json({ scheduledQueries: [row] });
  }
  if (url === '/api/scheduled-queries/sq-1' && method === 'PATCH') {
    return patchResponse();
  }
  if (url === '/api/slack/status' && method === 'GET') return json({ configured: false });
  throw new Error(`unexpected ${method} ${url}`);
}

describe('ScheduledQueryList', () => {
  // Runs after the file-level beforeEach, so this fetch stub replaces the fixture's.
  beforeEach(() => {
    lists = 0;
    row = { ...ROW };
    patchResponse = () => json({ scheduledQuery: { ...row, isActive: !row.isActive } });
    vi.stubGlobal('fetch', vi.fn(fakeApi));
    vi.stubGlobal('alert', vi.fn());
  });

  function refuseResume() {
    row = { ...INVALID_ZONE_ROW };
    patchResponse = () => json({ error: ZONE_ERROR }, 400);
  }

  it('shows the API error when Resume is refused', async () => {
    refuseResume();
    render(<ScheduledQueryList />);

    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));

    await waitFor(() => expect(alert).toHaveBeenCalledWith(ZONE_ERROR));
  });

  it('does not reload the list when Resume is refused', async () => {
    refuseResume();
    render(<ScheduledQueryList />);

    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));

    await waitFor(() => expect(alert).toHaveBeenCalled());
    expect(lists).toBe(1);
  });

  it.each([
    ['Resume', false, 'Could not resume'],
    ['Pause', true, 'Could not pause'],
  ])('says %s failed when the error response has no message', async (button, isActive, message) => {
    row = { ...ROW, isActive };
    patchResponse = () => new Response('Internal Server Error', { status: 500 });
    render(<ScheduledQueryList />);

    fireEvent.click(await screen.findByRole('button', { name: button }));

    await waitFor(() => expect(alert).toHaveBeenCalledWith(message));
  });

  it('reloads the list when Resume succeeds', async () => {
    render(<ScheduledQueryList />);

    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));

    await waitFor(() => expect(lists).toBe(2));
  });

  it('does not alert when Resume succeeds', async () => {
    render(<ScheduledQueryList />);

    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));

    await waitFor(() => expect(lists).toBe(2));
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('ScheduledQueryList connection', () => {
  const FINANCE = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake' };
  const APP_DB = { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL' };
  const queries = () => [scheduledQuery('q1', 'Daily signups', { connectionId: 'app_db' }), scheduledQuery('q2', 'Weekly churn', { connectionId: 'finance' })];

  beforeEach(() => resetOrgConnectionsCache());

  it('names the connection each query runs on, in the list and its run history, in an org with two or more', async () => {
    stubScheduledQueriesFetch(queries(), [FINANCE, APP_DB]);
    render(<ScheduledQueryList openHistoryFor="q2" />);
    expect((await screen.findByTitle('Runs on App database (PostgreSQL)')).textContent).toBe('App database');
    await screen.findByText('Run History: Weekly churn');
    // The list's badge and the drawer's.
    await waitFor(() => expect(screen.getAllByTitle('Runs on Finance (Snowflake)')).toHaveLength(2));
  });

  it('names none in a single-connection org', async () => {
    stubScheduledQueriesFetch(queries(), [FINANCE]);
    render(<ScheduledQueryList openHistoryFor="q2" />);
    await screen.findByText('Run History: Weekly churn');
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/connections'));
    await new Promise((r) => setTimeout(r, 0));
    expect(document.querySelector('[data-connection-id]')).toBeNull();
  });

  it('names none for a query saved without a connection (the default), and asks for no list', async () => {
    stubScheduledQueriesFetch([scheduledQuery('q1', 'Daily signups', { connectionId: null })], [FINANCE, APP_DB]);
    render(<ScheduledQueryList />);
    await screen.findByText('Daily signups');
    expect(document.querySelector('[data-connection-id]')).toBeNull();
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith('/api/connections');
  });
});
