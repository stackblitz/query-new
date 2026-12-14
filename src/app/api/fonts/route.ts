import { NextRequest, NextResponse } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { isAdmin } from '@/lib/admin';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { customFonts } from '@/lib/db/schema';
import { detectFontMediaType, detectFontMeta, InvalidWoffError } from '@/lib/fonts/parse';
import { listFonts, toFontSummary } from '@/lib/fonts/queries';
import {
  isFontStyle,
  MAX_FONT_BYTES,
  MAX_FONTS_PER_ORG,
  normalizeFontFamily,
  normalizeFontWeight,
} from '@/lib/fonts/types';

/** GET /api/fonts — the workspace's uploaded font catalog (metadata only). */
export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json({ fonts: await listFonts(user, await resolveOrgId(user)) });
}

/**
 * POST /api/fonts — upload one font file as `multipart/form-data`.
 *
 * Fields: `file` (required), and optional `family`, `style`, `weight` that
 * override what the file's own tables say. The container is sniffed from the
 * bytes, never trusted from the filename or Content-Type.
 *
 * This is a route handler rather than a server action on purpose: server
 * actions are capped at 2 MB in `next.config.ts`, and a font can exceed that.
 */
export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  // Before the upload is read: a full catalog shouldn't cost a 5 MB parse.
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(customFonts)
    .where(eq(customFonts.orgId, orgId));
  if (count >= MAX_FONTS_PER_ORG) {
    return NextResponse.json(
      { error: `This workspace already has ${MAX_FONTS_PER_ORG} fonts. Delete one before uploading another.` },
      { status: 409 },
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: 'Expected multipart form data' }, { status: 400 });
  }

  const file = form.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'Choose a font file to upload' }, { status: 400 });
  }
  if (file.size === 0) {
    return NextResponse.json({ error: 'The file is empty' }, { status: 400 });
  }
  if (file.size > MAX_FONT_BYTES) {
    return NextResponse.json(
      { error: `Fonts must be ${Math.round(MAX_FONT_BYTES / 1024 / 1024)} MB or smaller` },
      { status: 413 },
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const mediaType = detectFontMediaType(bytes);
  if (!mediaType) {
    return NextResponse.json(
      { error: 'That does not look like a font. Upload a .ttf, .otf, .woff or .woff2 file.' },
      { status: 415 },
    );
  }

  const fileName = (file.name || 'font').slice(0, 200);
  let detected;
  try {
    detected = detectFontMeta(bytes, fileName);
  } catch (error) {
    if (error instanceof InvalidWoffError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  const rawFamily = form.get('family');
  const familyResult = normalizeFontFamily(
    typeof rawFamily === 'string' && rawFamily.trim() ? rawFamily : detected.family,
  );
  if ('error' in familyResult) {
    return NextResponse.json({ error: familyResult.error }, { status: 400 });
  }

  const rawStyle = form.get('style');
  let style = detected.style;
  if (typeof rawStyle === 'string' && rawStyle) {
    if (!isFontStyle(rawStyle)) {
      return NextResponse.json({ error: 'Style must be "normal" or "italic"' }, { status: 400 });
    }
    style = rawStyle;
  }

  const rawWeight = form.get('weight');
  const weightResult = normalizeFontWeight(
    typeof rawWeight === 'string' && rawWeight.trim() ? rawWeight : detected.weight,
  );
  if ('error' in weightResult) {
    return NextResponse.json({ error: weightResult.error }, { status: 400 });
  }

  const [created] = await db
    .insert(customFonts)
    .values({
      family: familyResult.family,
      style,
      weight: weightResult.weight,
      fileName,
      mediaType,
      byteSize: bytes.byteLength,
      data: Buffer.from(bytes),
      uploadedBy: user.id,
      orgId,
    })
    .returning({
      id: customFonts.id,
      family: customFonts.family,
      style: customFonts.style,
      weight: customFonts.weight,
      fileName: customFonts.fileName,
      mediaType: customFonts.mediaType,
      byteSize: customFonts.byteSize,
      uploadedBy: customFonts.uploadedBy,
      createdAt: customFonts.createdAt,
    });

  return NextResponse.json(
    {
      font: toFontSummary({ ...created, uploaderEmail: user.email }, { id: user.id, isAdmin: await isAdmin(user.email, orgId) }),
      detected_from: detected.source,
    },
    { status: 201 },
  );
}
