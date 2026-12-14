import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { parse } from 'yaml';
import { z } from 'zod';
import { getEmailDomainError, isAllowedSignInEmail, normalizeEmail } from '@/lib/auth/validation';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import { resolvePackLocation } from '@/lib/org-config/pack';
import { redactEmail } from '@/lib/redact-email';
import { isMultiTenant } from '@/lib/orgs/platform';

// Server-only: gives a new install its first owner. Roles are per-user state
// in profiles.role, edited in Settings; this only seeds them, once. "Once" is
// "while no profile is owner": the first seeding always creates an owner, and
// the last active owner can't be removed (./manage.ts), so it never re-runs
// over an admin's edits.
//
// Seeds, combined (owner wins over admin for the same email):
//   - BOOTSTRAP_ADMIN_EMAIL: this email becomes owner.
//   - <packs dir>/<ORG_CONFIG_PACK>/roles.yaml: owners and admins to seed. A pack
//     file, not org config: org config is re-editable settings, and a second
//     copy of the admin list there would be a second source of truth.
// If the seeds name an owner, all of them are applied at once. If not, the
// first user to sign in becomes owner, and the pack's admins, if any, are
// seeded at that moment. A first-run install (nothing stored, no
// ORG_CONFIG_PACK; src/lib/auth/config.ts) differs: its owner is made only
// when they sign in, as BOOTSTRAP_ADMIN_EMAIL or through the setup link
// (src/lib/auth/setup.ts), and nobody else can claim it. A seed config that can't be read (misnamed pack,
// invalid file or email) throws rather than reading as "no seeds", which would
// hand owner to whoever signs in first. Seeds are only read while no owner
// exists, so a broken seed config can't fail an install that's already seeded.

export const ROLE_SEED_FILE = 'roles.yaml';

/** Serializes role seeding and every role change, so the last-owner check can't race. */
export const ROLE_LOCK_KEY = 'query-new:profile-roles';

const RoleSeedFileSchema = z.strictObject({
  owners: z.array(z.email()).default([]),
  admins: z.array(z.email()).default([]),
});

export interface RoleSeed {
  email: string;
  role: 'owner' | 'admin';
}

type Env = Record<string, string | undefined>;

async function readPackSeeds(packSpec: string, env: Env, allowedDomains: readonly string[], allowedEmails: readonly string[]): Promise<RoleSeed[]> {
  const { dir, label } = resolvePackLocation(packSpec, process.cwd(), env);
  const isDir = await stat(dir).then(
    (s) => s.isDirectory(),
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    },
  );
  if (!isDir) throw new Error(`ORG_CONFIG_PACK=${packSpec}: no pack directory at ${label}`);
  let text: string;
  try {
    text = await readFile(path.join(dir, ROLE_SEED_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const parsed = RoleSeedFileSchema.safeParse(parse(text) ?? {});
  if (!parsed.success) {
    throw new Error(`${label}/${ROLE_SEED_FILE} is invalid: ${z.prettifyError(parsed.error)}`);
  }
  const unusable = [...parsed.data.owners, ...parsed.data.admins].filter((email) => !isAllowedSignInEmail(email, allowedDomains, allowedEmails));
  if (unusable.length > 0) {
    throw new Error(`${label}/${ROLE_SEED_FILE}: ${unusable.join(', ')} could never sign in: ${getEmailDomainError(allowedDomains)}`);
  }
  return [
    ...parsed.data.owners.map((email) => ({ email, role: 'owner' as const })),
    ...parsed.data.admins.map((email) => ({ email, role: 'admin' as const })),
  ];
}

/**
 * Every seed, normalised and de-duplicated; owner wins over admin for the same
 * email. `allowedDomains` and `allowedEmails` are who may sign in
 * (getAuthSettings): a seed outside them could never sign in.
 */
export async function readRoleSeeds(env: Env, allowedDomains: readonly string[], allowedEmails: readonly string[] = []): Promise<RoleSeed[]> {
  const seeds: RoleSeed[] = [];
  const bootstrapEmail = env.BOOTSTRAP_ADMIN_EMAIL?.trim();
  if (bootstrapEmail) {
    if (!z.email().safeParse(bootstrapEmail).success) {
      throw new Error(`BOOTSTRAP_ADMIN_EMAIL=${bootstrapEmail} is not a valid email`);
    }
    if (!isAllowedSignInEmail(bootstrapEmail, allowedDomains, allowedEmails)) {
      throw new Error(`BOOTSTRAP_ADMIN_EMAIL=${bootstrapEmail} could never sign in: ${getEmailDomainError(allowedDomains)}`);
    }
    seeds.push({ email: bootstrapEmail, role: 'owner' });
  }
  const pack = env.ORG_CONFIG_PACK?.trim();
  if (pack) seeds.push(...(await readPackSeeds(pack, env, allowedDomains, allowedEmails)));

  const byEmail = new Map<string, RoleSeed['role']>();
  for (const seed of seeds) {
    const email = normalizeEmail(seed.email);
    if (byEmail.get(email) !== 'owner') byEmail.set(email, seed.role);
  }
  return [...byEmail].map(([email, role]) => ({ email, role }));
}

export type RoleBootstrapResult =
  /** An owner already exists; nothing written. */
  | 'initialised'
  /** Seeds that include an owner were applied. */
  | 'seeded'
  /** No owner seed: the signing-in user became owner (plus any admin seeds). */
  | 'claimed'
  /** No owner seed and nobody signing in yet, or a first-run install's owner hasn't signed in; nothing written. */
  | 'pending';

declare global {
  var _rolesInitialised: boolean | undefined;
}

/**
 * Seeds roles if no owner exists yet. Called at server start (no email) and
 * for every signed-in user (src/auth.ts, getAuthenticatedUser), where it costs
 * nothing once this process has seen an owner. Safe on every replica at once:
 * the owner check is repeated under ROLE_LOCK_KEY.
 */
export async function bootstrapRoles(
  opts: { signedInEmail?: string; env?: Env } = {},
): Promise<RoleBootstrapResult> {
  if (globalThis._rolesInitialised) return 'initialised';

  const { db } = await import('@/lib/db');
  const { profiles } = await import('@/lib/db/schema');

  const hasOwner = async (q: Pick<typeof db, 'select'>) =>
    (await q.select({ id: profiles.id }).from(profiles).where(eq(profiles.role, 'owner')).limit(1)).length > 0;
  if (await hasOwner(db)) {
    globalThis._rolesInitialised = true;
    return 'initialised';
  }

  // Imported lazily: auth/config pulls in the org config and its DB client.
  const [{ getAuthSettings }, { SIGN_IN_ORG_ID }] = await Promise.all([import('@/lib/auth/config'), import('@/lib/auth/sign-in-org')]);
  const { source, allowedEmailDomains, allowedEmails } = await getAuthSettings(SIGN_IN_ORG_ID);
  const seeds = await readRoleSeeds(opts.env ?? process.env, allowedEmailDomains, allowedEmails);
  const hasOwnerSeed = seeds.some((s) => s.role === 'owner');
  // Multi-tenant, an account the sign-in policy doesn't admit (open sign-up)
  // isn't in the deployment's org, so it can't claim it.
  const claimant = opts.signedInEmail ? normalizeEmail(opts.signedInEmail) : null;
  const signedInEmail =
    claimant && (!isMultiTenant() || isAllowedSignInEmail(claimant, allowedEmailDomains, allowedEmails)) ? claimant : null;
  // Seeding a first-run install at start would close its setup link before
  // anyone used it, and a claim would hand an exposed install to whoever
  // arrives first. Only BOOTSTRAP_ADMIN_EMAIL signing in seeds it.
  if (source === 'first-run' && !seeds.some((s) => s.email === signedInEmail)) return 'pending';

  const result = await db.transaction(async (tx): Promise<RoleBootstrapResult> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);
    if (await hasOwner(tx)) return 'initialised';
    // Admins alone aren't applied: seeding must create the owner in the same
    // step, or the next run would re-apply them over an admin's edits.
    if (!hasOwnerSeed && !signedInEmail) return 'pending';

    const rows = hasOwnerSeed
      ? seeds
      : [...seeds.filter((s) => s.email !== signedInEmail), { email: signedInEmail!, role: 'owner' as const }];
    await tx
      .insert(profiles)
      .values(rows)
      .onConflictDoUpdate({ target: profiles.email, set: { role: sql`excluded.role`, updatedAt: new Date() } });
    await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
    return hasOwnerSeed ? 'seeded' : 'claimed';
  });

  if (result !== 'pending') globalThis._rolesInitialised = true;
  if (result === 'seeded' || result === 'claimed') {
    const { invalidateProfileAccessCache } = await import('@/lib/admin');
    invalidateProfileAccessCache();
    const owners = (result === 'claimed' ? [signedInEmail] : seeds.filter((s) => s.role === 'owner').map((s) => s.email));
    console.log(`[roles] Bootstrapped roles (${result}); owner: ${owners.map(redactEmail).join(', ')}`);
  }
  return result;
}
