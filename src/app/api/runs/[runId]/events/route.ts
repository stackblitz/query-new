import { NextRequest } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { streamAccessHolds } from '@/lib/orgs/stream-access';
import { getSessionAccess } from '@/lib/sessions/access';
import { db } from '@/lib/db';
import { runs, runEvents } from '@/lib/db/schema';
import { eq, and, gt } from 'drizzle-orm';
import { subscribeToRunEvents } from '@/lib/db/pg-notify';
import { cachedCheck } from '@/lib/agent/session-run-relay';
import { withStatementDeadline } from '@/lib/db/statement-deadline';
import { withTimeout } from '@/lib/with-timeout';

export const maxDuration = 900;

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];

// NOTIFY is best-effort: one sent before LISTEN is attached (the listen client
// connects lazily) or while it reconnects is gone for good. If that one was the
// `done` event the stream would never close and the UI would sit on "Running"
// until a refresh. Polling on this interval bounds that to a few seconds.
const POLL_INTERVAL_MS = 3000;

/** How long a re-checked "may still view this session" answer is reused. */
const ACCESS_RECHECK_MS = 30_000;
/**
 * A recheck that hasn't answered by then fails, closing the stream (fails
 * closed), as the paper stream's does; the server cancels the
 * statement it was waiting on then.
 */
const ACCESS_RECHECK_TIMEOUT_MS = 10_000;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { runId } = await params;
  const afterParam = request.nextUrl.searchParams.get('after');
  const afterSeq = afterParam ? parseInt(afterParam, 10) : 0;

  // Verify user owns this run
  const [run] = await db
    .select({ id: runs.id, userId: runs.userId, status: runs.status, sessionId: runs.sessionId })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));

  if (!run || run.userId !== user.id) {
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }
  let sessionVisible = false;
  try {
    sessionVisible = (await withTimeout(
      withStatementDeadline(ACCESS_RECHECK_TIMEOUT_MS, () => getSessionAccess(run.sessionId, user.id, orgId)),
      ACCESS_RECHECK_TIMEOUT_MS,
    ))?.canView ?? false;
  } catch {
    // A failed or timed-out access check must not open a stream.
  }
  if (!sessionVisible) {
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }

  // The stream lives up to maxDuration, so access is re-asked: a member who
  // left or was removed, a disabled account, a suspended org, a support session
  // that ended or an impersonation that no longer holds (streamAccessHolds)
  // stops the stream instead of relaying the rest of the run. Session access
  // must still hold too: owning a run is not a grant on its shared session.
  // Bounded: a hung database would otherwise hold every drain, and a connection, for the pool's
  // 60 s statement_timeout per statement; withTimeout stops waiting, the
  // deadline has the server cancel the statement.
  const canView = cachedCheck(
    () =>
      withTimeout(
        withStatementDeadline(
          ACCESS_RECHECK_TIMEOUT_MS,
          async () =>
            (await streamAccessHolds(user, orgId)) && ((await getSessionAccess(run.sessionId, user.id, orgId))?.canView ?? false),
        ),
        ACCESS_RECHECK_TIMEOUT_MS,
      ),
    ACCESS_RECHECK_MS,
    { seed: true },
  );

  const encoder = new TextEncoder();
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  function teardown() {
    closed = true;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  const stream = new ReadableStream({
    async start(controller) {
      let lastSeq = afterSeq;
      let draining: Promise<void> | null = null;
      let drainAgain = false;

      function finish() {
        if (closed) return;
        teardown();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      }

      // Send every event after lastSeq; close once `done` is sent. Serialized so
      // overlapping notifications can't send an event twice.
      async function drainOnce(): Promise<void> {
        // Fails closed: a throw here (NoOrgError, DB error, a hang past ACCESS_RECHECK_TIMEOUT_MS) ends the stream.
        let allowed = false;
        try {
          allowed = await canView();
        } catch {
          // allowed stays false
        }
        if (!allowed) {
          finish();
          return;
        }
        const newEvents = await db
          .select({ seq: runEvents.seq, type: runEvents.type, data: runEvents.data })
          .from(runEvents)
          .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, lastSeq)))
          .orderBy(runEvents.seq);

        for (const event of newEvents) {
          if (closed) return;
          controller.enqueue(encoder.encode(JSON.stringify(event.data) + '\n'));
          lastSeq = event.seq;
          if (event.type === 'done') {
            finish();
            return;
          }
        }
      }

      function drain(): Promise<void> {
        if (draining) {
          drainAgain = true;
          return draining;
        }
        draining = (async () => {
          try {
            do {
              drainAgain = false;
              await drainOnce();
            } while (drainAgain && !closed);
          } catch {
            // Transient DB error or client gone — the next notify/poll retries
          } finally {
            draining = null;
          }
        })();
        return draining;
      }

      // Subscribe before the catch-up read so an event landing in between is
      // not missed — drain() dedupes by seq.
      unsubscribe = subscribeToRunEvents(runId, () => {
        void drain();
      });

      request.signal.addEventListener('abort', finish);

      await drain();
      if (closed) return;

      // Terminal run whose `done` we've already sent (or that never emitted one):
      // nothing more is coming.
      const [currentRun] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
      if (!currentRun || TERMINAL_STATUSES.includes(currentRun.status)) {
        await drain();
        finish();
        return;
      }

      pollTimer = setInterval(async () => {
        await drain();
        if (closed) return;
        try {
          const [r] = await db
            .select({ status: runs.status })
            .from(runs)
            .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
          if (!r || TERMINAL_STATUSES.includes(r.status)) {
            await drain();
            finish();
          }
        } catch {
          // Retry on the next tick
        }
      }, POLL_INTERVAL_MS);
    },
    cancel() {
      teardown();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
