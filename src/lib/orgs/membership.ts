import { and, eq, inArray, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db';
import { orgMemberships, profiles, SINGLE_ORG_ID, type ProfileRole } from '@/lib/db/schema';
import { isAllowedSignInEmail, normalizeEmail } from '@/lib/auth/validation';
import { isMultiTenant } from './platform';

// Who belongs to which org.
//
// The deployment's own org (SINGLE_ORG_ID) holds every profile its sign-in
// policy admits, with the role on profiles.role: that is what every build
// writes, older builds sharing the database included, so it stays the source
// for that org. Single-tenant, that is every profile, since nobody else can
// sign in. Multi-tenant, anyone with a verified email can hold an account,
// so the policy is checked explicitly (isDeploymentMemberEmail).
// Any other org lists its people in org_memberships. A later change moves the
// deployment's org onto memberships too, once builds that only write
// profiles.role are gone.

/**
 * Whether `email` is in the deployment's own org. Single-tenant: always.
 * Multi-tenant: only while the deployment's sign-in policy admits it, never by
 * merely having an account. Throws when that policy can't be read.
 */
export async function isDeploymentMemberEmail(email: string): Promise<boolean> {
  if (!isMultiTenant()) return true;
  // Imported lazily: auth/config pulls in the org config and its DB client.
  const { getAuthSettings } = await import('@/lib/auth/config');
  const { allowedEmailDomains, allowedEmails } = await getAuthSettings(SINGLE_ORG_ID);
  return isAllowedSignInEmail(email, allowedEmailDomains, allowedEmails);
}

/**
 * {@link isDeploymentMemberEmail} for a profile an admin manages. A first-run
 * install admits only its active owners (src/lib/auth/setup.ts), so a disabled
 * owner drops out of that policy; they are still in the org, or nobody could
 * re-enable or remove them. Other orgs' owners are in org_memberships, never
 * profiles.role, so this admits no other tenant.
 */
export async function isDeploymentMember(profile: { email: string | null; role: ProfileRole }): Promise<boolean> {
  if (!isMultiTenant()) return true;
  const { getAuthSettings } = await import('@/lib/auth/config');
  const { allowedEmailDomains, allowedEmails, source } = await getAuthSettings(SINGLE_ORG_ID);
  if (source === 'first-run' && profile.role === 'owner') return true;
  return isAllowedSignInEmail(profile.email ?? '', allowedEmailDomains, allowedEmails);
}

/** Whether an existing profile belongs to the org. */
export async function isOrgMember(profileId: string, orgId: string): Promise<boolean> {
  if (orgId === SINGLE_ORG_ID) {
    if (!isMultiTenant()) return true;
    const [profile] = await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, profileId)).limit(1);
    return profile?.email ? isDeploymentMemberEmail(profile.email) : false;
  }
  const [row] = await db
    .select({ id: orgMemberships.id })
    .from(orgMemberships)
    .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.profileId, profileId)))
    .limit(1);
  return Boolean(row);
}

/** {@link isOrgMember} by email: false for an email with no profile in another org. */
export async function isOrgMemberEmail(email: string, orgId: string): Promise<boolean> {
  if (orgId === SINGLE_ORG_ID) return isDeploymentMemberEmail(email);
  const [row] = await db
    .select({ id: orgMemberships.id })
    .from(orgMemberships)
    .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
    .where(and(eq(orgMemberships.orgId, orgId), eq(profiles.email, normalizeEmail(email))))
    .limit(1);
  return Boolean(row);
}

/**
 * {@link isDeploymentMember} as a condition on a profile's email and role
 * columns, for queries that list or count the deployment's org.
 * Single-tenant: always true. Multi-tenant it reads the policy once and passes
 * its domains and emails in as parameters. profiles.email is stored normalised
 * (normalizeEmail), so lower() is the only normalising it needs. Throws when
 * the policy can't be read.
 */
export async function deploymentMemberCondition(email: AnyColumn, role: AnyColumn): Promise<SQL> {
  if (!isMultiTenant()) return sql`true`;
  const { getAuthSettings } = await import('@/lib/auth/config');
  const { allowedEmailDomains, allowedEmails, source } = await getAuthSettings(SINGLE_ORG_ID);
  const address = sql`lower(${email})`;
  const admitted = [
    // isAllowedEmailDomain: exactly one '@' after a non-empty local part without whitespace.
    and(
      sql`strpos(${address}, '@') > 1 and ${address} not like '%@%@%' and split_part(${address}, '@', 1) !~ '[[:space:]]'`,
      inArray(sql`split_part(${address}, '@', 2)`, allowedEmailDomains.map((d) => d.toLowerCase())),
    ),
    inArray(address, allowedEmails),
  ];
  if (source === 'first-run') admitted.push(eq(role, 'owner'));
  return sql`coalesce(${or(...admitted)}, false)`;
}

// orgMemberCondition's own profile row: the query it is added to may select from profiles too.
const MEMBER_PROFILE = 'member_profile';
const memberProfile = alias(profiles, MEMBER_PROFILE);

/** A membership row in the row's org: what orgMemberCondition is with the deployment's policy admitting nobody. */
export function orgMembershipRowCondition(profileId: AnyColumn, orgId: AnyColumn): SQL {
  return sql`exists (select 1 from ${orgMemberships} where ${orgMemberships.orgId} = ${orgId} and ${orgMemberships.profileId} = ${profileId})`;
}

/**
 * {@link isOrgMember} as a condition on a query's own profile and org columns.
 * Multi-tenant, the deployment's org takes only the profiles its sign-in
 * policy admits ({@link deploymentMemberCondition}). Rejects while that policy
 * can't be read (getAuthSettings logs why); a caller that should fail closed
 * for the deployment's org only can fall back to {@link orgMembershipRowCondition},
 * or, knowing the org, use it outright for other orgs (canRunScheduledQuery).
 */
export async function orgMemberCondition(profileId: AnyColumn, orgId: AnyColumn): Promise<SQL> {
  const inOtherOrg = orgMembershipRowCondition(profileId, orgId);
  if (!isMultiTenant()) return or(eq(orgId, SINGLE_ORG_ID), inOtherOrg)!;
  const admitted = await deploymentMemberCondition(memberProfile.email, memberProfile.role);
  return or(
    and(eq(orgId, SINGLE_ORG_ID), sql`exists (select 1 from ${profiles} ${sql.identifier(MEMBER_PROFILE)} where ${memberProfile.id} = ${profileId} and ${admitted})`),
    inOtherOrg,
  )!;
}
