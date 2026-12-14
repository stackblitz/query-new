import { NextRequest } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { NoOrgError, noOrgAsNull, resolveOrgId } from '@/lib/orgs/context';
import { streamAccessHolds } from '@/lib/orgs/stream-access';
import { subscribeToPaperEvents, type PaperEvent } from '@/lib/db/pg-notify';
import { loadPaperAccess } from '@/lib/paper/access';
import { MAX_PAPER_BYTES, readPaperState, readUpdatesSince } from '@/lib/paper/sync';
import { createStreamHub, streamSlots, type HubMember } from '@/lib/paper/stream-hub';
import { createProjections, type ProjectionHandle } from '@/lib/paper/stream-projection';
import { outputBudget, streamOutput, type StreamOutput } from '@/lib/paper/stream-output';
import { runWithOrg } from '@/lib/db/org-context';
import { isStatementDeadlineError, withStatementDeadline } from '@/lib/db/statement-deadline';
import { withTimeout } from '@/lib/with-timeout';

export const maxDuration = 900;

const PING_MS = 25_000;
const ACCESS_RECHECK_MS = 30_000;
/**
 * A recheck that hasn't answered by then closes the stream (fails closed), well
 * inside one interval; the server cancels the statement it was waiting on then.
 */
const ACCESS_RECHECK_TIMEOUT_MS = 10_000;
/**
 * Rechecks in a row that error (rather than hang) before the stream closes:
 * one error says nothing about access, but an unshare during a longer outage
 * still has to land, within this many intervals.
 */
const MAX_FAILED_RECHECKS = 3;
/** Signed-out and other-org readers per paper and process. */
const MAX_FOREIGN_STREAMS = 100;
/** And on every paper of this process together. */
const MAX_FOREIGN_STREAMS_TOTAL = 1000;
/** Streams of any reader, editors included, per paper and process. */
const MAX_STREAMS = 250;
/** And on every paper of this process together. */
const MAX_STREAMS_TOTAL = 2500;
/**
 * Documents held for readers who get deleted text dropped (one per paper, see
 * stream-projection.ts): past this, a paper not already held gets a 429. A
 * projection whose state is still being read counts as MAX_PAPER_BYTES.
 */
const MAX_PROJECTED_BYTES = 256 * 1024 * 1024;
/**
 * Output queued for a reader who doesn't read it: past this the stream is
 * dropped (it reconnects for the whole state). Above one state line of a
 * paper at MAX_PAPER_BYTES, base64.
 */
const MAX_QUEUED_BYTES = 64 * 1024 * 1024;
/**
 * Output queued for every stream of this process together (stream-output.ts),
 * state lines included: a stream whose output would pass it is dropped.
 */
const MAX_QUEUED_BYTES_TOTAL = 256 * 1024 * 1024;

// In the paper's org: a public paper streams to readers signed in elsewhere.
const hub = createStreamHub((paperId, orgId, seq) => runWithOrg(orgId, () => readUpdatesSince(paperId, orgId, seq)));
const projections = createProjections({
  hub,
  readState: (paperId, orgId) => runWithOrg(orgId, () => readPaperState(paperId, orgId)),
  maxBytes: MAX_PROJECTED_BYTES,
  reserveBytes: MAX_PAPER_BYTES,
});
const output = outputBudget(MAX_QUEUED_BYTES_TOTAL);
const foreignSlots = streamSlots(MAX_FOREIGN_STREAMS);
const foreignTotal = streamSlots(MAX_FOREIGN_STREAMS_TOTAL);
const paperSlots = streamSlots(MAX_STREAMS);
const allTotal = streamSlots(MAX_STREAMS_TOTAL);

/** Takes every slot or none: the release of all of them, or null. */
function takeSlots(takes: Array<() => (() => void) | null>): (() => void) | null {
  const taken: Array<() => void> = [];
  for (const take of takes) {
    const release = take();
    if (!release) {
      for (const r of taken) r();
      return null;
    }
    taken.push(release);
  }
  return () => taken.forEach((r) => r());
}

const busy = () => new Response(JSON.stringify({ error: 'Too many readers on this paper right now' }), { status: 429, headers: { 'Retry-After': '30' } });

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/**
 * GET /api/papers/[id]/stream: newline-delimited JSON, like the session
 * stream. First `{type:'state', update, seq}` (the whole document), then
 * `update` events with each stored update, `awareness` with other clients'
 * cursors, and `comments` / `meta` nudges to re-read. A client that falls
 * behind a compaction gets `state` again; Yjs merges it as a no-op where it
 * already has the content. Public papers stream to anyone; access is re-checked
 * every 30 s, so unsharing cuts a stream off, and a change in edit right is
 * sent as `{type:'access', canEdit}`.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  // An account in no org reads as signed out: a public paper's public view, or a 404.
  const orgId = user ? await resolveOrgId(user).catch(noOrgAsNull) : null;
  const loaded = await loadPaperAccess(id, user, orgId);
  if (!loaded) return new Response(JSON.stringify({ error: 'Paper not found' }), { status: 404 });
  // Readers who can't edit get each row re-encoded without the text it
  // inserted and deleted, from one shared copy of the document: they never saw
  // that text typed. Signed-out and other-org readers get the public view:
  // also without the blocks' SQL and ids, or who suggested what
  // (public-view.ts). Editors of the paper's org get rows as stored.
  const sanitized = loaded.foreign || !loaded.access.canEdit;
  const slots = takeSlots([
    () => paperSlots.take(id),
    () => allTotal.take(''),
    ...(loaded.foreign ? [() => foreignSlots.take(id), () => foreignTotal.take('')] : []),
  ]);
  if (!slots) return busy();
  const projection: ProjectionHandle | null = sanitized ? projections.open(id, loaded.paper.orgId, loaded.foreign ? 'public' : 'member') : null;
  if (sanitized && !projection) {
    slots();
    return busy();
  }
  const release = () => {
    slots();
    projection?.release();
  };

  const paperOrgId = loaded.paper.orgId;
  const encoder = new TextEncoder();
  let closed = false;
  let cleanup = () => {};
  let out: StreamOutput | null = null;

  const stream = new ReadableStream<Uint8Array>(
    {
      async start(controller) {
        const queue = streamOutput(controller, { budget: output, maxBytes: MAX_QUEUED_BYTES });
        out = queue;
        const write = (bytes: Uint8Array) => {
          if (closed) return;
          // This much unread for this stream, or the process holds too much unread: drop the queue with the stream rather than hold it.
          if (!queue.write(bytes)) drop();
        };
        const send = (event: Record<string, unknown>) => write(encoder.encode(`${JSON.stringify(event)}\n`));
        const sendState = async (): Promise<number | null> => {
          const state = await runWithOrg(paperOrgId, () => readPaperState(id, paperOrgId));
          if (!state) {
            close();
            return null;
          }
          if (closed) return null;
          send({ type: 'state', update: b64(state.update), seq: state.seq });
          return state.seq;
        };
        // Rows arrive in order, and never while this stream's state is being read.
        const deliver = (rows: Array<{ seq: number; update: Uint8Array; clientId: string }>) => {
          for (const row of rows) send({ type: 'update', update: b64(row.update), seq: row.seq, clientId: row.clientId });
        };
        let member: HubMember | null = null;
        const onEvent = (event: PaperEvent) => {
          if (event.kind === 'update') {
            hub.notify(id, event.seq ?? 0);
          } else if (event.kind === 'awareness') {
            // Cursors carry each editor's id and email: only for the paper's own
            // org, not for signed-out or other-org readers of a public link.
            if (!loaded.foreign) send({ type: 'awareness', update: event.awareness, clientId: event.clientId });
          } else {
            send({ type: event.kind });
          }
        };
        const unsubscribe = subscribeToPaperEvents(id, onEvent, () => {
          // Missed notifies during an outage: send everything again. No later
          // notify may come, so a failed read closes the stream: it reconnects for the whole state.
          if (projection) projection.resync();
          else
            void member?.resync().catch((err) => {
              console.error(`[paper-stream] state read failed for ${id}:`, err);
              close();
            });
          send({ type: 'comments' });
          send({ type: 'meta' });
        });
        const ping = setInterval(() => send({ type: 'ping' }), PING_MS);
        let canEdit = loaded.access.canEdit && !loaded.foreign;
        // One at a time: while the database stalls, ticks would pile up, and a late answer could land after a newer one.
        let checking = false;
        let failedRechecks = 0;
        /** A recheck that errored: tolerated, up to MAX_FAILED_RECHECKS in a row. */
        const recheckFailed = () => {
          if (++failedRechecks >= MAX_FAILED_RECHECKS) {
            console.error(`[paper-stream] access recheck failed ${failedRechecks} times in a row for ${id}`);
            close();
          }
        };
        const recheck = setInterval(() => {
          if (checking || closed) return;
          checking = true;
          // recheckAccess handles its own errors: this catches a hung database, which would otherwise keep the guard set and the stream open till maxDuration.
          // withTimeout only stops waiting; the deadline has the server cancel the statement in flight, so a hung
          // recheck gives its connection back instead of holding it for the pool's 60 s statement_timeout.
          void withTimeout(withStatementDeadline(ACCESS_RECHECK_TIMEOUT_MS, recheckAccess), ACCESS_RECHECK_TIMEOUT_MS)
            .catch((err) => {
              console.error(`[paper-stream] access recheck failed for ${id}:`, err);
              close();
            })
            .finally(() => {
              checking = false;
            });
        }, ACCESS_RECHECK_MS);
        async function recheckAccess() {
          // loadPaperAccess checks the paper's org against orgId, not that the
          // user is still in it. In the paper's org, streamAccessHolds asks what
          // a fresh request would (as the session stream does): a
          // member removed, disabled or no longer admitted by the sign-in
          // policy, a suspended org, an org switch or an impersonation that no
          // longer holds stops here. Closed without 'revoked' — the reconnect
          // decides, and may still get a public paper's public view — except in
          // no org (which includes an ended support session): that account stays signed
          // in, and the reconnect to a public paper's read-only public view is
          // silent (provider.ts:563), so the tab would keep the stale editable
          // paper until its next re-read (which now gets the public
          // view or a 404); so a reader who had the org's view is told 'revoked' instead.
          if (user && orgId === paperOrgId) {
            let holds: boolean;
            try {
              holds = await streamAccessHolds(user, orgId);
            } catch (err) {
              // Fails closed, as the helper asks: no org is 'revoked' (above); any other error stays quiet and the reconnect checks afresh.
              close(err instanceof NoOrgError ? { type: 'revoked' } : undefined);
              return;
            }
            if (!holds) {
              close();
              return;
            }
          } else if (user) {
            // A reader from another org gets the public view, which their own
            // account doesn't change: only an org switch (to the paper's org,
            // a fresh request picks the org's view) or no org ends it.
            let now: string | null;
            try {
              now = await resolveOrgId(user).catch(noOrgAsNull);
            } catch (err) {
              // Any other error (a pool timeout, a failover) says nothing about access: the next tick asks again, up to MAX_FAILED_RECHECKS. A hang closes the stream (the timeout above), whether withTimeout or the server's cancel at the same deadline answers first.
              if (isStatementDeadlineError(err)) throw err;
              recheckFailed();
              return;
            }
            // Switched org: the view (public or the org's) is fixed at open, and a fresh request decides which one it gets, or none.
            if (now !== orgId) {
              close();
              return;
            }
          }
          let again: Awaited<ReturnType<typeof loadPaperAccess>>;
          try {
            again = await loadPaperAccess(id, user, orgId);
          } catch (err) {
            // A hang (the deadline's cancel) closes the stream, as the org check above does.
            if (isStatementDeadlineError(err)) throw err;
            // The paper-level check, unlike the member check above, is tolerated: an
            // error (a pool timeout, a failover) says nothing about access, so the next
            // tick asks again, up to MAX_FAILED_RECHECKS. canEdit stays as the last check left it, not as the stream opened.
            recheckFailed();
            return;
          }
          failedRechecks = 0;
          if (closed) return;
          if (!again) {
            close({ type: 'revoked' });
            return;
          }
          // Removing or downgrading a collaborator sends no meta event: without
          // this, their tab would keep sending edits the server refuses.
          const now = again.access.canEdit && !again.foreign;
          if (now !== canEdit) {
            canEdit = now;
            // Rows as stored are for editors: reconnecting moves it to the re-encoded ones.
            if (!canEdit && !sanitized) close({ type: 'access', canEdit });
            else send({ type: 'access', canEdit });
          }
        }
        /**
         * `last` ('revoked', 'access') reaches the reader; what's still queued is
         * dropped: it reconnects for the whole state. The controller closes once
         * the reader took the chunk it was handed, which stays counted till then.
         */
        function close(last?: Record<string, unknown>) {
          if (closed) return;
          closed = true;
          const end = () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
          };
          try {
            queue.end(last && encoder.encode(`${JSON.stringify(last)}\n`), end);
          } catch {
            // already closed
            end();
          }
          cleanup();
        }
        function drop() {
          if (closed) return;
          closed = true;
          queue.clear();
          cleanup();
          try {
            controller.error(new Error('reader too slow'));
          } catch {
            // already closed
          }
        }
        cleanup = () => {
          unsubscribe();
          member?.leave();
          release();
          clearInterval(ping);
          clearInterval(recheck);
        };
        // The reader is gone: what the response held goes with it.
        const gone = () => {
          close();
          queue.clear();
        };
        request.signal.addEventListener('abort', gone);
        // Gone before this ran: 'abort' won't fire again, and the slot would stay taken.
        if (request.signal.aborted) gone();
        // A rejected start() never calls cancel(): without this the subscription,
        // timers and slots of a stream that failed to open would stay taken.
        try {
          // Subscribed first, so nothing committed between the read and the LISTEN is missed.
          await unsubscribe.ready;
          if (closed) return;
          if (projection) {
            await projection.attach({ write, end: () => close() });
          } else {
            member = hub.join(id, paperOrgId, { deliver, resend: sendState, fail: () => close() });
            await member.ready;
          }
          send({ type: 'connected', canEdit });
        } catch (err) {
          console.error(`[paper-stream] could not open ${id}:`, err);
          close();
        }
      },
      pull() {
        out?.pull();
      },
      cancel() {
        closed = true;
        out?.clear();
        cleanup();
      },
    },
    // Nothing queued in the stream itself: chunks wait in streamOutput, counted, until the reader asks.
    { highWaterMark: 0 },
  );

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
