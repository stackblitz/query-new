import { NextRequest, NextResponse } from 'next/server';
import { windowLimiter } from '@/lib/auth/rate-window';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { db } from '@/lib/db';
import { pageViews } from '@/lib/db/schema';
import { resolveOrgId } from '@/lib/orgs/context';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The columns are unbounded text and the body is the caller's: a real path,
// referrer or tab id is far shorter.
const MAX_FIELD_LENGTH = 2048;

// A navigation sends one view, so a person stays far under this; it stops a
// script filling the table. Per user (the limiter's email key), per process.
const views = windowLimiter(60_000, { perEmail: 120, perIp: 120 });

function bounded(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, MAX_FIELD_LENGTH) : null;
}

function extractDashboardId(path: string): string | null {
  const match = path.match(/^\/dashboard\/([^/?#]+)/);
  if (!match) return null;
  return UUID_RE.test(match[1]) ? match[1] : null;
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return new NextResponse(null, { status: 204 });
  }
  // Before the body is read: a refused request shouldn't cost a parse.
  if (!views.take(user.id, null)) {
    return NextResponse.json({ error: 'Too many page views' }, { status: 429, headers: { 'Retry-After': '60' } });
  }

  let body: { path?: unknown; referrer?: unknown; session_id?: unknown };
  try {
    body = await request.json();
  } catch {
    return new NextResponse(null, { status: 204 });
  }

  const visitedPath = bounded(body?.path);
  if (!visitedPath) {
    return new NextResponse(null, { status: 204 });
  }

  await db.insert(pageViews).values({
    orgId: await resolveOrgId(user),
    userId: user.id,
    visitedPath,
    dashboardId: extractDashboardId(visitedPath),
    sessionId: bounded(body.session_id),
    referrer: bounded(body.referrer),
    userAgent: request.headers.get('user-agent'),
  });

  return new NextResponse(null, { status: 204 });
}
