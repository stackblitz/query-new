import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { papers, sessions } from '@/lib/db/schema';
import { recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { DASHBOARD_VIEW_ACCESS, EDIT_ACCESS } from '@/lib/access/visibility';
import { paperRowColumns, sessionViewAccessFor, type PaperAccess, type PaperRow } from './access';
import { cleanTitle } from './service';
import { notifyPaper } from './sync';

export interface PaperMetaChange {
  title?: unknown;
  icon?: unknown;
  view_access?: unknown;
  edit_access?: unknown;
  /**
   * Titles the rename may replace (the one the tab knows is stored, and those
   * it has sent unanswered): a slower, older rename that lands after a newer
   * one is refused (409) instead of overwriting it.
   */
  if_title_in?: unknown;
}

export type PaperMetaResult =
  | { ok: true; paper: PaperRow }
  | { ok: false; status: 400 | 403; error: string }
  | { ok: false; status: 409; error: string; title: string };

const MAX_TITLE_PRECONDITIONS = 10;

/**
 * Renames or re-shares a paper, for the web PATCH and MCP's edit_paper alike.
 * Editors rename; only the owner changes sharing. Open pages are told.
 */
export async function updatePaperMeta(
  loaded: { paper: PaperRow; access: PaperAccess },
  orgId: string,
  actor: { email: string; realEmail?: string; isImpersonating?: boolean; supportSessionId?: string },
  change: PaperMetaChange,
  via?: 'mcp',
): Promise<PaperMetaResult> {
  const { paper, access } = loaded;
  if (!access.canEdit) return { ok: false, status: 403, error: 'You can view this paper but not edit it.' };
  if (isActingAsSomeoneElse(actor) && change.view_access === 'public') {
    return { ok: false, status: 403, error: 'Papers cannot be made public while acting as another user' };
  }
  if (isActingAsSomeoneElse(actor) && (change.view_access === 'org' || change.edit_access === 'org')) {
    return { ok: false, status: 403, error: 'Papers cannot be shared while acting as another user' };
  }
  const updates: Partial<typeof papers.$inferInsert> = {};
  if (change.title !== undefined) updates.title = cleanTitle(change.title);
  if (change.icon !== undefined) updates.icon = typeof change.icon === 'string' && change.icon ? change.icon.slice(0, 16) : null;
  if (change.view_access !== undefined || change.edit_access !== undefined) {
    if (!access.canManage) return { ok: false, status: 403, error: 'Only the owner can change sharing' };
    if (change.view_access !== undefined) {
      if (!(DASHBOARD_VIEW_ACCESS as readonly unknown[]).includes(change.view_access)) return { ok: false, status: 400, error: 'view_access must be private, org or public' };
      updates.viewAccess = change.view_access as (typeof DASHBOARD_VIEW_ACCESS)[number];
    }
    if (change.edit_access !== undefined) {
      if (!(EDIT_ACCESS as readonly unknown[]).includes(change.edit_access)) return { ok: false, status: 400, error: 'edit_access must be private or org' };
      updates.editAccess = change.edit_access as (typeof EDIT_ACCESS)[number];
    }
  }
  let ifTitleIn: string[] | null = null;
  if (change.if_title_in !== undefined) {
    const list = change.if_title_in;
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_TITLE_PRECONDITIONS || !list.every((t) => typeof t === 'string')) {
      return { ok: false, status: 400, error: `if_title_in must be 1 to ${MAX_TITLE_PRECONDITIONS} titles` };
    }
    // Stored titles are cleaned: so is what the tab sent.
    ifTitleIn = [...new Set(list.map((t) => cleanTitle(t)))];
  }
  if (Object.keys(updates).length === 0) return { ok: true, paper };
  updates.updatedAt = new Date();

  // The paper's chat runs in its session, so its sharing follows the paper's
  // in the same transaction; /api/chat checks the session.
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(papers)
      .set(updates)
      .where(and(eq(papers.id, paper.id), eq(papers.orgId, orgId), ifTitleIn ? inArray(papers.title, ifTitleIn) : undefined))
      .returning(paperRowColumns);
    if (!row) return null;
    const sessionUpdates = {
      ...(updates.title && { title: `Paper: ${updates.title}` }),
      ...(updates.viewAccess && { viewAccess: sessionViewAccessFor(updates.viewAccess) }),
      ...(updates.editAccess && { editAccess: updates.editAccess }),
    };
    if (Object.keys(sessionUpdates).length > 0) {
      await tx.update(sessions).set(sessionUpdates).where(and(eq(sessions.id, paper.sessionId), eq(sessions.orgId, orgId)));
    }
    return row;
  });
  if (!updated) {
    const [current] = await db.select({ title: papers.title }).from(papers).where(and(eq(papers.id, paper.id), eq(papers.orgId, orgId)));
    return { ok: false, status: 409, error: 'The title changed meanwhile', title: current?.title ?? '' };
  }

  const sharing = {
    ...(updates.viewAccess && updates.viewAccess !== paper.viewAccess && { viewAccess: updates.viewAccess }),
    ...(updates.editAccess && updates.editAccess !== paper.editAccess && { editAccess: updates.editAccess }),
  };
  if (Object.keys(sharing).length > 0) {
    await recordUserAuditEvent(actor, { orgId, action: 'paper.sharing_change', target: paper.id, metadata: { ...(via && { via }), ...sharing } });
  }
  await notifyPaper({ paperId: paper.id, kind: 'meta' });
  return { ok: true, paper: updated };
}
