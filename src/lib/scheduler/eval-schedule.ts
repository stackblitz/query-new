import { eq } from 'drizzle-orm';
import { isAdminRole } from '@/lib/admin';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { organizations } from '@/lib/db/schema';
import { parseEvalsYaml, type EvalsYaml } from '@/lib/evals/case-schema';
import { notifyPendingEvalRegressions } from '@/lib/evals/regressions';
import { hasActiveEvalRun, insertRefusedEvalRun, latestEvalRunCreatedAt } from '@/lib/evals/run-store';
import { startEvalRun } from '@/lib/evals/runner';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { listUsers } from '@/lib/roles/manage';

// Scheduled eval runs: an org whose evals.yaml sets
// settings.schedule.nightly gets one 'scheduled' eval run a UTC day, from
// settings.schedule.hourUtc on. The scheduler's hourly pass calls
// runEvalSchedules; each org is handled in its own org scope.
//
// Whether today's run happened is read from eval_runs, not kept in memory, so
// a restart, another replica or a retried pass never starts a second one. A
// run refused by a limit (or for want of an admin, an LLM, cases) is recorded
// as a failed scheduled run with the reason, which also counts as today's: it
// isn't retried every hour. One already in progress (a manual run) is waited
// out: the next hour tries again.

export type ScheduleOutcome = 'not_scheduled' | 'not_due' | 'in_progress' | 'started' | 'refused';

const startOfUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** Whether a nightly schedule wants a run at `now`, given when the org's last scheduled run was created. */
export function scheduleDue(settings: EvalsYaml['settings'], lastScheduledAt: Date | null, now: Date): boolean {
  const schedule = settings?.schedule;
  if (!schedule?.nightly) return false;
  if (now.getUTCHours() < schedule.hourUtc) return false;
  return !lastScheduledAt || lastScheduledAt < startOfUtcDay(now);
}

export const NO_ADMIN_ERROR = 'The scheduled eval run did not start: the organization has no active admin to run it as.';

/**
 * Who a scheduled run runs as (its cases' runs and sessions are theirs, as a
 * manual run's are the admin's who clicked): the org's earliest active owner,
 * else its earliest active admin; null when it has neither.
 */
export async function scheduledRunAs(orgId: string): Promise<string | null> {
  const admins = (await listUsers(orgId)).filter((u) => isAdminRole(u.role) && !u.disabledAt);
  admins.sort((a, b) => (a.role === b.role ? (a.createdAt ?? '').localeCompare(b.createdAt ?? '') : a.role === 'owner' ? -1 : 1));
  return admins[0]?.id ?? null;
}

/** Starts `orgId`'s scheduled eval run if one is due. Call inside runWithOrg(orgId). */
export async function maybeStartScheduledEvalRun(orgId: string, now: Date): Promise<ScheduleOutcome> {
  const latest = await getLatestOrgConfigVersion(orgId);
  if (!latest?.evalsYaml) return 'not_scheduled';
  const parsed = parseEvalsYaml(latest.evalsYaml);
  if (!parsed.ok) {
    // Saves are validated, so only a file stored before a stricter schema lands here.
    console.warn(`[scheduler] org ${orgId}'s evals.yaml (version ${latest.version}) is invalid; no scheduled eval run`);
    return 'not_scheduled';
  }
  const { settings } = parsed.value;
  if (!settings?.schedule?.nightly) return 'not_scheduled';
  if (!scheduleDue(settings, await latestEvalRunCreatedAt(orgId, 'scheduled'), now)) return 'not_due';
  if (await hasActiveEvalRun(orgId)) return 'in_progress';

  const runAs = await scheduledRunAs(orgId);
  if (!runAs) {
    await insertRefusedEvalRun({ orgId, startedBy: null, trigger: 'scheduled', configVersion: latest.version, error: NO_ADMIN_ERROR });
    return 'refused';
  }
  const started = await startEvalRun({ orgId, startedBy: runAs, trigger: 'scheduled' });
  if (started.ok) return 'started';
  // A manual run that started since hasActiveEvalRun: the next hour tries again.
  if (started.status === 409 && (await hasActiveEvalRun(orgId))) return 'in_progress';
  await insertRefusedEvalRun({ orgId, startedBy: runAs, trigger: 'scheduled', configVersion: latest.version, error: started.error });
  return 'refused';
}

/**
 * The hourly pass: notifies the regressions a restart left unsent, then starts
 * the scheduled eval run of every active org that has one due (a suspended or
 * deleted org is skipped). One org failing doesn't hold up the
 * others; the pass rejects afterwards, so the scheduler retries it.
 */
export async function runEvalSchedules(now: Date = new Date()): Promise<Record<ScheduleOutcome, number>> {
  const counts: Record<ScheduleOutcome, number> = { not_scheduled: 0, not_due: 0, in_progress: 0, started: 0, refused: 0 };
  let failure: unknown;
  await notifyPendingEvalRegressions(now).catch((err: unknown) => {
    failure = err;
  });

  // org-scope: the hourly pass looks for due eval schedules in every active org; each is started in its own org.
  const orgs = await runCrossOrg('eval schedules: every active org', () =>
    db.select({ id: organizations.id }).from(organizations).where(eq(organizations.status, 'active')),
  );
  for (const { id } of orgs) {
    try {
      counts[await runWithOrg(id, () => maybeStartScheduledEvalRun(id, now))]++;
    } catch (err) {
      console.error(`[scheduler] scheduled eval run failed for org ${id}:`, err);
      failure ??= err;
    }
  }
  if (counts.started > 0 || counts.refused > 0) {
    console.log(`[scheduler] scheduled eval runs: ${counts.started} started, ${counts.refused} refused, ${counts.in_progress} waiting on a run in progress`);
  }
  if (failure !== undefined) throw failure;
  return counts;
}
