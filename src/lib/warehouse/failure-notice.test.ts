import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The admins' notice of a failing connection (W.12): its words, and
 * who gets it, over a mocked claim and database. The claim, once per episode,
 * against Postgres is failure-notice.db.test.ts's.
 */

const claimFailureNotice = vi.hoisted(() => vi.fn());
const failureNoticeDue = vi.hoisted(() => vi.fn());
const listUsers = vi.hoisted(() => vi.fn());
const listPortableConnections = vi.hoisted(() => vi.fn());
const emailNotifications = vi.hoisted(() => vi.fn());
const inserted = vi.hoisted(() => vi.fn());
const execute = vi.hoisted(() => vi.fn());

vi.mock('./connection-state', () => ({ claimFailureNotice, failureNoticeDue }));
vi.mock('./connections', () => ({ listPortableConnections }));
vi.mock('@/lib/roles/manage', () => ({ listUsers }));
vi.mock('@/lib/notifications/email', () => ({ emailNotifications }));
const tx = {
  insert: () => ({
    values: (rows: { userId: string }[]) => {
      inserted(rows);
      return { returning: async () => rows.map((r, i) => ({ id: `n${i}`, userId: r.userId })) };
    },
  }),
};
vi.mock('@/lib/db', () => ({ db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx), execute } }));

const { failureNotice, notifyConnectionFailing } = await import('./failure-notice');

const FAILING_SINCE = new Date('2026-12-01T09:12:00Z');
const user = (id: string, role: string, disabledAt: string | null = null) => ({ id, email: `${id}@example.test`, role, disabledAt, createdAt: null, lastActiveAt: null });

beforeEach(() => {
  failureNoticeDue.mockReset().mockResolvedValue(true);
  claimFailureNotice.mockReset().mockResolvedValue({ failingSince: FAILING_SINCE, lastQueryError: 'auth invalid_grant' });
  listPortableConnections.mockReset().mockResolvedValue([{ id: 'marketing', type: 'bigquery', label: 'Marketing', default: false, enabled: true }]);
  listUsers.mockReset().mockResolvedValue([user('owner', 'owner'), user('admin', 'admin'), user('member', 'member'), user('gone', 'admin', '2026-11-01T00:00:00Z')]);
  emailNotifications.mockReset().mockResolvedValue(undefined);
  inserted.mockReset();
  execute.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('failureNotice', () => {
  it('names the connection, its engine, since when (UTC) and why', () => {
    expect(failureNotice({ label: 'Marketing', type: 'bigquery' }, FAILING_SINCE, 'auth invalid_grant', new Date('2026-12-01T10:00:00Z'))).toEqual({
      title: 'Database failing: Marketing',
      body: 'Marketing (BigQuery) failing since 09:12 UTC: credentials rejected (auth invalid_grant). Queries on it fail until it answers again.',
    });
  });

  it('adds the date when it started failing another day, and says so without a code', () => {
    expect(failureNotice({ label: 'Marketing', type: 'bigquery' }, FAILING_SINCE, null, new Date('2026-12-02T08:00:00Z')).body).toBe(
      'Marketing (BigQuery) failing since Dec 1, 09:12 UTC: unknown error. Queries on it fail until it answers again.',
    );
  });
});

describe('notifyConnectionFailing', () => {
  it("notifies the org's enabled admins only, linked to Settings → Databases, pushed live and emailed", async () => {
    expect(await notifyConnectionFailing('org-1', 'marketing', 'fp-1')).toBe(2);
    expect(claimFailureNotice).toHaveBeenCalledWith(tx, 'org-1', 'marketing', 'fp-1');
    expect(listUsers).toHaveBeenCalledWith('org-1');
    expect(inserted).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ orgId: 'org-1', userId: 'owner', type: 'connection_failing', title: 'Database failing: Marketing', link: '/settings/admin/databases' }),
      expect.objectContaining({ orgId: 'org-1', userId: 'admin' }),
    ]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(emailNotifications).toHaveBeenCalledWith('org-1', ['n0', 'n1']);
  });

  it('looks nothing up when no notice is due: not failing, or told already', async () => {
    failureNoticeDue.mockResolvedValue(false);
    expect(await notifyConnectionFailing('org-1', 'marketing', 'fp-1')).toBe(0);
    expect(failureNoticeDue).toHaveBeenCalledWith('org-1', 'marketing', 'fp-1');
    expect(listPortableConnections).not.toHaveBeenCalled();
    expect(listUsers).not.toHaveBeenCalled();
    expect(claimFailureNotice).not.toHaveBeenCalled();
  });

  it('sends nothing when another process claimed it first', async () => {
    claimFailureNotice.mockResolvedValue(null);
    expect(await notifyConnectionFailing('org-1', 'marketing', 'fp-1')).toBe(0);
    expect(inserted).not.toHaveBeenCalled();
    expect(emailNotifications).toHaveBeenCalledWith('org-1', []);
  });

  it('claims the episode with no admin to tell, and with the connection gone claims nothing', async () => {
    listUsers.mockResolvedValue([user('member', 'member')]);
    expect(await notifyConnectionFailing('org-1', 'marketing', 'fp-1')).toBe(0);
    expect(claimFailureNotice).toHaveBeenCalledOnce();
    expect(inserted).not.toHaveBeenCalled();

    claimFailureNotice.mockClear();
    listPortableConnections.mockResolvedValue([]);
    expect(await notifyConnectionFailing('org-1', 'marketing', 'fp-1')).toBe(0);
    expect(claimFailureNotice).not.toHaveBeenCalled();
  });

  it('never throws: a failure is logged by its class, without the message', async () => {
    listUsers.mockRejectedValue(new Error('connect ECONNREFUSED db.internal.example:5432'));
    expect(await notifyConnectionFailing('org-1', 'marketing', 'fp-1')).toBe(0);
    expect(inserted).not.toHaveBeenCalled();
    expect(String(vi.mocked(console.error).mock.calls[0])).not.toContain('db.internal');
  });
});
