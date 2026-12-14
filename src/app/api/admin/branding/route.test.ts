import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/** Branding routes over a mocked store. The YAML edit and strict validation run for real. */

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
  saveOrgConfigIfLatest: vi.fn(),
}));
vi.mock('@/lib/org-config/brand-assets-store', () => ({ getLatestBrandAssetInfo: vi.fn() }));

const { GET, PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const assetStore = await import('@/lib/org-config/brand-assets-store');
const { PACK_ACTOR } = await import('@/lib/org-config/bootstrap');

const PACK_ORG_YAML = readFileSync(join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
const ACME_ORG_YAML = '# Acme\norg:\n  id: acme\n  displayName: Acme\nbranding:\n  productName: Acme Q # header\n  chartPalette: [red]\n';
const LOGO = { kind: 'logo' as const, contentType: 'image/png' as const, sha256: 'abc', byteSize: 10, createdBy: 'admin@acme.com', createdAt: new Date('2026-11-01T00:00:00Z') };

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function row(orgYaml: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'id',
    version: 4,
    orgYaml,
    semanticYaml: '',
    knowledgeMd: 'notes',
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@acme.com',
    note: null,
    ...overrides,
  };
}

function put(body: unknown): Request {
  return new Request('http://localhost/api/admin/branding', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) });
}

const form = (overrides: Record<string, unknown> = {}) => ({ productName: 'Acme Q', theme: { light: {}, dark: {} }, ...overrides });

function savedOrgYaml(): string {
  return vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].orgYaml ?? '';
}

beforeEach(() => {
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row(ACME_ORG_YAML));
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, _input, expected) => ({
    id: 'new',
    version: expected + 1,
    createdAt: new Date(),
    createdBy: 'admin@acme.com',
    note: null,
  }));
  vi.mocked(assetStore.getLatestBrandAssetInfo).mockReset().mockResolvedValue({});
  signIn('admin@acme.com');
});

describe('branding routes', () => {
  it.each([
    ['GET', () => GET()],
    ['PUT', () => PUT(put({ expectedVersion: 4, branding: form() }))],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('ann@acme.com');
    expect((await call()).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET returns the form, company name, version and latest images', async () => {
    vi.mocked(assetStore.getLatestBrandAssetInfo).mockResolvedValue({ logo: LOGO });
    const body = await (await GET()).json();
    expect(body).toMatchObject({
      version: 4,
      packOwned: false,
      companyName: 'Acme',
      error: null,
      branding: { productName: 'Acme Q', theme: { light: {}, dark: {} } },
      assets: { logo: { contentType: 'image/png', sha256: 'abc', byteSize: 10 }, favicon: null },
    });
  });

  it('GET with nothing stored', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(undefined as never);
    const body = await (await GET()).json();
    expect(body).toMatchObject({ version: null, branding: null, companyName: null, assets: { logo: null, favicon: null } });
  });

  it('PUT with nothing stored points to Company & sign-in', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const res = await PUT(put({ expectedVersion: 4, branding: form() }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('No org config is saved yet. Save Settings → Admin → Company & sign-in first, then edit branding here.');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET reports an invalid stored branding section without breaking the rest', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('org:\n  displayName: Acme\nbranding:\n  logoUrl: http://x.com/l.png\n'));
    const body = await (await GET()).json();
    expect(body.branding).toBeNull();
    expect(body.companyName).toBe('Acme');
    expect(body.error).toMatch(/logoUrl/);
  });

  it('GET marks a pack-seeded version as pack-owned', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_ORG_YAML, { createdBy: PACK_ACTOR }));
    const body = await (await GET()).json();
    expect(body.packOwned).toBe(true);
    expect(body.branding.productName).toBe(parseOrgConfigFiles({ orgYaml: PACK_ORG_YAML }).org.branding.productName);
  });

  it('PUT saves a new version against the loaded one, changing only branding', async () => {
    const res = await PUT(put({ expectedVersion: 4, branding: form({ productName: 'Acme Insights', theme: { light: { primary: '#0B5FFF' }, dark: {} } }) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 5 });
    const [orgId, input, expected] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(expected).toBe(4);
    expect(input).toMatchObject({ actor: 'admin@acme.com', semanticYaml: '', knowledgeMd: 'notes' });
    expect(input.orgYaml).toContain('# Acme');
    expect(input.orgYaml).toContain('productName: Acme Insights # header');
    expect(parseOrgConfigFiles({ orgYaml: input.orgYaml }).org).toMatchObject({
      org: { displayName: 'Acme' },
      branding: { chartPalette: ['red'], theme: { light: { primary: '#0B5FFF' } } },
    });
  });

  it('PUT names an uploaded image only once one exists', async () => {
    let res = await PUT(put({ expectedVersion: 4, branding: form({ logoUrl: 'asset:logo' }) }));
    expect(res.status).toBe(400);
    // The import and Config files refuse it with the same body (org-yaml-checks.ts).
    expect(await res.json()).toEqual({ error: 'Upload a logo before using an uploaded one.' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    vi.mocked(assetStore.getLatestBrandAssetInfo).mockResolvedValue({ logo: LOGO });
    res = await PUT(put({ expectedVersion: 4, branding: form({ logoUrl: 'asset:logo' }) }));
    expect(res.status).toBe(200);
    expect(savedOrgYaml()).toContain('logoUrl: asset:logo');
  });

  it.each([
    ['an http logo', { logoUrl: 'http://acme.com/logo.png' }, 'logoUrl'],
    ['the wrong asset', { faviconUrl: 'asset:logo' }, 'faviconUrl'],
    ['a theme value that loads a resource', { theme: { light: { primary: 'url(https://evil.example/x)' }, dark: {} } }, 'theme.light.primary'],
    ['a theme value that closes the rule', { theme: { light: {}, dark: { primary: 'red } body { color: red' } } }, 'theme.dark.primary'],
    ['an empty product name', { productName: '' }, 'productName'],
    ['a field the form does not edit', { fontFamily: 'serif' }, ''],
  ])('PUT refuses %s', async (_name, overrides, path) => {
    const res = await PUT(put({ expectedVersion: 4, branding: form(overrides) }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.issues.map((i: { path: string }) => i.path)).toContain(path);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT refuses a stale version, and a race lost at save time', async () => {
    let res = await PUT(put({ expectedVersion: 3, branding: form() }));
    expect(res.status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    res = await PUT(put({ expectedVersion: 4, branding: form({ productName: 'X' }) }));
    expect(res.status).toBe(409);
  });

  it('PUT refuses when nothing is stored, or under another schema version', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(undefined as never);
    expect((await PUT(put({ expectedVersion: 4, branding: form() }))).status).toBe(409);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(ACME_ORG_YAML, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION - 1 }));
    expect((await PUT(put({ expectedVersion: 4, branding: form() }))).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT edits a version saved under schema 1, as every stored version so far is (pack seeds too)', async () => {
    // Bumping ORG_CONFIG_SCHEMA_VERSION makes every admin editor refuse those
    // versions until they are re-imported; this fails first if one is bumped.
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_ORG_YAML, { createdBy: PACK_ACTOR, schemaVersion: 1 }));
    const current = (await (await GET()).json()).branding;
    expect((await PUT(put({ expectedVersion: 4, branding: { ...current, productName: 'Insights' } }))).status).toBe(200);
  });

  it('PUT refuses when another section is invalid: the whole config is validated strictly', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(ACME_ORG_YAML + 'llm:\n  provider: nope\n'));
    const res = await PUT(put({ expectedVersion: 4, branding: form({ productName: 'X' }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid org config');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT refuses a body that is not JSON or lacks the version', async () => {
    expect((await PUT(put('nope'))).status).toBe(400);
    expect((await PUT(put({ branding: form() }))).status).toBe(400);
  });

  it("PUT on a pack's org.yaml changes only the edited line", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_ORG_YAML, { createdBy: PACK_ACTOR }));
    const current = (await (await GET()).json()).branding;
    const res = await PUT(put({ expectedVersion: 4, branding: { ...current, productName: 'Insights' } }));
    expect(res.status).toBe(200);
    const before = PACK_ORG_YAML.split('\n');
    const changed = savedOrgYaml().split('\n').filter((line, i) => line !== before[i]);
    expect(changed).toEqual([expect.stringContaining('productName: Insights')]);
  });
});
