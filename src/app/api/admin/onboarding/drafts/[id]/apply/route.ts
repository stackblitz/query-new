import { NextResponse } from 'next/server';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { invalidateAuthSettingsCache } from '@/lib/auth/config';
import { requireAdmin } from '@/lib/auth/require-admin';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import { signInOwnerRefusal } from '@/lib/org-config/org-yaml-checks';
import { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } from '@/lib/org-config/store';
import { parseReviewBody, reviewDraft, reviewRefresh } from '@/lib/onboarding/apply';
import { getDraft, markDraftApplied } from '@/lib/onboarding/store';

// Applies a reviewed draft: the accepted and edited sections and
// the company details become the next org config version, merged into the
// current one (or version 1 when nothing is stored), and the draft is marked
// applied. A refresh draft's accepted changes are written into the current
// config the same way. Admin-only, checked on the real session email.

const STALE = 'The org config was saved by someone else since you opened this review. Reload to see their changes.';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;
  const { email } = admin;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const { id } = await params;
  // Not a uuid would be a database error, not a 404.
  const draft = z.uuid().safeParse(id).success ? await getDraft(orgId, id) : null;
  if (!draft) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (draft.status !== 'ready') {
    return NextResponse.json({ error: `This draft is ${draft.status}; only a ready draft can be applied.` }, { status: 409 });
  }
  const parsed = parseReviewBody(draft, raw);
  if (!parsed.ok) return NextResponse.json({ error: 'Invalid request body', issues: parsed.issues }, { status: 400 });
  const { review } = parsed;

  const row = await getLatestOrgConfigVersion(orgId);
  if ((row?.version ?? null) !== review.body.expectedVersion) return NextResponse.json({ error: STALE }, { status: 409 });

  // A refresh needs a stored config, so expectedVersion (a positive number) matching means row is set.
  const outcome = review.kind === 'refresh' ? reviewRefresh(draft, row!, review.body) : await reviewDraft(draft, row, review.body, email);
  if (!outcome.ok) return NextResponse.json({ error: "The reviewed config can't be saved", issues: outcome.issues }, { status: 400 });
  if (!outcome.changed) {
    const error =
      review.kind === 'refresh'
        ? 'Nothing to save: every change is rejected or already in the config.'
        : 'Nothing to save: every section is rejected or unchanged, and so are the company details.';
    return NextResponse.json({ error }, { status: 400 });
  }

  try {
    // A draft's company details and sections can set the sign-in settings too.
    const ownerOnly = await signInOwnerRefusal(orgId, email, row, parseOrgConfigFiles(outcome.files));
    if (ownerOnly) return NextResponse.json({ error: ownerOnly }, { status: 403 });
    const input = { ...outcome.files, actor: email, note: review.kind === 'refresh' ? 'refresh draft applied' : 'onboarding draft applied' };
    // Under the save lock: refused (null) once anyone has saved since the review was loaded.
    const saved = row ? await saveOrgConfigIfLatest(orgId, input, row.version) : await seedOrgConfigIfEmpty(orgId, input);
    if (!saved) return NextResponse.json({ error: STALE }, { status: 409 });
    invalidateAuthSettingsCache();
    // Only the apply that won the save lock gets here: any other one for this draft was loaded against the same version.
    await markDraftApplied(orgId, draft.id);
    await recordAuditEventBestEffort({ orgId, actorEmail: email, action: 'org_config.draft_apply', target: draft.id, metadata: { kind: review.kind === 'refresh' ? 'refresh' : 'onboarding', version: saved.version } });
    return NextResponse.json({ version: saved.version });
  } catch (err) {
    // reviewDraft validated the same files; this is a backstop.
    if (err instanceof OrgConfigError) {
      return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    }
    throw err;
  }
}
