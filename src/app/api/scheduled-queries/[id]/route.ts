import { NextRequest, NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { scheduledQueries, scheduledQueryChecks } from '@/lib/db/schema';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { planPatch } from '@/lib/scheduler/checks-input';
import { applyCheckWrites, reconcileJob } from '@/lib/scheduler/claim-check';
import { readOnlySqlError } from '@/lib/scheduler/create-scheduled-query';
import { PatchBodySchema } from '@/lib/scheduler/scheduled-query-body';
import { slackChannelRefusal } from '@/lib/slack/channel-access';
import { savedSqlDialect } from '@/lib/warehouse/saved-sql';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: NextRequest, { params }: Params) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id } = await params;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const parsed = PatchBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
  }
  const body = parsed.data;

  // A channel this edit adds must be one the owner is in, as on create;
  // the ones already there stay, so an edit never stops a
  // schedule's posts. Asked before the transaction so Slack's answer isn't
  // awaited under the row lock; the transaction refuses the edit if it would
  // add a channel not checked here.
  let checkedChannels = new Set<string>();
  if (body.slackChannels?.length) {
    const [before] = await db
      .select({ slackChannels: scheduledQueries.slackChannels })
      .from(scheduledQueries)
      .where(and(eq(scheduledQueries.id, id), eq(scheduledQueries.userId, user.id), eq(scheduledQueries.orgId, orgId)));
    if (!before) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const added = body.slackChannels.filter((c) => !before.slackChannels.includes(c));
    const refusal = await slackChannelRefusal(orgId, user.email, added);
    if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });
    checkedChannels = new Set(added);
  }

  const now = new Date();
  const result = await db.transaction(async (tx) => {
    const [job] = await tx
      .select()
      .from(scheduledQueries)
      .where(and(eq(scheduledQueries.id, id), eq(scheduledQueries.userId, user.id), eq(scheduledQueries.orgId, orgId)))
      .for('no key update');
    if (!job) return { ok: false as const, status: 404, error: 'Not found' };
    if (body.slackChannels?.some((c) => !job.slackChannels.includes(c) && !checkedChannels.has(c))) {
      return { ok: false as const, status: 409, error: 'This job changed. Reload and try again.' };
    }

    const liveChecks = await tx
      .select()
      .from(scheduledQueryChecks)
      .where(and(eq(scheduledQueryChecks.scheduledQueryId, id), eq(scheduledQueryChecks.orgId, orgId), isNull(scheduledQueryChecks.deletedAt)))
      .orderBy(asc(scheduledQueryChecks.position));
    // An old pod's claim advanced only the job; copy it onto check #1 first, or
    // the mirror below would put check #1's past nextRunAt back on the job.
    // It commits even when the plan is refused below: it only copies values.
    if (liveChecks[0]?.position === 0) liveChecks[0] = await reconcileJob(tx, job, liveChecks[0]);

    const plan = planPatch({ job, liveChecks, body, now });
    if (!plan.ok) return plan;

    // As POST: the SQL this stores, by the rules of the connection the scheduler runs it on; none recorded: the default's.
    if (body.checks || plan.jobUpdate.reportSqlQuery) {
      const sqlError = readOnlySqlError(
        { checkSql: body.checks?.map((c) => c.sqlQuery) ?? [], reportSqlQuery: plan.jobUpdate.reportSqlQuery },
        await savedSqlDialect(orgId, job.connectionId),
      );
      if (sqlError) return { ok: false as const, status: 400, error: sqlError };
    }

    if (plan.checkWrites) await applyCheckWrites(tx, job, plan.checkWrites, now);

    const [updated] = await tx
      .update(scheduledQueries)
      .set(plan.jobUpdate)
      .where(and(eq(scheduledQueries.id, id), eq(scheduledQueries.orgId, orgId)))
      .returning();
    return { ok: true as const, existing: job, updated };
  });

  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  const { existing, updated } = result;

  // Which fields changed, and the Slack destination's before and after; no values beyond that.
  const slackChanged = body.slackChannels !== undefined && body.slackChannels.join(',') !== existing.slackChannels.join(',');
  await recordUserAuditEvent(user, {
    orgId,
    action: 'scheduled_query.update',
    target: id,
    metadata: { fields: Object.keys(body).sort(), ...(slackChanged && { slackChannels: { from: existing.slackChannels, to: updated.slackChannels } }) },
  });
  return NextResponse.json({ scheduledQuery: updated });
}

export async function DELETE(_request: NextRequest, { params }: Params) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id } = await params;

  const [deleted] = await db
    .delete(scheduledQueries)
    .where(and(eq(scheduledQueries.id, id), eq(scheduledQueries.userId, user.id), eq(scheduledQueries.orgId, orgId)))
    .returning({ name: scheduledQueries.name });

  if (deleted) await recordUserAuditEvent(user, { orgId, action: 'scheduled_query.delete', target: id, metadata: { name: deleted.name } });
  return NextResponse.json({ success: true });
}
