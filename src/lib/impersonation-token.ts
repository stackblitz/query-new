import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { IMPERSONATION_MAX_AGE_SECONDS } from '@/lib/admin';

/**
 * Signed value of the httpOnly 'admin-impersonate' cookie. Binding the target
 * to the admin who started it and an expiry means a hand-set cookie (which
 * skips the audit row in POST /api/admin/impersonate) is ignored, and cookie
 * maxAge stops being the only thing that ends an impersonation. orgId is the
 * org it was started in: it only applies while the admin acts in that org, so
 * switching orgs can't carry it into another. startId names this start: its
 * impersonation.start and impersonation.stop audit rows carry it, so a stream
 * open in another tab can see it was stopped. sid is the admin's
 * sign-in (the session's sid, src/lib/auth/revoked-tokens.ts): only that
 * sign-in honours it, so a cookie that outlived its session (expired, or
 * refused, with no sign-out event to clear it) is not resumed by the next
 * sign-in. Tokens without any of them are rejected.
 *
 * Format: base64url(json payload).base64url(HMAC-SHA256 signature)
 */
export interface ImpersonationToken {
  target: string;
  actor: string;
  orgId: string;
  /** The sid of the admin's sign-in that started it. */
  sid: string;
  /** Random, one per start (POST /api/admin/impersonate); in its audit rows' metadata. */
  startId: string;
  /** Unix seconds. */
  exp: number;
}

const IMPERSONATE_PURPOSE = 'query-new:admin-impersonate';
// Its own key, so neither kind of token is ever accepted as the other.
const SUPPORT_PURPOSE = 'query-new:platform-support';

function signingKey(purpose: string): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error('AUTH_SECRET is not set; cannot sign or verify impersonation tokens');
  }
  // Derive a purpose-bound key rather than reusing AUTH_SECRET raw alongside Auth.js.
  return createHmac('sha256', secret).update(purpose).digest();
}

function sign(payload: string, purpose = IMPERSONATE_PURPOSE): Buffer {
  return createHmac('sha256', signingKey(purpose)).update(payload).digest();
}

/** The parsed payload if `value` carries a valid signature for `purpose`, else null. */
function verifiedPayload(value: string, purpose: string): Record<string, unknown> | null {
  const parts = value.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;

  const expected = sign(payload, purpose);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  try {
    const token: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    return token && typeof token === 'object' ? (token as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function signImpersonationToken(
  { target, actor, orgId, sid, startId = randomUUID() }: { target: string; actor: string; orgId: string; sid: string; startId?: string },
  nowMs: number = Date.now(),
): string {
  const token: ImpersonationToken = {
    // Target keeps its case as typed; ensureProfile normalises it on lookup.
    target,
    actor: actor.toLowerCase(),
    orgId,
    sid,
    startId,
    exp: Math.floor(nowMs / 1000) + IMPERSONATION_MAX_AGE_SECONDS,
  };
  const payload = Buffer.from(JSON.stringify(token)).toString('base64url');
  return `${payload}.${sign(payload).toString('base64url')}`;
}

/**
 * Returns the token if the signature is valid, it hasn't expired and it was
 * issued to `actor` (the real session email). Otherwise null. Throws only when
 * AUTH_SECRET is missing. Callers that act on it compare `orgId` with the org
 * the admin acts in and `sid` with the request's session.
 */
export function verifyImpersonationToken(
  value: string | null | undefined,
  actor: string,
  nowMs: number = Date.now(),
): ImpersonationToken | null {
  if (!value) return null;
  const token = verifiedPayload(value, IMPERSONATE_PURPOSE);
  if (
    !token ||
    typeof token.target !== 'string' ||
    typeof token.actor !== 'string' ||
    typeof token.orgId !== 'string' ||
    typeof token.sid !== 'string' ||
    !token.sid ||
    typeof token.startId !== 'string' ||
    !token.startId ||
    typeof token.exp !== 'number'
  ) {
    return null;
  }
  const { target, actor: tokenActor, orgId, sid, startId, exp } = token as unknown as ImpersonationToken;
  if (exp <= Math.floor(nowMs / 1000)) return null;
  if (tokenActor !== actor.toLowerCase()) return null;
  return { target, actor: tokenActor, orgId, sid, startId, exp };
}

/**
 * Value of the httpOnly 'platform-support' cookie: a platform
 * admin's support session in another org, acting as `target`, a member of
 * `orgId`. Unlike an impersonation token it names the session, whose audit
 * rows in that org decide whether it is still on (src/lib/platform/support.ts):
 * the signature only proves the server issued it, to `actor`, for that org.
 * sid is the admin's sign-in, as in an impersonation token: only that sign-in
 * honours it, so a cookie that outlived its session (expired, or refused, with
 * no sign-out event to end it) is not resumed by the next sign-in.
 * Tokens without one are rejected.
 */
export interface SupportToken {
  sessionId: string;
  target: string;
  actor: string;
  orgId: string;
  /** The sid of the platform admin's sign-in that started it. */
  sid: string;
  /** Unix seconds. */
  exp: number;
}

export function signSupportToken(token: SupportToken): string {
  const payload = Buffer.from(JSON.stringify({ ...token, actor: token.actor.toLowerCase() })).toString('base64url');
  return `${payload}.${sign(payload, SUPPORT_PURPOSE).toString('base64url')}`;
}

/**
 * verifyImpersonationToken for a support token: null unless valid, unexpired
 * and issued to `actor`. Callers that act on it compare `sid` with the
 * request's session (supportCookieState).
 */
export function verifySupportToken(
  value: string | null | undefined,
  actor: string,
  nowMs: number = Date.now(),
): SupportToken | null {
  if (!value) return null;
  const token = verifiedPayload(value, SUPPORT_PURPOSE);
  if (
    !token ||
    typeof token.sessionId !== 'string' ||
    typeof token.target !== 'string' ||
    typeof token.actor !== 'string' ||
    typeof token.orgId !== 'string' ||
    typeof token.sid !== 'string' ||
    !token.sid ||
    typeof token.exp !== 'number'
  ) {
    return null;
  }
  if (token.exp <= Math.floor(nowMs / 1000)) return null;
  if (token.actor !== actor.toLowerCase()) return null;
  return { sessionId: token.sessionId, target: token.target, actor: token.actor, orgId: token.orgId, sid: token.sid, exp: token.exp };
}
