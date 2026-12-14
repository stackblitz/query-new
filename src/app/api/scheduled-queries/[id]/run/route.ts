import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { scheduledQueries, scheduledQueryChecks } from '@/lib/db/schema';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { runWithOrg } from '@/lib/db/org-context';
import { canRunScheduledQuery, executeCheck } from '@/lib/scheduler/execute-scheduled-query';
import { withCheckAdmission } from '@/lib/scheduler/check-admission';
import { sendRunToSlack } from '@/lib/slack/send-run-result';

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: NextRequest, { params }: Params) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id } = await params;

  const [sq] = await db
    .select({ id: scheduledQueries.id })
    .from(scheduledQueries)
    .where(and(eq(scheduledQueries.id, id), eq(scheduledQueries.userId, user.id), eq(scheduledQueries.orgId, orgId)));

  if (!sq) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  // The run acts as its owner (the caller): refuse up front rather than report
  // a start the job would then skip. A lookup error fails closed.
  let allowed: boolean;
  try {
    allowed = await canRunScheduledQuery(user.id, orgId);
  } catch (err) {
    console.error(`[run-now] owner check for scheduled query ${sq.id} failed:`, err);
    return NextResponse.json({ error: 'Could not start run' }, { status: 500 });
  }
  if (!allowed) return NextResponse.json({ error: 'Not allowed to run this schedule in this organization' }, { status: 409 });

  const checks = await db
    .select({ id: scheduledQueryChecks.id, lastRunAt: scheduledQueryChecks.lastRunAt })
    .from(scheduledQueryChecks)
    .where(and(eq(scheduledQueryChecks.scheduledQueryId, sq.id), eq(scheduledQueryChecks.orgId, orgId), isNull(scheduledQueryChecks.deletedAt)))
    .orderBy(asc(scheduledQueryChecks.position));
  if (!checks.length) return NextResponse.json({ error: 'No active checks' }, { status: 400 });

  // The claim repeats this guard atomically under the job lock.
  const runnable = checks.filter((c) => !c.lastRunAt || c.lastRunAt.getTime() <= Date.now() - 60_000);
  if (!runnable.length) return NextResponse.json({ error: 'Checks ran recently; retry after one minute' }, { status: 429 });

  // Who clicked, for query history: the admin's own id while impersonating.
  const clickedBy = user.realUserId ?? user.id;
  // Each check in turn, under the scheduler's lock for it, so a manual run can't
  // overlap a scheduled one. Responds as soon as one lock is taken (started),
  // or every lock was busy (409); the runs keep going.
  // null = a step rejected before any lock was taken (e.g. pool.connect failed).
  const outcome = await new Promise<'started' | 'busy' | null>((resolve) => {
    void (async () => {
      let busy = 0;
      let started = false;
      for (const { id: checkId } of runnable) {
        try {
          await withCheckAdmission(
            orgId,
            user.id,
            checkId,
            () => runWithOrg(orgId, async () => {
              const payload = await executeCheck(checkId, orgId, true, clickedBy);
              if (payload) {
                await sendRunToSlack(payload.sq, payload.run, {
                  thresholdTriggered: payload.thresholdTriggered,
                  thresholdActualValue: payload.thresholdActualValue,
                  allRows: payload.allRows,
                });
              }
            }),
            (acquired) => {
              if (acquired) {
                started = true;
                resolve('started');
                return;
              }
              // A busy check is already running, scheduled or by an earlier click: skipped, not queued.
              console.log(`[run-now] check ${checkId} of scheduled query ${sq.id} is already running, skipped`);
              if (++busy === runnable.length) resolve('busy');
            },
          );
        } catch (err) {
          console.error(`[run-now] check ${checkId} of scheduled query ${sq.id} failed:`, err);
          // A failure before any response answers 500; later checks must not run behind it.
          if (!started && busy < runnable.length) return resolve(null);
        }
      }
    })();
  });
  if (outcome === null) return NextResponse.json({ error: 'Could not start run' }, { status: 500 });
  if (outcome === 'busy') return NextResponse.json({ error: 'Already running or check capacity reached' }, { status: 409 });

  return NextResponse.json({ started: true });
}
