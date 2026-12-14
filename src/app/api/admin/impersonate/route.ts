import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { secureCookie } from '@/lib/http/secure-cookie';
import { NextResponse } from 'next/server';
import { getAccount, getOrgAccess, IMPERSONATION_MAX_AGE_SECONDS, isAdminRole } from '@/lib/admin';
import { requireAdmin } from '@/lib/auth/require-admin';
import { type AuditEvent, recordAuditEventsInTheirOrgs } from '@/lib/audit';
import { markImpersonationStopped } from '@/lib/db/helpers';
import { stopImpersonation } from '@/lib/impersonation-exit';
import { signImpersonationToken, verifyImpersonationToken } from '@/lib/impersonation-token';
import { isOrgMemberEmail } from '@/lib/orgs/membership';
import { isMultiTenant } from '@/lib/orgs/platform';
import { signInAllowed } from '@/lib/orgs/stream-access';
import { reachesRole } from '@/lib/roles/reach';

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const body = await request.json().catch(() => null);
  const rawEmail = body?.email;

  if (!rawEmail || typeof rawEmail !== 'string') {
    return NextResponse.json({ error: 'Email is required' }, { status: 400 });
  }

  // Case is kept as typed for the audit row; getAccount normalises it
  // before the profile lookup.
  const email = rawEmail.trim();
  if (!EMAIL_SHAPE.test(email)) {
    return NextResponse.json({ error: 'Invalid email' }, { status: 400 });
  }
  // Only an existing account in the admin's org, not disabled, that could sign
  // in: single-tenant every email is in the org, removing a member disables
  // them, and getAuthenticatedUser won't create a target's profile.
  // Fresh: the cache can hold a miss from before a first sign-in.
  // Multi-tenant, isOrgMemberEmail already asks the policy. All get the same answer.
  const account = await getAccount(email, { fresh: true });
  if (
    !account ||
    account.disabled ||
    !(await isOrgMemberEmail(email, admin.orgId)) ||
    (!isMultiTenant() && !(await signInAllowed(email)))
  ) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  }
  // Only someone the admin could change (src/lib/roles/manage.ts): acting as an
  // owner would show an admin the owner's private data and lend them the
  // owner's role. Both roles are this org's, read fresh, so a
  // promotion or demotion that just happened counts, the admin's own too:
  // requireAdmin's check is cached.
  const [actorAccess, targetAccess] = await Promise.all([
    getOrgAccess(admin.email, admin.orgId, { fresh: true }),
    getOrgAccess(email, admin.orgId, { fresh: true }),
  ]);
  if (!targetAccess) return NextResponse.json({ error: 'User not found' }, { status: 404 });
  if (!actorAccess || actorAccess.disabled || !isAdminRole(actorAccess.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  if (!reachesRole(actorAccess.role, targetAccess.role)) {
    return NextResponse.json({ error: 'Only an owner can impersonate an owner' }, { status: 403 });
  }

  // Signed before the audit write: without AUTH_SECRET this throws, and no
  // start row is recorded for an impersonation that never happens. The verify
  // below cannot then throw for the same reason.
  // Bound to the admin's org: it stops applying if they switch orgs. startId
  // ties this start to its stop row, which open streams look for.
  // Bound to this sign-in too: no later one resumes it. Every session has a
  // sid (src/auth.ts's jwt callback); without one the token could never be honoured.
  if (!admin.authSessionId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const startId = randomUUID();
  const token = signImpersonationToken({ target: email, actor: admin.email, orgId: admin.orgId, sid: admin.authSessionId, startId });
  const cookieStore = await cookies();
  const raw = cookieStore.get('admin-impersonate')?.value || null;
  // As on exit, only a verified target is audited, in the org it started in.
  const previousToken = raw ? verifyImpersonationToken(raw, admin.email) : null;
  const previous = previousToken?.target ?? null;

  // The admin's own org: the audit trail is theirs, not the target's.
  const orgId = admin.orgId;
  // Never impersonate without a record of it. Switching targets also closes
  // the previous session, in the same transaction, so every start has a stop.
  // Each row is written in its own org (DB_RLS): the stop row's may be another
  // one, named by the verified token.
  const events: AuditEvent[] = [];
  if (raw) {
    events.push({
      orgId: previousToken?.orgId ?? orgId,
      actorEmail: admin.email,
      action: 'impersonation.stop',
      target: previous,
      // The new target's email goes only in a stop row of the admin's own org:
      // the old session's org may be another one. Unverified cookies (origin
      // unknown) fail closed.
      metadata: {
        ...(previousToken?.orgId === orgId ? { switchedTo: email } : {}),
        verified: previous !== null,
        // Ends the previous session's streams in other tabs.
        ...(previousToken ? { startId: previousToken.startId } : {}),
      },
    });
  }
  events.push({
    orgId,
    actorEmail: admin.email,
    action: 'impersonation.start',
    target: email,
    metadata: { maxAgeSeconds: IMPERSONATION_MAX_AGE_SECONDS, startId },
  });
  try {
    await recordAuditEventsInTheirOrgs(events);
  } catch (err) {
    console.error('[admin/impersonate] audit write failed, refusing to impersonate:', err);
    return NextResponse.json({ error: 'Failed to record impersonation' }, { status: 500 });
  }
  // This replica refuses a copy of the previous cookie at once.
  if (previousToken) markImpersonationStopped(previousToken.startId, previousToken.exp);

  const isSecure = secureCookie(request);

  cookieStore.set('admin-impersonate', token, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: IMPERSONATION_MAX_AGE_SECONDS,
  });

  return NextResponse.json({ success: true, impersonating: email });
}

export async function DELETE() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const unrecorded = await stopImpersonation(admin.email, admin.orgId);
  // Still a success: the cookie is cleared here. The client warns the admin.
  return NextResponse.json({ success: true, ...(unrecorded && { stopUnrecordedUntil: unrecorded.unrecordedUntil.toISOString() }) });
}
