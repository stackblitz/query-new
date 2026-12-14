import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * POST /api/scheduled-queries/[id]/run: the owner check runs before the
 * response, so a run its owner can't make is refused instead of reported as
 * started, and nothing is launched. The DB is mocked; the owner check is the
 * real one, its condition rendered by Drizzle's dialect.
 */

const USER_ID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '00000000-0000-0000-0000-0000000000aa';
const SQ_ID = '44444444-4444-4444-8444-444444444444';
const CHECK_A = '55555555-5555-4555-8555-555555555555';
const CHECK_B = '66666666-6666-4666-8666-666666666666';

const dialect = new PgDialect();
/** Results of db.select() in call order: the schedule, its owner, then its live checks. An Error is thrown. */
let selects: (unknown[] | Error)[] = [];
let selectWheres: string[] = [];
let selectParams: unknown[][] = [];
let joinParams: unknown[] = [];

const where = (cond: SQL) => {
  const query = dialect.sqlToQuery(cond);
  selectWheres.push(query.sql);
  selectParams.push(query.params);
  const next = selects.shift();
  const result = next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  result.catch(() => {});
  return Object.assign(result, { orderBy: () => result });
};

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where,
        innerJoin: (_table: unknown, on: SQL) => {
          joinParams = dialect.sqlToQuery(on).params;
          return { where };
        },
      }),
    }),
  },
  getLockPool: () => ({}),
}));
vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: USER_ID, email: 'test@example.com' })),
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG_ID) }));
const executeCheck = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('@/lib/scheduler/execute-scheduled-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/scheduler/execute-scheduled-query')>()),
  executeCheck,
}));
const takeLock = async (_pool: unknown, _name: string, fn: () => Promise<unknown>, onLockResult?: (acquired: boolean) => void) => {
  onLockResult?.(true);
  return { acquired: true, result: await fn() };
};
const busyLock = async (_pool: unknown, _name: string, _fn: () => Promise<unknown>, onLockResult?: (acquired: boolean) => void) => {
  onLockResult?.(false);
  return { acquired: false };
};
const withAdvisoryLock = vi.hoisted(() => vi.fn());
const withCheckAdmission = vi.hoisted(() => vi.fn((orgId: string, _ownerId: string, checkId: string, fn: () => Promise<unknown>, onResult?: (acquired: boolean) => void) => withAdvisoryLock(orgId, `scheduler:check:${checkId}`, fn, onResult)));
vi.mock('@/lib/scheduler/check-admission', () => ({ withCheckAdmission }));
vi.mock('@/lib/slack/send-run-result', () => ({ sendRunToSlack: vi.fn(async () => undefined) }));
// The deployment org's sign-in policy, unreadable here: ORG_ID is another org.
const getAuthSettings = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<never> => { throw new Error('Sign-in settings unavailable'); }));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings }));

const { POST } = await import('./route');

const run = () =>
  POST(new NextRequest(`http://localhost/api/scheduled-queries/${SQ_ID}/run`, { method: 'POST' }), {
    params: Promise.resolve({ id: SQ_ID }),
  });

beforeEach(() => {
  selects = [];
  selectWheres = [];
  selectParams = [];
  joinParams = [];
  executeCheck.mockClear();
  withCheckAdmission.mockClear();
  withAdvisoryLock.mockReset().mockImplementation(takeLock);
});

describe('POST /api/scheduled-queries/[id]/run', () => {
  it('429s repeated run-now requests within the check cooldown', async () => {
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A, lastRunAt: new Date() }]];
    const res = await run();
    expect(res.status).toBe(429);
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(executeCheck).not.toHaveBeenCalled();
  });

  it('uses shared admission and refuses when scheduled work has used the org share', async () => {
    withAdvisoryLock.mockImplementation(busyLock);
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A }]];
    expect((await run()).status).toBe(409);
    expect(withAdvisoryLock).toHaveBeenCalledWith(ORG_ID, `scheduler:check:${CHECK_A}`, expect.any(Function), expect.any(Function));
    // Counted against the schedule's owner, the caller, across their orgs.
    expect(withCheckAdmission).toHaveBeenCalledWith(ORG_ID, USER_ID, CHECK_A, expect.any(Function), expect.any(Function));
    expect(executeCheck).not.toHaveBeenCalled();
  });

  it.each([
    ['a disabled owner', '"app"."profiles"."disabled_at" is null'],
    ['a removed owner', '"app"."profiles"."removed_at" is null'],
    ['a suspended org', '"app"."organizations"."status" = '],
    ['an owner no longer a member of the org', 'exists (select 1 from "app"."org_memberships"'],
  ])('refuses %s with 409 and launches nothing', async (_name, condition) => {
    selects = [[{ id: SQ_ID }], []];
    const res = await run();
    expect(res.status).toBe(409);
    expect(await res.json()).not.toHaveProperty('started');
    expect(selectWheres[1]).toContain(condition);
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(executeCheck).not.toHaveBeenCalled();
  });

  it('fails closed with 500 on an owner lookup error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    selects = [[{ id: SQ_ID }], new Error('connection terminated')];
    const res = await run();
    expect(res.status).toBe(500);
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(executeCheck).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('checks the caller in the request org, then starts the run', async () => {
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A }, { id: CHECK_B }]];
    const res = await run();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: true });
    expect(selectParams[1]).toContain(USER_ID);
    expect(joinParams).toEqual([ORG_ID]);
    // The job's live checks, in order, each under the scheduler's lock for it.
    expect(selectWheres[2]).toContain('"app"."scheduled_query_checks"."deleted_at" is null');
    expect(selectParams[2]).toContain(SQ_ID);
    await vi.waitFor(() => expect(executeCheck).toHaveBeenCalledTimes(2));
    expect(withAdvisoryLock.mock.calls.map((c) => c[1])).toEqual([`scheduler:check:${CHECK_A}`, `scheduler:check:${CHECK_B}`]);
    // Who clicked goes to query history as the acting user.
    expect(executeCheck.mock.calls).toEqual([[CHECK_A, ORG_ID, true, USER_ID], [CHECK_B, ORG_ID, true, USER_ID]]);
  });

  it("starts another org's run while the deployment's sign-in policy can't be read, without reading it", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A }]];
      const res = await run();
      expect(res.status).toBe(200);
      expect(getAuthSettings).not.toHaveBeenCalled();
      expect(executeCheck).toHaveBeenCalledWith(CHECK_A, ORG_ID, true, USER_ID);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('400s a schedule with no live checks, launching nothing', async () => {
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], []];
    const res = await run();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No active checks' });
    expect(withAdvisoryLock).not.toHaveBeenCalled();
  });

  it('starts when the first check is busy and the second is free', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    withAdvisoryLock.mockImplementationOnce(busyLock);
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A }, { id: CHECK_B }]];
    const res = await run();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: true });
    expect(executeCheck.mock.calls).toEqual([[CHECK_B, ORG_ID, true, USER_ID]]);
    expect(log).toHaveBeenCalledWith(`[run-now] check ${CHECK_A} of scheduled query ${SQ_ID} is already running, skipped`);
  });

  it('409s when every check is busy', async () => {
    withAdvisoryLock.mockImplementation(busyLock);
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A }, { id: CHECK_B }]];
    const res = await run();
    expect(res.status).toBe(409);
    expect(executeCheck).not.toHaveBeenCalled();
  });

  it('500s when a lock attempt rejects after an earlier one was busy', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    withAdvisoryLock.mockImplementationOnce(busyLock).mockImplementationOnce(async () => { throw new Error('pool exhausted'); });
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A }, { id: CHECK_B }]];
    const res = await run();
    expect(res.status).toBe(500);
    expect(executeCheck).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('500s when the first lock attempt rejects, and runs no later check', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    withAdvisoryLock.mockImplementationOnce(async () => { throw new Error('pool exhausted'); });
    selects = [[{ id: SQ_ID }], [{ id: USER_ID }], [{ id: CHECK_A }, { id: CHECK_B }]];
    const res = await run();
    expect(res.status).toBe(500);
    await new Promise((r) => setTimeout(r, 20));
    expect(withAdvisoryLock).toHaveBeenCalledTimes(1);
    expect(executeCheck).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('404s a schedule the caller does not own, before any owner check', async () => {
    selects = [[]];
    const res = await run();
    expect(res.status).toBe(404);
    expect(selectWheres).toHaveLength(1);
    expect(withAdvisoryLock).not.toHaveBeenCalled();
  });
});
