import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import { auditEvents, organizations, orgMemberships, profiles } from '@/lib/db/schema';
import { invalidateProfileAccessCache } from '@/lib/admin';
import { normalizeEmail } from '@/lib/auth/validation';
import { ROLE_LOCK_KEY } from '@/lib/roles/bootstrap';
import { demoOrgSlugs } from './demo-packs';
import { isMultiTenant } from './platform';
import { ORG_SLUG_PATTERN, RESERVED_SLUGS, slugifyOrgName } from './slug';

export { RESERVED_SLUGS } from './slug';

// Creating an org. It starts with no saved config and, by the
// platform rule (./platform.ts), none of the deployment's env
// settings: no LLM and no email sender until its creator, its owner, sets them
// up in Settings → Admin, with the rest.

/** Abuse limit on orgs one user creates, suspended ones included (more are planned). */
export const MAX_ORGS_CREATED_PER_USER = 5;
export const MAX_ORG_NAME_LENGTH = 80;

export class OrgCreateError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 429,
  ) {
    super(message);
    this.name = 'OrgCreateError';
  }
}

export class OrgSlugTakenError extends OrgCreateError {
  constructor() {
    super('That URL is taken', 409);
    this.name = 'OrgSlugTakenError';
  }
}

export interface CreatedOrg {
  id: string;
  slug: string;
  name: string;
}

const lockRoles = sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`;
const notifyAccess = sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`;

// Drizzle wraps the pg error in `cause`.
function isSlugClash(err: unknown): boolean {
  const pgError = (e: unknown) => e as { code?: string; constraint?: string } | null;
  return [pgError(err), pgError((err as { cause?: unknown } | null)?.cause)].some(
    (e) => e?.code === '23505' && e.constraint === 'organizations_slug_key',
  );
}

/** The name and slug an org would be created with, or the reason it can't. */
export function normalizeOrgInput(input: { name: string; slug?: string }): { name: string; slug: string } {
  const name = input.name.trim();
  if (name.length === 0) throw new OrgCreateError('Enter a name for the organization', 400);
  if (name.length > MAX_ORG_NAME_LENGTH) {
    throw new OrgCreateError(`The name can be at most ${MAX_ORG_NAME_LENGTH} characters`, 400);
  }
  const given = input.slug?.trim().toLowerCase();
  const slug = given || slugifyOrgName(name);
  if (!slug) throw new OrgCreateError('Choose a URL for the organization', 400);
  if (!ORG_SLUG_PATTERN.test(slug)) {
    throw new OrgCreateError(
      'The URL can use lowercase letters, digits and dashes, up to 63 characters, and must start and end with a letter or digit',
      400,
    );
  }
  // A declared demo org's slug too (./demo-orgs.ts), so nobody's org is in its way.
  if (RESERVED_SLUGS.has(slug) || demoOrgSlugs().has(slug)) throw new OrgCreateError(`"${slug}" is reserved. Choose another URL.`, 400);
  return { name, slug };
}

/**
 * Creates an org owned by `user` and makes it the one they act in. Refused
 * unless multi-tenant. The limit is counted under ROLE_LOCK_KEY so parallel
 * requests can't pass it together.
 */
export async function createOrg(user: { id: string; email: string }, input: { name: string; slug?: string }): Promise<CreatedOrg> {
  if (!isMultiTenant()) throw new OrgCreateError('Not found', 404);
  const { name, slug } = normalizeOrgInput(input);
  const actorEmail = normalizeEmail(user.email);
  let org: CreatedOrg;
  try {
    org = await db.transaction(async (tx) => {
      await tx.execute(lockRoles);
      const [{ created }] = await tx
        .select({ created: sql<number>`count(*)::int` })
        .from(organizations)
        .where(eq(organizations.createdBy, user.id));
      if (created >= MAX_ORGS_CREATED_PER_USER) {
        throw new OrgCreateError(`You can create at most ${MAX_ORGS_CREATED_PER_USER} organizations`, 429);
      }
      const [row] = await tx
        .insert(organizations)
        .values({ slug, name, status: 'active', createdBy: user.id })
        .returning({ id: organizations.id, slug: organizations.slug, name: organizations.name });
      await tx.insert(orgMemberships).values({ orgId: row.id, profileId: user.id, role: 'owner' });
      await tx.update(profiles).set({ activeOrgId: row.id, updatedAt: new Date() }).where(eq(profiles.id, user.id));
      // In the new org (DB_RLS), not the one the creator was acting in.
      await runWithOrg(row.id, () => tx.insert(auditEvents).values({ orgId: row.id, actorEmail, action: 'org.create', target: slug, metadata: { name } }));
      await tx.execute(notifyAccess);
      return row;
    });
  } catch (err) {
    if (isSlugClash(err)) throw new OrgSlugTakenError();
    throw err;
  }
  invalidateProfileAccessCache();
  return org;
}
