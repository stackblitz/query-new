import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { listEvalOverrides } from '@/lib/evals/override-store';
import { repoCasesResponse } from '@/lib/evals/repo-cases';
import { repoCatalogOr404 } from './shared';

// Settings → Admin → Evals: the deployment pack's repo eval cases,
// from its committed catalog, each with the org's override and its state.
// Admin-only, and only in the deployment's own org: any other org gets a 404.

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const catalog = repoCatalogOr404(admin.orgId);
  if (catalog instanceof NextResponse) return catalog;
  return NextResponse.json(repoCasesResponse(catalog, await listEvalOverrides(admin.orgId, catalog.pack)));
}
