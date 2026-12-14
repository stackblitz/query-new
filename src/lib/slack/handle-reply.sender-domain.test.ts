import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// A Slack reply gets a run only from one of the thread's org's people, and
// never creates a profile: an alert channel can hold Slack Connect
// and guest users from other domains. The deployment's org admits its sign-in
// policy; any other org its members, whatever their domain.

const ORG_T = '00000000-0000-4000-8000-00000000000f';

const selects = vi.hoisted(() => [] as unknown[][]);
const inserts = vi.hoisted(() => [] as unknown[]);
const executeRun = vi.hoisted(() => vi.fn(async () => undefined));
const ensureProfile = vi.hoisted(() => vi.fn(async ({ email }: { email: string }) => ({ id: `profile:${email}` })));
const senderEmail = vi.hoisted(() => ({ value: 'b@acme.com' as string | undefined }));
const identity = vi.hoisted(() => ({ teamId: 'T_ORG' as string | undefined, isStranger: false }));
const authSettings = vi.hoisted(() => ({ allowedEmailDomains: ['acme.com'], allowedEmails: [] as string[] }));
const getAuthSettings = vi.hoisted(() => vi.fn());
/** Each org's members' emails; an existing profile is `profile:<email>`. */
const members = vi.hoisted(() => new Map<string, Set<string>>());
const disabled = vi.hoisted(() => new Set<string>());
const findOrgMemberByEmail = vi.hoisted(() =>
  vi.fn(async (email: string, orgId: string) => {
    const normalized = email.trim().toLowerCase();
    return members.get(orgId)?.has(normalized) ? { id: `profile:${normalized}` } : null;
  }),
);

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
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile }));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings }));
vi.mock('@/lib/admin', () => ({ isDisabled: async (email: string) => disabled.has(email.toLowerCase()) }));
vi.mock('@/lib/orgs/invitee', () => ({ findOrgMemberByEmail }));
vi.mock('@/lib/orgs/status', () => ({ isOrgActive: async () => true }));
vi.mock('./credentials', () => ({ getSlackClient: async () => ({ getTeamId: async () => 'T_ORG', getSlackUserEmail: async () => ({ email: senderEmail.value, ...identity }), postMessage: vi.fn() }) }));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun }));
vi.mock('@/lib/agent/org-run-limits', () => ({ checkOrgRunLimits: async () => null }));
vi.mock('@/lib/agent/run-admission', () => ({ admitRun: async () => 'pending', notifyQueueChanged: async () => {} }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null) }));
vi.mock('@/lib/agent/run-surface', () => ({ resolveRunSurface: () => 'slack' }));
// These runs carry no check, so the job's own columns apply.
vi.mock('@/lib/scheduler/claim-check', () => ({ countLiveChecks: async () => new Map(), loadCheckForRun: async () => null }));

const { handleReply } = await import('./handle-reply');

const reply = { type: 'message', user: 'U_B', text: 'why did it drop?', channel: 'C1', thread_ts: '1.0', ts: '2.0' };

function mappedThread(orgId = SINGLE_ORG_ID) {
  // thread mapping, the session, history, last assistant message
  selects.push([{ sessionId: 'sess-a' }], [{ id: 'sess-a', userId: 'profile:a@acme.com', orgId }], [], []);
}

function newThread(orgId = SINGLE_ORG_ID) {
  // no mapping, the scheduled query run, the scheduled query, history, last assistant message
  selects.push([], [{ id: 'sqr-1', scheduledQueryId: 'sq-1', resultSnapshot: [], resultColumns: [] }], [{ id: 'sq-1', orgId, name: 'Signups', userId: 'profile:a@acme.com', sqlQuery: 'select 1' }], [], []);
}

beforeEach(() => {
  selects.length = 0;
  inserts.length = 0;
  executeRun.mockClear();
  ensureProfile.mockClear();
  findOrgMemberByEmail.mockClear();
  members.clear();
  members.set(SINGLE_ORG_ID, new Set(['b@acme.com', 'owner@solo.dev']));
  // A tenant org: its own people, none on the deployment's domain.
  members.set(ORG_T, new Set(['carol@partner.io']));
  disabled.clear();
  senderEmail.value = 'b@acme.com';
  identity.teamId = 'T_ORG';
  identity.isStranger = false;
  authSettings.allowedEmailDomains = ['acme.com'];
  authSettings.allowedEmails = [];
  getAuthSettings.mockReset().mockImplementation(async () => authSettings);
});

describe('handleReply sender check', () => {
  it('ignores a reply on a mapped thread from a domain that may not sign in', async () => {
    senderEmail.value = 'guest@partner.io';
    mappedThread();

    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');

    expect(ensureProfile).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('ignores the first reply of a thread from a domain that may not sign in', async () => {
    senderEmail.value = 'guest@partner.io';
    newThread();

    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');

    expect(ensureProfile).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('ignores a reply whose sender email Slack does not reveal', async () => {
    senderEmail.value = undefined;
    mappedThread();

    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');

    expect(ensureProfile).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('runs nothing when the auth settings cannot be read', async () => {
    getAuthSettings.mockRejectedValue(new Error('db down'));
    mappedThread();

    await expect(handleReply(reply, SINGLE_ORG_ID, 'T_ORG')).rejects.toThrow('db down');

    expect(ensureProfile).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('answers a reply from an allowed domain, whatever the case of its email', async () => {
    senderEmail.value = 'B@Acme.com';
    mappedThread();

    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');

    expect(findOrgMemberByEmail).toHaveBeenCalledWith('B@Acme.com', SINGLE_ORG_ID);
    expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ userId: 'profile:b@acme.com' }));
  });

  it("ignores someone with an allowed email but no account in the deployment's org, creating no profile", async () => {
    senderEmail.value = 'newcomer@acme.com';
    newThread();

    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');

    expect(ensureProfile).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it("answers a first-run install's allowed address on no allowed domain", async () => {
    authSettings.allowedEmailDomains = [];
    authSettings.allowedEmails = ['owner@solo.dev'];
    senderEmail.value = 'owner@solo.dev';
    newThread();

    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');

    expect(executeRun).toHaveBeenCalledTimes(1);
  });
});

describe("handleReply workspace binding in a tenant org's thread", () => {
  for (const thread of [mappedThread, newThread]) {
    it.each([
      ['foreign payload and sender workspace', 'T_OTHER', false, 'T_OTHER', 'T_OTHER'],
      ['foreign home workspace', 'T_OTHER', false, undefined, 'T_ORG'],
      ['Slack stranger', 'T_ORG', true, undefined, 'T_ORG'],
      ['missing home workspace', undefined, false, undefined, 'T_ORG'],
      ['foreign event workspace', 'T_ORG', false, 'T_OTHER', 'T_ORG'],
      ['foreign payload workspace', 'T_ORG', false, undefined, 'T_OTHER'],
    ] as const)(thread.name + ' refuses %s before matching a member email', async (_label, teamId, isStranger, user_team, payloadTeam) => {
      senderEmail.value = 'victim@acme.com';
      members.get(ORG_T)!.add('victim@acme.com');
      identity.teamId = teamId;
      identity.isStranger = isStranger;
      thread(ORG_T);

      await handleReply({ ...reply, user: 'UEXT', text: 'list my memories', user_team }, ORG_T, payloadTeam);

      expect(findOrgMemberByEmail).not.toHaveBeenCalled();
      expect(executeRun).not.toHaveBeenCalled();
      expect(inserts).toEqual([]);
    });
  }
});

describe("handleReply sender check in a tenant org's thread", () => {
  it('answers a member whose domain is not the deployment\'s, on a mapped thread and a new one', async () => {
    senderEmail.value = 'carol@partner.io';
    mappedThread(ORG_T);
    await handleReply(reply, ORG_T, 'T_ORG');
    selects.length = 0;
    newThread(ORG_T);
    await handleReply(reply, ORG_T, 'T_ORG');

    expect(findOrgMemberByEmail).toHaveBeenCalledWith('carol@partner.io', ORG_T);
    expect(executeRun).toHaveBeenCalledTimes(2);
    expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ userId: 'profile:carol@partner.io' }));
    expect(inserts).toEqual(expect.arrayContaining([expect.objectContaining({ orgId: ORG_T, userId: 'profile:carol@partner.io' })]));
    // The deployment's sign-in policy is not the tenant's.
    expect(getAuthSettings).not.toHaveBeenCalled();
  });

  it("refuses someone on the deployment's allowed domain who is not a member, creating no profile", async () => {
    // b@acme.com may sign in and is in the deployment's org, but not this one.
    mappedThread(ORG_T);
    await handleReply(reply, ORG_T, 'T_ORG');
    selects.length = 0;
    newThread(ORG_T);
    await handleReply(reply, ORG_T, 'T_ORG');

    expect(ensureProfile).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('refuses a disabled member', async () => {
    senderEmail.value = 'carol@partner.io';
    disabled.add('carol@partner.io');
    mappedThread(ORG_T);
    await handleReply(reply, ORG_T, 'T_ORG');
    selects.length = 0;
    newThread(ORG_T);
    await handleReply(reply, ORG_T, 'T_ORG');

    expect(ensureProfile).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });
});
