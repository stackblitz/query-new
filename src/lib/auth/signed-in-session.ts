import type { Session } from 'next-auth';
import { auth } from '@/auth';
import { authSessionIdOf, sessionSignedOut } from '@/lib/auth/revoked-tokens';

/**
 * auth(), minus a copy of a signed-out session's cookie. The jwt
 * callback ends it too, but fails open on a DB error (a null there deletes the
 * cookie); here one that can't be checked is refused. Use this, never auth()
 * directly, wherever a session grants access (auth-imports.test.ts
 * fails on a new auth() caller).
 */
export async function signedInSession(): Promise<Session | null> {
  const session = await checkedSession('refusing the request');
  return session === 'unavailable' ? null : session;
}

/**
 * signedInSession, but 'unavailable' when the sign-out can't be checked, for a
 * caller that grants nothing and must not read that as signed out:
 * /api/admin/status answers 503 then, so the banner keeps polling.
 */
export function signedInSessionOrUnavailable(): Promise<Session | null | 'unavailable'> {
  return checkedSession('answering unavailable');
}

async function checkedSession(onFailure: string): Promise<Session | null | 'unavailable'> {
  const session = await auth();
  if (!session?.user?.email) return null;
  const sid = authSessionIdOf(session);
  // The jwt callback ends a token without a sid (withSessionId), so
  // a session without one came some other way, and signing it out would
  // record nothing: refused, not passed unchecked.
  if (!sid) return null;
  try {
    return (await sessionSignedOut(sid)) ? null : session;
  } catch (err) {
    // Only the class: the message can name the DB host.
    console.error(`[auth] sign-out check failed, ${onFailure}:`, err instanceof Error ? err.name : 'unknown');
    return 'unavailable';
  }
}
