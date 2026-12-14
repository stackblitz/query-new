import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { organizations, timeSavedEstimates } from '@/lib/db/schema';
import { eq, sql } from 'drizzle-orm';
import { judgeSession } from '@/lib/agent/time-saved-judge';
import { llmSetupRefusal, LlmNotConfiguredError } from '@/lib/agent/provider-config';

// How many sessions to evaluate per invocation. The nightly pass handles a
// single day so this is a generous ceiling; the backfill loops until drained.
const DEFAULT_LIMIT = 500;

// How far back the nightly pass looks. NOT just yesterday: `selectSettledSessions`
// already excludes anything already scored (NOT EXISTS), so a wide window is
// idempotent and lets the job *self-heal* — any day it missed (process wasn't
// alive at the scheduled tick, provider was briefly down, etc.) gets picked up on
// the next successful run instead of being lost forever. Bounded to 30 days so a
// long outage can't trigger an unbounded API burst; the manual backfill script
// (scripts/backfill-time-saved.ts) covers anything older.
const NIGHTLY_LOOKBACK_DAYS = 30;

export interface SettledSession {
  sessionId: string;
  orgId: string; // the session's; its estimate is stored in it
  userId: string | null;
  activityDate: string; // YYYY-MM-DD (UTC)
}

/**
 * Find "settled" sessions ready to be scored: their last message was before
 * today (UTC) — so the conversation is complete, no longer mutating — they had
 * at least one completed run (real agent work happened), and they haven't been
 * evaluated yet.
 *
 * `sinceDays` bounds how far back to look (by last-activity date):
 *   - `1`         → just yesterday (the nightly default)
 *   - `7`         → the last week (e.g. a one-week backfill)
 *   - `undefined` → all history (the full backfill)
 *
 * Only orgs with an LLM set up are selected: another org's sessions would be
 * skipped without being scored, so they'd stay the oldest candidates and could
 * fill every batch ahead of the sessions that can be scored. Only active orgs:
 * a suspended or deleted org spends no LLM tokens; its sessions are
 * scored if it is active again within the lookback. Not the sessions of eval
 * runs: they are an admin's test cases, not saved analyst time.
 */
export async function selectSettledSessions(
  opts: { sinceDays?: number; limit?: number } = {},
): Promise<SettledSession[]> {
  const { sinceDays, limit = DEFAULT_LIMIT } = opts;
  // Inject the lookback as an integer literal (not a bound param): `date - $1`
  // can't be type-inferred by Postgres, whereas `date - 7` resolves cleanly to a
  // date. sinceDays is floored to a safe integer, so this is injection-safe.
  const lowerBound =
    sinceDays === undefined
      ? sql``
      : sql`AND (a.last_activity AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date - ${sql.raw(String(Math.max(0, Math.floor(sinceDays))))}`;

  // org-scope: the nightly job scores settled sessions in every org.
  const orgs = await runCrossOrg('time-saved job: every org, to find those with an LLM', () => db.select({ id: organizations.id }).from(organizations).where(eq(organizations.status, 'active')));
  // A section that can't be read counts as set up (llmSetupRefusal), so its failures still show.
  const refusals = await Promise.all(orgs.map(({ id }) => runWithOrg(id, () => llmSetupRefusal(id))));
  const scorable = orgs.filter((_, i) => refusals[i] === null).map(({ id }) => id);
  if (scorable.length === 0) return [];
  const scorableIds = sql.join(scorable.map((id) => sql`${id}::uuid`), sql`, `);

  // org-scope: the nightly job scores settled sessions in every org with an LLM.
  const result = await runCrossOrg('time-saved job: settled sessions of every org', () => db.execute(sql`
    WITH activity AS (
      SELECT s.id AS session_id, s.org_id, s.user_id, MAX(m.created_at) AS last_activity
      FROM app.sessions s
      JOIN app.messages m ON m.session_id = s.id
      GROUP BY s.id, s.org_id, s.user_id
    )
    SELECT
      a.session_id,
      a.org_id,
      a.user_id,
      (a.last_activity AT TIME ZONE 'UTC')::date AS activity_date
    FROM activity a
    WHERE (a.last_activity AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
      AND a.org_id IN (${scorableIds})
      ${lowerBound}
      AND EXISTS (
        SELECT 1 FROM app.runs r
        WHERE r.session_id = a.session_id AND r.status = 'completed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM app.runs r
        WHERE r.session_id = a.session_id AND r.surface = 'eval'
      )
      AND NOT EXISTS (
        SELECT 1 FROM app.time_saved_estimates e
        WHERE e.session_id = a.session_id
      )
    ORDER BY a.last_activity ASC
    LIMIT ${limit}
  `));

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      sessionId: String(r.session_id),
      orgId: String(r.org_id),
      userId: r.user_id ? String(r.user_id) : null,
      activityDate: new Date(r.activity_date as string).toISOString().split('T')[0],
    };
  });
}

/**
 * Score one settled session and persist the estimate. Idempotent: the unique
 * constraint on session_id means a concurrent or repeated run is a no-op
 * (onConflictDoNothing). Returns the hours saved, or null if the session was
 * skipped (unjudgeable / parse failure). Runs in the session's org (DB_RLS).
 */
export function evaluateAndStoreSession(s: SettledSession): Promise<number | null> {
  return runWithOrg(s.orgId, () => judgeAndStore(s));
}

async function judgeAndStore(s: SettledSession): Promise<number | null> {
  const estimate = await judgeSession(s.sessionId, { userId: s.userId, orgId: s.orgId });
  if (!estimate) return null;

  await db
    .insert(timeSavedEstimates)
    .values({
      orgId: s.orgId,
      sessionId: s.sessionId,
      userId: s.userId,
      activityDate: new Date(`${s.activityDate}T00:00:00Z`),
      isAnalytical: estimate.isAnalytical,
      answerQuality: estimate.answerQuality,
      complexityTier: estimate.complexityTier,
      hoursSaved: estimate.hoursSaved.toFixed(2),
      signals: estimate.signals,
      rationale: estimate.rationale,
      judgeModel: estimate.judgeModel,
      rubricVersion: estimate.rubricVersion,
    })
    .onConflictDoNothing({ target: timeSavedEstimates.sessionId });

  return estimate.hoursSaved;
}

/**
 * Process a batch of settled sessions with bounded concurrency so we don't open
 * dozens of simultaneous Anthropic + DB connections. Errors on one session are
 * logged and skipped — one bad conversation never stalls the batch.
 */
export async function processSettledSessions(
  sessions: SettledSession[],
  concurrency = 4,
): Promise<{ evaluated: number; skipped: number; totalHours: number; noLlm: number }> {
  let evaluated = 0;
  let skipped = 0;
  // Of `skipped`, the sessions of orgs with no LLM set up: a state, not a failure.
  let noLlm = 0;
  let totalHours = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < sessions.length) {
      const s = sessions[cursor++];
      try {
        const hours = await evaluateAndStoreSession(s);
        if (hours === null) {
          skipped++;
        } else {
          evaluated++;
          totalHours += hours;
        }
      } catch (err) {
        skipped++;
        // Not a failure: the org has no LLM set up (src/lib/orgs/platform.ts), so it gets no estimates until it does.
        if (err instanceof LlmNotConfiguredError) {
          noLlm++;
          console.warn(`[time-saved-job] Skipped session ${s.sessionId}: org ${s.orgId} has no LLM set up`);
        } else console.error(`[time-saved-job] Failed to evaluate session ${s.sessionId}:`, err instanceof Error ? err.message : err);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, sessions.length) }, worker));
  return { evaluated, skipped, totalHours, noLlm };
}

/**
 * Nightly entry point: score every settled-but-unscored session from the last
 * {@link NIGHTLY_LOOKBACK_DAYS} days. Wired into the per-minute cron tick in
 * scheduler.ts (which fires it once per UTC day, with catch-up after restarts).
 * Self-healing: the wide window + the NOT-EXISTS filter mean a missed run is
 * recovered automatically on the next pass.
 *
 * Rejects when the candidates can't be read, so the scheduler retries later
 * that day rather than losing it. A session that fails to score doesn't
 * reject (processSettledSessions logs and skips it): retrying the pass for it
 * would re-run the judge against a provider that is already failing.
 */
export async function runNightlyTimeSavedJob(): Promise<void> {
  const sessions = await selectSettledSessions({ sinceDays: NIGHTLY_LOOKBACK_DAYS });
  if (sessions.length === 0) {
    console.log('[time-saved-job] No settled sessions to evaluate');
    return;
  }
  console.log(`[time-saved-job] Evaluating ${sessions.length} settled session(s)`);
  const { evaluated, skipped, totalHours, noLlm } = await processSettledSessions(sessions);
  console.log(
    `[time-saved-job] Done: ${evaluated} evaluated, ${skipped} skipped${noLlm > 0 ? ` (${noLlm} in orgs with no LLM set up)` : ''}, ${totalHours.toFixed(1)}h saved`,
  );
  // Sessions of orgs with no LLM set up aren't a provider failure, so they don't raise the alarm.
  if (evaluated === 0 && skipped - noLlm > 0) {
    // Every candidate errored or was unjudgeable. That is NOT a healthy
    // "nothing to do" night — it's a systemic failure (provider down, bad
    // creds, model unavailable). Log loudly so a silent 0-row run can't pass
    // for normal, which is exactly how the June outage went unnoticed.
    console.error(
      `[time-saved-job] WARNING: evaluated 0 of ${sessions.length} candidate session(s) — all skipped/errored. Check the LLM provider config.`,
    );
  }
}
