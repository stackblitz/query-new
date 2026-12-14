import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { scheduledQueries, scheduledQueryChecks, scheduledQueryRuns } from '@/lib/db/schema';
import { and, eq, desc, getTableColumns } from 'drizzle-orm';
import { storedTruncation } from '@/lib/scheduler/truncated-run';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id } = await params;

  // Verify ownership
  const [sq] = await db
    .select({ id: scheduledQueries.id })
    .from(scheduledQueries)
    .where(and(eq(scheduledQueries.id, id), eq(scheduledQueries.userId, user.id), eq(scheduledQueries.orgId, orgId)));

  if (!sq) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const limitParam = request.nextUrl.searchParams.get('limit');
  const offsetParam = request.nextUrl.searchParams.get('offset');
  const limit = limitParam ? Math.min(parseInt(limitParam, 10), 100) : 25;
  const offset = offsetParam ? parseInt(offsetParam, 10) : 0;

  const rows = await db
    .select({ ...getTableColumns(scheduledQueryRuns), checkLabel: scheduledQueryChecks.label })
    .from(scheduledQueryRuns)
    .leftJoin(scheduledQueryChecks, eq(scheduledQueryChecks.id, scheduledQueryRuns.checkId))
    .where(eq(scheduledQueryRuns.scheduledQueryId, id))
    .orderBy(desc(scheduledQueryRuns.createdAt))
    .limit(limit)
    .offset(offset);

  // Whether each result was cut at the row cap, so the history says "more than" its stored count.
  return NextResponse.json({ runs: rows.map((run) => ({ ...run, ...storedTruncation(run) })) });
}
