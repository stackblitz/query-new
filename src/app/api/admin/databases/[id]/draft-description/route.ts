import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { DescriptionDraftError, draftConnectionDescription } from '@/lib/onboarding/describe-connection';
import { NoWarehouseError } from '@/lib/onboarding/run';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { refused, storedConnections } from '../../shared';

// POST: Settings → Databases' "Draft from schema". Snapshots the
// saved connection `id` as the onboarding drafter does and returns a drafted
// description ({ description, tables, notes }) for the form to fill in. It
// stores nothing: the description is saved, if at all, by the form's PUT.
// Admin-only; one draft at a time per admin, since each signs in to the
// customer's database and makes an LLM call.

// The drafter's snapshot budget (5 min), then the LLM call (2 min).
export const maxDuration = 450;

type Params = { params: Promise<{ id: string }> };

declare global {
  var _descriptionDrafts: Set<string> | undefined;
}

const running = () => (globalThis._descriptionDrafts ??= new Set());

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

export async function POST(_request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId, email, profileId } = admin;
  const { id } = await params;

  const row = await getLatestOrgConfigVersion(orgId);
  const stored = row ? storedConnections(row) : null;
  if (stored?.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored?.connections.find((c) => c.id === id);
  if (!connection) return NextResponse.json({ error: `No connection "${id}"` }, { status: 404 });
  if (!connection.enabled) return refused(`"${connection.label}" is disabled. Enable it to draft its description from its schema.`, [], 409);

  if (running().has(email)) return refused('A description is already being drafted. Wait for it to finish.', [], 429);
  running().add(email);
  try {
    const draft = await draftConnectionDescription({ email, profileId, orgId }, { id, type: connection.type, label: connection.label });
    return NextResponse.json(draft);
  } catch (error) {
    if (error instanceof NoWarehouseError) return refused(error.message, [], 409);
    console.warn(`[databases] drafting the description of ${id} failed: ${message(error)}`);
    const reason = error instanceof DescriptionDraftError ? error.message : `The schema could not be read: ${message(error)}`;
    return refused(reason, [], 502);
  } finally {
    running().delete(email);
  }
}
