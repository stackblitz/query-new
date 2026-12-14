import { and, eq, exists, isNull, notExists, or, sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db';
import { papers, runs, sessionMembers, sessions } from '@/lib/db/schema';

/**
 * A session's status in the history list, one per row, by
 * precedence: a run in flight, then a question waiting for an answer, then the
 * latest run's failure, then a result the user hasn't seen. Run state is the
 * session's, so it is the same for everyone it is shared with; "seen" is per
 * user (session_reads).
 */
export type SessionStatus = 'running' | 'waiting' | 'failed' | 'unread';

export interface SessionStatusInfo {
  status: SessionStatus | null;
  /** The user has viewed the session since its run failed: the bar is muted. */
  status_seen: boolean;
  /** One line of the failure, for the row's tooltip. */
  error_summary: string | null;
}

export const NO_STATUS: SessionStatusInfo = { status: null, status_seen: false, error_summary: null };

/** What the status is derived from, per session. */
export interface SessionStatusFacts {
  /** Any run pending, queued (a queued message or steer) or running. */
  hasActiveRun: boolean;
  /** The latest run's status. */
  latestRunStatus: string | null;
  latestRunError: string | null;
  /** The latest run finished after the user last viewed the session, or they never have. */
  latestRunUnseen: boolean;
  /** The latest message is the assistant's and carries pending_questions. */
  latestMessageAsks: boolean;
}

const ERROR_SUMMARY_MAX = 120;

export function summarizeError(error: string | null): string | null {
  const line = error?.split('\n').map((l) => l.trim()).find(Boolean)?.replace(/\s+/g, ' ');
  if (!line) return null;
  return line.length > ERROR_SUMMARY_MAX ? `${line.slice(0, ERROR_SUMMARY_MAX - 1).trimEnd()}…` : line;
}

export function deriveSessionStatus(facts: SessionStatusFacts): SessionStatusInfo {
  if (facts.hasActiveRun) return { ...NO_STATUS, status: 'running' };
  // A question is answered by the next message, so it only waits while it is the latest.
  if (facts.latestMessageAsks) return { ...NO_STATUS, status: 'waiting' };
  if (facts.latestRunStatus === 'failed') {
    return {
      status: 'failed',
      status_seen: !facts.latestRunUnseen,
      error_summary: summarizeError(facts.latestRunError) ?? 'The run failed',
    };
  }
  if (facts.latestRunStatus === 'completed' && facts.latestRunUnseen) return { ...NO_STATUS, status: 'unread' };
  // Viewed and idle, cancelled, or never run.
  return NO_STATUS;
}

/**
 * The sessions a user's history list shows: theirs or ones they are a member
 * of, in their org, without builder, workflow and paper sessions (a paper's
 * chat lives on the paper), nor the sessions of an admin's in-app eval runs (a run with surface 'eval', as /usage
 * leaves them out).
 */
export function listedSessionsWhere(userId: string, orgId: string, ...extra: (SQL | undefined)[]): SQL | undefined {
  return and(
    eq(sessions.orgId, orgId),
    or(
      eq(sessions.userId, userId),
      exists(
        db
          .select({ one: sql`1` })
          .from(sessionMembers)
          .where(and(eq(sessionMembers.sessionId, sessions.id), eq(sessionMembers.userId, userId))),
      ),
    ),
    eq(sessions.isBuilder, false),
    isNull(sessions.workflowId),
    notExists(db.select({ one: sql`1` }).from(papers).where(and(eq(papers.sessionId, sessions.id), eq(papers.orgId, orgId)))),
    notExists(
      db
        .select({ one: sql`1` })
        .from(runs)
        .where(and(eq(runs.sessionId, sessions.id), eq(runs.orgId, orgId), eq(runs.surface, 'eval'))),
    ),
    ...extra,
  );
}

interface StatusRow extends Record<string, unknown> {
  session_id: string;
  has_active_run: boolean;
  latest_run_status: string | null;
  latest_run_error: string | null;
  latest_run_unseen: boolean | null;
  latest_message_asks: boolean | null;
}

/**
 * Each session's status for `userId`, in one statement for the whole list.
 * LATERAL ... LIMIT 1 rather than DISTINCT ON: read backward on
 * (session_id, created_at), it touches one run and one message per session,
 * where DISTINCT ON sorts every message of every listed session. Times are
 * compared in SQL, at Postgres's microsecond precision.
 */
export async function getSessionStatuses(
  sessionIds: string[],
  userId: string,
  orgId: string,
): Promise<Map<string, SessionStatusInfo>> {
  const statuses = new Map<string, SessionStatusInfo>();
  if (sessionIds.length === 0) return statuses;
  const ids = sql.join(sessionIds.map((id) => sql`${id}`), sql`, `);
  const result = await db.execute<StatusRow>(sql`
    SELECT
      s.id AS session_id,
      EXISTS (
        SELECT 1 FROM app.runs a
        WHERE a.session_id = s.id AND a.org_id = ${orgId} AND a.status IN ('pending', 'queued', 'running')
      ) AS has_active_run,
      lr.status AS latest_run_status,
      lr.error AS latest_run_error,
      (sr.last_viewed_at IS NULL OR COALESCE(lr.completed_at, lr.created_at) > sr.last_viewed_at) AS latest_run_unseen,
      (lm.role = 'assistant' AND jsonb_typeof(lm.metadata -> 'pending_questions') = 'object') AS latest_message_asks
    FROM unnest(ARRAY[${ids}]::uuid[]) AS s(id)
    LEFT JOIN LATERAL (
      SELECT r.status, r.error, r.completed_at, r.created_at FROM app.runs r
      WHERE r.session_id = s.id AND r.org_id = ${orgId}
      ORDER BY r.created_at DESC
      LIMIT 1
    ) lr ON true
    LEFT JOIN LATERAL (
      SELECT m.role, m.metadata FROM app.messages m
      WHERE m.session_id = s.id
      ORDER BY m.created_at DESC
      LIMIT 1
    ) lm ON true
    LEFT JOIN app.session_reads sr
      ON sr.user_id = ${userId} AND sr.session_id = s.id AND sr.org_id = ${orgId}
  `);
  for (const row of result.rows) {
    statuses.set(
      row.session_id,
      deriveSessionStatus({
        hasActiveRun: row.has_active_run === true,
        latestRunStatus: row.latest_run_status,
        latestRunError: row.latest_run_error,
        latestRunUnseen: row.latest_run_unseen === true,
        latestMessageAsks: row.latest_message_asks === true,
      }),
    );
  }
  return statuses;
}
