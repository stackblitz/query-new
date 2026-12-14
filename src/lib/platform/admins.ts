import { NextResponse } from 'next/server';
import { authSessionIdOf } from '@/lib/auth/revoked-tokens';
import { signedInSession } from '@/lib/auth/signed-in-session';
import { normalizeEmail } from '@/lib/auth/validation';

// Platform admins: the deployment's staff, who run the platform
// console (/platform) across every org and restore deleted orgs,
// whose owners can no longer sign in to them. Named by PLATFORM_ADMIN_EMAILS, a
// comma-separated list, and nothing else: there is no UI to grant it. It is
// separate from org roles: being one grants nothing inside any org (no org
// admin pages, no data), and an org's owner is not one unless listed.

/** The normalized emails in PLATFORM_ADMIN_EMAILS. Read per call, so a changed env applies without a restart. */
export function platformAdminEmails(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    (env.PLATFORM_ADMIN_EMAILS ?? '')
      .split(',')
      .map(normalizeEmail)
      .filter((email) => email.includes('@')),
  );
}

export function isPlatformAdmin(email: string | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
  return typeof email === 'string' && platformAdminEmails(env).has(normalizeEmail(email));
}

/**
 * The signed-in platform admin's normalized email, or null. Checks the real
 * session email, so impersonating someone never makes or unmakes one.
 */
export async function sessionPlatformAdmin(): Promise<string | null> {
  const email = (await signedInSession())?.user?.email;
  return email && isPlatformAdmin(email) ? normalizeEmail(email) : null;
}

/**
 * For platform API routes: the admin's normalized email and their sign-in's
 * sid, or a 404 for anyone else, signed out included, so the routes don't
 * reveal they exist.
 *
 *   const admin = await requirePlatformAdmin();
 *   if (admin instanceof NextResponse) return admin;
 */
export async function requirePlatformAdmin(): Promise<{ email: string; authSessionId?: string } | NextResponse> {
  const session = await signedInSession();
  const email = session?.user?.email;
  if (!email || !isPlatformAdmin(email)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return { email: normalizeEmail(email), authSessionId: authSessionIdOf(session) };
}
