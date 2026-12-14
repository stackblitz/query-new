import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { MAX_FONTS_PER_ORG } from '@/lib/fonts/types';

/**
 * Request-shape tests for `POST /api/fonts`: validation, sniffing, and what
 * reaches the database. The DB and auth are mocked — the real table is
 * exercised by the migration, not here.
 */

const insertedValues: unknown[] = [];
/** The org's font count, and the condition the count was taken with. */
const catalog = vi.hoisted(() => ({ count: 0, where: null as unknown }));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async (where: unknown) => ((catalog.where = where), [{ count: catalog.count }]) }) }),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        insertedValues.push(values);
        return {
          returning: async () => [
            {
              id: '11111111-1111-4111-8111-111111111111',
              family: values.family,
              style: values.style,
              weight: values.weight,
              fileName: values.fileName,
              mediaType: values.mediaType,
              byteSize: values.byteSize,
              uploadedBy: values.uploadedBy,
              createdAt: new Date('2026-09-22T00:00:00Z'),
            },
          ],
        };
      },
    }),
  },
}));

vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: 'user-1', email: 'test@example.com' })),
}));

vi.mock('@/lib/admin', () => ({ isAdmin: async () => false }));

const { POST } = await import('./route');
const { getAuthenticatedUser } = await import('@/lib/db/helpers');

/** A TTF header claiming zero tables — enough to be sniffed, nothing to parse. */
function fakeTtf(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(64);
  bytes[1] = 1; // 0x00010000
  return bytes;
}

function upload(
  file: { name: string; bytes: Uint8Array<ArrayBuffer>; type?: string } | null,
  fields: Record<string, string> = {},
): NextRequest {
  const form = new FormData();
  if (file) {
    form.append('file', new File([file.bytes], file.name, { type: file.type ?? 'font/ttf' }));
  }
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return new NextRequest('http://localhost/api/fonts', { method: 'POST', body: form });
}

beforeEach(() => {
  insertedValues.length = 0;
  catalog.count = 0;
  catalog.where = null;
  vi.mocked(getAuthenticatedUser).mockResolvedValue({
    id: 'user-1',
    email: 'test@example.com',
  } as Awaited<ReturnType<typeof getAuthenticatedUser>>);
});

describe('POST /api/fonts', () => {
  it('requires a signed-in user', async () => {
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce(null);
    const res = await POST(upload({ name: 'x.ttf', bytes: fakeTtf() }));
    expect(res.status).toBe(401);
    expect(insertedValues).toHaveLength(0);
  });

  it('rejects a missing file', async () => {
    const res = await POST(upload(null));
    expect(res.status).toBe(400);
  });

  it('rejects files that are not fonts, whatever their name or type claim', async () => {
    const res = await POST(
      upload({ name: 'Faustina.ttf', bytes: new TextEncoder().encode('<svg/>'), type: 'font/ttf' }),
    );
    expect(res.status).toBe(415);
    expect(insertedValues).toHaveLength(0);
  });

  it('rejects malformed WOFF tables before storage even with metadata overrides', async () => {
    const bytes = new Uint8Array(64);
    bytes.set([0x77, 0x4f, 0x46, 0x46]);
    const view = new DataView(bytes.buffer);
    view.setUint16(12, 1);
    bytes.set(new TextEncoder().encode('name'), 44);
    view.setUint32(48, 44); // Table overlaps its directory.
    view.setUint32(52, 20);
    view.setUint32(56, 20);
    const res = await POST(upload({ name: 'x.woff', bytes }, { family: 'Override' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid WOFF font' });
    expect(insertedValues).toHaveLength(0);
  });

  it('stores the sniffed media type and filename-derived metadata', async () => {
    const res = await POST(upload({ name: 'Faustina-Italic-VariableFont_wght.ttf', bytes: fakeTtf() }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.detected_from).toBe('filename');
    expect(body.font).toMatchObject({
      family: 'Faustina',
      style: 'italic',
      weight: '100 900',
      media_type: 'font/ttf',
      byte_size: 64,
      can_manage: true,
      uploaded_by: { id: 'user-1', email: 'test@example.com' },
    });
    expect(insertedValues[0]).toMatchObject({
      family: 'Faustina',
      style: 'italic',
      weight: '100 900',
      mediaType: 'font/ttf',
      uploadedBy: 'user-1',
    });
    expect(Buffer.isBuffer((insertedValues[0] as { data: unknown }).data)).toBe(true);
  });

  it('lets explicit fields override detection, and validates them', async () => {
    const ok = await POST(
      upload({ name: 'x.ttf', bytes: fakeTtf() }, { family: ' My  Serif ', style: 'italic', weight: '300 700' }),
    );
    expect(ok.status).toBe(201);
    expect((await ok.json()).font).toMatchObject({ family: 'My Serif', style: 'italic', weight: '300 700' });

    const badStyle = await POST(upload({ name: 'x.ttf', bytes: fakeTtf() }, { style: 'oblique' }));
    expect(badStyle.status).toBe(400);

    const badWeight = await POST(upload({ name: 'x.ttf', bytes: fakeTtf() }, { weight: 'bold' }));
    expect(badWeight.status).toBe(400);

    const badFamily = await POST(upload({ name: 'x.ttf', bytes: fakeTtf() }, { family: 'a"; }' }));
    expect(badFamily.status).toBe(400);
  });

  it('refuses an upload once the org has MAX_FONTS_PER_ORG fonts, before reading it', async () => {
    catalog.count = MAX_FONTS_PER_ORG;
    // Not even multipart: the cap answers first.
    const res = await POST(new NextRequest('http://localhost/api/fonts', { method: 'POST', body: 'x' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: `This workspace already has ${MAX_FONTS_PER_ORG} fonts. Delete one before uploading another.` });
    expect(insertedValues).toHaveLength(0);
    const counted = new PgDialect().sqlToQuery(catalog.where as SQL);
    expect(counted.sql).toBe('"app"."custom_fonts"."org_id" = $1');
  });

  it('still stores an upload one under the cap, in the org it counted', async () => {
    catalog.count = MAX_FONTS_PER_ORG - 1;
    expect((await POST(upload({ name: 'x.ttf', bytes: fakeTtf() }))).status).toBe(201);
    const counted = new PgDialect().sqlToQuery(catalog.where as SQL);
    expect(counted.params).toEqual([(insertedValues[0] as { orgId: string }).orgId]);
  });
});
