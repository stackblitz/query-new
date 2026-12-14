import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { orgConfigDrafts } from '@/lib/db/schema';
import type { DraftAnnotations, DraftFiles, DraftInputs, DraftKind, WarehouseMetadata } from './types';

// Server-only: app.org_config_drafts. A draft is inserted 'running' and moves
// once to 'ready' or 'failed'; the review UI marks a ready one 'applied'.

export type OrgConfigDraftRow = typeof orgConfigDrafts.$inferSelect;
export type OrgConfigDraftSummary = Pick<OrgConfigDraftRow, 'id' | 'kind' | 'createdBy' | 'createdAt' | 'updatedAt' | 'status' | 'progress' | 'error'>;

/**
 * A running draft not updated for this long is taken to be dead (its process
 * restarted): every step updates progress, and the collection and the LLM call
 * are each bounded well under it.
 */
export const STALE_DRAFT_MS = 20 * 60_000;

const summaryColumns = {
  id: orgConfigDrafts.id,
  kind: orgConfigDrafts.kind,
  createdBy: orgConfigDrafts.createdBy,
  createdAt: orgConfigDrafts.createdAt,
  updatedAt: orgConfigDrafts.updatedAt,
  status: orgConfigDrafts.status,
  progress: orgConfigDrafts.progress,
  error: orgConfigDrafts.error,
};

/** Fails every running draft gone stale: nothing will finish it, and it would block starting another. */
async function failStaleDrafts(): Promise<void> {
  // org-scope: a dead draft is dead in any org, so one sweep fails them all.
  await runCrossOrg('stale draft sweep', () => db
    .update(orgConfigDrafts)
    .set({ status: 'failed', error: 'Interrupted: the server stopped while drafting. Start a new draft.', updatedAt: new Date() })
    .where(and(eq(orgConfigDrafts.status, 'running'), lt(orgConfigDrafts.updatedAt, new Date(Date.now() - STALE_DRAFT_MS)))));
}

/**
 * Inserts a running draft; null when one is already running (the partial
 * unique index on running drafts decides, so two concurrent starts can't both
 * win). A running draft that has gone stale is failed first.
 */
export async function insertRunningDraft(orgId: string, createdBy: string, kind: DraftKind = 'onboarding'): Promise<{ id: string } | null> {
  await failStaleDrafts();
  const [row] = await db
    .insert(orgConfigDrafts)
    .values({ orgId, createdBy, kind, status: 'running', progress: 'Starting' })
    .onConflictDoNothing()
    .returning({ id: orgConfigDrafts.id });
  return row ?? null;
}

export async function getRunningDraftId(orgId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: orgConfigDrafts.id })
    .from(orgConfigDrafts)
    .where(and(eq(orgConfigDrafts.orgId, orgId), eq(orgConfigDrafts.status, 'running')))
    .limit(1);
  return row?.id ?? null;
}

// Every update is for a draft still running, so a late finish can't revive one failed as stale.
const running = (orgId: string, id: string) =>
  and(eq(orgConfigDrafts.orgId, orgId), eq(orgConfigDrafts.id, id), eq(orgConfigDrafts.status, 'running'));

export async function updateDraftProgress(orgId: string, id: string, progress: string): Promise<void> {
  await db.update(orgConfigDrafts).set({ progress, updatedAt: sql`now()` }).where(running(orgId, id));
}

export async function completeDraft(
  orgId: string,
  id: string,
  result: { files: DraftFiles; annotations: DraftAnnotations; metadata: WarehouseMetadata; source: DraftInputs; baseVersion: number | null },
): Promise<void> {
  await db
    .update(orgConfigDrafts)
    .set({ ...result, status: 'ready', progress: null, updatedAt: sql`now()` })
    .where(running(orgId, id));
}

export async function failDraft(orgId: string, id: string, error: string, metadata?: WarehouseMetadata): Promise<void> {
  await db
    .update(orgConfigDrafts)
    .set({ status: 'failed', error, progress: null, ...(metadata && { metadata }), updatedAt: sql`now()` })
    .where(running(orgId, id));
}

/** Marks a ready draft applied; false when it isn't ready (applied or replaced meanwhile). */
export async function markDraftApplied(orgId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(orgConfigDrafts)
    .set({ status: 'applied', updatedAt: sql`now()` })
    .where(and(eq(orgConfigDrafts.orgId, orgId), eq(orgConfigDrafts.id, id), eq(orgConfigDrafts.status, 'ready')))
    .returning({ id: orgConfigDrafts.id });
  return rows.length > 0;
}

/** Whether the org has applied any draft: the setup checklist's draft step (src/app/api/landing/route.ts). */
export async function hasAppliedDraft(orgId: string): Promise<boolean> {
  const rows = await db
    .select({ id: orgConfigDrafts.id })
    .from(orgConfigDrafts)
    .where(and(eq(orgConfigDrafts.orgId, orgId), eq(orgConfigDrafts.status, 'applied')))
    .limit(1);
  return rows.length > 0;
}

// Reads fail stale drafts too, so a reader never sees a dead draft as running.
export async function getDraft(orgId: string, id: string): Promise<OrgConfigDraftRow | null> {
  await failStaleDrafts();
  const [row] = await db.select().from(orgConfigDrafts).where(and(eq(orgConfigDrafts.orgId, orgId), eq(orgConfigDrafts.id, id)));
  return row ?? null;
}

/** The org's latest drafts, newest first, without their files and metadata. */
export async function listDrafts(orgId: string, limit = 20): Promise<OrgConfigDraftSummary[]> {
  await failStaleDrafts();
  return db
    .select(summaryColumns)
    .from(orgConfigDrafts)
    .where(eq(orgConfigDrafts.orgId, orgId))
    .orderBy(desc(orgConfigDrafts.createdAt))
    .limit(limit);
}
