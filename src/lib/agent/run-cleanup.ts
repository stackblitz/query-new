import { db } from '@/lib/db';
import { runs } from '@/lib/db/schema';
import { discardUnsettledSteers } from './run-steering';
import { notifyQueueChanged } from './run-admission';
import { runWithOrg } from '@/lib/db/org-context';
import { clearDeadRunLinks } from '@/lib/plans/store';
import { notifyPlanChanged } from '@/lib/plans/notify';
import { postQueuedSlackReply, recoverUnpostedSlackReplies } from '@/lib/slack/queued-reply';
import { MAX_RUNTIME_MS, RUN_HEARTBEAT_DEAD_MS, RUN_HEARTBEAT_STALE_MS } from './run-limits';
import { CANCELLED_RUN_ERROR, endRunStream } from './run-stream-end';
import { eq, and, inArray, lt } from 'drizzle-orm';
import { sql, type SQL } from 'drizzle-orm';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * How long after its start a 'running' run is presumed dead. The run's own
 * timer fails it at MAX_RUNTIME_MS, but that abort lands only at the agent's
 * next step, so a process in a slow tool call can still be writing events,
 * with its own seq counter, past the cap. Twice the cap keeps the error/done
 * written here from racing it; org-run-limits.ts stops counting a run as
 * active at the same age.
 *
 * A process that outlives even this finds its run already failed and leaves
 * the session's queue to the sweep (sweptBeforeHandOff in zidane/run.ts), which
 * starts it here.
 */
const STUCK_RUNNING_MS = 2 * MAX_RUNTIME_MS;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a run may sit in 'pending' before it is presumed stranded.
 *
 * `pending` is the gap between inserting a run and executeRun flipping it to
 * 'running' — milliseconds. Anything this old is the residue of a process that
 * died in between, and it would otherwise count as in-flight forever.
 */
const STALE_PENDING_MS = 10 * 60 * 1000;

/**
 * Grace before a 'queued' run with nothing ahead of it is presumed orphaned.
 *
 * A queued run is legitimately old — it waits for however long the analysis
 * ahead of it takes — so age alone cannot condemn it. What makes it an orphan
 * is that no run in its session is running or pending, meaning nothing will
 * ever call startNextQueuedRun to promote it. The grace window covers the
 * moment between one run finishing and the next being promoted.
 */
const ORPHAN_QUEUED_MS = 10 * 60 * 1000;

const STUCK_ERROR = 'Run exceeded maximum runtime of 1 hour';
const STRANDED_ERROR = 'Run never started — the process handling it went away';
const DEAD_ERROR = 'Run interrupted — the process handling it went away';
const ORPHANED_ERROR = 'Queued run orphaned — no active run remained to start it';

/**
 * Clean up stale runs:
 * 1. Mark runs stuck in 'running' for over twice the runtime cap as 'failed' (catches process crashes)
 * 2. Fail runs stranded in 'pending' (a crash between insert and execution)
 * 3. Fail runs still 'running' whose process stopped beating (a rollout, eviction or crash mid-run)
 * 4. End the stream of cancelled runs whose process died after the Stop (endDeadCancelledStreams)
 * 5. Fail orphaned 'queued' runs — queued behind nothing, so never promoted
 * 6. Delete run_events for completed/failed/cancelled runs older than 7 days
 * Each run failed in 1, 2, 3 or 5 ends its event stream (endSweptRunStream), in
 * the transaction that fails it, and each session that had one gets a queue
 * update (notifySweptQueues). Then each session of a run failed in 1 or 3, or
 * ended in 4, drops its plan's links to what that run never saved
 * (releaseDeadRunPlanLinks), and starts its next queued run (startQueuedBehind).
 * Before them, retry the Slack replies whose post failed (recoverUnpostedSlackReplies):
 * first, so a run failed below gets one post this sweep, not two.
 *
 * (2), (3) and (4) exist because in-flight runs are what the MCP concurrency cap
 * counts. A pod restart that strands three of them would otherwise lock the
 * user out of the tool permanently, with nothing they could do about it.
 *
 * `only`, for tests sharing the database: just these orgs' runs, in every step.
 */
export async function cleanupStaleRuns(now: Date = new Date(), only?: string[]): Promise<void> {
  const stuckCutoff = new Date(now.getTime() - STUCK_RUNNING_MS);
  const stalePendingCutoff = new Date(now.getTime() - STALE_PENDING_MS);
  const orphanQueuedCutoff = new Date(now.getTime() - ORPHAN_QUEUED_MS);
  const sevenDaysAgo = new Date(now.getTime() - SEVEN_DAYS_MS);
  const staleHeartbeatCutoff = new Date(now.getTime() - RUN_HEARTBEAT_STALE_MS);
  const deadHeartbeatCutoff = new Date(now.getTime() - RUN_HEARTBEAT_DEAD_MS);
  const inScope = (orgId: Parameters<typeof inArray>[0]) => (only === undefined ? undefined : inArray(orgId, only));
  const inScopeSql = (orgId: Parameters<typeof inArray>[0]) => (only === undefined ? sql`` : sql`AND ${inArray(orgId, only)}`);

  await recoverUnpostedSlackReplies(now, only);

  // 1. Fail stuck runs
  const stuck = await db.transaction(async (tx) => {
    // org-scope: a crashed process strands runs in every org; the sweep frees them all.
    const rows = await tx
      .update(runs)
      .set({
        status: 'failed',
        error: STUCK_ERROR,
        completedAt: new Date(),
      })
      .where(
        and(
          eq(runs.status, 'running'),
          lt(runs.startedAt, stuckCutoff),
          inScope(runs.orgId),
        ),
      )
      .returning({ id: runs.id, sessionId: runs.sessionId, orgId: runs.orgId });
    for (const r of rows) await endSweptRunStream(tx, r.id, r.sessionId, STUCK_ERROR);
    return rows;
  });

  // 2. Fail runs stranded in 'pending'. Keyed on createdAt: a pending run has
  // no startedAt, which is exactly what identifies it as never having begun.
  const stranded = await db.transaction(async (tx) => {
    // org-scope: a crashed process strands runs in every org; the sweep frees them all.
    const rows = await tx
      .update(runs)
      .set({
        status: 'failed',
        error: STRANDED_ERROR,
        completedAt: new Date(),
      })
      .where(and(eq(runs.status, 'pending'), lt(runs.createdAt, stalePendingCutoff), inScope(runs.orgId)))
      .returning({ id: runs.id, sessionId: runs.sessionId, orgId: runs.orgId });
    for (const r of rows) await endSweptRunStream(tx, r.id, r.sessionId, STRANDED_ERROR);
    return rows;
  });

  // 3. Fail runs whose process stopped beating. Left to (1), a run its process
  // lost mid-way holds its session's slot for two hours, and every message
  // sent meanwhile queues behind it: a paper has one session, so its chat,
  // Review and @query all wait. A null beat is a run claimed before
  // heartbeats, which (1) still catches.
  const dead = await db.transaction(async (tx) => {
    // org-scope: a crashed process strands runs in every org; the sweep frees them all.
    const rows = await tx
      .update(runs)
      .set({
        status: 'failed',
        error: DEAD_ERROR,
        completedAt: new Date(),
      })
      .where(and(eq(runs.status, 'running'), lt(runs.heartbeatAt, deadHeartbeatCutoff), inScope(runs.orgId)))
      .returning({ id: runs.id, sessionId: runs.sessionId, orgId: runs.orgId });
    for (const r of rows) await endSweptRunStream(tx, r.id, r.sessionId, DEAD_ERROR);
    return rows;
  });

  // 4. End the streams of cancelled runs whose process died after the Stop.
  const deadCancelled = await endDeadCancelledStreams(staleHeartbeatCutoff, sevenDaysAgo, inScopeSql(sql`r.org_id`));

  // Their process is gone, so nothing will read or settle messages sent into them.
  // A cancelled run's are discarded, not requeued, as its own run end would.
  try {
    await discardUnsettledSteers([...stuck, ...stranded, ...dead, ...deadCancelled]);
  } catch (err) {
    // The dead cancelled runs' done has committed, so no later sweep hands
    // them on: the steps below must still run.
    console.error('[run-cleanup] Failed to settle steers of swept runs:', err);
  }

  // 5. Fail orphaned queued runs: old, and with nothing in the session that
  // could ever promote them. Raw SQL for the correlated NOT EXISTS — the
  // condition is the whole point of the statement, so it reads better inline.
  // A stuck, dead or dead cancelled run's session is skipped: its queued runs
  // are started below, not failed, as its own process would have.
  const handOffs = [...stuck, ...dead, ...deadCancelled];
  const handOffSessions = [...new Set(handOffs.map((r) => r.sessionId))];
  const notHandOffSession = handOffSessions.length > 0
    ? sql`AND r.session_id NOT IN (${sql.join(handOffSessions.map((id) => sql`${id}::uuid`), sql`, `)})`
    : sql``;
  const orphaned = await db.transaction(async (tx) => {
    // org-scope: orphaned queued runs are found in every org; the sweep fails them all.
    const result = await tx.execute(sql`
      UPDATE app.runs r
      SET status = 'failed',
          error = ${ORPHANED_ERROR},
          completed_at = now()
      WHERE r.status = 'queued'
        AND r.created_at < ${orphanQueuedCutoff}
        AND NOT EXISTS (
          SELECT 1 FROM app.runs active
          WHERE active.session_id = r.session_id
            AND active.status IN ('running', 'pending')
        )
        ${notHandOffSession}
        ${inScopeSql(sql`r.org_id`)}
      RETURNING r.id, r.session_id, r.org_id
    `);
    const rows = result.rows as Array<{ id: string; session_id: string; org_id: string }>;
    for (const r of rows) await endSweptRunStream(tx, r.id, r.session_id, ORPHANED_ERROR);
    return rows;
  });

  const failed = [
    ...stuck.map((r) => ({ ...r, error: STUCK_ERROR })),
    ...stranded.map((r) => ({ ...r, error: STRANDED_ERROR })),
    ...dead.map((r) => ({ ...r, error: DEAD_ERROR })),
    ...orphaned.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      orgId: r.org_id,
      error: ORPHANED_ERROR,
    })),
  ];
  // Open clients first, before the Slack posts below, which can be slow. Their
  // runs' events committed with the transactions above.
  await notifySweptQueues(failed.map((r) => r.sessionId));
  // Before the next run starts: its own links aren't saved yet either.
  await releaseDeadRunPlanLinks(handOffs);
  startQueuedBehind(handOffs);
  // A Slack reply's thread was told it would be answered; say it failed. Each
  // in its run's org: the hook reads the reply's message by id, under RLS.
  // One at a time: a sweep after an outage can fail many runs, and each post holds a connection.
  for (const { id, orgId, error } of failed) {
    await runWithOrg(orgId, () => postQueuedSlackReply(id, orgId, { error }));
  }

  // 6. Delete old run_events
  // org-scope: event retention is the same in every org.
  await db.execute(sql`
    DELETE FROM app.run_events
    WHERE run_id IN (
      SELECT id FROM app.runs
      WHERE status IN ('completed', 'failed', 'cancelled')
      AND completed_at < ${sevenDaysAgo}
      ${inScopeSql(sql`org_id`)}
    )
  `);
}

/**
 * Ends a swept run's stream as failRun (zidane/run.ts) does: an `error`, then
 * `done` (endRunStream). No process is left to emit them, and without `done`
 * an open session or run stream shows the run as running until the page is
 * reloaded.
 *
 * Written in the transaction that fails the run, so its status and events
 * commit together: /api/runs/[runId]/events ends on a terminal status after
 * one last read, and would miss events written after it. A failure is logged,
 * not thrown: its savepoint drops only this run's events, the run is still
 * failed, and the rest of the sweep (the other runs, Slack replies, retention)
 * must still happen.
 */
async function endSweptRunStream(tx: Tx, runId: string, sessionId: string, error: string): Promise<void> {
  try {
    await tx.transaction((sp) => endRunStream(runId, sessionId, error, sp));
  } catch (err) {
    console.error(`[run-cleanup] Failed to end the event stream of swept run ${runId}:`, err);
  }
}

/**
 * Ends the stream of each cancelled run whose process died after its Stop,
 * as that process's own run end would have. A Stop that found the
 * run's heartbeat fresh left the stream to the process (run-cancel.ts), and
 * nothing else would end it if the process then died, or if the Stop's own
 * stream end failed. The process beats whatever the run's status, so a stale
 * beat on a cancelled run means it's gone.
 *
 * Only runs stopped longer ago than a stale beat, so a Stop's own stream end
 * isn't raced, and within event retention, so purged runs aren't written
 * again. A run claimed before heartbeats (null) is left alone, as the Stop
 * leaves it. Returns the runs it ended, whose sessions' queues it hands on.
 * A failure is logged, not thrown, as in endSweptRunStream: the runs failed
 * before it have committed, and their hand-offs and Slack posts must still
 * happen. A failed lookup ends no stream this sweep.
 */
async function endDeadCancelledStreams(
  staleHeartbeatCutoff: Date,
  retentionCutoff: Date,
  inScope: SQL,
): Promise<Array<{ id: string; sessionId: string; orgId: string }>> {
  let rows: Array<{ id: string; session_id: string; org_id: string }>;
  try {
    // org-scope: a crashed process strands runs in every org; the sweep frees them all.
    const result = await db.execute(sql`
      SELECT r.id, r.session_id, r.org_id
      FROM app.runs r
      WHERE r.status = 'cancelled'
        AND r.started_at IS NOT NULL
        AND r.heartbeat_at < ${staleHeartbeatCutoff}
        AND r.completed_at < ${staleHeartbeatCutoff}
        AND r.completed_at >= ${retentionCutoff}
        AND NOT EXISTS (SELECT 1 FROM app.run_events e WHERE e.run_id = r.id AND e.type = 'done')
        ${inScope}
    `);
    rows = result.rows as typeof rows;
  } catch (err) {
    console.error('[run-cleanup] Failed to look up cancelled runs whose process died:', err);
    return [];
  }
  const ended: Array<{ id: string; sessionId: string; orgId: string }> = [];
  for (const r of rows) {
    try {
      if (await endRunStream(r.id, r.session_id, CANCELLED_RUN_ERROR)) ended.push({ id: r.id, sessionId: r.session_id, orgId: r.org_id });
    } catch (err) {
      console.error(`[run-cleanup] Failed to end the event stream of cancelled run ${r.id}:`, err);
    }
  }
  return ended;
}

/**
 * Sends each session that lost runs to the sweep one queue update, as failRun
 * and the cancel route do, so open clients drop those runs from the queue
 * (it lists running and queued runs) without waiting for the next poll.
 *
 * A failed notify is logged, not thrown, as in endSweptRunStream.
 */
async function notifySweptQueues(sessionIds: string[]): Promise<void> {
  for (const sessionId of new Set(sessionIds)) {
    try {
      await notifyQueueChanged(sessionId);
    } catch (err) {
      console.error(`[run-cleanup] Failed to send the queue update of session ${sessionId}:`, err);
    }
  }
}

/**
 * Drops the plan links that a stuck, dead or dead cancelled run's steps got to
 * the reply and charts it never saved, as its own failRun would
 * (releasePlanLinks in zidane/run.ts), once per session, in the run's org.
 * Stuck and dead: claimed and running, so they may have linked. Pending and queued runs
 * never ran. A session with a live run keeps its links (clearDeadRunLinks).
 * Open plan panels reload the plan: the run's stream has ended, so it can't
 * carry a `plan` event. A failure is logged, not thrown, as in endSweptRunStream.
 */
async function releaseDeadRunPlanLinks(handOffs: Array<{ sessionId: string; orgId: string }>): Promise<void> {
  for (const [sessionId, orgId] of new Map(handOffs.map((r) => [r.sessionId, r.orgId]))) {
    try {
      if (await runWithOrg(orgId, () => clearDeadRunLinks(sessionId, orgId))) await notifyPlanChanged(sessionId);
    } catch (err) {
      console.error(`[run-cleanup] Failed to clear the plan links of session ${sessionId}'s dead run:`, err);
    }
  }
}

/**
 * Starts the next queued run of each session whose stuck or dead run the sweep
 * failed, or whose dead cancelled run's stream it ended, once per session,
 * as the run's own end does in its process.
 * Not pending or queued runs: a swept one never held the session's slot
 * (admitRun only counts 'running'), so failing it frees nothing, like
 * cancelling a queued run, which doesn't start one either.
 *
 * In the run's org, as its own failRun would. Not awaited: each start logs
 * into its run's warehouse first, which the Slack posts and the rest of the
 * sweep must not wait for, nor the other sessions: one stalled login must not
 * hold up the rest. startNextQueuedRun logs its own failures. Imported here,
 * not at the top: zidane/run.ts pulls in the agent.
 */
function startQueuedBehind(handOffs: Array<{ sessionId: string; orgId: string }>): void {
  if (handOffs.length === 0) return;
  const sessions = new Map(handOffs.map((r) => [r.sessionId, r.orgId]));
  void import('./zidane/run')
    .then(({ startNextQueuedRun }) => {
      for (const [sessionId, orgId] of sessions) {
        runWithOrg(orgId, () => startNextQueuedRun(sessionId, orgId)).catch((err) =>
          console.error(`[run-cleanup] Failed to start the run queued behind session ${sessionId}'s dead run:`, err),
        );
      }
    })
    .catch((err) => console.error('[run-cleanup] Failed to start the runs queued behind dead runs:', err));
}
