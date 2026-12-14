import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/** Version detail route over a mocked store; diffs and the restore check run for real. */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  getOrgConfigVersion: vi.fn(),
  getPreviousOrgConfigVersion: vi.fn(),
}));

const { GET } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const ACME = 'org:\n  id: acme\n  allowedEmailDomains: [acme.com]\n';

function row(version: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `id-${version}`,
    version,
    orgYaml: ACME,
    semanticYaml: '',
    knowledgeMd: `notes ${version}\n`,
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@acme.com',
    note: null,
    ...overrides,
  };
}

let rows: ReturnType<typeof row>[];

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function get(version: number | string, query = '') {
  const request = new Request(`http://localhost/api/admin/org-config/versions/${version}${query}`);
  return GET(request, { params: Promise.resolve({ version: String(version) }) });
}

beforeEach(() => {
  rows = [row(1, { knowledgeMd: '' }), row(2), row(3, { orgYaml: 'org:\n  id: acme\n  allowedEmailDomains: [acme.io]\n' })];
  vi.mocked(store.getOrgConfigVersion).mockReset().mockImplementation(async (_orgId, v) => rows.find((r) => r.version === v) ?? null);
  vi.mocked(store.getPreviousOrgConfigVersion).mockReset().mockImplementation(async (_orgId, v) => rows.filter((r) => r.version < v).at(-1) ?? null);
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async () => rows[rows.length - 1] ?? null);
  signIn('admin@acme.com');
});

describe('GET /api/admin/org-config/versions/[version]', () => {
  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await get(2)).status).toBe(401);
    signIn('member@acme.com');
    expect((await get(2)).status).toBe(403);
  });

  it('diffs a version against the one before it by default', async () => {
    const body = await (await get(2)).json();
    expect(body.version).toMatchObject({ version: 2, createdBy: 'admin@acme.com', schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
    expect(body.against).toMatchObject({ version: 1 });
    expect(body.latestVersion).toBe(3);
    expect(body.files).toEqual([
      {
        file: 'knowledge.md',
        added: 1,
        removed: 0,
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'notes 2' }] }],
      },
    ]);
  });

  it('diffs evals.yaml last, and refuses to restore a version whose evals.yaml no longer validates', async () => {
    rows[1] = row(2, { knowledgeMd: '', evalsYaml: 'cases:\n  - { id: arr, question: ARR?, rubric: A figure. }\n' });
    const body = await (await get(2)).json();
    expect(body.files).toEqual([
      expect.objectContaining({ file: 'evals.yaml', added: 2, removed: 0 }),
    ]);
    rows[1] = row(2, { evalsYaml: 'cases:\n  - { id: arr, question: ARR? }\n' });
    expect((await (await get(2)).json()).restore).toMatchObject({
      ok: false,
      reason: 'invalid',
      issues: [expect.objectContaining({ file: 'evals.yaml', path: 'cases[0]', line: 2 })],
    });
  });

  it('diffs org.yaml without the credentials a URL in either version holds', async () => {
    rows.splice(0, rows.length, row(1), row(2, { orgYaml: `${ACME}  appUrl: https://admin:hunter2@q.acme.com\n` }));
    const body = await (await get(2)).json();
    expect(JSON.stringify(body)).not.toContain('hunter2');
    expect(body.files[0]).toMatchObject({ file: 'org.yaml', hunks: [{ lines: expect.arrayContaining([{ kind: 'add', text: '  appUrl: https://q.acme.com' }]) }] });
  });

  it('diffs version 1 against nothing', async () => {
    const body = await (await get(1)).json();
    expect(body.against).toBeNull();
    expect(body.files.map((f: { file: string }) => f.file)).toEqual(['org.yaml']);
  });

  it('diffs against the current version as what restoring would change', async () => {
    const body = await (await get(2, '?against=current')).json();
    expect(body.against).toMatchObject({ version: 3 });
    const org = body.files.find((f: { file: string }) => f.file === 'org.yaml');
    expect(org.hunks[0].lines).toEqual(
      expect.arrayContaining([
        { kind: 'remove', text: '  allowedEmailDomains: [acme.io]' },
        { kind: 'add', text: '  allowedEmailDomains: [acme.com]' },
      ]),
    );
    expect(body.restore).toEqual({ ok: true, changesSignIn: true, consumerDomains: [] });
  });

  it('lists the consumer email domains a restore would newly allow, for the admin to confirm', async () => {
    rows[1] = row(2, { orgYaml: 'org:\n  id: acme\n  allowedEmailDomains: [acme.com, gmail.com]\n' });
    expect((await (await get(2)).json()).restore).toEqual({ ok: true, changesSignIn: true, consumerDomains: ['gmail.com'] });
  });

  it('reports why a version can\'t be restored', async () => {
    expect((await (await get(3)).json()).restore).toMatchObject({ ok: false, reason: 'current' });
    rows[0] = row(1, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 });
    expect((await (await get(1)).json()).restore).toMatchObject({ ok: false, reason: 'newer-schema' });
    rows[1] = row(2, { orgYaml: ACME + 'retiredSection: {}\n' });
    expect((await (await get(2)).json()).restore).toMatchObject({ ok: false, reason: 'invalid', issues: [expect.objectContaining({ path: 'retiredSection' })] });
  });

  it('rejects a bad version or comparison, and 404s an unknown version', async () => {
    expect((await get('x')).status).toBe(400);
    expect((await get(2, '?against=first')).status).toBe(400);
    expect((await get(9)).status).toBe(404);
  });
});
