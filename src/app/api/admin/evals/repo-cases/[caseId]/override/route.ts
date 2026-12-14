import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { validateOverridePatch } from '@/lib/evals/override-schema';
import { discardEvalOverride, upsertEvalOverride } from '@/lib/evals/override-store';
import { overrideView } from '@/lib/evals/repo-cases';
import { caseIdParam, caseNotFound, repoCatalogOr404, STALE_CASE } from '../../shared';

// One repo eval case's override: PUT saves it, DELETE discards it.
// Admin-only, in the deployment's org only (shared.ts). The patch is checked
// against the case as the catalog has it (override-schema.ts).

const BodySchema = z.strictObject({
  /** Validated against the case by validateOverridePatch. */
  patch: z.unknown(),
  /** The case is off for runs. Required: a save that left it out would turn an off case back on. */
  disabled: z.boolean(),
  /** The case's catalog hash the editor loaded. */
  baseHash: z.string().min(1).max(64),
});

type Params = { params: Promise<{ caseId: string }> };

export async function PUT(request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const catalog = repoCatalogOr404(admin.orgId);
  if (catalog instanceof NextResponse) return catalog;
  const caseId = await caseIdParam(params);

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const body = BodySchema.safeParse(raw);
  if (!body.success) {
    return NextResponse.json(
      { error: 'Invalid request body', issues: body.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      { status: 400 },
    );
  }

  const entry = catalog.cases.find((c) => c.id === caseId);
  if (!entry) return caseNotFound(catalog.pack, caseId);
  if (body.data.baseHash !== entry.hash) return NextResponse.json({ error: STALE_CASE, hash: entry.hash }, { status: 409 });
  const valid = validateOverridePatch(entry, body.data.patch ?? {});
  if (!valid.ok) return NextResponse.json({ error: valid.error, ...(valid.issues && { issues: valid.issues }) }, { status: 400 });
  if (Object.keys(valid.patch).length === 0 && !body.data.disabled) {
    return NextResponse.json({ error: 'Nothing to save: no edited fields and the case is on. Discard the override instead.' }, { status: 400 });
  }

  const row = await upsertEvalOverride({
    orgId: admin.orgId,
    pack: catalog.pack,
    caseId,
    patch: valid.patch,
    disabled: body.data.disabled,
    baseHash: entry.hash,
    actorId: admin.profileId,
  });
  await recordAuditEventBestEffort({
    orgId: admin.orgId,
    actorEmail: admin.email,
    action: 'eval_override.save',
    target: caseId,
    metadata: { pack: catalog.pack, baseHash: entry.hash, fields: Object.keys(valid.patch), disabled: body.data.disabled },
  });
  return NextResponse.json({ override: overrideView({ ...row, updatedByEmail: admin.email }, entry) });
}

/** Discards the override; the case's own (or a gone case's) — the repo version runs. */
export async function DELETE(_request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const catalog = repoCatalogOr404(admin.orgId);
  if (catalog instanceof NextResponse) return catalog;
  const caseId = await caseIdParam(params);

  const row = await discardEvalOverride(admin.orgId, catalog.pack, caseId);
  if (!row) return NextResponse.json({ error: `No override of ${caseId}` }, { status: 404 });
  await recordAuditEventBestEffort({
    orgId: admin.orgId,
    actorEmail: admin.email,
    action: 'eval_override.discard',
    target: caseId,
    metadata: { pack: catalog.pack, baseHash: row.baseHash, fields: Object.keys(row.patch), disabled: row.disabled },
  });
  return NextResponse.json({ discarded: true });
}
