import { NextResponse } from 'next/server';
import { z } from 'zod';
import { mergeOrgRunLimits, readLimitsSection } from '@/lib/agent/org-run-limits';
import { runWithOrg } from '@/lib/db/org-context';
import { requirePlatformAdmin } from '@/lib/platform/admins';
import { PlatformLimitsSchema, readStoredOverrides, setPlatformLimitOverrides } from '@/lib/platform/limits';
import { getPlatformOrg } from '@/lib/platform/orgs';
import { mergeOrgWarehouseLimits } from '@/lib/warehouse/warehouse-limits';

// An org's limit overrides in the platform console. 404 for anyone
// but a platform admin; cross-site writes are refused by the proxy.

async function orgFor(params: Promise<{ id: string }>) {
  const { id } = await params;
  // guid, not uuid: SINGLE_ORG_ID (…0001) has no RFC version nibble, and z.uuid() rejects it.
  if (!z.guid().safeParse(id).success) return NextResponse.json({ error: 'Invalid org id' }, { status: 400 });
  const org = await getPlatformOrg(id);
  return org ?? NextResponse.json({ error: 'Organization not found' }, { status: 404 });
}

/**
 * The org's own `limits`, the overrides, and what applies. The overrides are
 * read fresh, not through the limit checks' cache: the editor saves back what
 * it shows, so a stale read would undo another admin's change. The org's
 * config is read in its own scope: nothing here binds one, and under
 * DB_RLS=enforce an unscoped read finds no config and caches that for the org.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin();
  if (admin instanceof NextResponse) return admin;
  const org = await orgFor(params);
  if (org instanceof NextResponse) return org;

  const [section, overrides] = await Promise.all([runWithOrg(org.id, () => readLimitsSection(org.id)), readStoredOverrides(org.id)]);
  return NextResponse.json({
    own: section ?? {},
    overrides,
    effective: {
      ...mergeOrgRunLimits(org.id, section, process.env, overrides),
      ...mergeOrgWarehouseLimits(org.id, section, process.env, overrides),
    },
  });
}

const BodySchema = z.strictObject({ limits: PlatformLimitsSchema });

/** Replaces the org's overrides; a key left out has none. Audited in the org. */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin();
  if (admin instanceof NextResponse) return admin;
  const org = await orgFor(params);
  if (org instanceof NextResponse) return org;

  const body = BodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid limits: each must be a whole number of at least 1' }, { status: 400 });

  const { after } = await setPlatformLimitOverrides(org.id, body.data.limits, admin.email);
  return NextResponse.json({ overrides: after });
}
