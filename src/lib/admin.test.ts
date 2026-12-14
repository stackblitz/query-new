import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * isAdmin reads profiles.role / disabled_at for the deployment's own org and
 * org_memberships for any other, cached per process and dropped on NOTIFY.
 */

const rows = new Map<string, { role: string; disabledAt: Date | null }>();
/** Another org's memberships, by `${orgId} ${email}`, joined to the profile's disabled_at. */
const memberships = new Map<string, { role: string; disabledAt: Date | null }>();
const lookups: unknown[] = [];
let onAccessChange: (() => void) | null = null;

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: (_col: unknown, value: unknown) => ({ eqValue: value }),
  and: (...conds: { eqValue: string }[]) => ({ andValues: conds.map((c) => c.eqValue) }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: { eqValue: string }) => {
          lookups.push(cond.eqValue);
          const row = rows.get(cond.eqValue);
          return { limit: async () => (row ? [row] : []) };
        },
        innerJoin: () => ({
          where: (cond: { andValues: [string, string] }) => {
            const key = cond.andValues.join(' ');
            lookups.push(key);
            const row = memberships.get(key);
            return { limit: async () => (row ? [row] : []) };
          },
        }),
      }),
    }),
  },
}));

const subscribe = vi.hoisted(() =>
  vi.fn((cb: () => void) => {
    onAccessChange = cb;
    return () => {};
  }),
);
vi.mock('@/lib/db/pg-notify', () => ({ subscribeToProfileAccessChanges: subscribe }));

const { getOrgAccess, getOrgRoleOfProfile, invalidateProfileAccessCache, isAdmin, isDisabled } = await import('./admin');
const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
const ORG = SINGLE_ORG_ID;
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

beforeEach(() => {
  rows.clear();
  memberships.clear();
  lookups.length = 0;
  invalidateProfileAccessCache();
  // Each test starts unsubscribed, so the subscription it relies on is its own.
  globalThis._profileAccessCache!.subscribed = false;
  subscribe.mockClear();
  onAccessChange = null;
  rows.set('owner@x.com', { role: 'owner', disabledAt: null });
  rows.set('admin@x.com', { role: 'admin', disabledAt: null });
  rows.set('member@x.com', { role: 'member', disabledAt: null });
  rows.set('gone@x.com', { role: 'admin', disabledAt: new Date() });
});

describe('isAdmin', () => {
  it('is true for owners and admins only', async () => {
    expect(await isAdmin('owner@x.com', ORG)).toBe(true);
    expect(await isAdmin('admin@x.com', ORG)).toBe(true);
    expect(await isAdmin('member@x.com', ORG)).toBe(false);
    expect(await isAdmin('nobody@x.com', ORG)).toBe(false);
  });

  it('is false for a disabled admin', async () => {
    expect(await isAdmin('gone@x.com', ORG)).toBe(false);
    expect(await isDisabled('gone@x.com')).toBe(true);
  });

  it('looks up the normalised email', async () => {
    expect(await isAdmin(' Admin@X.com ', ORG)).toBe(true);
    expect(lookups).toEqual(['admin@x.com']);
  });
});

describe('isDisabled', () => {
  it('is false for an email with no profile', async () => {
    expect(await isDisabled('nobody@x.com')).toBe(false);
    expect(await getOrgAccess('nobody@x.com', ORG)).toBeNull();
  });
});

describe('access cache', () => {
  it('serves repeat lookups from cache until a change is announced', async () => {
    expect(await isAdmin('member@x.com', ORG)).toBe(false);
    rows.set('member@x.com', { role: 'admin', disabledAt: null });
    expect(await isAdmin('member@x.com', ORG)).toBe(false);
    expect(lookups).toHaveLength(1);

    onAccessChange!();
    expect(await isAdmin('member@x.com', ORG)).toBe(true);
    expect(lookups).toHaveLength(2);
  });

  it('still follows announced changes after its first subscribe throws', async () => {
    subscribe.mockImplementationOnce(() => {
      throw new Error('subscribe failed');
    });
    await expect(isAdmin('member@x.com', ORG)).rejects.toThrow('subscribe failed');

    expect(await isAdmin('member@x.com', ORG)).toBe(false);
    rows.set('member@x.com', { role: 'admin', disabledAt: null });
    onAccessChange!();
    expect(await isAdmin('member@x.com', ORG)).toBe(true);
  });

  it('expires entries after the TTL', async () => {
    vi.useFakeTimers();
    try {
      expect(await isAdmin('admin@x.com', ORG)).toBe(true);
      rows.set('admin@x.com', { role: 'member', disabledAt: null });
      vi.advanceTimersByTime(31_000);
      expect(await isAdmin('admin@x.com', ORG)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('another org', () => {
  beforeEach(() => {
    memberships.set(`${OTHER_ORG} member@x.com`, { role: 'admin', disabledAt: null });
    memberships.set(`${OTHER_ORG} gone@x.com`, { role: 'owner', disabledAt: new Date() });
  });

  it('reads the role from the membership, not profiles.role', async () => {
    expect(await isAdmin('member@x.com', OTHER_ORG)).toBe(true);
    expect(await isAdmin('member@x.com', ORG)).toBe(false);
    expect(await getOrgAccess('member@x.com', OTHER_ORG)).toEqual({ role: 'admin', disabled: false });
  });

  it("gives the deployment's owner nothing in an org they aren't a member of", async () => {
    expect(await isAdmin('owner@x.com', ORG)).toBe(true);
    expect(await isAdmin('owner@x.com', OTHER_ORG)).toBe(false);
    expect(await getOrgAccess('owner@x.com', OTHER_ORG)).toBeNull();
  });

  it('keeps a disabled account disabled in every org', async () => {
    expect(await isAdmin('gone@x.com', OTHER_ORG)).toBe(false);
  });

  it('caches per org', async () => {
    expect(await isAdmin('admin@x.com', ORG)).toBe(true);
    expect(await isAdmin('admin@x.com', OTHER_ORG)).toBe(false);
    expect(await isAdmin('admin@x.com', ORG)).toBe(true);
    expect(lookups).toEqual(['admin@x.com', `${OTHER_ORG} admin@x.com`]);
  });
});

// A query's user is a profile id (QueryLogContext.userId); table access by role reads its role.
describe('getOrgRoleOfProfile', () => {
  beforeEach(() => {
    rows.set('p-member', { role: 'member', disabledAt: null });
    rows.set('p-gone', { role: 'admin', disabledAt: new Date() });
    memberships.set(`${OTHER_ORG} p-member`, { role: 'admin', disabledAt: null });
  });

  it("reads the profile's role in the deployment's org, and its membership's in another", async () => {
    expect(await getOrgRoleOfProfile('p-member', ORG)).toBe('member');
    expect(await getOrgRoleOfProfile('p-member', OTHER_ORG)).toBe('admin');
  });

  it("has none for a disabled profile, or one that isn't in the org", async () => {
    expect(await getOrgRoleOfProfile('p-gone', ORG)).toBeNull();
    expect(await getOrgRoleOfProfile('p-nobody', ORG)).toBeNull();
    expect(await getOrgRoleOfProfile('p-gone', OTHER_ORG)).toBeNull();
  });

  it('is cached, and dropped with every other entry on an access change', async () => {
    await getOrgRoleOfProfile('p-member', ORG);
    await getOrgRoleOfProfile('p-member', ORG);
    expect(lookups).toEqual(['p-member']);
    rows.set('p-member', { role: 'admin', disabledAt: null });
    onAccessChange!();
    expect(await getOrgRoleOfProfile('p-member', ORG)).toBe('admin');
  });
});
