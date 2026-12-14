import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A certification loop an admin starts while impersonating (Certify)
 * records them on each of its runs, the steps the loop starts by itself
 * included, so the audit events those runs' tools record name the admin. The
 * DB is mocked: each select answers from its table's queue, and the runs
 * inserted are recorded.
 */

const h = vi.hoisted(() => ({ selects: {} as Record<string, unknown[][]>, runs: [] as Record<string, unknown>[] }));
vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const chain = (rows: () => unknown): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => (prop === 'then' ? (resolve: (v: unknown) => void) => resolve(rows()) : () => chain(rows)),
    });
  return {
    db: {
      select: () => ({ from: (table: unknown) => chain(() => h.selects[name(table)]?.shift() ?? []) }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          if (name(table) === 'runs') h.runs.push(values);
          return { returning: async () => [{ id: `${name(table)}-1` }] };
        },
      }),
      update: () => chain(() => []),
    },
  };
});
vi.mock('@/lib/agent/run-admission', () => ({
  admitRun: vi.fn(async () => 'queued'),
  checkOrgRunLimits: vi.fn(async () => null),
  notifyQueueChanged: vi.fn(async () => {}),
  isRunRefusal: (v: unknown) => typeof v === 'object' && v !== null && 'refused' in v,
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn() }));
vi.mock('./certification', () => ({ computeCertificationContentHash: vi.fn(async () => 'hash-after-fix') }));

const { continueCertificationLoop, startCertificationReview } = await import('./certification-loop');

const ORG = '00000000-0000-4000-8000-00000000000b';
const MEMBER = 'u-member';
const ADMIN = 'u-admin';
/** A fix round that changed the dashboard: the loop starts the next review. */
const fixedReview = { id: 'rev-1', dashboardId: 'd-1', loopId: 'loop-1', loopStopReason: null, contentHash: 'hash-before-fix', round: 0, requestedBy: MEMBER };

beforeEach(() => {
  h.runs.length = 0;
  h.selects = {};
});

describe("a certification loop's acting user", () => {
  it('is recorded on the review an admin starts while impersonating, the run still the member\'s', async () => {
    h.selects.sessions = [[{ userId: 'owner-1' }]];
    await startCertificationReview({ sessionId: 's-1', orgId: ORG, dashboardId: 'd-1', userId: MEMBER, actingUserId: ADMIN });
    expect(h.runs).toEqual([expect.objectContaining({ userId: MEMBER, actingUserId: ADMIN })]);
  });

  it('is unset on a review nobody impersonated', async () => {
    h.selects.sessions = [[{ userId: 'owner-1' }]];
    await startCertificationReview({ sessionId: 's-1', orgId: ORG, dashboardId: 'd-1', userId: MEMBER });
    expect(h.runs).toEqual([expect.objectContaining({ userId: MEMBER, actingUserId: null })]);
  });

  it("carries over from the finished step's run to the next step the loop starts", async () => {
    h.selects.runs = [[{ status: 'completed', actingUserId: ADMIN }], []];
    h.selects.dashboard_certification_reviews = [[], [fixedReview]];
    h.selects.profiles = [[{ email: 'member@acme.com' }]];
    h.selects.sessions = [[{ userId: 'owner-1' }]];
    await continueCertificationLoop('fix-run-1', 's-1', ORG);
    expect(h.runs).toEqual([expect.objectContaining({ userId: MEMBER, actingUserId: ADMIN })]);
  });

  it("stays unset when nobody impersonated the finished step's run", async () => {
    h.selects.runs = [[{ status: 'completed', actingUserId: null }], []];
    h.selects.dashboard_certification_reviews = [[], [fixedReview]];
    h.selects.profiles = [[{ email: 'member@acme.com' }]];
    h.selects.sessions = [[{ userId: 'owner-1' }]];
    await continueCertificationLoop('fix-run-1', 's-1', ORG);
    expect(h.runs).toEqual([expect.objectContaining({ userId: MEMBER, actingUserId: null })]);
  });
});
