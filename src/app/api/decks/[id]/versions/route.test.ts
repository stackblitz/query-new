import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { DeckRole } from '@/lib/deck/access';
import { queries, type RecordedQuery } from '@/test-utils/query-recorder';

/**
 * The version endpoints: a version's snapshot carries every slide's
 * query, connection label and speaker notes, so listing and reading versions
 * is for editors and owners only, and restoring one for the owner. A viewer
 * who could read them would get what the GET /api/decks/[id] DTO withholds.
 */

const DECK_ID = '44444444-4444-4444-8444-444444444444';
const VERSION_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

vi.mock('@/lib/db', async () => ({ db: (await import('@/test-utils/query-recorder')).recordingDb }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: USER_ID, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG_ID }));
// Who gets which role is tested in src/lib/deck/access.test.ts; here each test sets it,
// or, with `real`, the real resolveDeckAccess runs on the query recorder.
const access = vi.hoisted(() => ({ role: 'owner' as DeckRole, real: false }));
vi.mock('@/lib/deck/access', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/deck/access')>();
  return {
    ...actual,
    resolveDeckAccess: async (...args: Parameters<typeof actual.resolveDeckAccess>) => (access.real ? actual.resolveDeckAccess(...args) : access.role),
  };
});
const restoreDeckVersion = vi.hoisted(() => vi.fn(async () => ({ activeVersionId: 'v-restored', safetyVersionId: null })));
vi.mock('@/lib/deck/version-manager', () => ({ restoreDeckVersion }));

const { GET: list } = await import('./route');
const { GET: read } = await import('./[versionId]/route');
const { POST: restore } = await import('./[versionId]/restore/route');
const { GET: getDeck } = await import('../route');

const SQL = 'SELECT secret_revenue FROM finance.ledger';
const version = {
  id: VERSION_ID, deckId: DECK_ID, versionNumber: 1, authorKind: 'user', changeSummary: null, createdAt: new Date(0),
  snapshot: { schema_version: 1, slides: [{ query: SQL, connection_label: 'Finance warehouse', speaker_notes: 'private notes' }] },
};
const versionParams = { params: Promise.resolve({ id: DECK_ID, versionId: VERSION_ID }) };
const url = `http://localhost/api/decks/${DECK_ID}/versions`;
const call = {
  list: () => list(new NextRequest(url), { params: Promise.resolve({ id: DECK_ID }) }),
  read: () => read(new NextRequest(`${url}/${VERSION_ID}`), versionParams),
  restore: () => restore(new NextRequest(`${url}/${VERSION_ID}/restore`, { method: 'POST' }), versionParams),
};

beforeEach(() => {
  queries.reset();
  restoreDeckVersion.mockClear();
});

describe('deck version endpoints by role', () => {
  it.each(['viewer', 'none'] as const)('refuses the version list and a version to role %s, reading nothing', async (role) => {
    access.role = role;
    for (const res of [await call.list(), await call.read()]) {
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain(SQL);
    }
    expect(queries.recorded).toEqual([]);
  });

  it.each(['owner', 'editor'] as const)('gives role %s the version list and a version with its snapshot', async (role) => {
    access.role = role;
    queries.queue([{ id: VERSION_ID, version_number: 1, author_kind: 'user', change_summary: null, created_at: new Date(0) }]);
    const listed = await call.list();
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([expect.objectContaining({ id: VERSION_ID, version_number: 1 })]);

    queries.queue([version]);
    const res = await call.read();
    expect(res.status).toBe(200);
    expect((await res.json()).snapshot).toEqual(version.snapshot);
  });

  it.each(['editor', 'viewer', 'none'] as const)('refuses a restore to role %s', async (role) => {
    access.role = role;
    expect((await call.restore()).status).toBe(403);
    expect(restoreDeckVersion).not.toHaveBeenCalled();
  });

  it('lets the owner restore a version', async () => {
    access.role = 'owner';
    const res = await call.restore();
    expect(res.status).toBe(200);
    expect(restoreDeckVersion).toHaveBeenCalledWith(DECK_ID, VERSION_ID, USER_ID, ORG_ID);
  });
});

/**
 * Org scoping. deck_versions has no org_id: the routes reached a
 * version by deck id alone and relied on the role check for the org. Now each
 * version query also goes through its deck, filtered by the caller's org.
 */
const ORG_FILTER = /\.innerJoin\(decks, "app"\."decks"\."id" = "app"\."deck_versions"\."deck_id"\)\.where\(.*"app"\."decks"\."org_id" = \$(\d+)/;

/** The query reads deck_versions through a deck in the caller's org: the org_id placeholder is bound to ORG_ID. */
function expectOrgScoped(q: RecordedQuery | undefined) {
  const m = q?.shape.match(ORG_FILTER);
  expect(m, q?.shape).not.toBeNull();
  expect(q!.params[Number(m![1]) - 1]).toBe(ORG_ID);
}

describe('deck version endpoints and the caller\'s org', () => {
  it.each(['owner', 'editor'] as const)('reads the version list and a version for role %s only through a deck in the caller\'s org', async (role) => {
    access.role = role;
    await call.list();
    await call.read();
    const versionQueries = queries.recorded.filter((q) => q.shape.includes('from(deck_versions)'));
    expect(versionQueries).toHaveLength(2);
    for (const q of versionQueries) expectOrgScoped(q);
  });
  // Restore passes the caller's org to restoreDeckVersion ('lets the owner restore a version' above),
  // which scopes by it: src/lib/deck/version-manager.test.ts.
});

/**
 * A deck in another org: the real resolveDeckAccess looks the deck up
 * by id and the caller's org, finds none, and list, read and restore answer
 * exactly as GET /api/decks/[id] does, before reading or restoring a version.
 */
describe('deck version endpoints for a deck in another org', () => {
  beforeEach(() => {
    access.real = true;
  });
  afterEach(() => {
    access.real = false;
  });

  it.each(['list', 'read', 'restore'] as const)('%s answers like GET /api/decks/[id], reading only the deck in the caller\'s org', async (endpoint) => {
    const deckRes = await getDeck(new NextRequest(`http://localhost/api/decks/${DECK_ID}`), { params: Promise.resolve({ id: DECK_ID }) });
    const expected = { status: deckRes.status, body: await deckRes.json() };
    expect(expected).toEqual({ status: 403, body: { error: 'Forbidden' } });
    queries.reset();

    const res = await call[endpoint]();
    expect({ status: res.status, body: await res.json() }).toEqual(expected);
    // One query, the deck by its id and the caller's org; no version is read or restored.
    expect(queries.recorded).toHaveLength(1);
    expect(queries.recorded[0].shape).toMatch(/\.from\(decks\)\.where\(\("app"\."decks"\."id" = \$1 and "app"\."decks"\."org_id" = \$2\)\)$/);
    expect(queries.recorded[0].params).toEqual([DECK_ID, ORG_ID]);
    expect(restoreDeckVersion).not.toHaveBeenCalled();
  });
});
