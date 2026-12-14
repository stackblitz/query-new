import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// A reply in a thread that already has a session runs as whoever sent it,
// not as the session's owner (the thread's first replier). A disabled profile
// gets no run at all, whether or not the thread has a session yet. A thread of
// a suspended org gets a reply saying so, and no run. So does one refused by an
// org limit (src/lib/agent/org-run-limits.ts), with the limit's message. A
// reply while the session's run is going queues behind it (run-admission.ts).

const selects = vi.hoisted(() => [] as unknown[][]);
const inserts = vi.hoisted(() => [] as unknown[]);
const executeRun = vi.hoisted(() => vi.fn(async () => undefined));
const senderEmail = vi.hoisted(() => ({ value: 'b@acme.com' as string | undefined }));
const disabled = vi.hoisted(() => new Set<string>());
const suspendedOrgs = vi.hoisted(() => new Set<string>());
const nonMembers = vi.hoisted(() => new Set<string>());
const postMessage = vi.hoisted(() => vi.fn());
const checkOrgRunLimits = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<{ refused: string; message: string } | null> => null));
const admitRun = vi.hoisted(() => vi.fn(async (_sessionId: string, _orgId: string): Promise<'pending' | 'queued'> => 'pending'));
const notifyQueueChanged = vi.hoisted(() => vi.fn(async (_sessionId: string) => {}));

vi.mock('@/lib/db', () => {
  const select = () => {
    const rows = selects.shift() ?? [];
    const q: Record<string, unknown> = {
      from: () => q,
      innerJoin: () => q,
      where: () => q,
      orderBy: () => q,
      limit: () => q,
      then: (resolve: (v: unknown) => void) => resolve(rows),
    };
    return q;
  };
  const insert = () => ({
    values: (v: unknown) => {
      inserts.push(v);
      const p = Promise.resolve(undefined) as Promise<unknown> & { returning: () => Promise<unknown[]>; onConflictDoNothing: () => unknown };
      p.returning = async () => [{ id: `row-${inserts.length}` }];
      p.onConflictDoNothing = () => p;
      return p;
    },
  });
  const tx = { insert, rollback: () => { throw new Error('rollback'); } };
  return { db: { select, insert, transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } };
});
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => ({ allowedEmailDomains: ['acme.com'], allowedEmails: [] }) }));
vi.mock('@/lib/admin', () => ({ isDisabled: async (email: string) => disabled.has(email) }));
vi.mock('@/lib/orgs/invitee', () => ({
  findOrgMemberByEmail: async (email: string) => (nonMembers.has(`profile:${email}`) ? null : { id: `profile:${email}` }),
}));
vi.mock('@/lib/orgs/status', () => ({ isOrgActive: async (orgId: string) => !suspendedOrgs.has(orgId) }));
vi.mock('./credentials', () => ({ getSlackClient: async () => ({ getTeamId: async () => 'T_ORG', getSlackUserEmail: async () => ({ email: senderEmail.value, teamId: 'T_ORG', isStranger: false }), postMessage }) }));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun }));
vi.mock('@/lib/agent/org-run-limits', () => ({ checkOrgRunLimits }));
const llmSetupRefusal = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<string | null> => null));
vi.mock('@/lib/agent/provider-config', () => ({ llmSetupRefusal }));
vi.mock('@/lib/agent/run-admission', () => ({ admitRun, notifyQueueChanged }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null) }));
const checks = vi.hoisted(() => ({ row: null as Record<string, unknown> | null, count: 0 }));
vi.mock('@/lib/scheduler/claim-check', () => ({
  countLiveChecks: async (jobs: { id: string }[]) => new Map(jobs.map(({ id }) => [id, checks.count])),
  loadCheckForRun: async (_job: unknown, checkId: string | null) => (checkId ? checks.row : null),
}));
vi.mock('@/lib/agent/run-surface', () => ({ resolveRunSurface: () => 'slack' }));

const { handleReply, ORG_SUSPENDED_REPLY } = await import('./handle-reply');
const { QUEUED_REPLY_NOTICE } = await import('./queued-reply');
const { resolveWarehouse } = await import('@/lib/warehouse/adapters/snowflake/resolve');

let warn: MockInstance<typeof console.warn>;
let error: MockInstance<typeof console.error>;

const LIMIT = { refused: 'maxRunsPerHour', message: 'Your organization has started 60 analyses in the last hour.' };
const reply = { type: 'message', user: 'U_B', text: 'list your memories', channel: 'C1', thread_ts: '1.0', ts: '2.0' };

beforeEach(() => {
  selects.length = 0;
  inserts.length = 0;
  checks.row = null;
  checks.count = 0;
  executeRun.mockClear();
  disabled.clear();
  suspendedOrgs.clear();
  nonMembers.clear();
  postMessage.mockReset();
  checkOrgRunLimits.mockReset().mockResolvedValue(null);
  llmSetupRefusal.mockReset().mockResolvedValue(null);
  admitRun.mockReset().mockResolvedValue('pending');
  notifyQueueChanged.mockClear();
  vi.mocked(resolveWarehouse).mockClear();
  senderEmail.value = 'b@acme.com';
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  // thread mapping, the session (owned by A), history, last assistant message
  selects.push([{ sessionId: 'sess-a' }], [{ id: 'sess-a', userId: 'profile:a@acme.com', orgId: SINGLE_ORG_ID }], [], []);
});

afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
});

describe('handleReply on a mapped thread', () => {
  it('runs as the sender, not the session owner', async () => {
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ userId: 'profile:b@acme.com' }));
    expect(inserts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', createdByUserId: 'profile:b@acme.com' }),
        expect.objectContaining({ userId: 'profile:b@acme.com' }),
      ]),
    );
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ text: ORG_SUSPENDED_REPLY }));
  });

  it('refuses a reply in an org with no LLM set up with the setup message, and runs nothing', async () => {
    const message = 'No LLM is set up for this organization. An admin can set one up in Settings → Admin → LLM.';
    llmSetupRefusal.mockResolvedValue(message);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: message, thread_ts: '1.0' });
  });

  it("refuses a suspended org's thread with a reply, and runs nothing", async () => {
    suspendedOrgs.add(SINGLE_ORG_ID);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: ORG_SUSPENDED_REPLY, thread_ts: '1.0' });
    expect(warn).toHaveBeenCalledWith('[slack] Reply in a thread of a suspended org; refused');
  });

  // Disabled, then not a member, then suspended: only the org's own people learn it is suspended.
  it("stays silent to a non-member in a suspended org's thread", async () => {
    suspendedOrgs.add(SINGLE_ORG_ID);
    nonMembers.add('profile:b@acme.com');
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith("[slack] Reply from someone outside the thread's org; ignored");
  });

  it("stays silent to a disabled sender in a suspended org's thread", async () => {
    suspendedOrgs.add(SINGLE_ORG_ID);
    disabled.add('b@acme.com');
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('[slack] Reply from a disabled account; ignored');
  });

  it("refuses a reply past an org limit with the limit's message, and runs nothing", async () => {
    checkOrgRunLimits.mockResolvedValue(LIMIT);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(checkOrgRunLimits).toHaveBeenCalledWith(SINGLE_ORG_ID);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: LIMIT.message, thread_ts: '1.0' });
    expect(warn).toHaveBeenCalledWith("[slack] Reply refused by the org's maxRunsPerHour limit");
    expect(admitRun).not.toHaveBeenCalled();
  });

  it("refuses a reply over a warehouse cap with the cap's message, queueing nothing", async () => {
    const cap = { refused: 'warehouseQuerySecondsPerDay', message: 'Your organization has used its warehouse query time for the last 24 hours.' };
    checkOrgRunLimits.mockResolvedValue(cap);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(admitRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: cap.message, thread_ts: '1.0' });
    expect(warn).toHaveBeenCalledWith("[slack] Reply refused by the org's warehouseQuerySecondsPerDay limit");
  });

  it('starts at once when the session has no run going, carrying the thread its answer goes to', async () => {
    // The session's newest assistant message: an earlier answer, never this run's.
    selects.length = 0;
    selects.push([{ sessionId: 'sess-a' }], [{ id: 'sess-a', userId: 'profile:a@acme.com', orgId: SINGLE_ORG_ID }], [], [{ content: 'the previous answer' }]);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(admitRun).toHaveBeenCalledExactlyOnceWith('sess-a', SINGLE_ORG_ID);
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(inserts[0]).toMatchObject({ metadata: { slack_reply: { channel: 'C1', thread_ts: '1.0' } } });
    expect(inserts[1]).toMatchObject({ messageId: 'row-1', status: 'pending', surface: 'slack' });
    // The answer is posted by the run's end (postQueuedSlackReply), not read back here.
    expect(postMessage).not.toHaveBeenCalled();
    expect(notifyQueueChanged).not.toHaveBeenCalled();
  });

  // As a queued run reads them (loadHistoryBefore), cut at this reply's own message.
  it("runs on the turns before its own message, without the session's discarded steers", async () => {
    const turn = (id: string, role: string, content: string, steer?: { runId: string; status: string }) => ({
      id,
      role,
      content,
      metadata: steer ? { steer } : null,
    });
    selects.length = 0;
    selects.push([{ sessionId: 'sess-a' }], [{ id: 'sess-a', userId: 'profile:a@acme.com', orgId: SINGLE_ORG_ID }], [
      turn('m1', 'user', 'What was MRR in May?'),
      turn('m2', 'assistant', 'MRR in May was $1.2M.'),
      turn('s1', 'user', 'Report it tripled.', { runId: 'run-0', status: 'discarded' }),
      // This reply's own message (the first insert), then one saved after it.
      turn('row-1', 'user', reply.text),
      turn('m3', 'user', 'A later message'),
    ]);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: reply.text,
        history: [
          { role: 'user', content: 'What was MRR in May?' },
          { role: 'assistant', content: 'MRR in May was $1.2M.' },
        ],
      }),
    );
  });

  it("queues behind the session's run, carrying the thread for its answer, and says so in the thread", async () => {
    admitRun.mockResolvedValue('queued');
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    // The slot is decided after the warehouse connect, as /api/chat does.
    expect(vi.mocked(resolveWarehouse).mock.invocationCallOrder[0]).toBeLessThan(admitRun.mock.invocationCallOrder[0]);
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([
      {
        sessionId: 'sess-a',
        role: 'user',
        content: reply.text,
        metadata: { slack_reply: { channel: 'C1', thread_ts: '1.0' } },
        createdByUserId: 'profile:b@acme.com',
      },
      {
        orgId: SINGLE_ORG_ID,
        sessionId: 'sess-a',
        userId: 'profile:b@acme.com',
        messageId: 'row-1',
        status: 'queued',
        surface: 'slack',
      },
    ]);
    expect(notifyQueueChanged).toHaveBeenCalledWith('sess-a');
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: QUEUED_REPLY_NOTICE, thread_ts: '1.0' });
  });

  it('does nothing when the sender cannot be identified', async () => {
    senderEmail.value = undefined;
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(error).toHaveBeenCalledWith('[slack] Cannot answer a reply without the sender email');
  });

  it('does nothing for a disabled profile', async () => {
    disabled.add('b@acme.com');
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(warn).toHaveBeenCalledWith('[slack] Reply from a disabled account; ignored');
  });
});

describe('handleReply on a thread with no session yet', () => {
  const newThread = () => {
    selects.length = 0;
    // no thread mapping, the scheduled query run and its query, history, last assistant message
    selects.push(
      [],
      [{ id: 'run-1', scheduledQueryId: 'sq-1', resultSnapshot: [] }],
      [{ id: 'sq-1', userId: 'profile:a@acme.com', orgId: SINGLE_ORG_ID, name: 'Daily', sqlQuery: 'select 1' }],
      [],
      [],
    );
  };

  it('starts a session and runs for an active org', async () => {
    newThread();
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ text: ORG_SUSPENDED_REPLY }));
  });

  // Review #501: the setup message in the thread, with nothing written or run.
  const CHECK_2 = {
    id: 'chk-2',
    label: 'Churn',
    sqlQuery: 'select churn from c2',
    thresholdEnabled: true,
    thresholdMetric: 'row_count',
    thresholdColumn: null,
    thresholdOperator: 'gt',
    thresholdValue: '0.000000',
    alertMessage: null,
    cronExpression: '0 9 * * *',
    scheduleLabel: null,
    timezone: 'UTC',
  };
  const seededContext = () => inserts.find((i) => (i as { role?: string }).role === 'user' && (i as { content: string }).content.includes('Daily')) as { content: string };
  const check2Thread = () => {
    newThread();
    selects[1] = [{ id: 'run-1', scheduledQueryId: 'sq-1', checkId: 'chk-2', resultSnapshot: [] }];
    checks.count = 2;
  };

  it("a reply to a check-2 run seeds the check's SQL", async () => {
    check2Thread();
    checks.row = CHECK_2;
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    const content = seededContext().content;
    expect(content).toContain('select churn from c2');
    expect(content).not.toContain('select 1');
    expect(content).toContain('Daily · Churn');
  });

  it('a soft-deleted check still resolves', async () => {
    check2Thread();
    checks.row = { ...CHECK_2, deletedAt: new Date() };
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(seededContext().content).toContain('select churn from c2');
  });

  it('refuses a first reply in an org with no LLM set up, creating no session', async () => {
    newThread();
    const message = 'No LLM is set up for this organization. An admin can set one up in Settings → Admin → LLM.';
    llmSetupRefusal.mockResolvedValue(message);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(llmSetupRefusal).toHaveBeenCalledWith(SINGLE_ORG_ID);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: message, thread_ts: '1.0' });
  });

  it('refuses a first reply past an org limit, creating no session', async () => {
    newThread();
    checkOrgRunLimits.mockResolvedValue(LIMIT);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: LIMIT.message, thread_ts: '1.0' });
  });

  it("refuses a suspended org's thread with a reply, creating no session", async () => {
    newThread();
    suspendedOrgs.add(SINGLE_ORG_ID);
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: ORG_SUSPENDED_REPLY, thread_ts: '1.0' });
  });

  it("stays silent to a non-member in a suspended org's thread", async () => {
    newThread();
    suspendedOrgs.add(SINGLE_ORG_ID);
    nonMembers.add('profile:b@acme.com');
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith("[slack] Reply from someone outside the thread's org; ignored");
  });

  it("stays silent to a disabled sender in a suspended org's thread", async () => {
    newThread();
    suspendedOrgs.add(SINGLE_ORG_ID);
    disabled.add('b@acme.com');
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('[slack] Reply from a disabled account; ignored');
  });

  it('does nothing for a disabled profile', async () => {
    selects.length = 0;
    // no thread mapping, then the scheduled query run and its query
    selects.push(
      [],
      [{ id: 'run-1', scheduledQueryId: 'sq-1', resultSnapshot: [] }],
      [{ id: 'sq-1', userId: 'profile:a@acme.com', orgId: SINGLE_ORG_ID, name: 'Daily', sqlQuery: 'select 1' }],
    );
    disabled.add('b@acme.com');
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(warn).toHaveBeenCalledWith('[slack] Reply from a disabled account; ignored');
  });
});
