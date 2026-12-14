import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/** Brand image routes over a mocked store. The byte checks run for real. */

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
vi.mock('@/lib/org-config/brand-assets-store', () => ({
  getLatestBrandAsset: vi.fn(),
  saveBrandAsset: vi.fn(),
}));

const { GET, POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/brand-assets-store');

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]);

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const params = (kind: string) => ({ params: Promise.resolve({ kind }) });

function upload(bytes: Uint8Array<ArrayBuffer> | null, { name = 'logo.png', type = 'image/png' } = {}): Request {
  const body = new FormData();
  if (bytes) body.append('file', new File([bytes], name, { type }));
  return new Request('http://localhost/api/admin/brand-assets/logo', { method: 'POST', body });
}

function padded(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  bytes.set(PNG);
  return bytes;
}

beforeEach(() => {
  signIn('admin@acme.com');
  vi.mocked(store.getLatestBrandAsset).mockReset().mockResolvedValue(null);
  vi.mocked(store.saveBrandAsset).mockReset().mockImplementation(async (_orgId, input) => ({
    kind: input.kind,
    contentType: input.contentType,
    sha256: 'abc',
    byteSize: input.content.byteLength,
    createdBy: input.actor,
    createdAt: new Date('2026-11-02T00:00:00Z'),
  }));
});

describe('brand asset routes', () => {
  it.each([
    ['GET', () => GET(new Request('http://localhost/api/admin/brand-assets/logo'), params('logo'))],
    ['POST', () => POST(upload(PNG), params('logo'))],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('ann@acme.com');
    expect((await call()).status).toBe(403);
    expect(store.saveBrandAsset).not.toHaveBeenCalled();
    expect(store.getLatestBrandAsset).not.toHaveBeenCalled();
  });

  it('404s an unknown kind', async () => {
    expect((await POST(upload(PNG), params('banner'))).status).toBe(404);
    expect((await GET(new Request('http://localhost/x'), params('banner'))).status).toBe(404);
  });

  it('stores a PNG typed by its bytes, as the signed-in admin', async () => {
    // The browser's type and name don't count.
    const res = await POST(upload(PNG, { name: 'logo.svg', type: 'image/svg+xml' }), params('logo'));
    expect(res.status).toBe(201);
    expect(store.saveBrandAsset).toHaveBeenCalledWith(SINGLE_ORG_ID, { kind: 'logo', content: PNG, contentType: 'image/png', actor: 'admin@acme.com' });
    expect((await res.json()).asset).toMatchObject({ contentType: 'image/png', sha256: 'abc', byteSize: PNG.byteLength });
  });

  it('refuses SVG', async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = await POST(upload(svg, { name: 'logo.png', type: 'image/png' }), params('logo'));
    expect(res.status).toBe(415);
    expect((await res.json()).error).toMatch(/SVG/);
    expect(store.saveBrandAsset).not.toHaveBeenCalled();
  });

  it('caps the size per kind', async () => {
    expect((await POST(upload(padded(64 * 1024)), params('favicon'))).status).toBe(201);
    expect((await POST(upload(padded(64 * 1024 + 1)), params('favicon'))).status).toBe(413);
    expect((await POST(upload(padded(64 * 1024 + 1)), params('logo'))).status).toBe(201);
  });

  it('refuses a body declared too large before reading it', async () => {
    const request = new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'content-length': String(10 * 1024 * 1024), 'content-type': 'multipart/form-data; boundary=x' },
      body: 'irrelevant',
    });
    expect((await POST(request, params('logo'))).status).toBe(413);
    expect(request.bodyUsed).toBe(false);
  });

  it('stops reading a body without Content-Length once it passes the cap', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const request = new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: endless,
      duplex: 'half',
    } as RequestInit);
    expect((await POST(request, params('favicon'))).status).toBe(413);
    expect(pulled).toBeLessThan(5);
  });

  it('400s without a file or without multipart', async () => {
    expect((await POST(upload(null), params('logo'))).status).toBe(400);
    const json = new Request('http://localhost/x', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect((await POST(json, params('logo'))).status).toBe(400);
    expect(store.saveBrandAsset).not.toHaveBeenCalled();
  });

  it('GET returns the latest upload privately, with nosniff', async () => {
    expect((await GET(new Request('http://localhost/x'), params('favicon'))).status).toBe(404);
    vi.mocked(store.getLatestBrandAsset).mockResolvedValue({ contentType: 'image/png', sha256: 'abc', content: Buffer.from(PNG) });
    const res = await GET(new Request('http://localhost/x'), params('favicon'));
    expect(store.getLatestBrandAsset).toHaveBeenLastCalledWith(SINGLE_ORG_ID, 'favicon');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });
});
