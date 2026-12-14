import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { impersonationStopRecorded } from '@/lib/auth/revoked-tokens';
import { runWithOrg } from '@/lib/db/org-context';
import { auditEvents } from '@/lib/db/schema';
import type { ImpersonationToken } from '@/lib/impersonation-token';

/**
 * Whether the impersonation `token` was started by has been stopped: Exit
 * (DELETE /api/admin/impersonate) or a switch to another target, which write
 * an impersonation.stop row naming its startId in the org it started in.
 * Exit only clears the cookie in the browser it ran in, so this is how a
 * stream open in another tab learns of it, and a request carrying
 * a copy of the cookie (getAuthenticatedUser). An Exit that couldn't
 * write the row records the stop in revoked_tokens instead, read
 * here too. Throws when the DB fails.
 */
export async function impersonationStopped(token: ImpersonationToken): Promise<boolean> {
  return runWithOrg(token.orgId, async () => {
    // The record before the row: the stop sweep writes the row
    // before deleting the record, so record-then-row never misses a stop the
    // sweep is writing right now. Row-then-record could read no row, the sweep
    // then write it and delete the record, and the record read find neither,
    // leaving a copied cookie honoured for STOP_CACHE_TTL_MS (db/helpers.ts).
    if (await impersonationStopRecorded(token.startId)) return true;
    const [row] = await stopRowQuery(token);
    return Boolean(row);
  });
}

/**
 * The stop row lookup, unexecuted (its DB tests EXPLAIN it). No lower time
 * bound: idx_audit_events_stop_start_id_col finds it by startId,
 * however many stops the org wrote, also under DB_RLS=enforce.
 * Asked by admins' streams and, cached per start for 30 s, by every
 * impersonated request.
 */
export function stopRowQuery(token: Pick<ImpersonationToken, 'orgId' | 'startId'>) {
  return db
    .select({ stopId: auditEvents.id })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.orgId, token.orgId),
        // Only stop rows have a stop_start_id, so no action filter. The
        // index's partial predicate (IS NOT NULL) follows from = even in a
        // generic plan (a .prepare(), plan_cache_mode), its value unknown.
        eq(auditEvents.stopStartId, token.startId),
      ),
    )
    .limit(1);
}
