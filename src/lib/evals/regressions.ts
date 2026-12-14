import { sql } from 'drizzle-orm';
import { isAdminRole } from '@/lib/admin';
import { getAppUrl } from '@/lib/app-url';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { notifications } from '@/lib/db/schema';
import { emailNotifications } from '@/lib/notifications/email';
import { getBranding } from '@/lib/org-config/get-branding';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { isOrgActive } from '@/lib/orgs/status';
import { listUsers } from '@/lib/roles/manage';
import { getSlackClient } from '@/lib/slack/credentials';
import { escapeMrkdwn } from '@/lib/slack/mrkdwn';
import { parseEvalsYaml } from './case-schema';
import { claimRegressionNotice, newlyFailingCases, unnotifiedScheduledRuns } from './run-store';

// Regression notices: when a scheduled eval run completes, the cases
// that passed before and fail or error now are told to the org's admins in the app and,
// with evals.yaml's settings.notifySlackChannel and the org's Slack app, in
// that channel. Once per run (eval_runs.regressions_notified_at).

export const EVAL_REGRESSION_NOTIFICATION_TYPE = 'eval_regression';
/** Case ids a notice lists before "and N more". */
const LISTED_CASES = 10;
/** How far back the scheduler's sweep looks for a run whose notice a restart cut short. */
export const REGRESSION_SWEEP_LOOKBACK_MS = 48 * 60 * 60 * 1000;

/** The Evals page opened on a run. */
export function evalRunPath(id: string): string {
  return `/settings/admin/evals?run=${encodeURIComponent(id)}`;
}

function listCases(caseIds: string[]): string {
  const shown = caseIds.slice(0, LISTED_CASES).join(', ');
  return caseIds.length > LISTED_CASES ? `${shown} and ${caseIds.length - LISTED_CASES} more` : shown;
}

const casesWord = (n: number) => (n === 1 ? 'case' : 'cases');

/** The in-app notice's title and body. */
export function regressionNotice(caseIds: string[]): { title: string; body: string } {
  const n = caseIds.length;
  return {
    title: `${n} eval ${casesWord(n)} newly failing`,
    body: `In the scheduled eval run, ${listCases(caseIds)} failed or errored, having passed before. Open the run to see what changed.`,
  };
}

/** The Slack post's text, headed by the org's product name. Case ids are slugs (case-schema.ts CASE_ID): nothing in them for mrkdwn to read. */
export function regressionSlackText(caseIds: string[], runUrl: string, productName: string): string {
  const n = caseIds.length;
  return `:warning: ${escapeMrkdwn(productName)} evals: ${n} ${casesWord(n)} newly failing (failed or errored) in the scheduled run: ${listCases(caseIds)}. <${runUrl}|Open the run>`;
}

/**
 * Notifies a completed scheduled run's newly failing cases, if it is the first
 * to claim the run's notice (a manual run, an unfinished one or one already
 * notified is a no-op). The in-app notices are written with the claim; Slack is
 * best effort after it. Returns the newly failing case ids (empty when none,
 * or not claimed). Call inside runWithOrg(orgId).
 */
export async function notifyEvalRegressions(orgId: string, evalRunId: string): Promise<string[]> {
  const notified = await db.transaction(async (tx) => {
    const claimed = await claimRegressionNotice(tx, orgId, evalRunId);
    if (!claimed) return null;
    const caseIds = await newlyFailingCases(tx, orgId, evalRunId);
    if (caseIds.length === 0) return { caseIds, inserted: [] };
    const admins = (await listUsers(orgId)).filter((u) => isAdminRole(u.role) && !u.disabledAt);
    const { title, body } = regressionNotice(caseIds);
    const inserted =
      admins.length === 0
        ? []
        : await tx
            .insert(notifications)
            .values(admins.map((u) => ({ orgId, userId: u.id, type: EVAL_REGRESSION_NOTIFICATION_TYPE, title, body, link: evalRunPath(evalRunId) })))
            .returning({ id: notifications.id, userId: notifications.userId });
    return { caseIds, inserted };
  });
  if (!notified || notified.caseIds.length === 0) return [];

  // Same payload as the other notices: the bell's stream picks it up live.
  for (const n of notified.inserted) {
    await db.execute(sql`SELECT pg_notify('user_notifications', ${`${n.userId}:${n.id}`})`).catch((err) => {
      console.error(`[evals] could not push regression notice ${n.id}:`, err);
    });
  }
  await emailNotifications(orgId, notified.inserted.map((n) => n.id));
  await postRegressionsToSlack(orgId, evalRunId, notified.caseIds).catch((err) => {
    console.error(`[evals] could not post the regressions of eval run ${evalRunId} to Slack:`, err);
  });
  return notified.caseIds;
}

/** Posts the notice to settings.notifySlackChannel through the org's own Slack app, as scheduled queries post; a no-op without either. */
async function postRegressionsToSlack(orgId: string, evalRunId: string, caseIds: string[]): Promise<void> {
  const latest = await getLatestOrgConfigVersion(orgId);
  const parsed = parseEvalsYaml(latest?.evalsYaml ?? '');
  const channel = parsed.ok ? parsed.value.settings?.notifySlackChannel : undefined;
  if (!channel) return;
  // Suspended or deleted while the run went on: no post.
  if (!(await isOrgActive(orgId))) return;
  const slack = await getSlackClient(orgId);
  if (!slack) {
    console.log(`[evals] org ${orgId} has no Slack set up; regressions of eval run ${evalRunId} are in the app only`);
    return;
  }
  const { productName } = await getBranding(orgId);
  await slack.postMessage({ channel, text: regressionSlackText(caseIds, `${getAppUrl()}${evalRunPath(evalRunId)}`, productName) });
}

/**
 * The scheduler's catch-up: notifies the completed scheduled runs of the last
 * REGRESSION_SWEEP_LOOKBACK_MS whose notice was never claimed (the process
 * running them stopped as they ended). One org failing doesn't hold up the
 * others; the sweep rejects afterwards.
 */
export async function notifyPendingEvalRegressions(now: Date): Promise<number> {
  // org-scope: the sweep finds unnotified runs in every org; each is notified in its own org.
  const runs = await runCrossOrg('eval regression sweep: every org\'s unnotified scheduled runs', () =>
    unnotifiedScheduledRuns(new Date(now.getTime() - REGRESSION_SWEEP_LOOKBACK_MS)),
  );
  let failure: unknown;
  let notified = 0;
  for (const run of runs) {
    try {
      if ((await runWithOrg(run.orgId, () => notifyEvalRegressions(run.orgId, run.id))).length > 0) notified++;
    } catch (err) {
      console.error(`[evals] regression notice of eval run ${run.id} failed:`, err);
      failure ??= err;
    }
  }
  if (failure !== undefined) throw failure;
  return notified;
}
