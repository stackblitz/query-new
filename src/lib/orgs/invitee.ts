import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { orgMemberships, profiles, SINGLE_ORG_ID } from '@/lib/db/schema';
import { ensureProfile } from '@/lib/db/ensure-profile';
import { getEmailDomainError, isAllowedSignInEmail, normalizeEmail } from '@/lib/auth/validation';
import { isDeploymentMemberEmail } from './membership';
import { isMultiTenant } from './platform';

// Who an invite by email reaches. Multi-tenant, anyone can create an
// org, so an invite must not tell its sender whether an address has
// an account elsewhere: "no account" and "not a member" give the same answer
// after the same work.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The one answer routes give for an address that isn't in the org. */
export const NOT_A_MEMBER = 'No one in this organization has that email';

/**
 * `email`'s profile when it is a member of `orgId`, else null. Never creates a
 * profile. For another org, one query finds the membership by email, so an
 * address with no account and one with an account elsewhere cost the same.
 * For the deployment's org, the sign-in policy read and the account lookup
 * both run for every address. Unlike isOrgMemberEmail, which for that org asks
 * only the policy, this needs the account: it returns its id.
 */
export async function findOrgMemberByEmail(email: string, orgId: string): Promise<{ id: string } | null> {
  const normalized = normalizeEmail(email);
  if (orgId === SINGLE_ORG_ID) {
    const [admitted, [row]] = await Promise.all([
      isDeploymentMemberEmail(normalized),
      db.select({ id: profiles.id }).from(profiles).where(eq(profiles.email, normalized)).limit(1),
    ]);
    return admitted && row ? row : null;
  }
  const [row] = await db
    .select({ id: profiles.id })
    .from(orgMemberships)
    .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
    .where(and(eq(orgMemberships.orgId, orgId), eq(profiles.email, normalized)))
    .limit(1);
  return row ?? null;
}

/**
 * Who a chat or workflow invite to a resource in `orgId` reaches: the one rule
 * both routes follow.
 *
 * - The deployment's org: any address its sign-in policy admits, creating the
 *   profile when there is none, so an owner can invite a teammate before their
 *   first sign-in; profiles are keyed by email, so that sign-in picks up this
 *   profile and its access. Refusal depends on the policy alone, never on
 *   whether an account exists. Single-tenant, a refusal is `{ refused }`, the
 *   message routes answer with (400).
 * - Any other org: only its existing members ({@link findOrgMemberByEmail}).
 *   No profile is ever created.
 */
export async function resolveInvitee(email: string, orgId: string): Promise<{ id: string } | { refused: string } | null> {
  if (orgId !== SINGLE_ORG_ID) return findOrgMemberByEmail(email, orgId);
  const normalized = normalizeEmail(email);
  if (isMultiTenant()) {
    if (!(await isDeploymentMemberEmail(normalized))) return null;
  } else {
    // Single-tenant, isDeploymentMemberEmail admits every address (nobody
    // outside the policy can sign in to be in the org), so an invite checks the
    // policy itself: else it creates a profile that can never sign in.
    // Nothing here is another tenant's, so saying which domains may is fine.
    const { getAuthSettings } = await import('@/lib/auth/config');
    const { allowedEmailDomains, allowedEmails } = await getAuthSettings(SINGLE_ORG_ID);
    if (!isAllowedSignInEmail(normalized, allowedEmailDomains, allowedEmails)) {
      return { refused: getEmailDomainError(allowedEmailDomains) };
    }
  }
  return ensureProfile({ email: normalized });
}

/**
 * Writes a share grant to `profileId` (from a lookup above) in `grant`, in a
 * transaction holding the profile FOR KEY SHARE, only while the account isn't
 * deleted; null, with nothing written, once it is. The lookup alone
 * doesn't do: the account may be deleted before the grant writes, and its
 * profile is kept as a tombstone, so the FK still holds. Account deletion
 * locks the row FOR UPDATE before deleting share grants, so a grant either
 * commits first and is deleted with the rest, or waits and finds it deleted.
 */
export async function withLiveInvitee<T>(profileId: string, grant: (tx: Tx) => Promise<T>): Promise<T | null> {
  return db.transaction(async (tx) => {
    const [live] = await tx
      .select({ id: profiles.id })
      .from(profiles)
      .where(and(eq(profiles.id, profileId), isNull(profiles.deletedAt)))
      .for('key share')
      .limit(1);
    return live ? grant(tx) : null;
  });
}
