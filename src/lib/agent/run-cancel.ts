import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runs } from '@/lib/db/schema';
import { markReviewIncompleteIfRunning } from '@/lib/dashboards/certification';
import { stopCertificationLoopForRun } from '@/lib/dashboards/certification-loop';
import { CANCELLED_RUN_ERROR, endRunStream } from './run-stream-end';
import { discardUnsettledSteers } from './run-steering';
import { RUN_HEARTBEAT_STALE_MS } from './run-limits';
import { clearDeadRunLinks } from '@/lib/plans/store';
import { notifyPlanChanged } from '@/lib/plans/notify';

/**
 * Stop: the org's still-active runs among `which` are marked cancelled, which a
 * running run's checkpoint (runStopReason) picks up within 2s, and their
 * certification review and fix loop are closed. Returns the ids it cancelled.
 */
async function cancelActiveRuns(orgId: string, which: SQL): Promise<string[]> {
  const cancelled = await db
    .update(runs)
    .set({ status: 'cancelled', completedAt: new Date() })
    // Only a run that's still active: a Stop landing just after the run
    // completed must not relabel it (and the loop step it already chained).
    .where(and(which, eq(runs.orgId, orgId), inArray(runs.status, ['pending', 'running', 'queued'])))
    .returning({
      id: runs.id,
      sessionId: runs.sessionId,
      // Claimed (started_at is only set by the claim), and its process stopped
      // beating. A null heartbeat is a run claimed before heartbeats existed:
      // its process may be alive, so it is left to end its own stream.
      orphaned: sql<boolean>`${runs.startedAt} IS NOT NULL AND ${runs.heartbeatAt} < now() - make_interval(secs => ${RUN_HEARTBEAT_STALE_MS / 1000}::int)`,
    });

  const orphanedSessions = new Set<string>();
  for (const { id, sessionId, orphaned } of cancelled) {
    // The run's own failRun closes its certification review too, but only if a
    // process is still executing it to notice the cancel. Close it here so a
    // stranded run can't keep the dashboard's Certify button 409ing.
    await markReviewIncompleteIfRunning(id, 'The review was stopped.');
    // Stopping any step of the automatic fix loop ends the loop. Recorded before
    // the run's own failure handling can call it a failure.
    await stopCertificationLoopForRun(id, 'cancelled');
    // A live process ends the stream when its checkpoint sees the cancel. With
    // none left, open session streams would show the run as running.
    // Only this update moved the run to cancelled, so only one cancel gets here;
    // pending and queued runs never streamed anything.
    if (orphaned) {
      try {
        await endRunStream(id, sessionId, CANCELLED_RUN_ERROR);
      } catch (err) {
        // The run is cancelled either way; the stop must still go through.
        console.error(`[run-cancel] Failed to end the event stream of orphaned run ${id}:`, err);
      }
      // The rest of what the runner's failRun does after a cancel.
      // Stop means stop: steers the run never received are discarded, not
      // requeued. No Slack reply or completion DM: both skip a cancelled run.
      // Delivered ones too: the dead process may have claimed steers it never
      // injected, which a live runner would have released before discarding.
      try {
        await discardUnsettledSteers([{ id, sessionId }]);
      } catch (err) {
        console.error(`[run-cancel] Failed to settle steers of orphaned run ${id}:`, err);
      }
      orphanedSessions.add(sessionId);
    }
  }
  // Its plan steps' links to the reply and charts it never saved, which its
  // releasePlanLinks would have dropped. Before the next run starts:
  // its own links aren't saved yet either. The stream has ended, so open plan
  // panels are told to reload.
  for (const sessionId of orphanedSessions) {
    try {
      if (await clearDeadRunLinks(sessionId, orgId)) await notifyPlanChanged(sessionId);
    } catch (err) {
      console.error(`[run-cancel] Failed to clear the plan links of session ${sessionId}'s orphaned run:`, err);
    }
  }
  // The dead run held its session's slot, so whatever was queued behind it
  // would otherwise wait for the stale-run sweep to fail it as orphaned.
  // Once per session, after every run's stream has ended. Not awaited: it logs
  // into the next run's warehouse first, which the Stop must not wait for.
  // Imported here, not at the top: zidane/run.ts imports this module and pulls
  // in the agent.
  if (orphanedSessions.size > 0) {
    void import('./zidane/run')
      .then(async ({ startNextQueuedRun }) => {
        for (const sessionId of orphanedSessions) await startNextQueuedRun(sessionId, orgId);
      })
      .catch((err) => console.error('[run-cancel] Failed to start the next queued runs:', err));
  }
  return cancelled.map((r) => r.id);
}

/** The Stop button: whether the run was still active, and is now cancelled. */
export async function cancelRun(runId: string, orgId: string): Promise<boolean> {
  return (await cancelActiveRuns(orgId, eq(runs.id, runId))).length > 0;
}

/** Stops every active run of a conversation, before it is deleted. */
export async function cancelSessionRuns(sessionId: string, orgId: string): Promise<string[]> {
  return cancelActiveRuns(orgId, eq(runs.sessionId, sessionId));
}
