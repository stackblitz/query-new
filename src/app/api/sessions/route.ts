import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { sessions, messages, artifacts, sessionMembers, sessionPins, profiles, dashboards, papers } from '@/lib/db/schema';
import { canDownloadQueries, getSessionAccess } from '@/lib/sessions/access';
import { mapArtifact } from '@/lib/artifacts/map';
import { forkRows } from '@/lib/sessions/fork';
import { isUuid } from '@/lib/paper/ids';
import { canEditRole, ORG_MEMBER_ID } from '@/lib/access/org-edit';
import { orgCanEdit, sessionIsPublic } from '@/lib/access/visibility';
import { getDrilldownSourceFromMetadata } from '@/lib/dashboard/drilldown';
import { MCP_SOURCE } from '@/lib/mcp-server/source';
import { cancelSessionRuns } from '@/lib/agent/run-cancel';
import { DECK_TITLE_MAX, parseDeckTitle, truncateUnits } from '@/lib/deck/validation';
import { getSessionStatuses, listedSessionsWhere, NO_STATUS } from '@/lib/sessions/status';
import {
  getLabelsForSessions,
  getSessionLabels,
  parseLabelFilter,
  sessionHasAllLabels,
  sessionMatchesLabelName,
} from '@/lib/labels/queries';
import { eq, and, desc, asc, ilike, exists, or, sql, inArray, notInArray, SQL } from 'drizzle-orm';

/** The most a list request's `limit` may ask for. */
const MAX_LIST_LIMIT = 100;
const MAX_DETAIL_LIMIT = 500;

function pageOffset(value: string | null): number {
  const offset = Number(value);
  return Number.isSafeInteger(offset) && offset >= 0 && offset < Number.MAX_SAFE_INTEGER - MAX_DETAIL_LIMIT ? offset : 0;
}

const FORK_SUFFIX = ' (forked)';

// The source's title is cut, not the suffix, so a fork of a long title still reads as one.
function forkTitle(source: string | null): string {
  return `${truncateUnits(source || 'Conversation', DECK_TITLE_MAX - FORK_SUFFIX.length)}${FORK_SUFFIX}`;
}

// Map a Drizzle row to snake_case for frontend compatibility
function mapSession(row: typeof sessions.$inferSelect) {
  return {
    id: row.id,
    user_id: row.userId,
    title: row.title,
    agent_session_id: row.agentSessionId,
    forked_from: row.forkedFrom,
    is_public: sessionIsPublic(row.viewAccess),
    view_access: row.viewAccess,
    edit_access: row.editAccess,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}


export async function GET(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get('id');
  const offset = pageOffset(searchParams.get('offset'));

  if (sessionId) {
    // Get session row
    const [session] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.orgId, orgId)));

    if (!session) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    // Viewing needs a role, a public session, or the org's
    // sessionsDefaultVisibility 'org' (SessionAccess.canView); editing needs
    // ownership, editor membership, or the org-wide edit flag.
    const access = await getSessionAccess(sessionId, user.id, orgId);
    if (!access?.canView) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }
    const isOwner = session.userId === user.id;
    const canEdit = canEditRole(access?.role ?? null);

    const [msgJoinRows, artRows, memberRows, sessionLabelRows, openingRows] = await Promise.all([
      // Resolve the sender straight from profiles rather than from the current
      // member list: a removed member's old messages, or a sender who was never
      // a member (Slack, MCP), would otherwise lose attribution and render "?".
      db
        .select({ message: messages, senderEmail: profiles.email })
        .from(messages)
        .leftJoin(profiles, eq(messages.createdByUserId, profiles.id))
        .where(eq(messages.sessionId, sessionId))
        // No id tie-break: ids are random, and rows written in one transaction
        // (Slack's seed pair, a fork's copied artifacts) share created_at.
        .orderBy(desc(messages.createdAt))
        .limit(MAX_DETAIL_LIMIT)
        .offset(offset),
      db
        .select()
        .from(artifacts)
        .where(eq(artifacts.sessionId, sessionId))
        .orderBy(desc(artifacts.createdAt))
        .limit(MAX_DETAIL_LIMIT)
        .offset(pageOffset(searchParams.get('artifactOffset'))),
      db
        .select({
          userId: sessionMembers.userId,
          email: profiles.email,
          role: sessionMembers.role,
          invitedAt: sessionMembers.invitedAt,
          acceptedAt: sessionMembers.acceptedAt,
        })
        .from(sessionMembers)
        .innerJoin(profiles, eq(sessionMembers.userId, profiles.id))
        .where(eq(sessionMembers.sessionId, sessionId)),
      getSessionLabels(sessionId),
      db.select({ metadata: messages.metadata }).from(messages)
        .where(eq(messages.sessionId, sessionId))
        .orderBy(asc(messages.createdAt)).limit(1),
    ]);
    msgJoinRows.reverse();
    artRows.reverse();

    const msgRows = msgJoinRows.map((r) => ({ ...r.message, senderEmail: r.senderEmail }));

    const source = getDrilldownSourceFromMetadata(openingRows[0]?.metadata);

    // Whether this conversation was *started* via MCP — what the badge and
    // its tooltip claim. Deliberately the first message, not any message: a
    // web-started conversation continued through the MCP tool's session_id
    // argument is still a web conversation, and badging it "Started via MCP"
    // would be wrong. Read the opener separately from the bounded recent page.
    const viaMcp = openingRows[0]?.metadata?.source === MCP_SOURCE;

    // Backing dashboard, if this session powers a dashboard chat — used by the
    // chat page's "Back to dashboard" link after a mode switch. sessionId is
    // not unique-constrained on dashboards; take the most recent.
    // Only surfaced when the requester can open it (owner, org- or link-viewable, or org-editable) so the
    // link never dead-ends on the dashboard page's 403.
    const [backingDashboard] = await db
      .select({ id: dashboards.id, title: dashboards.title })
      .from(dashboards)
      .where(
        and(
          eq(dashboards.sessionId, sessionId),
          eq(dashboards.orgId, orgId),
          or(eq(dashboards.userId, user.id), inArray(dashboards.viewAccess, ['org', 'public']), eq(dashboards.editAccess, 'org')),
        ),
      )
      .orderBy(desc(dashboards.createdAt))
      .limit(1);

    const [ownerProfile] = await db
      .select({ email: profiles.email })
      .from(profiles)
      .where(eq(profiles.id, session.userId));

    // Build members list: owner first, then invited members
    const ownerMember = ownerProfile
      ? { user_id: session.userId, email: ownerProfile.email, role: 'owner' as const, invited_at: null, accepted_at: null }
      : null;
    const invitedMembers = memberRows.map((m) => ({
      user_id: m.userId,
      email: m.email,
      role: m.role,
      invited_at: m.invitedAt,
      accepted_at: m.acceptedAt,
    }));
    // The org-wide share is a flag, not a member row; list it as one synthetic
    // participant so the UI can show and revoke it.
    const orgMember = orgCanEdit(session.editAccess)
      ? { user_id: ORG_MEMBER_ID, email: '', role: 'editor' as const, invited_at: null, accepted_at: null }
      : null;
    const allMembers = [ownerMember, ...invitedMembers, orgMember].filter((m) => m !== null);

    return NextResponse.json({
      session: mapSession(session),
      pagination: {
        nextOffset: msgRows.length === MAX_DETAIL_LIMIT ? offset + MAX_DETAIL_LIMIT : null,
        nextArtifactOffset: artRows.length === MAX_DETAIL_LIMIT ? pageOffset(searchParams.get('artifactOffset')) + MAX_DETAIL_LIMIT : null,
      },
      messages: msgRows.map((m) => ({
        id: m.id,
        session_id: m.sessionId,
        role: m.role,
        content: m.content,
        metadata: m.metadata,
        created_by_user_id: m.createdByUserId,
        sender_email: m.senderEmail ?? null,
        created_at: m.createdAt,
      })),
      artifacts: artRows.map(mapArtifact),
      members: allMembers,
      labels: sessionLabelRows,
      isOwner,
      canEdit,
      canDownload: canDownloadQueries(access),
      orgCanEdit: orgCanEdit(session.editAccess),
      source,
      via_mcp: viaMcp,
      dashboard: backingDashboard ?? null,
    });
  }

  // List: owned or member-of sessions, excluding builder and workflow sessions.
  // Optionally narrowed by free-text `search` and/or a `labels=<id>,<id>` filter,
  // and cut to the newest `limit` (default and maximum 100).
  const search = searchParams.get('search')?.trim() ?? '';
  const labelIds = parseLabelFilter(searchParams.get('labels'));
  const limitParam = Number(searchParams.get('limit'));
  const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, MAX_LIST_LIMIT) : MAX_LIST_LIMIT;

  const conditions: (SQL | undefined)[] = [];

  if (search) {
    const pattern = `%${search}%`;
    // Title, message content, or a label name — so typing a label into the
    // search box surfaces its conversations without picking a filter chip.
    conditions.push(
      or(
        ilike(sessions.title, pattern),
        exists(
          db
            .select({ one: sql`1` })
            .from(messages)
            .where(
              and(
                eq(messages.sessionId, sessions.id),
                ilike(messages.content, pattern),
              ),
            ),
        ),
        sessionMatchesLabelName(pattern),
      ),
    );
  }

  if (labelIds.length > 0) {
    conditions.push(sessionHasAllLabels(labelIds));
  }

  const listFields = {
    id: sessions.id,
    title: sessions.title,
    createdAt: sessions.createdAt,
    updatedAt: sessions.updatedAt,
    userId: sessions.userId,
  };
  // Server time before the read: the panel's status poll asks for invites since it.
  const listedAt = new Date();
  const page = await db
    .select(listFields)
    .from(sessions)
    .where(listedSessionsWhere(user.id, orgId, ...conditions))
    .orderBy(desc(sessions.updatedAt), desc(sessions.id))
    .limit(limit)
    .offset(offset);
  // The panel's first page (no search, no explicit limit) builds Pinned from
  // this list, so pins older than the page are added rather than dropped.
  const pinnedOutside =
    offset === 0 && !search && !searchParams.has('limit') && page.length === limit
      ? await db
          .select(listFields)
          .from(sessions)
          .where(
            listedSessionsWhere(
              user.id,
              orgId,
              ...conditions,
              exists(
                db
                  .select({ one: sql`1` })
                  .from(sessionPins)
                  .where(
                    and(
                      eq(sessionPins.sessionId, sessions.id),
                      eq(sessionPins.userId, user.id),
                      eq(sessionPins.orgId, orgId),
                    ),
                  ),
              ),
              notInArray(sessions.id, page.map((s) => s.id)),
            ),
          )
          .orderBy(desc(sessions.updatedAt), desc(sessions.id))
          .limit(MAX_LIST_LIMIT)
      : [];
  const rows = [...page, ...pinnedOutside];

  const [labelsBySession, statusBySession, pinRows] = await Promise.all([
    getLabelsForSessions(rows.map((s) => s.id)),
    getSessionStatuses(rows.map((s) => s.id), user.id, orgId),
    rows.length === 0
      ? []
      : db
          .select({ sessionId: sessionPins.sessionId })
          .from(sessionPins)
          .where(
            and(
              eq(sessionPins.userId, user.id),
              eq(sessionPins.orgId, orgId),
              inArray(sessionPins.sessionId, rows.map((s) => s.id)),
            ),
          ),
  ]);
  const pinnedIds = new Set(pinRows.map((p) => p.sessionId));

  // Which of these conversations were *started* via the remote MCP
  // server — the opening message decides, so a web conversation continued
  // through the tool's session_id argument is not labelled as MCP-started.
  // DISTINCT ON gives one row per session, the earliest, in a single query for
  // the whole page rather than one per row.
  const openingMessages =
    rows.length === 0
      ? []
      : await db
          .selectDistinctOn([messages.sessionId], {
            sessionId: messages.sessionId,
            metadata: messages.metadata,
          })
          .from(messages)
          .where(
            inArray(
              messages.sessionId,
              rows.map((s) => s.id),
            ),
          )
          .orderBy(messages.sessionId, asc(messages.createdAt));

  const mcpSessionIds = new Set(
    openingMessages.filter((m) => m.metadata?.source === MCP_SOURCE).map((m) => m.sessionId),
  );

  return NextResponse.json({
    nextOffset: page.length === limit ? offset + limit : null,
    listedAt,
    sessions: rows.map((s) => ({
      id: s.id,
      title: s.title,
      created_at: s.createdAt,
      updated_at: s.updatedAt,
      is_owner: s.userId === user.id,
      labels: labelsBySession.get(s.id) ?? [],
      via_mcp: mcpSessionIds.has(s.id),
      pinned: pinnedIds.has(s.id),
      ...(statusBySession.get(s.id) ?? NO_STATUS),
    })),
  });
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  // Unparseable JSON threw as a 500, and any title was written as sent: blank, non-string or unbounded.
  const body: unknown = await request.json().catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  }
  const { title: rawTitle, forkFromSessionId } = body as { title?: unknown; forkFromSessionId?: unknown };
  let title = 'New Conversation';
  if (rawTitle !== undefined) {
    const t = parseDeckTitle(rawTitle);
    if (!t.ok) return NextResponse.json({ error: t.error }, { status: 400 });
    title = t.title;
  }

  // Handle forking a session
  if (forkFromSessionId !== undefined) {
    // A fork is a full copy, so it needs the same canView as GET; 404 either
    // way so a session id the user may not see stays indistinguishable. An id
    // that isn't a UUID would fail the uuid cast as a 500, so it gets the same 404.
    if (!isUuid(forkFromSessionId)) {
      return NextResponse.json({ error: 'Original session not found' }, { status: 404 });
    }
    const originalSession = await getSessionAccess(forkFromSessionId, user.id, orgId);
    if (!originalSession?.canView) {
      return NextResponse.json({ error: 'Original session not found' }, { status: 404 });
    }

    const originalMessages = await db
      .select({
        id: messages.id,
        role: messages.role,
        content: messages.content,
        metadata: messages.metadata,
        createdByUserId: messages.createdByUserId,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(eq(messages.sessionId, forkFromSessionId))
      // id breaks ties the way the source's paper does (from-session.ts), so a
      // fork of an older fork, whose messages all tie, copies that order.
      .orderBy(asc(messages.createdAt), asc(messages.id));
    const originalArtifacts = await db
      .select({ messageId: artifacts.messageId, type: artifacts.type, data: artifacts.data, query: artifacts.query, queryParams: artifacts.queryParams, connectionId: artifacts.connectionId })
      .from(artifacts)
      .where(eq(artifacts.sessionId, forkFromSessionId))
      .orderBy(asc(artifacts.createdAt));

    // Create new session
    const [newSession] = await db
      .insert(sessions)
      .values({
        userId: user.id,
        title: forkTitle(originalSession.title),
        forkedFrom: forkFromSessionId,
        orgId,
      })
      .returning();

    // New message ids up front, so artifacts keep pointing at their reply's copy.
    const { messageRows, artifactRows } = forkRows(newSession.id, originalMessages, originalArtifacts);

    // Copy messages
    if (messageRows.length > 0) {
      try {
        await db.insert(messages).values(messageRows);
      } catch {
        // Rollback: delete the session if message copy fails
        await db.delete(sessions).where(and(eq(sessions.id, newSession.id), eq(sessions.orgId, orgId)));
        return NextResponse.json({ error: 'Failed to copy messages' }, { status: 500 });
      }
    }

    // Copy artifacts
    if (artifactRows.length > 0) {
      await db.insert(artifacts).values(artifactRows);
    }

    return NextResponse.json({ session: mapSession(newSession), forked: true }, { status: 201 });
  }

  // Regular session creation
  const [session] = await db
    .insert(sessions)
    .values({
      userId: user.id,
      title,
      orgId,
    })
    .returning();

  return NextResponse.json({ session: mapSession(session) }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get('id');

  if (!sessionId) {
    return NextResponse.json({ error: 'Session ID is required' }, { status: 400 });
  }

  const [session] = await db
    .select({ id: sessions.id, paperId: papers.id })
    .from(sessions)
    .leftJoin(papers, and(eq(papers.sessionId, sessions.id), eq(papers.orgId, sessions.orgId)))
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id), eq(sessions.orgId, orgId)));
  // Deleting a paper's session cascades to the paper: that is the paper's own
  // delete (DELETE /api/papers/[id]), which records it in the audit log.
  if (session?.paperId) {
    return NextResponse.json({ error: "This conversation is a paper's chat: delete the paper instead." }, { status: 409 });
  }
  if (session) {
    // Stopped first, as Stop does: the delete cascades the runs away,
    // and a running one would otherwise go on spending tokens, uncounted in the
    // org's active runs. Its checkpoint also stops it once its row is gone.
    await cancelSessionRuns(sessionId, orgId);
    await db
      .delete(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id), eq(sessions.orgId, orgId)));
  }

  return NextResponse.json({ success: true });
}

export async function PATCH(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  // Unparseable JSON threw as a 500, and any title was written as sent: blank, non-string or unbounded.
  const body: unknown = await request.json().catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  }
  const { id, title: rawTitle } = body as { id?: unknown; title?: unknown };

  if (typeof id !== 'string' || !id) {
    return NextResponse.json({ error: 'Session ID is required' }, { status: 400 });
  }
  let title: string | undefined;
  if (rawTitle !== undefined) {
    const t = parseDeckTitle(rawTitle);
    if (!t.ok) return NextResponse.json({ error: t.error }, { status: 400 });
    title = t.title;
  }

  const [session] = await db
    .update(sessions)
    .set({ title, updatedAt: new Date() })
    .where(and(eq(sessions.id, id), eq(sessions.userId, user.id), eq(sessions.orgId, orgId)))
    .returning();

  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  return NextResponse.json({ session: mapSession(session) });
}
