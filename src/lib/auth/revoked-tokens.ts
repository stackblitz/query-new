import { randomUUID } from 'node:crypto';
import { and, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import type { JWT } from 'next-auth/jwt';
import { revokedTokens } from '@/lib/db/schema';
import { withTimeout } from '@/lib/with-timeout';

// Auth.js sessions are JWTs: signing out deletes the cookie in the browser
// that signed out, and nothing else. A stream opened under that session in
// another tab would keep relaying until maxDuration, so each
// sign-in gets an id (the sid claim, kept across refreshes), sign-out records
// it here, and streamAccessHolds refuses a session whose id is recorded. Only
// that session's streams end: the user's other devices signed in separately.

/** Session cookie lifetime (src/auth.ts session.maxAge), and how long a sign-out is kept. */
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export type RevokedTokenKind = 'sign_out' | 'impersonation_stop';

/**
 * The jwt callback's token, with the id of the sign-in it came from: a new one
 * at sign-in, otherwise the one it carries. Null (no session) for a token
 * without one: an id made up on a refresh names no sign-in, so signing out
 * elsewhere wouldn't end it, and it would differ on each auth() until the
 * cookie refreshed. AUTH_TOKEN_VERSION 3 already ends every such
 * token; this keeps it so.
 */
export function withSessionId(token: JWT, signingIn: boolean): JWT | null {
  if (signingIn) return { ...token, sid: randomUUID() };
  return typeof token.sid === 'string' && token.sid !== '' ? token : null;
}

/** The session's sid, which src/auth.ts's session callback copies onto it. */
export function authSessionIdOf(session: object): string | undefined {
  const sid = (session as { authSessionId?: unknown }).authSessionId;
  return typeof sid === 'string' && sid !== '' ? sid : undefined;
}

// Shared by a session's streams (each tab has several), briefly: a sign-out
// seen on another replica ends them up to this much after their recheck.
const SIGN_OUT_CHECK_TTL_MS = 5_000;
// A sign-out, once seen, is kept for the longest a stream lives (maxDuration,
// 900 s): when recordSignOut's write fails, this mark is all that ends this
// replica's streams, and they ask only every 30 s.
const SIGNED_OUT_MARK_TTL_MS = 15 * 60 * 1000;
declare global {
  var _signOutChecks: Map<string, { signedOut: boolean; checkedAt: number }> | undefined;
}
// On globalThis, as the access caches are: a second copy of this module would keep its own marks.
const checks = (globalThis._signOutChecks ??= new Map());

// How long a sign-out waits for its write, both tries together, as Exit does
// for its stop row (src/lib/impersonation-exit.ts): Auth.js awaits
// events.signOut, so a hung DB would otherwise hold the sign-out request.
const SIGN_OUT_WRITE_BUDGET_MS = 3_000;

/**
 * recordSignOut's rejection when the budget runs out first. withTimeout only
 * stops waiting, so the try in flight may still commit: src/auth.ts logs this
 * apart from two failed writes. Its message carries no data.
 */
export class SignOutTimeoutError extends Error {
  constructor() {
    super(`timed out after ${SIGN_OUT_WRITE_BUDGET_MS}ms`);
    this.name = 'SignOutTimeoutError';
  }
}

/**
 * Auth.js's events.signOut: records the signed-out session's sid, so its
 * streams elsewhere end. This replica's at once. Throws when the write fails
 * twice, or a SignOutTimeoutError when it runs out of its budget.
 */
export async function recordSignOut(token: JWT | null): Promise<void> {
  const sid = token?.sid;
  // An older cookie without a sid, already no session (withSessionId): nothing to record.
  if (typeof sid !== 'string' || sid === '') return;
  checks.set(sid, { signedOut: true, checkedAt: Date.now() });
  // Without the row only this replica knows, and a copy of the cookie works
  // on every other one until it expires, so a failed write is tried
  // again. No try starts once the budget is spent; one in flight is left to finish.
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
  let gaveUp = false;
  let settled = false;
  const write = async () => {
    try {
      await insertRevocation('sign_out', sid, expiresAt);
    } catch (err) {
      if (gaveUp) throw err;
      console.error('[auth] Recording the sign-out failed, retrying:', err instanceof Error ? err.name : 'unknown');
      await insertRevocation('sign_out', sid, expiresAt);
    }
  };
  const writing = write().finally(() => {
    settled = true;
  });
  await withTimeout(writing, SIGN_OUT_WRITE_BUDGET_MS).catch((err) => {
    gaveUp = true;
    // Unsettled, the error is withTimeout's own.
    throw settled ? err : new SignOutTimeoutError();
  });
  await sweepExpiredRevocations();
}

/** Whether the session `sid` has signed out. Throws when the DB fails (nothing cached). */
export async function sessionSignedOut(sid: string): Promise<boolean> {
  const now = Date.now();
  const cached = checks.get(sid);
  if (cached && !expired(cached, now)) return cached.signedOut;
  // A sign-out is never undone: one marked while this read was in flight stands.
  const signedOut = (await tokenRevoked('sign_out', sid)) || checks.get(sid)?.signedOut === true;
  for (const [key, entry] of checks) if (expired(entry, now)) checks.delete(key);
  checks.set(sid, { signedOut, checkedAt: now });
  return signedOut;
}

function expired(entry: { signedOut: boolean; checkedAt: number }, now: number): boolean {
  return now - entry.checkedAt >= (entry.signedOut ? SIGNED_OUT_MARK_TTL_MS : SIGN_OUT_CHECK_TTL_MS);
}

/**
 * An impersonation's stop, when Exit couldn't write its impersonation.stop
 * audit row; impersonationStopped asks here too. Kept until the
 * impersonation token expires (`expSeconds`), when it stops applying anyway,
 * and past that until the hourly sweep has written its row
 * (src/lib/impersonation-stop-sweep.ts). Throws when the write fails.
 */
export async function recordImpersonationStop(startId: string, expSeconds: number): Promise<void> {
  await revokeToken('impersonation_stop', startId, new Date(expSeconds * 1000));
}

/** Whether recordImpersonationStop recorded `startId`. Throws when the DB fails. */
export function impersonationStopRecorded(startId: string): Promise<boolean> {
  return tokenRevoked('impersonation_stop', startId);
}

/**
 * The stops recordImpersonationStop recorded, at most `limit`: those the stop
 * sweep never left in place first, oldest first, then the rest by when it last
 * did (markImpersonationStopsAttempted). Oldest first alone let `limit` records
 * that keep failing fill every pass, and no newer one was ever read.
 * `only`, for tests sharing the table: just these.
 */
export async function recordedImpersonationStops(limit: number, only?: string[]): Promise<{ startId: string; expiresAt: Date; createdAt: Date }[]> {
  const { db } = await import('@/lib/db');
  return db
    .select({ startId: revokedTokens.tokenId, expiresAt: revokedTokens.expiresAt, createdAt: revokedTokens.createdAt })
    .from(revokedTokens)
    .where(and(eq(revokedTokens.kind, 'impersonation_stop'), only === undefined ? undefined : inArray(revokedTokens.tokenId, only)))
    .orderBy(sql`${revokedTokens.attemptedAt} asc nulls first`, revokedTokens.createdAt)
    .limit(limit);
}

/** Records that the stop sweep read these stops and left them in place, which puts them behind the others for the next pass. */
export async function markImpersonationStopsAttempted(startIds: string[]): Promise<void> {
  if (startIds.length === 0) return;
  const { db } = await import('@/lib/db');
  await db
    .update(revokedTokens)
    .set({ attemptedAt: sql`now()` })
    .where(and(eq(revokedTokens.kind, 'impersonation_stop'), inArray(revokedTokens.tokenId, startIds)));
}

/** Deletes recordImpersonationStop's record of `startId`, once its stop row is written. */
export async function clearImpersonationStop(startId: string): Promise<void> {
  const { db } = await import('@/lib/db');
  await db.delete(revokedTokens).where(and(eq(revokedTokens.kind, 'impersonation_stop'), eq(revokedTokens.tokenId, startId)));
}

// The DB client is imported lazily, as in src/lib/orgs/membership.ts: streamAccessHolds and src/auth.ts
// load this module, and importing @/lib/db opens a pool.
async function revokeToken(kind: RevokedTokenKind, tokenId: string, expiresAt: Date): Promise<void> {
  await insertRevocation(kind, tokenId, expiresAt);
  await sweepExpiredRevocations();
}

async function insertRevocation(kind: RevokedTokenKind, tokenId: string, expiresAt: Date): Promise<void> {
  const { db } = await import('@/lib/db');
  await db.insert(revokedTokens).values({ kind, tokenId, expiresAt }).onConflictDoNothing();
}

async function sweepExpiredRevocations(): Promise<void> {
  const { db } = await import('@/lib/db');
  // Swept here rather than by a job, as auth_verification_tokens are; the revocation just written already stands.
  // Not an impersonation stop: it is all that remains of its audit row until
  // the stop sweep writes that, which then deletes it.
  await db
    .delete(revokedTokens)
    .where(and(lt(revokedTokens.expiresAt, new Date()), ne(revokedTokens.kind, 'impersonation_stop')))
    .catch((err) => console.error('[auth] Sweeping expired revocations failed:', err instanceof Error ? err.name : 'unknown'));
}

async function tokenRevoked(kind: RevokedTokenKind, tokenId: string): Promise<boolean> {
  const { db } = await import('@/lib/db');
  const [row] = await db
    .select({ tokenId: revokedTokens.tokenId })
    .from(revokedTokens)
    .where(and(eq(revokedTokens.kind, kind), eq(revokedTokens.tokenId, tokenId)))
    .limit(1);
  return Boolean(row);
}
