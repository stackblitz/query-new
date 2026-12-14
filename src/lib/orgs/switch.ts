import { and, asc, eq, ne } from 'drizzle-orm';
import { db } from '@/lib/db';
import { organizations, orgMemberships, profiles, SINGLE_ORG_ID, type ProfileRole } from '@/lib/db/schema';
import { getOrgAccess } from '@/lib/admin';
import { getBranding } from '@/lib/org-config/get-branding';
import { NoOrgError, resolveOrgId } from './context';
import { isDeploymentMemberEmail } from './membership';
import { isMultiTenant } from './platform';

// The org switcher (11.5a): the orgs a user can act in, and setting
// the one they act in (profiles.active_org_id, read by resolveOrgId).

export interface MyOrg {
  id: string;
  slug: string;
  name: string;
  /** Null only for a user with no profile row yet. */
  role: ProfileRole | null;
  /** The org resolveOrgId returns for them. */
  active: boolean;
}

/**
 * The deployment's own org (when its sign-in policy admits the user:
 * isDeploymentMemberEmail) plus every active org the user is a member of, by
 * name, and the org resolveOrgId returned for them: the one `active` marks,
 * returned even when the list doesn't hold it, and null for an account in no
 * org. The deployment's org is named after the company its org
 * config names: its row is seeded as "Default organization" by 0058.
 */
export async function listMyOrgs(user: {
  id: string;
  email: string;
  actingOrgId?: string;
}): Promise<{ orgs: MyOrg[]; activeOrgId: string | null }> {
  const inDeployment = await isDeploymentMemberEmail(user.email);
  const [deployment, memberships, access, activeOrgId, branding] = await Promise.all([
    inDeployment
      ? db
          .select({ id: organizations.id, slug: organizations.slug, name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, SINGLE_ORG_ID))
          .limit(1)
      : [],
    db
      .select({ id: organizations.id, slug: organizations.slug, name: organizations.name, role: orgMemberships.role })
      // org-scope: lists the user's own memberships across orgs, for the switcher
      .from(orgMemberships)
      .innerJoin(organizations, eq(organizations.id, orgMemberships.orgId))
      .where(
        and(
          eq(orgMemberships.profileId, user.id),
          ne(organizations.id, SINGLE_ORG_ID),
          eq(organizations.status, 'active'),
        ),
      )
      .orderBy(asc(organizations.name)),
    getOrgAccess(user.email, SINGLE_ORG_ID),
    resolveOrgId(user).catch((err: unknown) => {
      if (err instanceof NoOrgError) return null;
      throw err;
    }),
    getBranding(SINGLE_ORG_ID),
  ]);
  const orgs = [
    ...deployment.map((org) => ({ ...org, name: branding.companyName ?? org.name, role: access?.role ?? null })),
    ...memberships,
  ];
  return {
    orgs: orgs.sort((a, b) => a.name.localeCompare(b.name)).map((org) => ({ ...org, active: org.id === activeOrgId })),
    activeOrgId,
  };
}

/**
 * Makes `orgId` the org the user acts in. False, with nothing written, unless
 * multi-tenant and the org is the deployment's own (its sign-in policy
 * admitting them) or an active org they are a member of; callers answer every
 * refusal alike so it can't tell whether an org exists.
 */
export async function switchActiveOrg(user: { id: string; email: string }, orgId: string): Promise<boolean> {
  if (!isMultiTenant()) return false;
  if (orgId === SINGLE_ORG_ID) {
    if (!(await isDeploymentMemberEmail(user.email))) return false;
  } else {
    const [member] = await db
      .select({ id: orgMemberships.id })
      .from(orgMemberships)
      .innerJoin(organizations, eq(organizations.id, orgMemberships.orgId))
      .where(
        and(
          eq(orgMemberships.orgId, orgId),
          eq(orgMemberships.profileId, user.id),
          eq(organizations.status, 'active'),
        ),
      )
      .limit(1);
    if (!member) return false;
  }
  // A membership lost after this check is caught by resolveOrgId, which re-checks on every call.
  await db
    .update(profiles)
    .set({ activeOrgId: orgId === SINGLE_ORG_ID ? null : orgId, updatedAt: new Date() })
    .where(eq(profiles.id, user.id));
  return true;
}
