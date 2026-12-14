import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queries } from '@/test-utils/query-recorder';
import type { DeckSnapshot } from './types';

/**
 * restoreDeckVersion and the caller's org. deck_versions,
 * deck_slides and deck_assets have no org_id, and only the decks queries were
 * filtered by org: given a deck in another org, the restore replaced its slides
 * and assets and reported success. The route tests mock it, so it runs here on
 * the query recorder; against Postgres in ./version-org-scope.db.test.ts, which
 * CI doesn't run.
 */

const DECK_ID = '44444444-4444-4444-8444-444444444444';
const VERSION_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

vi.mock('@/lib/db', async () => {
  const { recordingDb } = await import('@/test-utils/query-recorder');
  return { db: { ...recordingDb, transaction: async (fn: (tx: typeof recordingDb) => unknown) => fn(recordingDb) } };
});

const { restoreDeckVersion } = await import('./version-manager');

const snapshot: DeckSnapshot = {
  schema_version: 1,
  deck: { title: 'Revenue', subtitle: null, theme: null, approvedOutline: null, visibility: 'private' },
  slides: [], assets: [],
};

beforeEach(() => queries.reset());

describe('restoreDeckVersion', () => {
  it("reads the target version only through a deck in the caller's org, and writes nothing when there is none", async () => {
    expect(await restoreDeckVersion(DECK_ID, VERSION_ID, USER_ID, ORG_ID)).toBeNull();
    expect(queries.recorded).toEqual([{
      shape: 'select({snapshot}).from(deck_versions).innerJoin(decks, "app"."decks"."id" = "app"."deck_versions"."deck_id")'
        + '.where(("app"."deck_versions"."id" = $1 and "app"."deck_versions"."deck_id" = $2 and "app"."decks"."org_id" = $3))',
      params: [VERSION_ID, DECK_ID, ORG_ID],
    }]);
  });

  it("restores a version of a deck in the caller's org", async () => {
    queries.queue([{ snapshot }]); // the target, then no active version: no safety copy
    expect(await restoreDeckVersion(DECK_ID, VERSION_ID, USER_ID, ORG_ID)).toEqual({ activeVersionId: VERSION_ID, safetyVersionId: null });
    const shapes = queries.recorded.map((q) => q.shape.replace(/\(.*/, ''));
    expect(shapes).toEqual(expect.arrayContaining(['delete', 'update']));
    const update = queries.recorded.find((q) => q.shape.startsWith('update(decks)'));
    expect(update?.params).toContain(ORG_ID);
  });
});
