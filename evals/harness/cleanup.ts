import { db } from '@/lib/db';
import {
  claudeCalls,
  profiles,
  runs,
  sessions,
  messages,
  shareLinks,
  sessionMembers,
  workflowMembers,
} from '@/lib/db/schema';
import { and, count, eq, inArray, like, lt, or } from 'drizzle-orm';
import { loadEvalProfileEmailDomain } from './profile-domain';

/**
 * Profiles the eval harness leaves behind, and the code that removes them.
 * <domain> is the eval org's (profile-domain.ts).
 *
 *   - `eval@<domain>`: the single shared profile the harness used before #194
 *     moved to one profile per case. Nothing creates it any more, but it still
 *     owns every session, memory and workflow those older runs made.
 *   - `eval+<uuid>@<domain>`: per-case profiles (see seed.ts) whose run died
 *     before the driver's `finally` called `deleteProfile`: the Job hit its
 *     deadline, the pod was OOM-killed, Ctrl-C locally.
 *
 * Imports `@/lib/db`, which opens the pool at module load: import this module
 * dynamically, after the DATABASE_* env is loaded.
 */
const sharedEvalEmail = (domain: string) => `eval@${domain}`;

/**
 * Per-case profiles younger than this are left alone so a suite running at the
 * same time keeps its profiles. A live one is never this old: each attempt
 * creates its own profile and deletes it within the 10-minute testTimeout.
 */
export const DEFAULT_MIN_AGE_MINUTES = 60;

export interface EvalProfileSet {
  ids: string[];
  /** The email domain the set was found under. */
  domain: string;
  /** 1 if the shared eval@ profile is included, else 0. */
  shared: number;
  sharedSessions: number;
  perCase: number;
  perCaseSessions: number;
}

/** Find leftover eval profiles without changing anything. */
export async function findEvalProfiles(
  opts: { minAgeMinutes?: number; now?: Date } = {},
): Promise<EvalProfileSet> {
  const domain = await loadEvalProfileEmailDomain();
  const minAgeMinutes = opts.minAgeMinutes ?? DEFAULT_MIN_AGE_MINUTES;
  const cutoff = new Date((opts.now ?? new Date()).getTime() - minAgeMinutes * 60_000);

  const targets = await db
    .select({ id: profiles.id, email: profiles.email })
    .from(profiles)
    .where(
      or(
        eq(profiles.email, sharedEvalEmail(domain)),
        and(like(profiles.email, `eval+%@${domain}`), lt(profiles.createdAt, cutoff)),
      ),
    );

  const ids = targets.map((t) => t.id);
  const sessionCounts = ids.length
    ? await db
        .select({ userId: sessions.userId, n: count() })
        .from(sessions)
        .where(inArray(sessions.userId, ids))
        .groupBy(sessions.userId)
    : [];
  const sessionsByUser = new Map(sessionCounts.map((r) => [r.userId, Number(r.n)]));

  const set: EvalProfileSet = { ids, domain, shared: 0, sharedSessions: 0, perCase: 0, perCaseSessions: 0 };
  for (const t of targets) {
    const n = sessionsByUser.get(t.id) ?? 0;
    if (t.email === sharedEvalEmail(domain)) {
      set.shared += 1;
      set.sharedSessions += n;
    } else {
      set.perCase += 1;
      set.perCaseSessions += n;
    }
  }
  return set;
}

/**
 * Delete the given profiles in one transaction. Cascades to their sessions
 * (messages, runs, run_events, artifacts, dashboards), agent memories,
 * workflows and drafts.
 *
 * Four FKs to profiles have no ON DELETE rule and would block the delete.
 * Deleting the sessions first removes the rows inside them; any other row that
 * still points at one of these profiles is set to NULL. Their claude_calls
 * outlive runs and profiles, so they are deleted outright: orphaned,
 * the Usage page would count them as real spend.
 */
export async function deleteEvalProfiles(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.transaction(async (tx) => {
    await tx
      .delete(claudeCalls)
      .where(or(inArray(claudeCalls.userId, ids), inArray(claudeCalls.runId, tx.select({ id: runs.id }).from(runs).where(inArray(runs.userId, ids)))));
    await tx.delete(sessions).where(inArray(sessions.userId, ids));
    await tx.update(messages).set({ createdByUserId: null }).where(inArray(messages.createdByUserId, ids));
    await tx.update(shareLinks).set({ createdBy: null }).where(inArray(shareLinks.createdBy, ids));
    await tx.update(sessionMembers).set({ invitedBy: null }).where(inArray(sessionMembers.invitedBy, ids));
    await tx.update(workflowMembers).set({ invitedBy: null }).where(inArray(workflowMembers.invitedBy, ids));
    await tx.delete(profiles).where(inArray(profiles.id, ids));
  });
}

/** Human-readable lines describing a set, for logs. */
export function describeEvalProfiles(set: EvalProfileSet, minAgeMinutes = DEFAULT_MIN_AGE_MINUTES): string[] {
  const lines: string[] = [];
  if (set.shared) lines.push(`${sharedEvalEmail(set.domain)}  (${set.sharedSessions} sessions)`);
  if (set.perCase) {
    lines.push(
      `${set.perCase} orphaned eval+ profile(s) older than ${minAgeMinutes} min  (${set.perCaseSessions} sessions)`,
    );
  }
  return lines;
}
