import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The running run's checkpoint (runStopReason, polled every 2s): a run whose
 * row is gone, because its conversation was deleted and cascaded it away, stops
 * like a cancelled one. The DB is mocked: the select resolves to the
 * queued rows. Against Postgres: src/lib/sessions/session-delete-runs.db.test.ts.
 */

const rows: unknown[][] = [];
// The org scope each read ran in.
const scopes: unknown[] = [];
vi.mock('@/lib/db', () => {
  const chain: object = new Proxy(() => chain, {
    get: (_t, prop) =>
      prop === 'then'
        ? (resolve: (v: unknown) => void) =>
            void import('@/lib/db/org-context').then(({ currentOrg }) => {
              scopes.push(currentOrg());
              resolve(rows.shift() ?? []);
            })
        : chain,
  });
  return { db: chain, getPool: () => ({}) };
});

const { runStopReason } = await import('./run');

beforeEach(() => {
  rows.length = 0;
  scopes.length = 0;
});

describe('runStopReason', () => {
  it('stops a run whose row is gone (its conversation was deleted)', async () => {
    rows.push([]);
    const { runWithOrg } = await import('@/lib/db/org-context');
    expect(await runWithOrg('other-org', () => runStopReason('r1', 'org'))).toBe('deleted');
    // Missing, not out of the caller's scope: the read spans orgs (the query still filters by the run's).
    expect(scopes).toEqual([{ crossOrg: expect.any(String) }]);
  });

  it('stops a cancelled run, and one whose org is no longer active', async () => {
    rows.push([{ status: 'cancelled', orgActive: true }], [{ status: 'running', orgActive: false }]);
    expect(await runStopReason('r1', 'org')).toBe('cancelled');
    expect(await runStopReason('r1', 'org')).toBe('org_inactive');
  });

  it('stops a run the stale-run sweep failed while its process still ran, so it never runs beside the run started behind it', async () => {
    rows.push([{ status: 'failed', orgActive: true }]);
    expect(await runStopReason('r1', 'org')).toBe('swept');
  });

  it('lets a running run of an active org go on', async () => {
    rows.push([{ status: 'running', orgActive: true }]);
    expect(await runStopReason('r1', 'org')).toBeNull();
  });
});
