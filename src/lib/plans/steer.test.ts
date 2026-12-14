import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * steerPlanRevision: a user's plan edit goes into the session's running run
 * as a steer, under the steer route's rules. The DB is mocked: each select
 * resolves to the next queued rows; inserts are recorded.
 */

const selects: unknown[][] = [];
const inserted: Record<string, unknown>[] = [];
function chain(): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(selects.shift() ?? []);
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({
  db: {
    select: () => chain(),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ id: 'steer-1' }] };
      },
    }),
  },
}));
const withdrawPendingSteer = vi.fn();
vi.mock('@/lib/agent/run-steering', () => ({ withdrawPendingSteer, PLAN_REVISION_STEER: 'plan_revision' }));

const { steerPlanRevision, planRevisionText, planVersionInSteer } = await import('./steer');

const RUN = { id: 'run-1', userId: 'u1', actingUserId: null, messageId: 'trigger' };

beforeEach(() => {
  selects.length = 0;
  inserted.length = 0;
  withdrawPendingSteer.mockReset().mockResolvedValue(true);
});

describe('steerPlanRevision', () => {
  it('posts a pending steer into the editor own running run', async () => {
    selects.push([RUN], [{ metadata: null }], [{ id: 'run-1' }]);
    expect(await steerPlanRevision('s1', 'org-a', 'u1', null, 'The user revised the plan')).toBe('steer-1');
    expect(inserted).toEqual([
      {
        sessionId: 's1',
        role: 'user',
        content: 'The user revised the plan',
        metadata: { steer: { runId: 'run-1', status: 'pending', kind: 'plan_revision' } },
        createdByUserId: 'u1',
        actingUserId: null,
      },
    ]);
  });

  // The run's audit events name its acting user, so a steer from another real sender would act under their name.
  it("does not steer a run whose real sender is another: an impersonating admin's edit into the member's run, or the reverse", async () => {
    selects.push([RUN]);
    expect(await steerPlanRevision('s1', 'org-a', 'u1', 'admin-1', 'x')).toBeNull();
    selects.push([{ ...RUN, actingUserId: 'admin-1' }]);
    expect(await steerPlanRevision('s1', 'org-a', 'u1', null, 'x')).toBeNull();
    expect(inserted).toEqual([]);
  });

  it('records the impersonating admin on a steer into the run they started', async () => {
    selects.push([{ ...RUN, actingUserId: 'admin-1' }], [{ metadata: null }], [{ id: 'run-1' }]);
    expect(await steerPlanRevision('s1', 'org-a', 'u1', 'admin-1', 'x')).toBe('steer-1');
    expect(inserted[0]).toMatchObject({ createdByUserId: 'u1', actingUserId: 'admin-1' });
  });

  it('does nothing without a running run', async () => {
    expect(await steerPlanRevision('s1', 'org-a', 'u1', null, 'x')).toBeNull();
    expect(inserted).toEqual([]);
  });

  it("does not steer someone else's run: only its starter may", async () => {
    selects.push([{ ...RUN, userId: 'someone-else' }]);
    expect(await steerPlanRevision('s1', 'org-a', 'u1', null, 'x')).toBeNull();
    expect(inserted).toEqual([]);
  });

  it('does not steer a certification run', async () => {
    selects.push([RUN], [{ metadata: { certification_review: true } }]);
    expect(await steerPlanRevision('s1', 'org-a', 'u1', null, 'x')).toBeNull();
    expect(inserted).toEqual([]);
  });

  it('takes the steer back when the run ended in between', async () => {
    selects.push([RUN], [{ metadata: null }], []);
    expect(await steerPlanRevision('s1', 'org-a', 'u1', null, 'x')).toBeNull();
    expect(withdrawPendingSteer).toHaveBeenCalledWith('steer-1', 'run-1', 's1');
  });
});

describe('planRevisionText', () => {
  it('says what changed and restates the plan', () => {
    const base = {
      id: 'p1',
      sessionId: 's1',
      purpose: 'Why?',
      steps: [{ id: 's1', title: 'a', status: 'pending' as const }],
      version: 1,
      updatedBy: 'agent',
      updatedAt: '',
    };
    const text = planRevisionText(base, { ...base, version: 2, steps: [{ id: 's1', title: 'a', status: 'skipped' }] });
    expect(text).toBe('The user revised the plan: Marked s1 skipped.\nWork from this version:\nPurpose: Why?\nProgress: 1/1 (v2; [ ] pending, [~] in progress, [x] done, [-] skipped)\n[-] s1: a');
  });
});

describe('planVersionInSteer', () => {
  it('reads the version a plan-edit steer showed the agent, and ignores other steers', () => {
    const base = { id: 'p1', sessionId: 's1', purpose: 'Why?', steps: [{ id: 's1', title: 'a', status: 'pending' as const }], version: 6, updatedBy: 'u1', updatedAt: '' };
    expect(planVersionInSteer(planRevisionText({ ...base, version: 5 }, base))).toBe(6);
    expect(planVersionInSteer('Also break it down by region (v3; please)')).toBeNull();
  });
});
