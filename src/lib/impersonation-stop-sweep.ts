import { and, eq, gte, sql } from 'drizzle-orm';
import { IMPERSONATION_MAX_AGE_SECONDS } from '@/lib/admin';
import { recordAuditEvent } from '@/lib/audit';
import { clearImpersonationStop, markImpersonationStopsAttempted, recordedImpersonationStops } from '@/lib/auth/revoked-tokens';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { auditEvents } from '@/lib/db/schema';
import { stopRowQuery } from '@/lib/impersonation-stop';

// Records one pass handles; the rest wait for the next hour.
const STOP_SWEEP_LIMIT = 500;
// A start row is written within moments of its token being signed, exp is
// IMPERSONATION_MAX_AGE_SECONDS after that: this bounds the lookup through
// idx_audit_events_action_created, with room for clock skew.
const START_LOOKUP_SLACK_MS = 60 * 60 * 1000;

/**
 * The hourly sweep (src/lib/scheduler/scheduler.ts) over the stops Exit could
 * only record in revoked_tokens: writes each one's missing
 * impersonation.stop row, from its impersonation.start row, which
 * names the org, the admin and the target, in that org; then deletes the
 * record. metadata.stoppedAt is when Exit ran, the row's created_at being
 * later. A record whose start row is gone (retention, org deletion) gets no
 * row: it is deleted once its token has expired. One failing is logged and
 * left for the next pass, and doesn't stop the others; a record left in place
 * goes behind the others for the next pass. `only`, for tests
 * sharing the table: just these startIds.
 */
export async function writeMissingImpersonationStops(now: Date = new Date(), only?: string[]): Promise<{ written: number; failed: number }> {
  const records = await recordedImpersonationStops(STOP_SWEEP_LIMIT, only);
  // A full batch means more records than one pass clears: a starved backlog the next pass must drain.
  if (records.length >= STOP_SWEEP_LIMIT) console.warn(`[impersonation] Stop sweep read its full ${STOP_SWEEP_LIMIT}-record limit; a backlog remains for the next pass`);
  let written = 0;
  let failed = 0;
  // The records this pass leaves in place: the next one reads them after the
  // rest, so a full batch that keeps failing can't hold back newer ones.
  const left: string[] = [];
  for (const record of records) {
    try {
      const earliest = new Date(record.expiresAt.getTime() - IMPERSONATION_MAX_AGE_SECONDS * 1000 - START_LOOKUP_SLACK_MS);
      // org-scope: the record names no org; its start row says which one.
      const [start] = await runCrossOrg('impersonation stop sweep: the start of a stop recorded without its row', () => db
        .select({ orgId: auditEvents.orgId, actorEmail: auditEvents.actorEmail, target: auditEvents.target })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.action, 'impersonation.start'),
            sql`${auditEvents.metadata}->>'startId' = ${record.startId}`,
            gte(auditEvents.createdAt, earliest),
          ),
        )
        .limit(1));
      if (!start) {
        if (record.expiresAt <= now) await clearImpersonationStop(record.startId);
        else left.push(record.startId);
        continue;
      }
      const wrote = await runWithOrg(start.orgId, async () => {
        // Exit's own write may have committed after all (a timeout, not a failure).
        const [stop] = await stopRowQuery({ orgId: start.orgId, startId: record.startId });
        if (stop) return false;
        await recordAuditEvent({
          orgId: start.orgId,
          actorEmail: start.actorEmail,
          action: 'impersonation.stop',
          target: start.target,
          // Only a verified token's Exit records a stop without its row.
          metadata: { verified: true, startId: record.startId, stoppedAt: record.createdAt.toISOString() },
        });
        return true;
      });
      await clearImpersonationStop(record.startId);
      if (wrote) written++;
    } catch (err) {
      failed++;
      left.push(record.startId);
      // Only the Postgres code: drizzle's message quotes the INSERT's params, emails among them.
      const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
      const code = typeof cause?.code === 'string' ? cause.code : err instanceof Error ? err.name : 'unknown';
      console.error(`[impersonation] Writing the stop row of ${record.startId} failed (${code}); the next sweep retries it`);
    }
  }
  // Unmarked, they are only read first again: the stops themselves still hold.
  await markImpersonationStopsAttempted(left).catch((err) =>
    console.error('[impersonation] Marking the stop records the sweep left failed:', err instanceof Error ? err.name : 'unknown'),
  );
  if (written > 0 || failed > 0) console.log(`[impersonation] Stop sweep: ${written} stop row(s) written, ${failed} failed`);
  return { written, failed };
}
