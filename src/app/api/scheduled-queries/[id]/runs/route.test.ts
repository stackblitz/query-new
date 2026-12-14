import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/scheduled-queries/[id]/runs: each run says whether its result, and a report run's check result, was cut at
 * the row cap, read off the notes stored in its error (storedTruncation), so the history says "more than" the count
 * it stored. The DB is mocked.
 */

/** db.select() results in call order: the ownership check, then the runs. */
let selects: unknown[][] = [];
function chain(rows: unknown[]): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(rows);
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({ db: { select: () => chain(selects.shift() ?? []) } }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: 'u-1', email: 'sam@acme.com' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => 'org-1' }));

const { GET } = await import('./route');
const { CHECK_RESULT_TRUNCATED_NOTE, RESULT_TRUNCATED_NOTE } = await import('@/lib/scheduler/truncated-run');
const { REPORT_SKIPPED_PREFIX } = await import('@/lib/scheduler/report-mode');

const list = async () => {
  const res = await GET(new NextRequest('http://localhost/api/scheduled-queries/sq-1/runs'), { params: Promise.resolve({ id: 'sq-1' }) });
  return (await res.json()) as { runs: Record<string, unknown>[] };
};

beforeEach(() => {
  selects = [];
});

describe('GET /api/scheduled-queries/[id]/runs', () => {
  it("says which runs were cut at the row cap, from the notes each stored", async () => {
    const run = (id: string, status: string, error: string | null) => ({ id, status, error, resultRowCount: 100_000, checkLabel: 'Check 1' });
    selects = [
      [{ id: 'sq-1' }],
      [
        run('cut', 'completed', RESULT_TRUNCATED_NOTE),
        run('check-cut', 'completed', `${CHECK_RESULT_TRUNCATED_NOTE} ${RESULT_TRUNCATED_NOTE}`),
        run('skipped-and-cut', 'completed', `${REPORT_SKIPPED_PREFIX}Your organization has run 1,000 warehouse queries in the last hour. ${RESULT_TRUNCATED_NOTE}`),
        run('whole', 'completed', null),
        // A failed run's error is its failure, never a note.
        run('failed', 'failed', RESULT_TRUNCATED_NOTE),
      ],
    ];

    const { runs } = await list();

    expect(runs.map(({ id, resultTruncated, checkResultTruncated }) => ({ id, resultTruncated, checkResultTruncated }))).toEqual([
      { id: 'cut', resultTruncated: true, checkResultTruncated: false },
      { id: 'check-cut', resultTruncated: true, checkResultTruncated: true },
      { id: 'skipped-and-cut', resultTruncated: true, checkResultTruncated: false },
      { id: 'whole', resultTruncated: false, checkResultTruncated: false },
      { id: 'failed', resultTruncated: false, checkResultTruncated: false },
    ]);
    // The stored row and its check label come back as they were.
    expect(runs[0]).toMatchObject({ resultRowCount: 100_000, error: RESULT_TRUNCATED_NOTE, checkLabel: 'Check 1' });
  });

  it("returns no runs of a schedule that isn't the user's", async () => {
    selects = [[]];
    const res = await GET(new NextRequest('http://localhost/api/scheduled-queries/sq-1/runs'), { params: Promise.resolve({ id: 'sq-1' }) });
    expect(res.status).toBe(404);
  });
});
