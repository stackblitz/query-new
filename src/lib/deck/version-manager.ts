import { db } from '@/lib/db';
import { decks, deckSlides, deckAssets, deckVersions } from '@/lib/db/schema';
import { and, eq, max } from 'drizzle-orm';
import type { DeckVersionAuthorKind } from '@/types';
import type { DeckSnapshot } from './types';
import { storableDeckSubtitle, storableDeckTitle } from './validation';
import { snapshotFromRows, deckContentHash, computeDeckChangeSummary, selectVersionsToPrune, MAX_VERSIONS_PER_DECK } from './version-core';

type Db = typeof db;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Reads through the given executor (tx or global db) so it can see uncommitted rows inside a transaction. */
export async function buildDeckSnapshot(deckId: string, orgId: string, exec: Db | Tx = db): Promise<DeckSnapshot | null> {
  const [deck] = await exec.select().from(decks).where(and(eq(decks.id, deckId), eq(decks.orgId, orgId)));
  if (!deck) return null;
  const slides = await exec.select().from(deckSlides).where(eq(deckSlides.deckId, deckId));
  const assets = await exec.select().from(deckAssets).where(eq(deckAssets.deckId, deckId));
  return snapshotFromRows(deck, slides, assets);
}

interface CreateDeckVersionArgs {
  deckId: string;
  orgId: string;
  authorKind: DeckVersionAuthorKind;
  authorUserId?: string | null;
  runId?: string | null;
  triggerMessageId?: string | null;
  changeSummary?: string | null;
  restoredFromVersionId?: string | null;
  snapshot?: DeckSnapshot;          // pass for an immutable snapshot; omit to rebuild inside the tx each attempt
  previousSnapshot?: DeckSnapshot | null;
  setActive?: boolean;              // default true
  protectVersionId?: string | null; // never prune this id (restore target)
  tx?: Tx;                          // run inside an existing transaction (create route / restore)
}

/** Allocates versionNumber + inserts + sets active + prunes atomically; retries on unique-conflict, rebuilding the snapshot each attempt. */
export async function createDeckVersion(args: CreateDeckVersionArgs): Promise<string | null> {
  const runIn = async (tx: Tx): Promise<string | null> => {
    const snapshot = args.snapshot ?? (await buildDeckSnapshot(args.deckId, args.orgId, tx));
    if (!snapshot) return null;
    const summary = args.changeSummary ?? computeDeckChangeSummary(args.previousSnapshot ?? null, snapshot);

    const [maxRow] = await tx.select({ n: max(deckVersions.versionNumber) }).from(deckVersions).where(eq(deckVersions.deckId, args.deckId));
    const nextVersion = (maxRow?.n ?? 0) + 1;

    const [inserted] = await tx.insert(deckVersions).values({
      deckId: args.deckId, versionNumber: nextVersion, snapshot,
      authorKind: args.authorKind, authorUserId: args.authorUserId ?? null,
      runId: args.runId ?? null, triggerMessageId: args.triggerMessageId ?? null,
      changeSummary: summary, restoredFromVersionId: args.restoredFromVersionId ?? null, thumbnail: null,
    }).returning({ id: deckVersions.id });
    const newId = inserted!.id;

    if (args.setActive !== false) {
      await tx.update(decks).set({ activeVersionId: newId, updatedAt: new Date() }).where(and(eq(decks.id, args.deckId), eq(decks.orgId, args.orgId)));
    }

    const allRows = await tx.select({ id: deckVersions.id, versionNumber: deckVersions.versionNumber, createdAt: deckVersions.createdAt }).from(deckVersions).where(eq(deckVersions.deckId, args.deckId));
    const [deckRow] = await tx.select({ activeId: decks.activeVersionId }).from(decks).where(and(eq(decks.id, args.deckId), eq(decks.orgId, args.orgId)));
    const toDelete = selectVersionsToPrune(
      allRows.map((r) => ({ id: r.id, versionNumber: r.versionNumber, createdAt: r.createdAt!.getTime() })),
      { cap: MAX_VERSIONS_PER_DECK, baselineNumber: 1, activeId: deckRow?.activeId ?? null,
        protectedIds: [args.protectVersionId, args.restoredFromVersionId].filter(Boolean) as string[] },
    );
    for (const id of toDelete) await tx.delete(deckVersions).where(and(eq(deckVersions.id, id), eq(deckVersions.deckId, args.deckId)));
    return newId;
  };

  // If a tx is supplied, run directly in it (no nesting). Otherwise open a transaction, retrying on 23505.
  if (args.tx) return runIn(args.tx);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(runIn);
    } catch (err) {
      if (attempt < 2 && (err as { code?: string }).code === '23505') continue; // unique(deckId,versionNumber) race
      throw err;
    }
  }
  return null;
}

export async function restoreDeckVersion(
  deckId: string, targetVersionId: string, actingUserId: string, orgId: string,
): Promise<{ activeVersionId: string; safetyVersionId: string | null } | null> {
  return db.transaction(async (tx) => {
    // Through the deck, by org: deck_versions has no org_id and the slide and asset writes below go by deck id
    // alone, so a deck in another org must stop here, not just miss the org-filtered decks update.
    const [target] = await tx.select({ snapshot: deckVersions.snapshot }).from(deckVersions)
      .innerJoin(decks, eq(decks.id, deckVersions.deckId))
      .where(and(eq(deckVersions.id, targetVersionId), eq(deckVersions.deckId, deckId), eq(decks.orgId, orgId)));
    if (!target) return null;
    const snap = target.snapshot as DeckSnapshot;

    // Reject a non-self-contained snapshot rather than FK-fail mid-restore: every referenced asset id must be present.
    const assetIds = new Set(snap.assets.map((a) => a.id));
    for (const s of snap.slides) {
      if (s.asset_id && !assetIds.has(s.asset_id)) throw new Error(`restore: slide ${s.id} references missing asset ${s.asset_id}`);
      if (s.config.type === 'image' && !assetIds.has(s.config.assetId)) throw new Error(`restore: image slide ${s.id} references missing asset ${s.config.assetId}`);
    }

    // Capture uncommitted live edits as a safety version if live != active snapshot.
    let safetyVersionId: string | null = null;
    const [deckRow] = await tx.select({ activeId: decks.activeVersionId }).from(decks).where(and(eq(decks.id, deckId), eq(decks.orgId, orgId)));
    if (deckRow?.activeId) {
      const [activeRow] = await tx.select({ snapshot: deckVersions.snapshot }).from(deckVersions).where(eq(deckVersions.id, deckRow.activeId));
      const live = await buildDeckSnapshot(deckId, orgId, tx);
      const activeSnap = activeRow?.snapshot as DeckSnapshot | undefined;
      if (live && activeSnap && deckContentHash(live) !== deckContentHash(activeSnap)) {
        safetyVersionId = await createDeckVersion({
          deckId, orgId, authorKind: 'user', authorUserId: actingUserId,
          changeSummary: 'Unsaved edits (captured before restore)', snapshot: live, setActive: false,
          protectVersionId: targetVersionId, tx,
        });
      }
    }

    // Replace live assets THEN slides (assets first so slide FK refs resolve), then deck fields.
    await tx.delete(deckSlides).where(eq(deckSlides.deckId, deckId));
    await tx.delete(deckAssets).where(eq(deckAssets.deckId, deckId));
    if (snap.assets.length) {
      await tx.insert(deckAssets).values(snap.assets.map((a) => ({ id: a.id, deckId, mediaType: a.media_type, data: a.data, caption: a.caption, altText: a.alt_text, sourceNote: a.source_note })));
    }
    if (snap.slides.length) {
      await tx.insert(deckSlides).values(snap.slides.map((s) => ({ id: s.id, deckId, sortOrder: s.sort_order, type: s.type, config: s.config, kicker: s.kicker, speakerNotes: s.speaker_notes, sourceLabel: s.source_label, query: s.query, connectionLabel: s.connection_label ?? null, assetId: s.asset_id })));
    }
    // NOTE: visibility is intentionally NOT restored — a restore must never silently change who can see the deck.
    // A snapshot saved before these keys existed omits title/subtitle; leave the column out (Drizzle skips undefined)
    // so the restore keeps the live value instead of overwriting it with 'Untitled deck' / null.
    await tx.update(decks).set({
      title: snap.deck.title === undefined ? undefined : storableDeckTitle(snap.deck.title),
      subtitle: snap.deck.subtitle === undefined ? undefined : storableDeckSubtitle(snap.deck.subtitle),
      theme: snap.deck.theme,
      approvedOutline: snap.deck.approvedOutline,
      activeVersionId: targetVersionId, updatedAt: new Date(),
    }).where(and(eq(decks.id, deckId), eq(decks.orgId, orgId)));

    // Always prune after the active pointer is valid (protect baseline/active/safety/target).
    const allRows = await tx.select({ id: deckVersions.id, versionNumber: deckVersions.versionNumber, createdAt: deckVersions.createdAt }).from(deckVersions).where(eq(deckVersions.deckId, deckId));
    const toDelete = selectVersionsToPrune(
      allRows.map((r) => ({ id: r.id, versionNumber: r.versionNumber, createdAt: r.createdAt!.getTime() })),
      { cap: MAX_VERSIONS_PER_DECK, baselineNumber: 1, activeId: targetVersionId, protectedIds: [safetyVersionId].filter(Boolean) as string[] },
    );
    for (const id of toDelete) await tx.delete(deckVersions).where(and(eq(deckVersions.id, id), eq(deckVersions.deckId, deckId)));

    return { activeVersionId: targetVersionId, safetyVersionId };
  });
}
