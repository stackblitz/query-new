import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Role seeding: which seeds apply, and that it writes only while no owner
 * exists. The database is mocked; the transaction records what was written.
 */

let ownerExists = false;
/** Another replica seeds between the unlocked owner check and the lock. */
let ownerAppearsUnderLock = false;
let transactions = 0;
const upserts: { email: string; role: string }[][] = [];
const executed: string[] = [];

const selectOwner = (underLock: boolean) => () => ({
  from: () => ({ where: () => ({ limit: async () => (ownerExists || (underLock && ownerAppearsUnderLock) ? [{ id: 'o' }] : []) }) }),
});

vi.mock('@/lib/db', () => ({
  db: {
    select: selectOwner(false),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      transactions++;
      return fn({
        execute: async (query: { queryChunks: unknown[] }) => {
          executed.push(JSON.stringify(query.queryChunks));
        },
        select: selectOwner(true),
        insert: () => ({
          values: (rows: { email: string; role: string }[]) => {
            upserts.push(rows);
            return { onConflictDoUpdate: async () => undefined };
          },
        }),
      });
    },
  },
}));
vi.mock('@/lib/admin', () => ({ invalidateProfileAccessCache: vi.fn() }));
const EX = ['example.com'];
// Who may sign in (getAuthSettings): the org's domain, or a first-run install.
let signIn: { source: string; allowedEmailDomains: string[]; allowedEmails: string[] };
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => signIn }));

const { bootstrapRoles, readRoleSeeds } = await import('./bootstrap');

function packDir(rolesYaml?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'roles-pack-'));
  if (rolesYaml !== undefined) writeFileSync(path.join(dir, 'roles.yaml'), rolesYaml);
  return dir;
}

beforeEach(() => {
  ownerExists = false;
  ownerAppearsUnderLock = false;
  transactions = 0;
  upserts.length = 0;
  executed.length = 0;
  globalThis._rolesInitialised = undefined;
  signIn = { source: 'org-config', allowedEmailDomains: EX, allowedEmails: [] };
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

// A spy left in place is what the next vi.spyOn returns, calls and all: each test spies afresh.
afterEach(() => vi.restoreAllMocks());

describe('readRoleSeeds', () => {
  it('judges seeds against the configured sign-in domains, not a built-in one', async () => {
    expect(await readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: 'boss@acme.com' }, ['acme.com'])).toEqual([{ email: 'boss@acme.com', role: 'owner' }]);
    await expect(readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: 'boss@example.com' }, ['acme.com'])).rejects.toThrow(
      'BOOTSTRAP_ADMIN_EMAIL=boss@example.com could never sign in: Only @acme.com email addresses are allowed',
    );
  });


  it('is empty with neither env nor pack', async () => {
    expect(await readRoleSeeds({}, EX)).toEqual([]);
  });

  it('reads BOOTSTRAP_ADMIN_EMAIL as owner, normalised', async () => {
    expect(await readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: ' Boss@Example.com ' }, EX)).toEqual([{ email: 'boss@example.com', role: 'owner' }]);
  });

  it('rejects a BOOTSTRAP_ADMIN_EMAIL that is malformed or could never sign in', async () => {
    await expect(readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: 'boss' }, EX)).rejects.toThrow('BOOTSTRAP_ADMIN_EMAIL=boss is not a valid email');
    await expect(readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: 'boss@acme.com' }, EX)).rejects.toThrow(
      'BOOTSTRAP_ADMIN_EMAIL=boss@acme.com could never sign in: Only @example.com email addresses are allowed',
    );
    await expect(readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: 'mallory@evil.com@example.com' }, EX)).rejects.toThrow(/BOOTSTRAP_ADMIN_EMAIL/);
  });

  it('reads the pack roles.yaml, owner winning over admin for the same email', async () => {
    const dir = packDir('owners: [a@example.com]\nadmins: [b@example.com, A@example.com]\n');
    expect(await readRoleSeeds({ ORG_CONFIG_PACK: dir }, EX)).toEqual([
      { email: 'a@example.com', role: 'owner' },
      { email: 'b@example.com', role: 'admin' },
    ]);
  });

  it('treats a pack without roles.yaml as no seeds', async () => {
    expect(await readRoleSeeds({ ORG_CONFIG_PACK: packDir() }, EX)).toEqual([]);
  });

  it('reads a pack name under QN_PACKS_DIR', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qn-packs-'));
    mkdirSync(path.join(root, 'globex'));
    writeFileSync(path.join(root, 'globex', 'roles.yaml'), 'owners: [a@example.com]\n');
    expect(await readRoleSeeds({ ORG_CONFIG_PACK: 'globex', QN_PACKS_DIR: root }, EX)).toEqual([{ email: 'a@example.com', role: 'owner' }]);
    await expect(readRoleSeeds({ ORG_CONFIG_PACK: 'acme', QN_PACKS_DIR: root }, EX)).rejects.toThrow(
      `ORG_CONFIG_PACK=acme: no pack directory at ${path.join(root, 'acme')}`,
    );
  });

  it('rejects a pack that does not exist, rather than reading it as no seeds', async () => {
    await expect(readRoleSeeds({ ORG_CONFIG_PACK: 'acmee' }, EX)).rejects.toThrow(
      'ORG_CONFIG_PACK=acmee: no pack directory at packs/acmee',
    );
    await expect(readRoleSeeds({ ORG_CONFIG_PACK: path.join(packDir(), 'missing') }, EX)).rejects.toThrow(/no pack directory/);
  });

  it('seeds nothing from a misnamed pack, so no first user can claim owner', async () => {
    await expect(bootstrapRoles({ signedInEmail: 'first@example.com', env: { ORG_CONFIG_PACK: 'acmee' } })).rejects.toThrow(/no pack directory/);
    expect(upserts).toEqual([]);
    expect(globalThis._rolesInitialised).toBeUndefined();
  });

  it('rejects an invalid roles.yaml', async () => {
    await expect(readRoleSeeds({ ORG_CONFIG_PACK: packDir('owners: [not-an-email]\n') }, EX)).rejects.toThrow(/roles\.yaml is invalid/);
    await expect(readRoleSeeds({ ORG_CONFIG_PACK: packDir('admin: [a@example.com]\n') }, EX)).rejects.toThrow(/roles\.yaml is invalid/);
  });

  it('rejects roles.yaml emails that could never sign in, naming each', async () => {
    const dir = packDir('owners: [a@example.com, a@acme.com]\nadmins: [b@example.co]\n');
    await expect(readRoleSeeds({ ORG_CONFIG_PACK: dir }, EX)).rejects.toThrow(
      `${dir}/roles.yaml: a@acme.com, b@example.co could never sign in: Only @example.com email addresses are allowed`,
    );
  });

  it('takes BOOTSTRAP_ADMIN_EMAIL on any domain when sign-in admits it by address', async () => {
    expect(await readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: 'Boss@Gmail.com' }, [], ['boss@gmail.com'])).toEqual([{ email: 'boss@gmail.com', role: 'owner' }]);
    await expect(readRoleSeeds({ BOOTSTRAP_ADMIN_EMAIL: 'boss@gmail.com' }, [])).rejects.toThrow(
      'BOOTSTRAP_ADMIN_EMAIL=boss@gmail.com could never sign in: No email domain is allowed to sign in',
    );
  });

  it('reads a pack name in the packs directory (the Example Co fixture pack)', async () => {
    const seeds = await readRoleSeeds({ ORG_CONFIG_PACK: 'example', QN_PACKS_DIR: 'src/lib/org-config/__fixtures__/packs' }, EX);
    expect(seeds.filter((s) => s.role === 'owner')).not.toHaveLength(0);
    expect(seeds.every((s) => s.email.endsWith('@example.com'))).toBe(true);
  });
});

describe('bootstrapRoles', () => {
  it('writes nothing once an owner exists, and remembers that', async () => {
    ownerExists = true;
    expect(await bootstrapRoles({ signedInEmail: 'x@example.com', env: { BOOTSTRAP_ADMIN_EMAIL: 'boss@example.com' } })).toBe('initialised');
    expect(upserts).toEqual([]);
    expect(globalThis._rolesInitialised).toBe(true);
  });

  it('ignores a broken seed config once an owner exists, without taking the lock', async () => {
    ownerExists = true;
    for (const env of [{ ORG_CONFIG_PACK: 'acmee' }, { BOOTSTRAP_ADMIN_EMAIL: 'boss@acme.com' }, { ORG_CONFIG_PACK: packDir('owners: [a@acme.com]\n') }]) {
      globalThis._rolesInitialised = undefined;
      expect(await bootstrapRoles({ signedInEmail: 'x@example.com', env })).toBe('initialised');
      expect(globalThis._rolesInitialised).toBe(true);
    }
    expect(transactions).toBe(0);
    expect(upserts).toEqual([]);
  });

  it('re-checks for an owner under the lock, so concurrent replicas seed once', async () => {
    ownerAppearsUnderLock = true;
    expect(await bootstrapRoles({ signedInEmail: 'first@example.com', env: {} })).toBe('initialised');
    expect(upserts).toEqual([]);
  });

  it('skips the database entirely after this process saw an owner', async () => {
    globalThis._rolesInitialised = true;
    expect(await bootstrapRoles({ signedInEmail: 'x@example.com', env: {} })).toBe('initialised');
    expect(executed).toEqual([]);
  });

  it('seeds an owner seed at startup, with the pack admins', async () => {
    const dir = packDir('owners: [a@example.com]\nadmins: [b@example.com]\n');
    expect(await bootstrapRoles({ env: { ORG_CONFIG_PACK: dir } })).toBe('seeded');
    expect(upserts).toEqual([[{ email: 'a@example.com', role: 'owner' }, { email: 'b@example.com', role: 'admin' }]]);
  });

  it('gives BOOTSTRAP_ADMIN_EMAIL owner rather than the first user to sign in', async () => {
    expect(await bootstrapRoles({ signedInEmail: 'first@example.com', env: { BOOTSTRAP_ADMIN_EMAIL: 'boss@example.com' } })).toBe('seeded');
    expect(upserts).toEqual([[{ email: 'boss@example.com', role: 'owner' }]]);
  });

  it('logs the owners it seeded or that claimed it redacted, never their addresses', async () => {
    await bootstrapRoles({ env: { ORG_CONFIG_PACK: packDir('owners: [ann@example.com, bo@example.com]\n') } });
    globalThis._rolesInitialised = undefined;
    ownerExists = false;
    await bootstrapRoles({ signedInEmail: 'first@example.com', env: {} });
    const lines = vi.mocked(console.log).mock.calls.map((c) => c[0]);
    expect(lines).toEqual([
      '[roles] Bootstrapped roles (seeded); owner: a***@example.com, b***@example.com',
      '[roles] Bootstrapped roles (claimed); owner: f***@example.com',
    ]);
  });

  it('waits for a sign-in when no seed names an owner', async () => {
    const dir = packDir('admins: [b@example.com]\n');
    expect(await bootstrapRoles({ env: { ORG_CONFIG_PACK: dir } })).toBe('pending');
    expect(upserts).toEqual([]);
    expect(globalThis._rolesInitialised).toBeUndefined();
  });

  it('makes the first user to sign in owner, together with any admin seeds', async () => {
    const dir = packDir('admins: [b@example.com, first@example.com]\n');
    expect(await bootstrapRoles({ signedInEmail: 'First@example.com', env: { ORG_CONFIG_PACK: dir } })).toBe('claimed');
    expect(upserts).toEqual([[{ email: 'b@example.com', role: 'admin' }, { email: 'first@example.com', role: 'owner' }]]);
  });

  it("multi-tenant, an account the sign-in policy doesn't admit can't claim the deployment's org", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      expect(await bootstrapRoles({ signedInEmail: 'stranger@gmail.com', env: {} })).toBe('pending');
      expect(upserts).toEqual([]);
      expect(await bootstrapRoles({ signedInEmail: 'first@example.com', env: {} })).toBe('claimed');
      expect(upserts).toEqual([[{ email: 'first@example.com', role: 'owner' }]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('on a first-run install', () => {
    beforeEach(() => {
      signIn = { source: 'first-run', allowedEmailDomains: [], allowedEmails: ['boss@gmail.com'] };
    });

    it('does not seed BOOTSTRAP_ADMIN_EMAIL at startup, so the setup link stays open', async () => {
      expect(await bootstrapRoles({ env: { BOOTSTRAP_ADMIN_EMAIL: 'boss@gmail.com' } })).toBe('pending');
      expect(upserts).toEqual([]);
      expect(globalThis._rolesInitialised).toBeUndefined();
    });

    it('makes BOOTSTRAP_ADMIN_EMAIL owner when it signs in', async () => {
      expect(await bootstrapRoles({ signedInEmail: 'Boss@Gmail.com', env: { BOOTSTRAP_ADMIN_EMAIL: 'boss@gmail.com' } })).toBe('seeded');
      expect(upserts).toEqual([[{ email: 'boss@gmail.com', role: 'owner' }]]);
    });

    it('never lets the first user to sign in claim owner', async () => {
      signIn = { source: 'first-run', allowedEmailDomains: [], allowedEmails: [] };
      expect(await bootstrapRoles({ signedInEmail: 'first@gmail.com', env: {} })).toBe('pending');
      expect(upserts).toEqual([]);
    });
  });

  it('serializes on the role lock and announces the change', async () => {
    await bootstrapRoles({ signedInEmail: 'first@example.com', env: {} });
    expect(executed[0]).toContain('pg_advisory_xact_lock');
    expect(executed.at(-1)).toContain('pg_notify');
  });
});
