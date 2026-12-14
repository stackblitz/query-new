import { NextRequest } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { streamAccessHolds } from '@/lib/orgs/stream-access';
import { db } from '@/lib/db';
import { runs, runEvents, messages, profiles } from '@/lib/db/schema';
import { eq, and, gt, gte, isNotNull, or } from 'drizzle-orm';
import { subscribeToSessionEvents } from '@/lib/db/pg-notify';
import { cachedCheck, createSessionRunRelay } from '@/lib/agent/session-run-relay';
import { getSessionAccess } from '@/lib/sessions/access';
import { onPresenceChange } from '@/lib/sessions/presence';
import { withStatementDeadline } from '@/lib/db/statement-deadline';
import { withTimeout } from '@/lib/with-timeout';

export const maxDuration = 900;

/** How long a re-checked "may still view" answer is reused while runs stream. */
const ACCESS_RECHECK_MS = 30_000;
/**
 * A recheck that hasn't answered by then fails, closing the stream (fails
 * closed), as the paper stream's does; the server cancels the
 * statement it was waiting on then.
 */
const ACCESS_RECHECK_TIMEOUT_MS = 10_000;

type RouteParams = { params: Promise<{ id: string }> };

/** GET /api/sessions/[id]/stream — SSE stream for all session participants */
export async function GET(request: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;

  // Verify user has access to this session
  const access = await getSessionAccess(sessionId, user.id, orgId);
  if (!access?.canView) {
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }

  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let unsubscribePresence: (() => void) | null = null;
  let onAbort: (() => void) | null = null;
  let recheckInterval: ReturnType<typeof setInterval> | null = null;
  // Settles once the initial catch-up below has run, or the stream closed.
  let caughtUp!: () => void;
  const initialCatchUp = new Promise<void>((resolve) => (caughtUp = resolve));
  // Shared by close() and cancel(), so whichever runs first leaves nothing for
  // a later abort to unsubscribe again.
  function teardown() {
    caughtUp();
    if (onAbort) request.signal.removeEventListener('abort', onAbort);
    onAbort = null;
    if (recheckInterval) clearInterval(recheckInterval);
    recheckInterval = null;
    const stop = unsubscribe;
    unsubscribe = null;
    if (stop) stop();
    const stopPresence = unsubscribePresence;
    unsubscribePresence = null;
    if (stopPresence) stopPresence();
  }
  // getSessionAccess doesn't check org membership (org-visible sessions grant
  // view to any caller in orgId); streamAccessHolds asks what a fresh request
  // would: a user who left the org, whose org was suspended, who
  // switched orgs, whose account was disabled or whose sign-in domain was
  // removed, or whose impersonation no longer holds stops here.
  // Bounded for every caller (the timer and the relay's cached check): a hung
  // database would otherwise keep the stream on its last answer, and hold a
  // connection, for the pool's 60 s statement_timeout per statement. withTimeout
  // stops waiting; the deadline has the server cancel the statement.
  const holds = () =>
    withTimeout(
      withStatementDeadline(
        ACCESS_RECHECK_TIMEOUT_MS,
        async () =>
          (await streamAccessHolds(user, orgId)) && ((await getSessionAccess(sessionId, user.id, orgId))?.canView ?? false),
      ),
      ACCESS_RECHECK_TIMEOUT_MS,
    );
  // Seeded with the answer above, so the first relay doesn't re-query at once.
  const canView = cachedCheck(holds, ACCESS_RECHECK_MS, { seed: true });

  const stream = new ReadableStream({
    async start(controller) {
      function send(event: Record<string, unknown>) {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
        } catch {
          // Stream may be closed
        }
      }

      function close() {
        teardown();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      }

      // Before the catch-up read below: a run started after it is either
      // notified or, after a pg_notify outage, found by resync() through this.
      // runs.started_at comes from the runner replica's clock; replicas are
      // NTP-synced, and a margin would replay runs the client already loaded.
      const openedAt = new Date();

      send({ type: 'connected', sessionId, role: access.role ?? 'viewer' });

      const relay = createSessionRunRelay({
        fetchEventsAfter: (runId, afterSeq) =>
          db
            .select({ seq: runEvents.seq, type: runEvents.type, data: runEvents.data })
            .from(runEvents)
            .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, afterSeq)))
            .orderBy(runEvents.seq),
        getRunMessage: (runId) => getRunMessage(runId, orgId),
        send,
        canView,
        // The client reconnects when the stream ends, and gets the 404 above.
        onAccessLost: close,
      });

      // Subscribe before the catch-up read so an event landing in between is
      // not missed — the relay dedupes by seq.
      const subscription = subscribeToSessionEvents(sessionId, async (runId, _notifiedSeq) => {
        // The queue changed, or a user edited the plan (src/lib/plans/notify.ts);
        // clients reload it. Gated and failing closed like presence below:
        // no content, but it still tells when the session moves.
        if (runId === '__queue__' || runId === '__plan__') {
          if (!(await canView().catch(() => false))) {
            close();
            return;
          }
          send({ type: runId === '__queue__' ? 'queue_updated' : 'plan_updated' });
          return;
        }

        // Held until the initial catch-up, which replays runs in start order:
        // a newer run relayed first would be followed by an older run's `done`,
        // which clients take as the end of whatever is streaming.
        await initialCatchUp;
        if (!unsubscribe) return; // closed meanwhile
        try {
          await relay.onRunNotify(runId);
        } catch {
          // Failed even after the relay's retry. Staying open would silently
          // miss this event (a lost `done` leaves the run "Running"), so end
          // the stream and let the client reconnect.
          close();
        }
      }, () => void initialCatchUp.then(resync));
      unsubscribe = subscription;

      // pg_notify was down, so queue, plan and run notifies may have been lost.
      // Re-sends the queue and plan nudges and replays whatever
      // runs moved meanwhile; the relay's cursors keep that from resending
      // events the client already has.
      async function resync() {
        if (!unsubscribe) return; // closed meanwhile
        try {
          if (!(await canView())) {
            close();
            return;
          }
          send({ type: 'queue_updated' });
          send({ type: 'plan_updated' });
          const recentRuns = await db
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                eq(runs.sessionId, sessionId),
                eq(runs.orgId, orgId),
                or(eq(runs.status, 'running'), gte(runs.startedAt, openedAt)),
              ),
            )
            .orderBy(runs.startedAt);
          await relay.resync(recentRuns.map((r) => r.id));
        } catch {
          // Like a failed relay above: end the stream so the client reconnects.
          close();
        }
      }

      // Someone started or stopped viewing the session; clients
      // re-read who through POST /presence, which checks access itself. Gated
      // like run events: otherwise someone who lost access would keep learning
      // when viewers come and go for as long as the stream lives.
      unsubscribePresence = onPresenceChange({ orgId, sessionId }, () => {
        canView().then((ok) => (ok ? send({ type: 'presence_updated' }) : close()), close);
      });

      // Handle client disconnect. Registered before the awaits below: a client
      // leaving mid-catch-up must still unsubscribe. One that left during the
      // connect-time access check has already aborted, and 'abort' won't fire.
      if (request.signal.aborted) {
        close();
        return;
      }
      onAbort = close;
      request.signal.addEventListener('abort', close);

      // A quiet session relays nothing, so nothing above re-asks: ask on a
      // timer too, uncached, so lost access ends the stream within the
      // interval rather than at maxDuration. Fails closed; the client
      // reconnects and gets the 401/404 above. One check at a time: on a slow
      // database, ticks don't stack checks per open stream.
      let checking = false;
      recheckInterval = setInterval(() => {
        if (checking) return;
        checking = true;
        holds()
          .then((ok) => {
            if (!ok) close();
          }, close)
          .finally(() => {
            checking = false;
          });
      }, ACCESS_RECHECK_MS);

      try {
        // On a cold LISTEN connection, a queue change or run event before
        // LISTEN is active would get no NOTIFY: catch up only after it.
        await subscription.ready;
        if (!unsubscribe) return; // closed meanwhile
        // Current queue state
        send({ type: 'queue_updated' });

        // Replay the running run so late joiners catch up, and any run that
        // started or ended while LISTEN was pending: its notifies, `done`
        // included, were lost. The relay's cursors and finished set keep a
        // run also relayed by a notify from being sent twice. A run that never
        // started (a queued one cancelled) has no events and would show as
        // running.
        const catchUpRuns = await db
          .select({ id: runs.id, status: runs.status })
          .from(runs)
          .where(
            and(
              eq(runs.sessionId, sessionId),
              eq(runs.orgId, orgId),
              or(
                eq(runs.status, 'running'),
                gte(runs.startedAt, openedAt),
                and(isNotNull(runs.startedAt), gte(runs.completedAt, openedAt)),
              ),
            ),
          )
          .orderBy(runs.startedAt);
        for (const run of catchUpRuns) await relay.catchUp(run.id);
      } catch {
        // A failed read or access check would error the stream, and cancel()
        // never runs on an errored stream, so the subscription would leak.
        close();
      } finally {
        caughtUp();
      }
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

async function getRunMessage(runId: string, orgId: string): Promise<{ content: string; senderEmail: string } | null> {
  const [run] = await db
    .select({ messageId: runs.messageId, userId: runs.userId })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));

  if (!run) return null;

  let content = '';
  if (run.messageId) {
    const [msg] = await db
      .select({ content: messages.content })
      .from(messages)
      .where(eq(messages.id, run.messageId));
    if (msg) content = msg.content;
  }

  let senderEmail = '';
  const [profile] = await db
    .select({ email: profiles.email })
    .from(profiles)
    .where(eq(profiles.id, run.userId));
  if (profile?.email) senderEmail = profile.email;

  return { content, senderEmail };
}
