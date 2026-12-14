import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { signedInSessionOrUnavailable } from '@/lib/auth/signed-in-session';
import { isAdmin } from '@/lib/admin';
import { ensureProfile } from '@/lib/db/ensure-profile';
import { resolveOrgId } from '@/lib/orgs/context';
import { runWithOrg } from '@/lib/db/org-context';
import { errorCode, honouredImpersonation } from '@/lib/db/helpers';
import { authSessionIdOf } from '@/lib/auth/revoked-tokens';
import { getPlatformOrg } from '@/lib/platform/orgs';
import { supportCookieState } from '@/lib/platform/support-session';
import { normalizeEmail } from '@/lib/auth/validation';

export async function GET() {
  // A sign-out check that fails says neither, as below: a 401 would
  // hide the banner and stop its polls while the cookie may still be honoured.
  const session = await signedInSessionOrUnavailable();
  if (session === 'unavailable') {
    return NextResponse.json({ error: 'Sign-in status unavailable' }, { status: 503 });
  }
  if (!session?.user?.email) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const email = session.user.email;
  // A platform admin's support session, as getAuthenticatedUser
  // honours it: they act as its target in its org, where they are no admin.
  // Once it stopped server-side (an owner ended it; the org suspended
  // or deleted, the member removed; the member disabled),
  // its requests are refused until they leave; the banner says why.
  const state = await supportCookieState(email, authSessionIdOf(session)).catch(() => null);
  if (state) {
    const support = state.token;
    const org = await runWithOrg(support.orgId, () => getPlatformOrg(support.orgId));
    return NextResponse.json({
      isAdmin: false,
      impersonating: support.target.toLowerCase(),
      support: {
        orgId: support.orgId,
        orgName: org?.name ?? null,
        expiresAt: new Date(support.exp * 1000).toISOString(),
        ...(state.stopped && { stopped: state.stopped }),
      },
    });
  }

  const orgId = await resolveOrgId(await ensureProfile({ email }));
  const admin = await isAdmin(email, orgId);
  let impersonating: string | null = null;

  if (admin) {
    const cookie = (await cookies()).get('admin-impersonate');
    // Exactly when getAuthenticatedUser honours it: not once the
    // target left the org, was disabled or the start was stopped. A check that
    // fails says neither: the next request may honour the cookie again, so the
    // banner keeps what it showed (503) rather than hiding and stopping polls.
    let honoured: Awaited<ReturnType<typeof honouredImpersonation>>;
    try {
      honoured = await honouredImpersonation(email, cookie?.value, authSessionIdOf(session));
    } catch (err) {
      // Only the code is logged, as getAuthenticatedUser does.
      console.error('[impersonation] status check failed:', errorCode(err));
      return NextResponse.json({ error: 'Impersonation status unavailable' }, { status: 503 });
    }
    // The token keeps the target as the admin typed it; normalised as
    // getAuthenticatedUser acts as it, so it matches profile emails.
    impersonating = honoured ? normalizeEmail(honoured.token.target) : null;
  }

  return NextResponse.json({ isAdmin: admin, impersonating });
}
