import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ACME_MANIFEST } from '@/lib/onboarding/__fixtures__/acme';

/** Uploading a dbt manifest: admin-only, capped, parsed in the request and handed to the draft it starts. */

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@acme.com' }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: vi.fn(async () => ({ id: 'p-1', email: 'admin@acme.com' })) }));
vi.mock('@/lib/onboarding/run', () => ({ startOrgConfigDraft: vi.fn() }));
vi.mock('@/lib/onboarding/store', () => ({ getRunningDraftId: vi.fn() }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ isWarehouseConfigured: vi.fn() }));
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn() }));
// A small cap, so the size tests don't need 50 MB bodies.
vi.mock('@/lib/onboarding/dbt-manifest', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/onboarding/dbt-manifest')>()),
  MANIFEST_UPLOAD_MAX_BYTES: 64 * 1024,
}));

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const { startOrgConfigDraft } = await import('@/lib/onboarding/run');
const { isWarehouseConfigured } = await import('@/lib/warehouse/adapters/snowflake/resolve');
const { getLatestOrgConfigVersion } = await import('@/lib/org-config/store');
const { getRunningDraftId } = await import('@/lib/onboarding/store');
type UploadedManifest = import('@/lib/onboarding/run').UploadedManifest;

const JSON_TEXT = JSON.stringify(ACME_MANIFEST);

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function upload(file: Blob | string | null, name = 'manifest.json', fields: Record<string, string> = {}) {
  const form = new FormData();
  if (file !== null) form.set('file', typeof file === 'string' ? new Blob([file]) : file, name);
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return POST(new Request('http://localhost/api/admin/onboarding/manifest', { method: 'POST', body: form }));
}

/** What the started drafts were handed, once startOrgConfigDraft ran the upload's parse as it does. */
let started: UploadedManifest[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  signIn('admin@acme.com');
  vi.mocked(isWarehouseConfigured).mockResolvedValue(true);
  vi.mocked(getLatestOrgConfigVersion).mockResolvedValue({ version: 4 } as never);
  vi.mocked(getRunningDraftId).mockResolvedValue(null);
  started = [];
  vi.mocked(startOrgConfigDraft).mockImplementation(async (_actor, _kind, prepare) => {
    const upload = await prepare?.();
    if (upload) started.push(upload);
    return { started: true, id: 'd-1' };
  });
});

describe('POST /api/admin/onboarding/manifest', () => {
  it('refuses a cross-site upload before anything else, since the proxy skips this path', async () => {
    const form = new FormData();
    form.set('file', new Blob([JSON_TEXT]), 'manifest.json');
    const request = new Request('https://q.example/api/admin/onboarding/manifest', {
      method: 'POST',
      body: form,
      headers: { cookie: '__Secure-authjs.session-token=s', origin: 'https://evil.q.example', 'sec-fetch-site': 'same-site' },
    });
    const response = await POST(request);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Cross-site request refused' });
    expect(auth).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
  });

  it('takes a same-origin upload', async () => {
    const form = new FormData();
    form.set('file', new Blob([JSON_TEXT]), 'manifest.json');
    const request = new Request('https://q.example/api/admin/onboarding/manifest', { method: 'POST', body: form, headers: { origin: 'https://q.example', host: 'q.example' } });
    expect((await POST(request)).status).toBe(202);
  });

  it('returns 401 signed out and 403 for non-admins, reading nothing', async () => {
    signIn(null);
    expect((await upload(JSON_TEXT)).status).toBe(401);
    signIn('user@acme.com');
    expect((await upload(JSON_TEXT)).status).toBe(403);
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
  });

  it('starts a refresh from the parsed manifest, keeping only its name and size', async () => {
    const response = await upload(JSON_TEXT);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ id: 'd-1', kind: 'refresh' });
    const [actor, kind] = vi.mocked(startOrgConfigDraft).mock.calls[0];
    expect(actor).toEqual({ email: 'admin@acme.com', profileId: 'p-1', orgId: SINGLE_ORG_ID });
    expect(kind).toBe('refresh');
    expect(started[0].from).toEqual({ from: 'upload', name: 'manifest.json', bytes: JSON_TEXT.length });
    expect(started[0].manifest.models.map((m) => m.name)).toContain('fct_orders');
  });

  it('reads a gzipped manifest', async () => {
    const gz = gzipSync(JSON_TEXT);
    expect((await upload(new Blob([gz]), 'manifest.json.gz')).status).toBe(202);
    expect(started[0].manifest.metrics.map((m) => m.name)).toEqual(['gross_revenue', 'rental_hours']);
  });

  it('starts an onboarding draft when nothing is saved yet, and refuses a refresh then', async () => {
    vi.mocked(getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await upload(JSON_TEXT)).json()).toEqual({ id: 'd-1', kind: 'onboarding' });
    const refused = await upload(JSON_TEXT, 'manifest.json', { kind: 'refresh' });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/^Nothing is saved yet to refresh/);
  });

  it('takes an explicit kind', async () => {
    await upload(JSON_TEXT, 'manifest.json', { kind: 'onboarding' });
    expect(vi.mocked(startOrgConfigDraft).mock.calls[0][1]).toBe('onboarding');
    expect((await upload(JSON_TEXT, 'manifest.json', { kind: 'full' })).status).toBe(400);
  });

  it.each([
    ['not JSON', '{"nodes": ', 'Not a dbt manifest: not valid JSON'],
    ['JSON without nodes', '{"version": 2}', 'Not a dbt manifest: no "nodes" map'],
    ['a corrupt gzip', new Blob([gzipSync(JSON_TEXT).subarray(0, 40)]), 'Not a dbt manifest: not a valid .gz file'],
  ])('refuses a file that is %s', async (_name, text: Blob | string, error) => {
    const response = await upload(text);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(error);
    expect(started).toEqual([]);
  });

  it('parses the manifest only once its draft is claimed', async () => {
    vi.mocked(startOrgConfigDraft).mockResolvedValue({ started: false, runningId: 'd-0' });
    // Not JSON: parsing it would answer 400, not 409.
    expect((await upload('{"nodes": ')).status).toBe(409);
  });

  it('answers a running draft without reading the body', async () => {
    vi.mocked(getRunningDraftId).mockResolvedValue('d-0');
    const request = new Request('http://localhost/api/admin/onboarding/manifest', { method: 'POST', body: JSON_TEXT });
    const response = await POST(request);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'A draft is already running.', id: 'd-0' });
    expect(request.bodyUsed).toBe(false);
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
  });

  it('refuses a missing or empty file and a body that is not multipart', async () => {
    expect((await upload(null)).status).toBe(400);
    expect((await upload('')).status).toBe(400);
    const notForm = await POST(new Request('http://localhost/api/admin/onboarding/manifest', { method: 'POST', body: JSON_TEXT, headers: { 'Content-Type': 'application/json' } }));
    expect(notForm.status).toBe(400);
  });

  it('refuses a body over the cap, by its Content-Length or as it is read', async () => {
    const declared = await POST(new Request('http://localhost/api/admin/onboarding/manifest', { method: 'POST', headers: { 'Content-Length': String(10 * 1024 * 1024) } }));
    expect(declared.status).toBe(413);
    const big = await upload('x'.repeat(100 * 1024));
    expect(big.status).toBe(413);
    expect((await big.json()).error).toBe('The manifest must be 0.0625 MB or smaller');
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
  });

  it('refuses without a warehouse, and while a draft runs', async () => {
    vi.mocked(isWarehouseConfigured).mockResolvedValue(false);
    const none = await upload(JSON_TEXT);
    expect(none.status).toBe(409);
    expect((await none.json()).error).toMatch(/Settings → Databases/);
    vi.mocked(isWarehouseConfigured).mockResolvedValue(true);
    vi.mocked(startOrgConfigDraft).mockResolvedValue({ started: false, runningId: 'd-0' });
    const running = await upload(JSON_TEXT);
    expect(running.status).toBe(409);
    expect(await running.json()).toEqual({ error: 'A draft is already running.', id: 'd-0' });
  });
});
