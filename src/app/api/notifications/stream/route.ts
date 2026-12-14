import { NextRequest } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { streamAccessHolds } from '@/lib/orgs/stream-access';
import { db } from '@/lib/db';
import { notifications } from '@/lib/db/schema';
import { and, eq, count } from 'drizzle-orm';
import { subscribeToUserNotifications } from '@/lib/db/pg-notify';
import { withStatementDeadline } from '@/lib/db/statement-deadline';
import { withTimeout } from '@/lib/with-timeout';

export const maxDuration = 900;

const ACCESS_RECHECK_MS = 30_000;
/**
 * A recheck that hasn't answered by then closes the stream (fails closed), well
 * inside one interval; the server cancels the statement it was waiting on then.
 */
const ACCESS_RECHECK_TIMEOUT_MS = 10_000;

export async function GET(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }
  const orgId = await resolveOrgId(user);
  const userId = user.id;

  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let onAbort: (() => void) | null = null;
  let pingInterval: ReturnType<typeof setInterval> | null = null;
  // Shared by close() and cancel(), like the session stream's.
  function teardown() {
    if (onAbort) request.signal.removeEventListener('abort', onAbort);
    onAbort = null;
    if (pingInterval) clearInterval(pingInterval);
    pingInterval = null;
    const stop = unsubscribe;
    unsubscribe = null;
    if (stop) stop();
  }

  const stream = new ReadableStream({
    async start(controller) {
      function send(data: unknown) {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          // Stream closed
        }
      }

      // Ends the stream: EventSource reconnects and re-reads the count.
      function close() {
        teardown();
        try { controller.close(); } catch { /* already closed */ }
      }

      async function readUnreadCount() {
        const [{ value }] = await db
          .select({ value: count() })
          .from(notifications)
          .where(and(eq(notifications.userId, userId), eq(notifications.orgId, orgId), eq(notifications.isRead, false)));
        return Number(value);
      }

      // Reads overlap now that the subscription opens before the initial read,
      // so a slower, older read must not overwrite a newer count.
      let readsStarted = 0;
      let lastSentRead = 0;
      async function sendUnreadCount(latestId?: () => Promise<string | null>) {
        const read = ++readsStarted;
        try {
          const n = await readUnreadCount();
          const latest = latestId ? await latestId() : null;
          if (read < lastSentRead) return;
          lastSentRead = read;
          send({ type: 'unread_count', count: n, ...(latest ? { latestId: latest } : {}) });
        } catch {
          close();
        }
      }

      // Subscribe before the initial read so a notification created in between
      // is not missed; re-sending the count is harmless.
      const subscription = subscribeToUserNotifications(
        user.id,
        (notifId) =>
          sendUnreadCount(async () => {
            // The user's notification in another of their orgs: counted there, not named here.
            const [latest] = await db
              .select({ id: notifications.id })
              .from(notifications)
              .where(and(eq(notifications.id, notifId), eq(notifications.orgId, orgId)))
              .catch(() => []);
            return latest ? notifId : null;
          }),
        // pg_notify was down, so notifications may have been missed.
        // The count is the client's whole state, so re-sending it catches up.
        () => void sendUnreadCount(),
      );
      unsubscribe = subscription;

      if (request.signal.aborted) {
        close();
        return;
      }
      onAbort = close;
      request.signal.addEventListener('abort', close);

      // Keep-alive ping every 30s. Access is re-asked first: a member who left
      // or was removed, a disabled account, a suspended org, a support session
      // that ended or an impersonation that no longer holds (streamAccessHolds)
      // stops the counts. Fails closed; EventSource reconnects, checked afresh.
      // One at a time, as the paper stream's: on a hung database each
      // tick would add a recheck per open stream, each holding a pool connection.
      let checking = false;
      pingInterval = setInterval(() => {
        if (checking) return;
        checking = true;
        // withTimeout closes a hung recheck's stream; the deadline has the server cancel the statement in
        // flight, so it gives its connection back instead of holding it for the pool's 60 s statement_timeout.
        void withTimeout(withStatementDeadline(ACCESS_RECHECK_TIMEOUT_MS, () => streamAccessHolds(user, orgId)), ACCESS_RECHECK_TIMEOUT_MS)
          // A timeout, a cancel or any other error: allowed stays false.
          .catch(() => false)
          .then((allowed) => {
            if (!allowed) {
              close();
              return;
            }
            try {
              controller.enqueue(encoder.encode(': ping\n\n'));
            } catch {
              close();
            }
          })
          .finally(() => {
            checking = false;
          });
      }, ACCESS_RECHECK_MS);

      // On a cold LISTEN connection, a read before LISTEN is active could miss
      // a notification with no NOTIFY to follow it.
      await subscription.ready;
      if (!unsubscribe) return; // closed meanwhile
      await sendUnreadCount();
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
