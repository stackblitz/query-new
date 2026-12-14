import { and, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { dashboards, notifications } from '@/lib/db/schema';
import { emailNotifications } from '@/lib/notifications/email';
import { orgActiveCondition } from '@/lib/orgs/status';
import {
  dueCertifiedAtCutoff,
  getRecertifyAfterDays,
  reminderCycle,
  reminderNotificationId,
} from '@/lib/dashboards/recertification';

export const RECERTIFICATION_REMINDER_TYPE = 'certification_due';

/**
 * Remind the owner of every certified dashboard whose certification has come
 * due, in the notification bell: once when it comes due and again every
 * period while it stays due. Idempotent, so the daily pass can re-run (after a
 * restart, on another replica) without sending twice: each reminder's id is
 * derived from the certification, its owner, the period and the cycle
 * (reminderNotificationId).
 * Each org's period is its own, so this goes org by org. One org failing
 * doesn't hold up the others; the pass still rejects afterwards, so the
 * scheduler retries it.
 * `only`, for tests sharing the database: just these orgs.
 * Returns how many reminders it sent.
 */
export async function sendRecertificationReminders(now: Date = new Date(), only?: string[]): Promise<number> {
  // org-scope: the daily pass finds the orgs with certified dashboards; each is then reminded in its own org.
  // A suspended or deleted org is skipped; its reminders go out once it is active again.
  const orgs = await runCrossOrg('daily pass over every org', () => db
    .selectDistinct({ orgId: dashboards.orgId })
    .from(dashboards)
    .where(and(isNotNull(dashboards.certifiedBy), orgActiveCondition(dashboards.orgId), only === undefined ? undefined : inArray(dashboards.orgId, only))));

  let sent = 0;
  let failure: unknown;
  for (const { orgId } of orgs) {
    try {
      sent += await runWithOrg(orgId, () => sendOrgRecertificationReminders(orgId, now));
    } catch (err) {
      console.error(`[scheduler] Re-certification reminders failed for org ${orgId}:`, err);
      failure ??= err;
    }
  }
  if (failure !== undefined) throw failure;
  return sent;
}

async function sendOrgRecertificationReminders(orgId: string, now: Date): Promise<number> {
  const afterDays = await getRecertifyAfterDays(orgId, (err) =>
    console.warn(`[scheduler] Re-certification reminders are off for org ${orgId}: its stored org config is invalid (${err.message})`),
  );
  if (afterDays <= 0) return 0;

  const due = await db
    .select({ id: dashboards.id, title: dashboards.title, userId: dashboards.userId, certifiedAt: dashboards.certifiedAt })
    .from(dashboards)
    .where(and(
      eq(dashboards.orgId, orgId),
      isNotNull(dashboards.certifiedBy),
      lte(dashboards.certifiedAt, dueCertifiedAtCutoff(afterDays, now)),
    ));

  let sent = 0;
  for (const dashboard of due) {
    if (!dashboard.certifiedAt) continue;
    const cycle = reminderCycle(dashboard.certifiedAt, afterDays, now);
    // The query only returns due certifications; this keeps one that isn't
    // due yet from getting a reminder if that filter ever drifts.
    if (cycle === 0) continue;
    const id = reminderNotificationId({
      dashboardId: dashboard.id,
      userId: dashboard.userId,
      certifiedAt: dashboard.certifiedAt,
      afterDays,
      cycle,
    });
    const inserted = await db
      .insert(notifications)
      .values({
        id,
        orgId,
        userId: dashboard.userId,
        type: RECERTIFICATION_REMINDER_TYPE,
        title: `Re-certify "${dashboard.title}"`,
        body: `Certified on ${dashboard.certifiedAt.toISOString().slice(0, 10)}, more than ${afterDays} days ago. Open the dashboard and click Re-certify to review it again, so people can keep relying on it.`,
        isRead: false,
      })
      .onConflictDoNothing({ target: notifications.id })
      .returning({ id: notifications.id });
    if (inserted.length === 0) continue;
    // Same payload as scheduled-query alerts: the bell's stream picks it up live.
    await db.execute(sql`SELECT pg_notify('user_notifications', ${`${dashboard.userId}:${id}`})`);
    await emailNotifications(orgId, [id]);
    sent++;
  }
  return sent;
}
