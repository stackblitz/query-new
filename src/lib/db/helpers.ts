import { cookies, headers } from 'next/headers';
import { getAccount, getOrgAccess, IMPERSONATION_MAX_AGE_SECONDS, isAdmin } from '@/lib/admin';
import { resolveOrgId } from '@/lib/orgs/context';
import { isOrgMemberEmail } from '@/lib/orgs/membership';
import { isMultiTenant } from '@/lib/orgs/platform';
import { signInAllowed } from '@/lib/orgs/stream-access';
import { type ImpersonationToken, verifyImpersonationToken } from '@/lib/impersonation-token';
import { impersonationStopped } from '@/lib/impersonation-stop';
import { authSessionIdOf } from '@/lib/auth/revoked-tokens';
import { signedInSession } from '@/lib/auth/signed-in-session';
import { normalizeEmail } from '@/lib/auth/validation';
import { bootstrapRoles } from '@/lib/roles/bootstrap';
import { reachesRole } from '@/lib/roles/reach';
import { recordSupportRequest } from '@/lib/platform/support';
import { SUPPORT_REQUEST_HEADER } from '@/lib/platform/support-cookie';
import { supportCookieState } from '@/lib/platform/support-session';
import { ensureProfile } from './ensure-profile';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Exit clears the cookie only in the browser it ran in; a copy elsewhere ends
// once its stop row is seen, within the access caches' TTL rather
// than a query on every request. By startId: one start, at most one stop.
const STOP_CACHE_TTL_MS = 30_000;
declare global {
  var _impersonationStopChecks: Map<string, { stopped: boolean; until: number }> | undefined;
}
// On globalThis, as the access caches are: a second copy of this module would keep its own marks.
const stopChecks = (globalThis._impersonationStopChecks ??= new Map());

/**
 * A stop is never undone, so it is kept until the token expires (never longer
 * than a token lives): once Exit's every write failed, this entry is
 * the only record of it, and a re-read would find no row and honour copies again.
 */
function stopKeptUntil(now: number, expSeconds?: number): number {
  const latest = now + IMPERSONATION_MAX_AGE_SECONDS * 1000;
  return expSeconds === undefined ? latest : Math.min(expSeconds * 1000, latest);
}

function sweepStopChecks(now: number): void {
  for (const [startId, entry] of stopChecks) if (now >= entry.until) stopChecks.delete(startId);
}

/** impersonationStopped, cached per start. Throws when the DB fails (nothing cached). */
async function impersonationStoppedCached(token: ImpersonationToken): Promise<boolean> {
  const now = Date.now();
  const cached = stopChecks.get(token.startId);
  if (cached && now < cached.until) return cached.stopped;
  const stopped = await impersonationStopped(token);
  sweepStopChecks(now);
  // A stop marked while this read was in flight stands; a "not stopped" read never replaces one.
  if (stopChecks.get(token.startId)?.stopped) return true;
  stopChecks.set(token.startId, { stopped, until: stopped ? stopKeptUntil(now, token.exp) : now + STOP_CACHE_TTL_MS });
  return stopped;
}

/**
 * Records `startId` as stopped in this process (Exit, or a switch), whatever
 * its stop row's write does: a copy of the cookie is refused here at once, and
 * until `expSeconds` (the token's exp), even when no write landed. Other
 * replicas learn of it only from a recorded stop.
 */
export function markImpersonationStopped(startId: string, expSeconds?: number): void {
  const now = Date.now();
  sweepStopChecks(now);
  stopChecks.set(startId, { stopped: true, until: stopKeptUntil(now, expSeconds) });
}

/** The error's class, plus the driver's code (a SQLSTATE, or a Node code like ECONNREFUSED) from it or its causes. */
export function errorCode(err: unknown): string {
  const name = err instanceof Error ? err.name : 'unknown';
  for (let e = err, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return `${name} (${code})`;
  }
  return name;
}

/**
 * The admin-impersonation cookie getAuthenticatedUser honours for `realEmail`
 * signed in as `authSessionId` (the session's sid), or null. Exported so
 * /api/admin/status reports the same decision. Throws when a check
 * fails (DB down): the caller acts as the admin.
 */
export async function honouredImpersonation(realEmail: string, cookie: string | undefined, authSessionId: string | undefined) {
  if (!cookie) return null;
  // An admin of the org they act in (their own, not the target's).
  const realProfile = await ensureProfile({ email: realEmail });
  const realOrgId = await resolveOrgId(realProfile);
  const verified = realOrgId && (await isAdmin(realEmail, realOrgId)) ? verifyImpersonationToken(cookie, realEmail) : null;
  // Only in the org it was started in: switching orgs ends it. Only in the
  // sign-in that started it: a session that ended without a sign-out event
  // (expired, or refused by the jwt callback) leaves the cookie behind.
  const token = verified && verified.orgId === realOrgId && verified.sid === authSessionId ? verified : null;
  if (!token) return null;

  // Only while the target is still in that org, and not disabled: single-tenant
  // every email is in the org, and removing a member disables them.
  // Looked up, never created: no account (never had one, or deleted) is no
  // target. A miss is asked again uncached: this replica's cache can
  // hold one from before the target's first sign-in, which POST's fresh read
  // refreshed only on its own replica. And not exited or switched away from
  // since, in any browser. Single-tenant, still admitted by the
  // sign-in policy, as POST asked at the start.
  const target =
    (await isOrgMemberEmail(token.target, realOrgId)) && (isMultiTenant() || (await signInAllowed(token.target)))
      ? ((await getAccount(token.target)) ?? (await getAccount(token.target, { fresh: true })))
      : null;
  if (!target || target.disabled) return null;
  // And never above the admin's own role in that org, as POST asked at the
  // start: the target's promotion or the admin's demotion since ends it.
  // A miss is asked again uncached, as above.
  const [actorAccess, targetAccess] = await Promise.all([
    getOrgAccess(realEmail, realOrgId),
    getOrgAccess(token.target, realOrgId).then((a) => a ?? getOrgAccess(token.target, realOrgId, { fresh: true })),
  ]);
  if (!actorAccess || !targetAccess || !reachesRole(actorAccess.role, targetAccess.role)) return null;
  if (await impersonationStoppedCached(token)) return null;
  return { token, target, realProfile, realOrgId };
}

/**
 * Authenticates the current request via NextAuth and ensures
 * a profile row exists in the RDS database.
 * Returns a user object with the profile's UUID id and email, or null.
 *
 * When an admin user has a valid, unexpired impersonation token issued to
 * them, returns the impersonated user's profile instead; so does a platform
 * admin's support session (src/lib/platform/support.ts), in the target's org.
 */
export async function getAuthenticatedUser() {
  // Not a copy of a signed-out session's cookie.
  const session = await signedInSession();

  if (!session?.user?.email) return null;

  const realEmail = session.user.email;
  // The sign-in this request came with: its streams end once it signs out.
  const authSessionId = authSessionIdOf(session);

  // A platform admin's support session in another org, ahead of
  // an org admin's impersonation in their own. One that can't be checked
  // refuses the request rather than run it as the admin, in their own org.
  let supportState;
  try {
    supportState = await supportCookieState(realEmail, authSessionId);
  } catch (err) {
    console.error('[support] session check failed, refusing the request:', err instanceof Error ? err.name : 'unknown');
    return null;
  }
  // Stopped server-side (ended by one of the org's owners; the org
  // suspended or deleted, the member removed; the member disabled):
  // refused, not run as the admin in their own org, until they leave
  // it from the banner (which clears the cookie).
  if (supportState?.stopped) return null;
  const support = supportState?.token;
  if (support) {
    // Every mutation is audited before it runs, and none runs unaudited: with
    // no audit row the request is refused (null: 401). The proxy sets the
    // header on every request; one without it is audited as unknown.
    const stamp = (await headers()).get(SUPPORT_REQUEST_HEADER) ?? '';
    const space = stamp.indexOf(' ');
    const method = space > 0 ? stamp.slice(0, space) : 'unknown';
    if (!READ_METHODS.has(method)) {
      try {
        await recordSupportRequest(support, method, space > 0 ? stamp.slice(space + 1) : 'unknown');
      } catch (err) {
        console.error('[support] audit write failed, refusing the request:', err instanceof Error ? err.name : 'unknown');
        return null;
      }
    }
    const targetEmail = normalizeEmail(support.target);
    const [realProfile, profile] = await Promise.all([ensureProfile({ email: realEmail }), ensureProfile({ email: targetEmail })]);
    return {
      id: profile.id,
      email: targetEmail,
      isImpersonating: true,
      realEmail,
      realUserId: realProfile.id,
      // The target's org: resolveOrgId honours it only for a platform admin.
      actingOrgId: support.orgId,
      supportSessionId: support.sessionId,
      // resolveOrgId re-verifies it on every call (a stream calls it for as long as it lives).
      supportToken: support,
      authSessionId,
    };
  }

  // Check for admin impersonation
  let checkingCookie = false;
  try {
    const impersonateCookie = (await cookies()).get('admin-impersonate');
    checkingCookie = Boolean(impersonateCookie?.value);
    const honoured = await honouredImpersonation(realEmail, impersonateCookie?.value, authSessionId);
    if (honoured) {
      const { token, target, realProfile, realOrgId } = honoured;
      // Normalised like the lookup, so id and email describe the same profile.
      const impersonatedEmail = normalizeEmail(token.target);
      return {
        id: target.profileId,
        email: impersonatedEmail,
        isImpersonating: true,
        realEmail,
        // The admin's own profile: query history's acting_user_id.
        realUserId: realProfile.id,
        // The admin acts in their own org (resolveOrgId), not the target's.
        actingOrgId: realOrgId,
        // A stream re-checks it while it lives (src/lib/orgs/stream-access.ts).
        impersonationToken: token,
        authSessionId,
      };
    }
  } catch (err) {
    // cookies() not available outside request context (e.g. cron jobs). A
    // check that fails (DB down) lands here too: the admin, never the target.
    // Only the code is logged: a query error's message can quote its params.
    if (checkingCookie) console.error('[impersonation] check failed, acting as the admin:', errorCode(err));
  }

  // Sessions from before roles existed never pass the signIn callback again,
  // so the first-user owner claim is offered here too. Free once an owner exists.
  try {
    await bootstrapRoles({ signedInEmail: realEmail });
  } catch (err) {
    console.error('[roles] Bootstrap failed:', err);
  }

  const profile = await ensureProfile({ email: realEmail });
  return { id: profile.id, email: normalizeEmail(realEmail), authSessionId };
}
