import { randomUUID } from 'node:crypto';

// Rows a fork copies (POST /api/sessions with forkFromSessionId). Messages get
// new ids chosen here, so each copied artifact can point at its reply's copy:
// inline charts and story blocks render under the reply whose id they carry,
// and without it they showed nowhere in the fork.
//
// Messages also get their createdAt here. Copied in one insert with
// the column default, they all tied, so the chat view (ordered by createdAt
// only) and a paper made from the fork (by id after it, a random uuid) could
// show them out of order. Each copy keeps its source's time, at least 1 ms
// after the previous copy's: the source can tie too (an older fork, or two
// rows in one ms, as a Date drops Postgres's microseconds). Source times stay
// in the past, unlike "now + i ms": loadRunReply takes a run's reply as the
// first assistant message at or after the run started, so a copy dated after
// the fork could be read as the reply to the fork's first run.

interface SourceMessage {
  id: string;
  role: string;
  content: string;
  metadata: unknown;
  createdByUserId: string | null;
  createdAt: Date | null;
}

interface SourceArtifact {
  messageId: string | null;
  type: string;
  data: unknown;
  query: string | null;
  queryParams: unknown;
  connectionId?: string | null;
}

export function forkRows<M extends SourceMessage, A extends SourceArtifact>(
  sessionId: string,
  sourceMessages: M[],
  sourceArtifacts: A[],
  newId: () => string = randomUUID,
) {
  const idMap = new Map(sourceMessages.map((m) => [m.id, newId()]));
  let last = -Infinity;
  const messageRows = sourceMessages.map((m) => ({
    id: idMap.get(m.id)!,
    sessionId,
    role: m.role,
    content: m.content,
    metadata: m.metadata as M['metadata'],
    // Keep sender attribution so forked messages don't render as "?".
    createdByUserId: m.createdByUserId,
    // The column is nullable but always defaulted; a null reads as now, still in order.
    createdAt: new Date((last = Math.max(m.createdAt?.getTime() ?? Date.now(), last + 1))),
  }));
  const artifactRows = sourceArtifacts.map((a) => ({
    sessionId,
    messageId: a.messageId ? idMap.get(a.messageId) ?? null : null,
    type: a.type,
    data: a.data as A['data'],
    query: a.query,
    queryParams: a.queryParams as A['queryParams'],
    connectionId: a.connectionId,
  }));
  return { messageRows, artifactRows };
}
