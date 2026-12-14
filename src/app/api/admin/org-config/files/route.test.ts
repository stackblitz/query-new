import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { KNOWLEDGE_MAX_CHARS, ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import type { OrgConfigVersionRow } from '@/lib/org-config/store';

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
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn() }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

function row(overrides: Partial<OrgConfigVersionRow> = {}): OrgConfigVersionRow {
  return {
    id: 'id',
    version: 3,
    orgYaml: 'org:\n  name: Acme\n',
    semanticYaml: 'cubes: []\n',
    knowledgeMd: '# Acme\n',
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@example.com',
    note: null,
    ...overrides,
  };
}

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

beforeEach(() => {
  orgId = SINGLE_ORG_ID;
  signIn('admin@example.com');
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row());
});

describe('GET /api/admin/org-config/files', () => {
  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
    signIn('user@example.com');
    expect((await GET()).status).toBe(403);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('leaves out the credentials a URL in a stored org.yaml holds', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: 'org:\n  appUrl: https://admin:hunter2@q.acme.com\n' }));
    const body = await (await GET()).json();
    expect(body.files['org.yaml']).toBe('org:\n  appUrl: https://q.acme.com\n');
  });

  it('returns the admin\'s org\'s latest files with what the page needs', async () => {
    orgId = 'org-b';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgId: 'org-b' }));
    const body = await (await GET()).json();
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith('org-b');
    expect(body).toEqual({
      orgId: 'org-b',
      userId: 'p-1',
      version: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
      createdBy: 'admin@example.com',
      packManaged: false,
      newerSchema: false,
      files: { 'knowledge.md': '# Acme\n', 'semantic.yaml': 'cubes: []\n', 'org.yaml': 'org:\n  name: Acme\n', 'evals.yaml': '' },
      maxChars: { 'knowledge.md': KNOWLEDGE_MAX_CHARS, 'semantic.yaml': 200_000, 'org.yaml': 200_000, 'evals.yaml': 200_000 },
    });
  });

  it('says when the pack manages the config, or a newer build saved it', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ createdBy: PACK_ACTOR, schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }));
    expect(await (await GET()).json()).toMatchObject({ packManaged: true, newerSchema: true });
  });

  it('returns empty files and a null version when nothing is saved', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await GET()).json()).toMatchObject({ version: null, packManaged: false, files: { 'knowledge.md': '', 'semantic.yaml': '', 'org.yaml': '', 'evals.yaml': '' } });
  });
});
