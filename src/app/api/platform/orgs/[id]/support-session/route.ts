import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { secureCookie } from '@/lib/http/secure-cookie';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { signSupportToken, verifySupportToken } from '@/lib/impersonation-token';
import { requirePlatformAdmin } from '@/lib/platform/admins';
import { endSupportSession, listSupportMembers, startSupportSession, supportSessionActive } from '@/lib/platform/support';
import { SUPPORT_COOKIE, SUPPORT_SESSION_MAX_MINUTES } from '@/lib/platform/support-cookie';

// Support access into an org from the platform console: GET its
// members to pick from, POST to act as one of them for up to an hour, DELETE to
// end it. Audited in that org (src/lib/platform/support.ts). 404 for anyone
// but a platform admin; cross-site requests are refused by the proxy.
const StartSchema = z.strictObject({
  email: z.string().trim().max(320).pipe(z.email()),
  reason: z.string().trim().min(1).max(500),
  minutes: z.number().int().min(1).max(SUPPORT_SESSION_MAX_MINUTES).optional(),
});

const DEPLOYMENT_REFUSED =
  "Support access isn't offered into the deployment's own organization: its admins impersonate its members from Settings → Admin, audited there.";

async function orgId(params: Promise<{ id: string }>): Promise<string | null> {
  const { id } = await params;
  // guid, not uuid: SINGLE_ORG_ID (…0001) fails z.uuid(); it gets its own answer.
  return z.guid().safeParse(id).success ? id : null;
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin();
  if (admin instanceof NextResponse) return admin;
  const id = await orgId(params);
  if (!id) return NextResponse.json({ error: 'Invalid org id' }, { status: 400 });
  if (id === SINGLE_ORG_ID) return NextResponse.json({ error: DEPLOYMENT_REFUSED }, { status: 400 });

  const members = await listSupportMembers(id);
  if (!members) return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
  return NextResponse.json({ members, maxMinutes: SUPPORT_SESSION_MAX_MINUTES });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin();
  if (admin instanceof NextResponse) return admin;
  const id = await orgId(params);
  if (!id) return NextResponse.json({ error: 'Invalid org id' }, { status: 400 });
  const body = StartSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  if (id === SINGLE_ORG_ID) return NextResponse.json({ error: DEPLOYMENT_REFUSED }, { status: 400 });

  const minutes = body.data.minutes ?? SUPPORT_SESSION_MAX_MINUTES;
  const now = Date.now();
  const expiresAt = new Date(now + minutes * 60_000);
  // Bound to this sign-in: no later one resumes it, as an
  // impersonation. Every session has a sid (src/auth.ts's jwt
  // callback); without one the token could never be honoured. 404 as signed out.
  if (!admin.authSessionId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const sessionId = randomUUID();
  // Signed before anything is recorded: without AUTH_SECRET this throws, and
  // no start row is written for a session that never happens.
  const token = signSupportToken({
    sessionId,
    target: body.data.email,
    actor: admin.email,
    orgId: id,
    sid: admin.authSessionId,
    exp: Math.floor(expiresAt.getTime() / 1000),
  });
  const cookieStore = await cookies();
  // A session still on is ended with this one's start, so each start has an end.
  const previous = verifySupportToken(cookieStore.get(SUPPORT_COOKIE)?.value, admin.email, now);

  let result;
  try {
    const replacing = previous && (await supportSessionActive(previous)) ? previous : null;
    result = await startSupportSession({
      sessionId,
      orgId: id,
      adminEmail: admin.email,
      targetEmail: body.data.email,
      reason: body.data.reason,
      expiresAt,
      replacing,
    });
  } catch (err) {
    console.error('[platform/support-session] audit write failed, refusing support access:', err instanceof Error ? err.name : 'unknown');
    return NextResponse.json({ error: 'Failed to record support access' }, { status: 500 });
  }
  if (result === 'deployment') return NextResponse.json({ error: DEPLOYMENT_REFUSED }, { status: 400 });
  if (result === 'not-found') return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
  if (result === 'inactive') return NextResponse.json({ error: 'Only an active organization can be given support access' }, { status: 409 });
  if (result === 'not-member') return NextResponse.json({ error: 'User not found' }, { status: 404 });

  cookieStore.set(SUPPORT_COOKIE, token, {
    httpOnly: true,
    secure: secureCookie(request),
    sameSite: 'lax',
    path: '/',
    maxAge: minutes * 60,
  });
  return NextResponse.json({ sessionId, orgId: id, impersonating: body.data.email.toLowerCase(), expiresAt: expiresAt.toISOString() });
}

/**
 * Ends the cookie's session if it is in this org, server-side (an end row), and
 * always clears the cookie, so leaving works whatever it holds.
 */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin();
  if (admin instanceof NextResponse) return admin;
  const id = await orgId(params);
  if (!id) return NextResponse.json({ error: 'Invalid org id' }, { status: 400 });

  const cookieStore = await cookies();
  let ended = false;
  try {
    const token = verifySupportToken(cookieStore.get(SUPPORT_COOKIE)?.value, admin.email);
    // One already ended (by one of the org's owners) gets no second end row.
    if (token?.orgId === id && (await supportSessionActive(token))) {
      await endSupportSession(token, admin.email);
      ended = true;
    }
  } catch (err) {
    // Leaving must always work; the session then lasts until its expiry.
    console.error('[platform/support-session] failed to record the end:', err instanceof Error ? err.name : 'unknown');
  }
  cookieStore.set(SUPPORT_COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 });
  return NextResponse.json({ ended });
}
