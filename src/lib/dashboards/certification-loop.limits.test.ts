import { getTableName } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A certification step is a run like any other: an org limit refuses it
 * (src/lib/agent/org-run-limits.ts) before its message or run is written, and
 * the Certify route answers 429 with the limit's message. As on main, the
 * session slot is decided after the message is saved, right before the run
 * insert.
 */

/** Admission steps and inserts, in call order. */
const order = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [{ userId: 'owner-1' }] }) }),
    insert: (table: Parameters<typeof getTableName>[0]) => {
      order.push(`insert:${getTableName(table)}`);
      return { values: () => ({ returning: async () => [{ id: `${getTableName(table)}-1` }] }) };
    },
  },
}));
const admitRun = vi.hoisted(() => vi.fn());
const checkOrgRunLimits = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/run-admission', () => ({
  admitRun,
  checkOrgRunLimits,
  notifyQueueChanged: vi.fn(),
  isRunRefusal: (v: unknown) => typeof v === 'object' && v !== null && 'refused' in v,
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn() }));
vi.mock('./certification', () => ({ computeCertificationContentHash: vi.fn(async () => 'hash') }));

const { startCertificationReview, startCertificationRun } = await import('./certification-loop');

const ORG = '00000000-0000-4000-8000-00000000000a';
const REFUSAL = { refused: 'maxConcurrentRuns', message: 'Your organization already has 5 analyses running or queued.' };

beforeEach(() => {
  order.length = 0;
  admitRun.mockReset().mockImplementation(async () => {
    order.push('admitRun');
    return 'queued';
  });
  checkOrgRunLimits.mockReset().mockImplementation(async () => {
    order.push('checkOrgRunLimits');
    return null;
  });
});

describe('certification steps and the org limits', () => {
  it('returns the refusal, writing no message, run or review', async () => {
    checkOrgRunLimits.mockResolvedValue(REFUSAL);
    const started = await startCertificationReview({ sessionId: 's-1', orgId: ORG, dashboardId: 'd-1', userId: 'u-1' });
    expect(started).toEqual(REFUSAL);
    expect(checkOrgRunLimits).toHaveBeenCalledWith(ORG);
    expect(admitRun).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it('returns a warehouse cap refusal the same way', async () => {
    const capped = { refused: 'warehouseQueriesPerHour', message: 'Your organization has run 1,000 warehouse queries in the last hour.' };
    checkOrgRunLimits.mockResolvedValue(capped);
    const started = await startCertificationReview({ sessionId: 's-1', orgId: ORG, dashboardId: 'd-1', userId: 'u-1' });
    expect(started).toEqual(capped);
    expect(order).toEqual([]);
  });

  it('checks the limits before writing, and decides the slot after the message is saved', async () => {
    const started = await startCertificationRun({
      sessionId: 's-1',
      orgId: ORG,
      dashboardId: 'd-1',
      userId: 'u-1',
      message: 'Review',
      metadata: {},
      kind: 'review',
      beforeStart: async () => {},
    });
    expect(started).toEqual({ runId: 'runs-1', queued: true });
    expect(order).toEqual(['checkOrgRunLimits', 'insert:messages', 'admitRun', 'insert:runs']);
  });
});
