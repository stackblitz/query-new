import { getAccount, getOrgAccess, isAdmin } from '@/lib/admin';
import { sessionSignedOut } from '@/lib/auth/revoked-tokens';
import { SIGN_IN_ORG_ID } from '@/lib/auth/sign-in-org';
import { isAllowedSignInEmail } from '@/lib/auth/validation';
import { reachesRole } from '@/lib/roles/reach';
import { impersonationStopped } from '@/lib/impersonation-stop';
import type { ImpersonationToken, SupportToken } from '@/lib/impersonation-token';
import { resolveOrgId } from './context';
import { isOrgMemberEmail } from './membership';
import { isMultiTenant } from './platform';

// A stream keeps the user its request authenticated for up to maxDuration
// (15 min), and nothing re-runs auth() or getAuthenticatedUser while it is
// open. streamAccessHolds asks what a fresh request would, so the
// stream ends instead of outliving the access it opened with.

export type StreamUser = {
  id: string;
  email: string;
  realEmail?: string;
  realUserId?: string;
  actingOrgId?: string;
  supportSessionId?: string;
  supportToken?: SupportToken;
  impersonationToken?: ImpersonationToken;
  /** The Auth.js session's sid (getAuthenticatedUser). Without one the stream ends: nothing could sign it out. */
  authSessionId?: string;
};

/**
 * Whether `user` may still act in `orgId`, the org its stream opened in:
 * - the session it signed in with hasn't signed out, in any tab,
 *   and has a sid to ask that by;
 * - resolveOrgId still answers `orgId`: membership in the org, the org not
 *   suspended, no org switch, and a support session still live;
 * - the signed-in account is neither disabled nor deleted, which signs it out
 *   at its next auth() (src/lib/auth/session-access.ts). Single-tenant,
 *   removing a member disables them, and resolveOrgId reads nothing;
 * - single-tenant, the signed-in email still passes the sign-in policy, which
 *   the jwt callback rechecks on every refresh (nextToken,
 *   src/lib/auth/providers.ts); multi-tenant, any account keeps its session;
 * - an org admin's impersonation holds as getAuthenticatedUser checks it: the
 *   token unexpired, the admin still an admin acting in that org, its target
 *   still a member with an account that isn't disabled and,
 *   single-tenant, still passes the sign-in policy, with a role
 *   no higher than the admin's; and not
 *   stopped since in another tab (a fresh request asks too, cached).
 * Throws when a check can't be made; callers end the stream (fail closed).
 */
export async function streamAccessHolds(user: StreamUser, orgId: string, nowMs: number = Date.now()): Promise<boolean> {
  const realEmail = user.realEmail ?? user.email;
  const realUserId = user.realUserId ?? user.id;
  if (!user.authSessionId || (await sessionSignedOut(user.authSessionId))) return false;
  if (!isMultiTenant() && !(await signInAllowed(realEmail))) return false;
  if (user.actingOrgId && !user.supportSessionId) {
    const token = user.impersonationToken;
    if (!token || token.orgId !== orgId || token.exp * 1000 <= nowMs) return false;
    // Before resolveOrgId(user) below, so the request's org scope ends on orgId.
    if ((await resolveOrgId({ id: realUserId })) !== orgId) return false;
    if (!(await isAdmin(realEmail, orgId))) return false;
    if (!(await isOrgMemberEmail(token.target, orgId))) return false;
    // Through the same cache: no account is no target, and
    // single-tenant, removal only disables.
    const t = await getAccount(token.target);
    if (!t || t.disabled) return false;
    // Its role in the org still no higher than the admin's.
    const [actorAccess, targetAccess] = await Promise.all([
      getOrgAccess(realEmail, orgId),
      getOrgAccess(token.target, orgId).then((a) => a ?? getOrgAccess(token.target, orgId, { fresh: true })),
    ]);
    if (!actorAccess || !targetAccess || !reachesRole(actorAccess.role, targetAccess.role)) return false;
    if (!isMultiTenant() && !(await signInAllowed(token.target))) return false;
    if (await impersonationStopped(token)) return false;
  }
  if ((await resolveOrgId(user)) !== orgId) return false;
  return accountHolds(realEmail, realUserId);
}

/**
 * The deployment's sign-in policy still admits `email`, as src/auth.ts's jwt
 * callback asks it. A first-run install's settings can predate an owner, so a
 * refusal there re-reads the owners, as that callback does; unlike it, a
 * failed re-read throws (fail closed).
 */
export async function signInAllowed(email: string): Promise<boolean> {
  // Imported lazily, as in ./membership: auth/config pulls in the org config and its DB client.
  const { getAuthSettings } = await import('@/lib/auth/config');
  const { source, allowedEmailDomains, allowedEmails } = await getAuthSettings(SIGN_IN_ORG_ID);
  if (isAllowedSignInEmail(email, allowedEmailDomains, allowedEmails)) return true;
  if (source !== 'first-run') return false;
  const { getFirstRunOwners } = await import('@/lib/auth/setup');
  return isAllowedSignInEmail(email, [], await getFirstRunOwners());
}

/** The account still holds this email and isn't disabled, as nextSessionToken checks. */
async function accountHolds(email: string, profileId: string): Promise<boolean> {
  let account = await getAccount(email);
  // The cache can still hold a miss from before the profile was created.
  if (account?.profileId !== profileId) account = await getAccount(email, { fresh: true });
  return account?.profileId === profileId && !account.disabled;
}
