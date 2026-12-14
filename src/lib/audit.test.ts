import { beforeEach, describe, expect, it, vi } from 'vitest';

const insert = vi.hoisted(() => ({ values: vi.fn(async (_rows: unknown) => {}) }));
// recordRunAuditEvent's profile lookup: the rows it finds, and the ids it asked for.
const profileRows = vi.hoisted(() => ({ rows: [] as { id: string; email: string | null }[], where: vi.fn(), fail: null as Error | null }));
vi.mock('@/lib/db', () => ({
  db: {
    insert: () => insert,
    select: () => ({
      from: () => ({
        where: async (where: unknown) => {
          profileRows.where(where);
          if (profileRows.fail) throw profileRows.fail;
          return profileRows.rows;
        },
      }),
    }),
  },
}));

const { recordAuditEventBestEffort, recordRunAuditEvent, recordUserAuditEvent } = await import('./audit');
const { PgDialect } = await import('drizzle-orm/pg-core');

beforeEach(() => {
  insert.values.mockReset();
  insert.values.mockResolvedValue(undefined);
  profileRows.rows = [];
  profileRows.where.mockReset();
  profileRows.fail = null;
});

describe('recordAuditEventBestEffort', () => {
  it('logs a failed write by its code, without throwing or printing the payload', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    insert.values.mockRejectedValue(Object.assign(new Error('Failed query: insert ... params: target@acme.com'), { cause: { code: '57P01' } }));
    await expect(recordAuditEventBestEffort({ orgId: 'org-a', actorEmail: 'ann@acme.com', action: 'x.y', target: 'target@acme.com' })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('[audit] failed to record x.y: 57P01');
    error.mockRestore();
  });
});

describe('recordUserAuditEvent', () => {
  it('records the user as the actor', async () => {
    await recordUserAuditEvent({ email: 'ann@acme.com' }, { orgId: 'org-a', action: 'api_token.revoke', target: 't-1' });
    expect(insert.values).toHaveBeenCalledWith([{ orgId: 'org-a', actorEmail: 'ann@acme.com', action: 'api_token.revoke', target: 't-1', metadata: null }]);
  });

  it('records the impersonating admin as the actor, and whom they acted as', async () => {
    await recordUserAuditEvent(
      { email: 'ann@acme.com', realEmail: 'admin@acme.com' },
      { orgId: 'org-a', action: 'session.member_add', target: 's-1', metadata: { role: 'viewer' } },
    );
    expect(insert.values).toHaveBeenCalledWith([
      { orgId: 'org-a', actorEmail: 'admin@acme.com', action: 'session.member_add', target: 's-1', metadata: { role: 'viewer', actingAs: 'ann@acme.com' } },
    ]);
  });
});

describe('recordRunAuditEvent', () => {
  const lookedUp = () => new PgDialect().sqlToQuery(profileRows.where.mock.calls[0][0]).params;

  it("records the run's user as the actor when no admin started it", async () => {
    profileRows.rows = [{ id: 'u-ann', email: 'ann@acme.com' }];
    await recordRunAuditEvent({ userId: 'u-ann', actingUserId: null }, { orgId: 'org-a', action: 'paper.create', target: 'p-1', metadata: { via: 'agent' } });
    expect(lookedUp()).toEqual(['u-ann']);
    expect(insert.values).toHaveBeenCalledWith([{ orgId: 'org-a', actorEmail: 'ann@acme.com', action: 'paper.create', target: 'p-1', metadata: { via: 'agent' } }]);
  });

  // The same row recordUserAuditEvent writes for the admin's web requests.
  it('records the admin who started the run while impersonating as the actor, and the run user as actingAs', async () => {
    profileRows.rows = [{ id: 'u-admin', email: 'admin@acme.com' }, { id: 'u-ann', email: 'ann@acme.com' }];
    await recordRunAuditEvent({ userId: 'u-ann', actingUserId: 'u-admin' }, { orgId: 'org-a', action: 'scheduled_query.create', target: 'sq-1', metadata: { via: 'agent' } });
    expect(lookedUp()).toEqual(['u-ann', 'u-admin']);
    expect(insert.values).toHaveBeenCalledWith([
      { orgId: 'org-a', actorEmail: 'admin@acme.com', action: 'scheduled_query.create', target: 'sq-1', metadata: { via: 'agent', actingAs: 'ann@acme.com' } },
    ]);
  });

  it('adds actingAs to an event with no metadata of its own', async () => {
    profileRows.rows = [{ id: 'u-ann', email: 'ann@acme.com' }, { id: 'u-admin', email: 'admin@acme.com' }];
    await recordRunAuditEvent({ userId: 'u-ann', actingUserId: 'u-admin' }, { orgId: 'org-a', action: 'x.y' });
    expect(insert.values).toHaveBeenCalledWith([{ orgId: 'org-a', actorEmail: 'admin@acme.com', action: 'x.y', target: null, metadata: { actingAs: 'ann@acme.com' } }]);
  });

  it('records an id whose email is gone (a deleted profile) as the id', async () => {
    profileRows.rows = [{ id: 'u-ann', email: null }];
    await recordRunAuditEvent({ userId: 'u-ann', actingUserId: 'u-admin' }, { orgId: 'org-a', action: 'x.y' });
    expect(insert.values).toHaveBeenCalledWith([expect.objectContaining({ actorEmail: 'u-admin', metadata: { actingAs: 'u-ann' } })]);
  });

  it('still records the event by ids when the lookup fails, logging only its code', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    profileRows.fail = Object.assign(new Error('Failed query: select ... params: u-ann'), { cause: { code: '57P01' } });
    await expect(recordRunAuditEvent({ userId: 'u-ann', actingUserId: 'u-admin' }, { orgId: 'org-a', action: 'x.y' })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith("[audit] failed to read a run's actor emails: 57P01");
    expect(insert.values).toHaveBeenCalledWith([expect.objectContaining({ actorEmail: 'u-admin', metadata: { actingAs: 'u-ann' } })]);
    error.mockRestore();
  });
});
