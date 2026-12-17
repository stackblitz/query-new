// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** New and edit forms over a fake /api/slack/status and /api/scheduled-queries. */

const { ScheduledQueryModal } = await import('./ScheduledQueryModal');
const { THRESHOLD_METRICS, THRESHOLD_OPERATORS } = await import('@/lib/scheduler/report-mode');
const { CreateBodySchema, PatchBodySchema } = await import('@/lib/scheduler/scheduled-query-body');
const { CHECK_FIELDS } = await import('@/lib/scheduler/check-config');

let posts: Record<string, unknown>[];
let patches: Record<string, unknown>[];
let postResponse: () => Response;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  if (url === '/api/slack/status' && method === 'GET') return json({ configured: false });
  if (url === '/api/scheduled-queries' && method === 'POST') {
    posts.push(JSON.parse(String(init?.body)));
    return postResponse();
  }
  if (url === `/api/scheduled-queries/${EDITING.id}` && method === 'PATCH') {
    patches.push(JSON.parse(String(init?.body)));
    return json({ scheduledQuery: EDITING });
  }
  throw new Error(`unexpected ${method} ${url}`);
}

async function createWithCustomCron(cron: string) {
  fireEvent.change(await screen.findByLabelText('Name *'), { target: { value: 'Monthly revenue' } });
  fireEvent.change(screen.getByLabelText('SQL query *'), { target: { value: 'SELECT 1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
  fireEvent.change(screen.getByPlaceholderText('e.g. 0 9 * * 1-5'), { target: { value: cron } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
}

/** A stored check's fields; the job row mirrors check #1 in the same names. */
const CHECK_1 = {
  sqlQuery: 'SELECT 1',
  cronExpression: '0 9 * * *',
  scheduleLabel: 'Daily at 9am',
  timezone: 'UTC',
  thresholdEnabled: false,
  thresholdMetric: 'row_count',
  thresholdColumn: null as string | null,
  thresholdOperator: 'gt',
  thresholdValue: '0.000000',
  alertMessage: null as string | null,
};
const CHECK_ID_1 = '00000000-0000-4000-8000-000000000001';
const CHECK_ID_2 = '00000000-0000-4000-8000-000000000002';

/** A stored row as GET /api/scheduled-queries returns it. */
const EDITING = {
  id: 'sq-1',
  name: 'Monthly revenue',
  description: null,
  ...CHECK_1,
  notifyEmail: false,
  slackChannels: [],
  slackMentionUserIds: [],
  slackNotifyAlways: false,
  slackNotifyOnThreshold: false,
  slackThreadingEnabled: true,
  slackIncludeData: true,
  slackAttachCsv: false,
  analysisInstructions: null,
  reportSqlQuery: null as string | null,
  checks: [{ id: CHECK_ID_1, label: 'Check 1', ...CHECK_1 }],
};

/** EDITING with check #1 as given and, when `second` is set, a check #2 laid over check #1's fields. */
function editingWith(first: Partial<typeof CHECK_1>, second?: Partial<typeof CHECK_1>) {
  const checks = [{ id: CHECK_ID_1, label: 'Check 1', ...CHECK_1, ...first }];
  if (second) checks.push({ id: CHECK_ID_2, label: 'Check 2', ...CHECK_1, ...second });
  return { ...EDITING, ...checks[0], id: EDITING.id, checks };
}

function checkSection(n: number) {
  return within(screen.getByRole('region', { name: `Check ${n}` }));
}

function optionValues(optionText: string) {
  return Array.from(
    screen.getByRole('option', { name: optionText }).closest('select')!.options,
    (o) => o.value,
  );
}

beforeEach(() => {
  posts = [];
  patches = [];
  postResponse = () => json({ id: 'sq-1' }, 201);
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ScheduledQueryModal', () => {
  it('sends a custom cron typed with stray spaces as a trimmed schedule label', async () => {
    const onSaved = vi.fn();
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={onSaved} />);
    await createWithCustomCron(' 0  9 5 * * ');

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(posts).toHaveLength(1);
    expect((posts[0].checks as Record<string, unknown>[])[0].scheduleLabel).toBe('0 9 5 * *');
  });

  it('refuses a custom cron whose day never occurs without saving', async () => {
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} />);
    fireEvent.change(await screen.findByLabelText('Name *'), { target: { value: 'Leap check' } });
    fireEvent.change(screen.getByLabelText('SQL query *'), { target: { value: 'SELECT 1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.change(screen.getByPlaceholderText('e.g. 0 9 * * 1-5'), { target: { value: '0 0 31 2 *' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByText('Invalid cron expression')).toBeTruthy();
    expect(posts).toHaveLength(0);
  });

  it('shows the status text when a failed save has no JSON body', async () => {
    postResponse = () => new Response('', { status: 500, statusText: 'Internal Server Error' });
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} />);
    await createWithCustomCron('0 9 5 * *');

    await waitFor(() => expect(alert).toHaveBeenCalledWith('Internal Server Error'));
  });

  it('offers exactly the threshold metrics the API accepts', async () => {
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Threshold alert' }));

    expect(optionValues('Sum')).toEqual([...THRESHOLD_METRICS]);
  });

  it('offers exactly the threshold operators the API accepts', async () => {
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Threshold alert' }));

    expect(optionValues('= Equal')).toEqual([...THRESHOLD_OPERATORS]);
  });

  it('with thresholds off, saves an unlisted metric and operator as the first listed options', async () => {
    const onSaved = vi.fn();
    const legacy = editingWith({ thresholdMetric: 'max', thresholdOperator: '>' });
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={onSaved} editing={legacy} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patches[0].checks).toMatchObject([{ thresholdMetric: 'row_count', thresholdOperator: 'gt' }]);
  });

  describe('editing an enabled alert stored on check #2 with an unlisted metric and operator', () => {
    const unlisted = { thresholdEnabled: true, thresholdMetric: 'max', thresholdColumn: 'revenue', thresholdOperator: '>' };
    const legacy = editingWith({}, unlisted);

    it('warns that saving changes the metric to Row Count and clears its column', async () => {
      render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} editing={legacy} />);

      await screen.findByLabelText('Name *');
      expect(
        checkSection(2).getByText(
          'Stored metric "max" is no longer supported. Saving will change it to Row Count and clear its column "revenue".',
        ),
      ).toBeTruthy();
      expect(checkSection(1).queryByText(/Stored metric/)).toBeNull();
    });

    it('leaves the column out of the metric warning when none is stored', async () => {
      render(
        <ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} editing={editingWith({}, { ...unlisted, thresholdColumn: null })} />,
      );

      await screen.findByLabelText('Name *');
      expect(
        checkSection(2).getByText('Stored metric "max" is no longer supported. Saving will change it to Row Count.'),
      ).toBeTruthy();
    });

    it('warns that saving changes the operator to Greater than', async () => {
      render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} editing={legacy} />);

      await screen.findByLabelText('Name *');
      expect(
        checkSection(2).getByText('Stored operator ">" is no longer supported. Saving will change it to > Greater than.'),
      ).toBeTruthy();
    });

    it('drops the metric warning once the user picks a metric', async () => {
      render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} editing={legacy} />);
      await screen.findByText(/Stored metric "max"/);
      fireEvent.change(screen.getByRole('option', { name: 'Sum' }).closest('select')!, { target: { value: 'sum' } });

      expect(screen.queryByText(/Stored metric "max"/)).toBeNull();
    });

    it('drops the operator warning once the user picks an operator', async () => {
      render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} editing={legacy} />);
      await screen.findByText(/Stored operator ">"/);
      fireEvent.change(screen.getByRole('option', { name: '= Equal' }).closest('select')!, { target: { value: 'eq' } });

      expect(screen.queryByText(/Stored operator ">"/)).toBeNull();
    });

    it('saves the values the warnings announce', async () => {
      const onSaved = vi.fn();
      render(<ScheduledQueryModal open onClose={() => {}} onSaved={onSaved} editing={legacy} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect((patches[0].checks as unknown[])[1]).toMatchObject({ thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt' });
    });
  });

  it('add and remove a check', async () => {
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} />);
    const add = await screen.findByRole('button', { name: '+ Add check' });
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();

    fireEvent.click(add);
    fireEvent.click(add);
    expect(screen.getAllByLabelText('Check label *').map((i) => (i as HTMLInputElement).value)).toEqual(['Check 1', 'Check 2', 'Check 3']);

    fireEvent.click(screen.getByRole('button', { name: 'Remove Check 2' }));
    fireEvent.click(add);
    // "Check 3" is taken, and the API refuses two checks with one label.
    expect(screen.getAllByLabelText('Check label *').map((i) => (i as HTMLInputElement).value)).toEqual(['Check 1', 'Check 3', 'Check 4']);

    fireEvent.click(screen.getByRole('button', { name: 'Remove Check 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Check 3' }));
    expect(screen.getAllByLabelText('Check label *').map((i) => (i as HTMLInputElement).value)).toEqual(['Check 4']);
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();

    for (let i = 1; i < 10; i++) fireEvent.click(add);
    expect(screen.getAllByLabelText('Check label *')).toHaveLength(10);
    expect((add as HTMLButtonElement).disabled).toBe(true);
  });

  it('report query forces thresholds, including on a new row', async () => {
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add check' }));
    fireEvent.click(checkSection(1).getByRole('checkbox', { name: 'Threshold alert' }));
    const toggles = () => screen.getAllByRole('checkbox', { name: 'Threshold alert' }) as HTMLInputElement[];
    expect(toggles().map((t) => t.checked)).toEqual([true, false]);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Same query as above' }));
    expect(toggles().map((t) => [t.checked, t.disabled])).toEqual([[true, true], [true, true]]);
    expect(screen.getAllByText('Report jobs need a threshold on every check.')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: '+ Add check' }));
    expect(toggles().map((t) => [t.checked, t.disabled])).toEqual([[true, true], [true, true], [true, true]]);
  });

  it('turning a threshold on with a stored report query turns every threshold on', async () => {
    const stored = { ...editingWith({}, {}), reportSqlQuery: 'SELECT * FROM report' };
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} editing={stored} />);
    await screen.findByLabelText('Name *');
    fireEvent.click(checkSection(2).getByRole('checkbox', { name: 'Threshold alert' }));

    const toggles = screen.getAllByRole('checkbox', { name: 'Threshold alert' }) as HTMLInputElement[];
    expect(toggles.map((t) => [t.checked, t.disabled])).toEqual([[true, true], [true, true]]);
    expect((screen.getByLabelText('Report SQL') as HTMLTextAreaElement).value).toBe('SELECT * FROM report');
  });

  it('submit sends checks and no top-level check fields', async () => {
    const onSaved = vi.fn();
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={onSaved} editing={editingWith({}, { cronExpression: '0 * * * *' })} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add check' }));
    fireEvent.change(checkSection(3).getByLabelText('SQL query *'), { target: { value: 'SELECT 3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const body = patches[0];
    expect(CHECK_FIELDS.filter((f) => f in body)).toEqual([]);
    expect(PatchBodySchema.safeParse(body).error?.issues).toBeUndefined();
    expect(body.reportSqlQuery).toBeNull();
    expect(body.checks).toEqual([
      { id: CHECK_ID_1, label: 'Check 1', sqlQuery: 'SELECT 1', cronExpression: '0 9 * * *', scheduleLabel: 'Daily at 9 AM', timezone: 'UTC',
        thresholdEnabled: false, thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: 0, alertMessage: null },
      { id: CHECK_ID_2, label: 'Check 2', sqlQuery: 'SELECT 1', cronExpression: '0 * * * *', scheduleLabel: 'Hourly', timezone: 'UTC',
        thresholdEnabled: false, thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: 0, alertMessage: null },
      { label: 'Check 3', sqlQuery: 'SELECT 3', cronExpression: '0 9 * * *', scheduleLabel: 'Daily at 9 AM', timezone: 'UTC',
        thresholdEnabled: false, thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: 0, alertMessage: null },
    ]);
  });

  it('creates with checks the POST schema accepts', async () => {
    render(<ScheduledQueryModal open onClose={() => {}} onSaved={() => {}} />);
    await createWithCustomCron('0 9 5 * *');
    await waitFor(() => expect(posts).toHaveLength(1));

    expect(CHECK_FIELDS.filter((f) => f in posts[0])).toEqual([]);
    expect(CreateBodySchema.safeParse(posts[0]).error?.issues).toBeUndefined();
  });
});
