import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { bindOrg, openRequestOrgScope } from '@/lib/db/org-context';
import type { SupportToken } from '@/lib/impersonation-token';
import { isMultiTenant } from './platform';

// The org a request acts in. Every query on a table with org_id
// filters by it, and every insert sets it; src/lib/orgs/org-scope.test.ts lists
// the queries that don't yet.
//
// Single-tenant: always SINGLE_ORG_ID, with no query. Multi-tenant:
// the org the user switched to (src/lib/orgs/switch.ts), checked on every call
// so losing the membership or the org being suspended moves them on at their
// next request: to the deployment's org if its sign-in policy admits them, else
// to another org they are in. An account in no org gets NoOrgError,
// never the deployment's org.
//
// Under DB_RLS=enforce it also scopes the rest of the request to that org
// (src/lib/db/org-context.ts): the scope opens before the first await, so the
// caller's code after `await resolveOrgId(user)` runs in it.

/**
 * Multi-tenant only: the account is in no org, so it may act in none.
 *
 * It carries the digest of next/navigation's forbidden(), so a route handler
 * that lets it escape answers 403, not 500. One place for every
 * API route; forbidden() itself needs experimental.authInterrupts.
 */
export class NoOrgError extends Error {
  readonly digest = 'NEXT_HTTP_ERROR_FALLBACK;403';

  constructor() {
    super('This account is not a member of any organization');
    this.name = 'NoOrgError';
  }
}

/**
 * For `resolveOrgId(user).catch(noOrgAsNull)`: NoOrgError as no org (null);
 * any other error still throws. Where a signed-out visitor may read too (a
 * public paper), an account in no org reads as signed out.
 */
export function noOrgAsNull(err: unknown): null {
  if (err instanceof NoOrgError) return null;
  throw err;
}

type OrgUser = { id: string; actingOrgId?: string; supportSessionId?: string; supportToken?: SupportToken; realEmail?: string };

export async function resolveOrgId(user: OrgUser): Promise<string> {
  openRequestOrgScope();
  const orgId = await findOrgId(user);
  bindOrg(orgId);
  return orgId;
}

async function findOrgId(user: OrgUser): Promise<string> {
  if (user.supportSessionId) {
    // A support session acts in the target's org, and only for a
    // platform admin. Imported lazily: they pull in Auth.js and the DB.
    const [{ isPlatformAdmin }, { supportSessionLive }] = await Promise.all([
      import('@/lib/platform/admins'),
      import('@/lib/platform/support-session'),
    ]);
    const token = user.supportToken;
    if (!user.actingOrgId || token?.orgId !== user.actingOrgId || token.sessionId !== user.supportSessionId || !isPlatformAdmin(user.realEmail)) {
      throw new NoOrgError();
    }
    // Checked again, not taken from the request's start: a stream keeps `user`
    // and calls this for as long as it lives (src/app/api/sessions/[id]/stream),
    // so it must stop once the session is ended, expires or its target leaves.
    if (!(await supportSessionLive(token))) throw new NoOrgError();
    return user.actingOrgId;
  }
  // An impersonating admin acts in their own org, not the target's.
  if (user.actingOrgId) return user.actingOrgId;
  if (!isMultiTenant()) return SINGLE_ORG_ID;

  // Imported lazily so the single-tenant path (and modules that only import this) open no pool.
  const [{ db }, { organizations, orgMemberships, profiles }, { and, asc, eq, ne }, { isDeploymentMemberEmail }] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/db/schema'),
    import('drizzle-orm'),
    import('./membership'),
  ]);
  const [row] = await db
    .select({ email: profiles.email, activeOrgId: organizations.id })
    .from(profiles)
    .leftJoin(
      orgMemberships,
      and(eq(orgMemberships.profileId, profiles.id), eq(orgMemberships.orgId, profiles.activeOrgId)),
    )
    .leftJoin(
      organizations,
      and(eq(organizations.id, orgMemberships.orgId), ne(organizations.id, SINGLE_ORG_ID), eq(organizations.status, 'active')),
    )
    .where(eq(profiles.id, user.id))
    .limit(1);
  if (!row) throw new NoOrgError();
  if (row.activeOrgId) return row.activeOrgId;
  if (row.email && (await isDeploymentMemberEmail(row.email))) return SINGLE_ORG_ID;

  // Not admitted by the deployment's policy: the first other org they joined,
  // e.g. one whose invitation they accepted without switching to it.
  const [other] = await db
    .select({ orgId: organizations.id })
    // org-scope: the user's own memberships across orgs, to pick the one they act in
    .from(orgMemberships)
    .innerJoin(organizations, eq(organizations.id, orgMemberships.orgId))
    .where(and(eq(orgMemberships.profileId, user.id), ne(organizations.id, SINGLE_ORG_ID), eq(organizations.status, 'active')))
    .orderBy(asc(orgMemberships.createdAt))
    .limit(1);
  if (other) return other.orgId;
  throw new NoOrgError();
}
