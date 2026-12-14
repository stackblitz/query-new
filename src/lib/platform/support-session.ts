import { cookies } from 'next/headers';
import { isDisabled } from '@/lib/admin';
import { runWithOrg } from '@/lib/db/org-context';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { type SupportToken, verifySupportToken } from '@/lib/impersonation-token';
import { isOrgMemberEmail } from '@/lib/orgs/membership';
import { withTimeout } from '@/lib/with-timeout';
import { isPlatformAdmin } from './admins';
import { SUPPORT_COOKIE } from './support-cookie';
import { endSupportSession, type SupportStop, supportSessionStatus } from './support';

// As stopImpersonation's: a hung DB must not hold sign-out, and the cookie is cleared anyway.
const END_WRITE_BUDGET_MS = 3_000;

/**
 * The support session the request's cookie carries, or null: only
 * for a platform admin (the real session email) signed in as `authSessionId`
 * (the session's sid), with a token issued to them under that sign-in whose
 * session is still live (supportSessionLive). The token's org is the
 * only one it acts in. Also the admin's still-unexpired session that stopped
 * server-side (SupportStop: ended by one of its org's owners; the org
 * suspended or deleted, its target removed or their account deleted;
 * for good; its target disabled): `stopped` set. Its
 * requests are refused rather than run as the admin in their own org, until
 * they leave it. Null outside a request (no cookies); throws when a cookie is
 * there but can't be checked (no AUTH_SECRET, the DB failing).
 */
export async function supportCookieState(
  realEmail: string,
  authSessionId: string | undefined,
): Promise<{ token: SupportToken; stopped: SupportStop | null } | null> {
  if (!isPlatformAdmin(realEmail)) return null;
  let raw: string | undefined;
  try {
    raw = (await cookies()).get(SUPPORT_COOKIE)?.value;
  } catch {
    // cookies() outside a request (cron jobs, scripts).
    return null;
  }
  if (!raw) return null;
  const token = verifySupportToken(raw, realEmail);
  // Only in the sign-in that started it: a session that ended without a
  // sign-out event (expired, or refused by the jwt callback) leaves the cookie
  // behind. Before the DB: one stopped since doesn't refuse the new sign-in.
  if (!token || token.sid !== authSessionId) return null;
  const check = await checkSupportSession(token);
  if (check.stopped) return { token, stopped: check.stopped };
  return check.live ? { token, stopped: null } : null;
}

/**
 * Whether a verified token's session still holds: unexpired, on server-side
 * (supportSessionStatus: no end row, by the platform or by an owner), and its
 * target still a member of its org and not disabled. Also asked by resolveOrgId on every call,
 * for a stream that outlives its request. Throws when the DB fails.
 */
export async function supportSessionLive(token: SupportToken, nowMs: number = Date.now()): Promise<boolean> {
  return (await checkSupportSession(token, nowMs)).live;
}

/**
 * Ends the support session this browser's cookie carries for `adminEmail`,
 * server-side (an end row, so a copy of the cookie stops working too), and
 * clears the cookie, as leaving it does (DELETE
 * /api/platform/orgs/[id]/support-session), in whatever org it is. For
 * sign-out (src/auth.ts), after which the next sign-in within its hour would
 * otherwise resume it. With no cookie does nothing; never throws on
 * a failed write.
 */
export async function leaveSupportSession(adminEmail: string): Promise<void> {
  const cookieStore = await cookies();
  const raw = cookieStore.get(SUPPORT_COOKIE)?.value;
  if (!raw) return;
  try {
    const token = verifySupportToken(raw, adminEmail);
    // One already ended or stopped (by one of the org's owners) gets no second end row.
    if (token) {
      await withTimeout(
        (async () => {
          // The token's actor, lowercased when signed and matched to this admin, as the DELETE route's admin.email.
          if ((await supportSessionStatus(token)).active) await endSupportSession(token, token.actor);
        })(),
        END_WRITE_BUDGET_MS,
      );
    }
  } catch (err) {
    // Signing out must always work; a copy of the cookie then works until its expiry.
    console.error('[platform/support-session] failed to record the end on sign-out:', err instanceof Error ? err.name : 'unknown');
  }
  cookieStore.set(SUPPORT_COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 });
}

async function checkSupportSession(
  token: SupportToken,
  nowMs: number = Date.now(),
): Promise<{ live: boolean; stopped: SupportStop | null }> {
  if (token.orgId === SINGLE_ORG_ID || token.exp * 1000 <= nowMs) return { live: false, stopped: null };
  const status = await supportSessionStatus(token, new Date(nowMs));
  if (!status.active) return { live: false, stopped: status.stopped };
  if (!(await runWithOrg(token.orgId, () => isOrgMemberEmail(token.target, token.orgId)))) return { live: false, stopped: { why: 'member-removed' } };
  // Disabling is per account and keeps its memberships in other orgs.
  if (await isDisabled(token.target)) return { live: false, stopped: { why: 'account-disabled' } };
  return { live: true, stopped: null };
}
