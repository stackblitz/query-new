import { cookies } from 'next/headers';
import { recordImpersonationStop } from '@/lib/auth/revoked-tokens';
import { recordAuditEvent } from '@/lib/audit';
import { markImpersonationStopped } from '@/lib/db/helpers';
import { runWithOrg } from '@/lib/db/org-context';
import { verifyImpersonationToken } from '@/lib/impersonation-token';
import { withTimeout } from '@/lib/with-timeout';

// How long Exit waits for its stop writes, all tries together, before it
// clears the cookie anyway: a hung DB would otherwise hold it past the
// request timeout (three statement timeouts), and the cookie would stay.
const STOP_WRITE_BUDGET_MS = 3_000;

/**
 * Ends the impersonation this browser's 'admin-impersonate' cookie carries for
 * `actorEmail`, and clears the cookie: Exit (DELETE /api/admin/impersonate),
 * and sign-out (src/auth.ts), after which the next sign-in within the hour
 * would otherwise resume it. `orgId` is where a stop whose cookie
 * doesn't verify is audited (the org the admin acts in); null audits none, and
 * with no cookie does nothing. Never throws on a failed write. Returns when
 * the token expires if its stop couldn't be recorded (every write failed, or
 * the budget ran out first): until then other replicas still honour it, so
 * Exit warns the admin. Null otherwise.
 */
export async function stopImpersonation(actorEmail: string, orgId: string | null): Promise<{ unrecordedUntil: Date } | null> {
  const cookieStore = await cookies();
  const raw = cookieStore.get('admin-impersonate')?.value || null;
  if (!raw && orgId === null) return null;
  // Only a verified target is audited; an unverified cookie is never recorded.
  let previous: string | null = null;
  // The org it was started in, which may not be the one the admin acts in now.
  let startOrgId = orgId;
  // Names the start in the stop row, so its streams in other tabs end.
  let startId: string | null = null;
  // When the token expires: how long a stop recorded without its row must last.
  let exp = 0;
  try {
    const token = verifyImpersonationToken(raw, actorEmail);
    previous = token?.target ?? null;
    if (token) {
      startOrgId = token.orgId;
      startId = token.startId;
      exp = token.exp;
    }
  } catch {
    // Missing AUTH_SECRET must not block exiting.
  }

  // In the org it was started in (DB_RLS), which the request may not act in.
  const writeStopRow = (rowOrgId: string) => () => runWithOrg(rowOrgId, () => recordAuditEvent({
    orgId: rowOrgId,
    actorEmail,
    action: 'impersonation.stop',
    target: previous,
    metadata: { verified: !raw || previous !== null, ...(startId ? { startId } : {}) },
  }));
  // This replica refuses a copy of the cookie at once, whatever
  // the writes below do, as recordSignOut marks before it writes.
  const stopped = startId;
  if (stopped) markImpersonationStopped(stopped, exp);
  // Exiting must always work, so a stop that can't be recorded only gets logged.
  // Without one, other tabs' streams and copies of the cookie keep the target's
  // view until the token expires: the row is tried twice, then the
  // stop alone is recorded where impersonationStopped also looks. No try
  // starts once the budget is spent; one in flight then is left to finish.
  let gaveUp = false;
  // Random ids, not secrets: with every write failed the audit log holds a start
  // with no stop, and these let it be patched from the logs.
  const ids = `startId=${startId} orgId=${startOrgId}`;
  const attempt = (what: string, write: () => Promise<unknown>) => !gaveUp && stopRecorded(what, ids, write);
  const recordStop = async (rowOrgId: string) =>
    (await attempt('audit write', writeStopRow(rowOrgId))) ||
    (await attempt('audit write retry', writeStopRow(rowOrgId))) ||
    (stopped !== null && (await attempt('fallback stop record', () => recordImpersonationStop(stopped, exp))));
  // Null only for sign-out with a cookie that doesn't verify: nothing to stop or audit.
  let recorded = false;
  if (startOrgId !== null) {
    recorded = await withTimeout(recordStop(startOrgId), STOP_WRITE_BUDGET_MS).catch(() => {
      gaveUp = true;
      console.error(`[admin/impersonate] stop writes gave up after ${STOP_WRITE_BUDGET_MS}ms; clearing the cookie anyway (${ids})`);
      return false;
    });
  }

  cookieStore.set('admin-impersonate', '', {
    httpOnly: true,
    path: '/',
    maxAge: 0,
  });

  // No longer set; still cleared so clients from before the switch to
  // /api/admin/status lose their stale copy.
  cookieStore.set('admin-impersonate-display', '', {
    httpOnly: false,
    path: '/',
    maxAge: 0,
  });

  // Only a verified token names a start other replicas could refuse.
  return stopped !== null && !recorded ? { unrecordedUntil: new Date(exp * 1000) } : null;
}

async function stopRecorded(what: string, ids: string, write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (err) {
    console.error(`[admin/impersonate] ${what} failed on stop (${ids}):`, err instanceof Error ? err.name : 'unknown');
    return false;
  }
}
