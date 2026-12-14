import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A scheduled run's regression notice: the admins' in-app
 * notifications, written with the claim, pushed to the bell, and the Slack post
 * to settings.notifySlackChannel through the org's Slack app (mocked here; the
 * claim and the comparison against Postgres are in eval-schedule.db.test.ts).
 */

const claimRegressionNotice = vi.hoisted(() => vi.fn());
const newlyFailingCases = vi.hoisted(() => vi.fn());
const unnotifiedScheduledRuns = vi.hoisted(() => vi.fn());
const listUsers = vi.hoisted(() => vi.fn());
const getLatestOrgConfigVersion = vi.hoisted(() => vi.fn());
const isOrgActive = vi.hoisted(() => vi.fn());
const getSlackClient = vi.hoisted(() => vi.fn());
const postMessage = vi.hoisted(() => vi.fn());
const inserted = vi.hoisted(() => vi.fn());
const execute = vi.hoisted(() => vi.fn());

vi.mock('./run-store', () => ({ claimRegressionNotice, newlyFailingCases, unnotifiedScheduledRuns }));
vi.mock('@/lib/roles/manage', () => ({ listUsers }));
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion }));
vi.mock('@/lib/orgs/status', () => ({ isOrgActive }));
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient }));
vi.mock('@/lib/app-url', () => ({ getAppUrl: () => 'https://query.example' }));
const getBranding = vi.fn(async (_orgId: string) => ({ productName: 'Example Insights' }));
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding }));
const tx = {
  insert: () => ({
    values: (rows: { userId: string }[]) => {
      inserted(rows);
      return { returning: async () => rows.map((r, i) => ({ id: `n${i}`, userId: r.userId })) };
    },
  }),
};
vi.mock('@/lib/db', () => ({ db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx), execute } }));

const { notifyEvalRegressions, notifyPendingEvalRegressions, regressionNotice, regressionSlackText } = await import('./regressions');

const FILE = (settings: string) => `settings: ${settings}\ncases:\n  - { id: a, question: q, rubric: r }\n`;

beforeEach(() => {
  vi.resetAllMocks();
  claimRegressionNotice.mockResolvedValue(true);
  newlyFailingCases.mockResolvedValue(['arr', 'mrr']);
  listUsers.mockResolvedValue([
    { id: 'owner-1', role: 'owner', disabledAt: null },
    { id: 'admin-off', role: 'admin', disabledAt: '2026-11-01T00:00:00Z' },
    { id: 'member-1', role: 'member', disabledAt: null },
  ]);
  getLatestOrgConfigVersion.mockResolvedValue({ version: 3, evalsYaml: FILE('{ notifySlackChannel: "#data-evals" }') });
  isOrgActive.mockResolvedValue(true);
  getSlackClient.mockResolvedValue({ postMessage });
  postMessage.mockResolvedValue({ ts: '1.2' });
  execute.mockResolvedValue({ rows: [] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('notifyEvalRegressions', () => {
  it("tells the org's active admins in the app and posts to the channel", async () => {
    expect(await notifyEvalRegressions('org-1', 'run-1')).toEqual(['arr', 'mrr']);
    expect(inserted).toHaveBeenCalledExactlyOnceWith([
      {
        orgId: 'org-1',
        userId: 'owner-1',
        type: 'eval_regression',
        title: '2 eval cases newly failing',
        body: 'In the scheduled eval run, arr, mrr failed or errored, having passed before. Open the run to see what changed.',
        link: '/settings/admin/evals?run=run-1',
      },
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(getSlackClient).toHaveBeenCalledWith('org-1');
    expect(getBranding).toHaveBeenCalledWith('org-1');
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: '#data-evals',
      text: ':warning: Example Insights evals: 2 cases newly failing (failed or errored) in the scheduled run: arr, mrr. <https://query.example/settings/admin/evals?run=run-1|Open the run>',
    });
  });

  it('does nothing when the notice was claimed already (or the run is not a completed scheduled one)', async () => {
    claimRegressionNotice.mockResolvedValue(false);
    expect(await notifyEvalRegressions('org-1', 'run-1')).toEqual([]);
    expect(newlyFailingCases).not.toHaveBeenCalled();
    expect(inserted).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('claims the notice but tells no one when nothing newly fails', async () => {
    newlyFailingCases.mockResolvedValue([]);
    expect(await notifyEvalRegressions('org-1', 'run-1')).toEqual([]);
    expect(claimRegressionNotice).toHaveBeenCalledTimes(1);
    expect(inserted).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('notifies in the app only without a channel, without Slack, or once the org is suspended', async () => {
    getLatestOrgConfigVersion.mockResolvedValueOnce({ version: 3, evalsYaml: FILE('{}') });
    await notifyEvalRegressions('org-1', 'run-1');
    expect(getSlackClient).not.toHaveBeenCalled();
    getSlackClient.mockResolvedValueOnce(null);
    await notifyEvalRegressions('org-1', 'run-1');
    isOrgActive.mockResolvedValueOnce(false);
    await notifyEvalRegressions('org-1', 'run-1');
    expect(postMessage).not.toHaveBeenCalled();
    expect(inserted).toHaveBeenCalledTimes(3);
  });

  it('keeps the in-app notice when Slack fails', async () => {
    postMessage.mockRejectedValue(new Error('channel_not_found'));
    expect(await notifyEvalRegressions('org-1', 'run-1')).toEqual(['arr', 'mrr']);
    expect(inserted).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not post the regressions of eval run run-1'), expect.any(Error));
  });

  it('rejects, so the claim rolls back, when the notifications cannot be written', async () => {
    listUsers.mockRejectedValue(new Error('connection reset'));
    await expect(notifyEvalRegressions('org-1', 'run-1')).rejects.toThrow('connection reset');
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe('notifyPendingEvalRegressions', () => {
  it('notifies the unclaimed runs of the last 48 hours, each in its org, and rejects after a failure', async () => {
    unnotifiedScheduledRuns.mockResolvedValue([{ id: 'r1', orgId: 'o1' }, { id: 'r2', orgId: 'o2' }]);
    claimRegressionNotice.mockRejectedValueOnce(new Error('boom'));
    const now = new Date('2026-11-18T05:00:00Z');
    await expect(notifyPendingEvalRegressions(now)).rejects.toThrow('boom');
    expect(unnotifiedScheduledRuns).toHaveBeenCalledWith(new Date('2026-11-16T05:00:00Z'));
    expect(claimRegressionNotice).toHaveBeenCalledTimes(2);
    expect(claimRegressionNotice).toHaveBeenLastCalledWith(tx, 'o2', 'r2');
  });
});

describe('notice text', () => {
  it('lists ten cases, then counts the rest', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
    expect(regressionNotice(['one']).title).toBe('1 eval case newly failing');
    expect(regressionNotice(ids).body).toContain('c9 and 2 more failed or errored, having passed before');
    expect(regressionSlackText(ids, 'https://x/r', 'Example Insights')).toContain('12 cases newly failing (failed or errored) in the scheduled run: c0, c1');
  });

  it("escapes the product name, so it can't mention a channel or break the link", () => {
    expect(regressionSlackText(['a'], 'https://x/r', '<!channel> R&D')).toMatch(/^:warning: &lt;!channel&gt; R&amp;D evals: /);
  });
});
