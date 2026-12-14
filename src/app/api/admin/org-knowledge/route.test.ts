import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { KNOWLEDGE_MAX_CHARS, ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import type { OrgConfigVersionRow } from '@/lib/org-config/store';

/**
 * The legacy knowledge route, a front for saveOrgConfigFile('knowledge.md').
 * The store's reads and its conditional save are mocked over an in-memory
 * list of versions; validation runs for real. The save lock and the audit
 * row's transaction are store.test.ts's.
 */

let orgId = SINGLE_ORG_ID;
vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@example.com' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => orgId) }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
  getOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));

const { GET, PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const ORG_YAML = 'org:\n  allowedEmailDomains: [example.com]\n';
const SEMANTIC_YAML = 'cubes:\n  - name: CUBE_X\n';
const KNOWLEDGE = 'Fiscal year starts in February.\n';

/** Every org's versions, oldest first. */
let versions: OrgConfigVersionRow[];
/** Saves that land between the route's read and its save, once each. */
let racing: OrgConfigVersionRow[];

function row(overrides: Partial<OrgConfigVersionRow> = {}): OrgConfigVersionRow {
  return {
    id: `id-${overrides.version ?? 3}`,
    version: 3,
    orgYaml: ORG_YAML,
    semanticYaml: SEMANTIC_YAML,
    knowledgeMd: KNOWLEDGE,
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-10-23T00:00:00Z'),
    createdBy: 'admin@example.com',
    note: null,
    ...overrides,
  };
}

const latestOf = (org: string) => versions.filter((v) => v.orgId === org).at(-1) ?? null;

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function put(body: unknown): Request {
  return new Request('http://localhost/api/admin/org-knowledge', {
    method: 'PUT',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  orgId = SINGLE_ORG_ID;
  versions = [row()];
  racing = [];
  signIn('admin@example.com');
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (org = SINGLE_ORG_ID) => latestOf(org));
  vi.mocked(store.getOrgConfigVersion).mockReset().mockImplementation(async (org, version) => versions.find((v) => v.orgId === org && v.version === version) ?? null);
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (org, input, expected) => {
    const landed = racing.shift();
    if (landed) versions.push(landed);
    if (latestOf(org)?.version !== expected) return null;
    const version = Math.max(...versions.map((v) => v.version)) + 1;
    const saved = row({ ...input, orgId: org, version, createdAt: new Date('2026-11-02T00:00:00Z'), createdBy: input.actor, note: input.note ?? null });
    versions.push(saved);
    return { id: saved.id, version, createdAt: saved.createdAt, createdBy: saved.createdBy, note: saved.note };
  });
});

describe('admin org-knowledge route', () => {
  it.each([
    ['GET', () => GET()],
    ['PUT', () => PUT(put({ knowledgeMd: 'x', version: 3 }))],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('user@example.com');
    expect((await call()).status).toBe(403);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET returns the latest knowledge.md, its version and the cap, and nothing else of the config', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 3, knowledgeMd: KNOWLEDGE, maxChars: KNOWLEDGE_MAX_CHARS, packManaged: false });
  });

  it('GET says when the latest version is the pack\'s, which a save stops updating', async () => {
    versions = [row({ createdBy: PACK_ACTOR })];
    expect((await (await GET()).json()).packManaged).toBe(true);
  });

  it('GET returns empty knowledge and a null version when nothing is saved', async () => {
    versions = [];
    expect(await (await GET()).json()).toEqual({ version: null, knowledgeMd: '', maxChars: KNOWLEDGE_MAX_CHARS, packManaged: false });
  });

  it('PUT stores a new version that changes only knowledge.md, as the real session user, with the file save\'s audit row', async () => {
    const res = await PUT(put({ knowledgeMd: '### Fiscal year\n\nStarts in March.\n', version: 3 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 4, createdAt: '2026-11-02T00:00:00.000Z', createdBy: 'admin@example.com', rebasedFrom: null });
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(
      SINGLE_ORG_ID,
      {
        orgYaml: ORG_YAML,
        semanticYaml: SEMANTIC_YAML,
        knowledgeMd: '### Fiscal year\n\nStarts in March.\n',
        evalsYaml: '',
        actor: 'admin@example.com',
        note: 'Edited organization knowledge in Settings',
        audit: { action: 'org_config.file_save', target: 'knowledge.md', metadata: { expectedVersion: 3, rebasedFrom: null, chars: 34, fromPack: false } },
      },
      3,
    );
  });

  it('PUT can clear the knowledge', async () => {
    expect((await PUT(put({ knowledgeMd: '', version: 3 }))).status).toBe(200);
    expect(versions.at(-1)).toMatchObject({ version: 4, knowledgeMd: '' });
  });

  it('PUT saves over a later version that changed only another file, keeping that version\'s files', async () => {
    versions.push(row({ version: 5, orgYaml: `${ORG_YAML}branding:\n  productName: Acme Data\n` }));
    const res = await PUT(put({ knowledgeMd: 'Mine.\n', version: 3 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 6, rebasedFrom: 3 });
    expect(versions.at(-1)).toMatchObject({ version: 6, knowledgeMd: 'Mine.\n', orgYaml: versions[1].orgYaml, semanticYaml: SEMANTIC_YAML });
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].audit?.metadata).toMatchObject({ rebasedFrom: 3 });
  });

  it('PUT returns 409 without saving when knowledge.md changed after the text was loaded', async () => {
    versions.push(row({ version: 5, knowledgeMd: 'Theirs.\n' }));
    const res = await PUT(put({ knowledgeMd: 'Mine.\n', version: 3 }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ reason: 'conflict', version: 5 });
    expect(body.error).toMatch(/\(it is now version 5\)\. Your text was not saved/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT returns 409 when a save changing knowledge.md wins the race under the lock', async () => {
    racing = [row({ version: 4, knowledgeMd: 'Theirs.\n' })];
    const res = await PUT(put({ knowledgeMd: 'Mine.\n', version: 3 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'conflict', version: 4 });
    expect(versions.at(-1)).toMatchObject({ version: 4, knowledgeMd: 'Theirs.\n' });
  });

  it('PUT acts only in the admin\'s own org: another org\'s versions are neither read nor a base', async () => {
    orgId = 'org-b';
    versions = [row({ version: 3, orgId: 'org-b' }), row({ version: 4, knowledgeMd: 'Org A\'s.\n' })];
    expect((await PUT(put({ knowledgeMd: 'B\'s.\n', version: 3 }))).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith('org-b', expect.anything(), 3);
    expect(versions.at(-1)).toMatchObject({ orgId: 'org-b', version: 5, knowledgeMd: 'B\'s.\n' });
    expect(versions[1]).toMatchObject({ orgId: SINGLE_ORG_ID, knowledgeMd: 'Org A\'s.\n' });

    // Org A's version 4 isn't org B's base.
    expect((await PUT(put({ knowledgeMd: 'Again.\n', version: 4 }))).status).toBe(409);
  });

  it('PUT saves nothing and returns the latest version when the text is already it', async () => {
    const res = await PUT(put({ knowledgeMd: KNOWLEDGE, version: 3 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 3, createdAt: '2026-10-23T00:00:00.000Z', createdBy: 'admin@example.com', unchanged: true });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT returns 409 without saving when no config is saved yet', async () => {
    versions = [];
    const res = await PUT(put({ knowledgeMd: 'x', version: 1 }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('No org config is saved yet. Save Settings → Admin → Company & sign-in first, then edit its knowledge here.');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT returns 409 without saving over a version a newer build saved', async () => {
    versions = [row({ schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 })];
    const res = await PUT(put({ knowledgeMd: 'x', version: 3 }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/saved by a newer version of the app/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT returns 400 naming the limit for knowledge over the cap, and saves nothing', async () => {
    expect((await PUT(put({ knowledgeMd: 'x'.repeat(KNOWLEDGE_MAX_CHARS), version: 3 }))).status).toBe(200);
    vi.mocked(store.saveOrgConfigIfLatest).mockClear();

    const res = await PUT(put({ knowledgeMd: 'x'.repeat(KNOWLEDGE_MAX_CHARS + 1), version: 4 }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Invalid org config');
    expect(body.issues).toEqual([{ file: 'knowledge.md', path: '', message: '20,001 characters; the limit is 20,000' }]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT returns 400 for a malformed body', async () => {
    for (const body of ['not json', { knowledgeMd: 1, version: 3 }, { knowledgeMd: 'x' }, { knowledgeMd: 'x', version: 0 }, { knowledgeMd: 'x', version: 3, orgYaml: '' }]) {
      expect((await PUT(put(body))).status, JSON.stringify(body)).toBe(400);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});
