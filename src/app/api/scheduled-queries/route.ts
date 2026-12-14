import { NextRequest, NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { scheduledQueries, scheduledQueryChecks } from '@/lib/db/schema';
import { and, asc, eq, desc, inArray, isNull } from 'drizzle-orm';
import { createScheduledQuery } from '@/lib/scheduler/create-scheduled-query';
import { CreateBodySchema } from '@/lib/scheduler/scheduled-query-body';
import { slackChannelRefusal } from '@/lib/slack/channel-access';
import { defaultConnectionIdForSave } from '@/lib/warehouse/adapters/snowflake/resolve';

export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const rows = await db
    .select()
    .from(scheduledQueries)
    .where(and(eq(scheduledQueries.userId, user.id), eq(scheduledQueries.orgId, orgId)))
    .orderBy(desc(scheduledQueries.createdAt));

  const checks = rows.length
    ? await db
        .select()
        .from(scheduledQueryChecks)
        .where(and(inArray(scheduledQueryChecks.scheduledQueryId, rows.map((r) => r.id)), eq(scheduledQueryChecks.orgId, orgId), isNull(scheduledQueryChecks.deletedAt)))
        .orderBy(asc(scheduledQueryChecks.position))
    : [];
  return NextResponse.json({
    scheduledQueries: rows.map((r) => ({ ...r, checks: checks.filter((c) => c.scheduledQueryId === r.id) })),
  });
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  // The bot posts its results there as the org's app, so only to channels the
  // owner is in. A body that doesn't parse is refused below.
  const slackChannels = CreateBodySchema.safeParse(raw).data?.slackChannels ?? [];
  const refusal = await slackChannelRefusal(orgId, user.email, slackChannels);
  if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });

  // Its SQL runs on today's default from now on, wherever the default moves (W.8).
  const connectionId = await defaultConnectionIdForSave(orgId);
  const created = await createScheduledQuery(raw, { userId: user.id, orgId, ...(connectionId !== undefined && { connectionId }) });
  if (!created.ok) return NextResponse.json({ error: created.error }, { status: 400 });

  const sq = created.scheduledQuery;
  // The schedule and where it posts; never the SQL or a message.
  await recordUserAuditEvent(user, { orgId, action: 'scheduled_query.create', target: sq.id, metadata: { name: sq.name, cronExpression: sq.cronExpression, slackChannels: sq.slackChannels } });
  return NextResponse.json({ scheduledQuery: sq, checks: created.checks }, { status: 201 });
}
