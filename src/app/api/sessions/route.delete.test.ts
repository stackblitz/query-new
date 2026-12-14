import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * DELETE /api/sessions stops the conversation's active runs before deleting it,
 * and touches nothing it may not delete. The DB is mocked: each
 * select resolves to the next queued rows, or []; every call is logged in order.
 */

const selectResults: unknown[][] = [];
const calls: string[] = [];
function chain(): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(selectResults.shift() ?? []);
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      calls.push('select');
      return chain();
    },
    delete: () => {
      calls.push('delete');
      return chain();
    },
  },
}));
const getAuthenticatedUser = vi.hoisted(() => vi.fn<() => Promise<{ id: string; email: string } | null>>());
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser }));
const cancelSessionRuns = vi.hoisted(() => vi.fn(async (_sessionId: string, _orgId: string) => {
  calls.push('cancel');
  return ['r1'];
}));
vi.mock('@/lib/agent/run-cancel', () => ({ cancelSessionRuns }));

const { DELETE } = await import('@/app/api/sessions/route');
const del = (query: string) => DELETE(new NextRequest(`http://localhost/api/sessions${query}`, { method: 'DELETE' }));

beforeEach(() => {
  selectResults.length = 0;
  calls.length = 0;
  cancelSessionRuns.mockClear();
  getAuthenticatedUser.mockResolvedValue({ id: 'u', email: 'u@example.com' });
});

describe('DELETE /api/sessions', () => {
  it("cancels the owner's conversation's active runs, then deletes it", async () => {
    selectResults.push([{ id: 's1' }]);

    const res = await del('?id=s1');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(cancelSessionRuns).toHaveBeenCalledWith('s1', SINGLE_ORG_ID);
    expect(calls).toEqual(['select', 'cancel', 'delete']);
  });

  it("cancels and deletes nothing for a conversation that isn't the user's (or doesn't exist)", async () => {
    const res = await del('?id=someone-elses');

    expect(res.status).toBe(200);
    expect(cancelSessionRuns).not.toHaveBeenCalled();
    expect(calls).toEqual(['select']);
  });

  it("refuses a paper's session: deleting it would delete the paper, unaudited", async () => {
    selectResults.push([{ id: 's1', paperId: 'p1' }]);

    const res = await del('?id=s1');

    expect(res.status).toBe(409);
    expect(cancelSessionRuns).not.toHaveBeenCalled();
    expect(calls).toEqual(['select']);
  });

  it('400s without an id and 401s signed out, before any DB call', async () => {
    expect((await del('')).status).toBe(400);
    getAuthenticatedUser.mockResolvedValue(null);
    expect((await del('?id=s1')).status).toBe(401);
    expect(calls).toEqual([]);
  });
});
