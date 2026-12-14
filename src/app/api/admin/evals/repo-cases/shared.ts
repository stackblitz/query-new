import { NextResponse } from 'next/server';
import type { RepoCatalog } from '@/lib/evals/catalog';
import { deploymentRepoCatalog } from '@/lib/evals/repo-cases';

// Shared by the repo eval case routes.

/**
 * The deployment pack's catalog for the admin's org, or the response to
 * return instead: 404 in any org but the deployment's (or with no pack or
 * catalog), 500 for an invalid catalog. Call after requireAdmin().
 */
export function repoCatalogOr404(orgId: string): RepoCatalog | NextResponse {
  let catalog: RepoCatalog | null;
  try {
    catalog = deploymentRepoCatalog(orgId);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
  return catalog ?? NextResponse.json({ error: 'Not found' }, { status: 404 });
}

export const STALE_CASE = 'The repo changed this case since you opened it; reload.';

/** The case id from the path, percent-decoded (a mirror's id has an "@"). */
export async function caseIdParam(params: Promise<{ caseId: string }>): Promise<string> {
  const { caseId } = await params;
  try {
    return decodeURIComponent(caseId);
  } catch {
    return caseId;
  }
}

export const caseNotFound = (pack: string, caseId: string) => NextResponse.json({ error: `No case ${caseId} in the ${pack} pack` }, { status: 404 });
