import { NextResponse } from 'next/server';
import { z } from 'zod';
import { initialEmailDomains } from '@/lib/auth/consumer-email-domains';
import { requireAdmin } from '@/lib/auth/require-admin';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { redactUrlCredentials } from '@/lib/org-config/redact-url-credentials';
import { changesFor, parseReviewBody, reviewDraft, reviewRefresh, sectionsFor } from '@/lib/onboarding/apply';
import { companyDetailsFrom } from '@/lib/onboarding/review';
import { getDraft } from '@/lib/onboarding/store';

// Reviewing a ready draft: GET loads its sections against the
// current config plus the company details (a refresh draft: its changes the
// config doesn't hold yet); POST validates a review without saving it
// (POST ./apply saves). Admin-only, checked on the real session email
// (impersonation doesn't apply).

const NOTHING_TO_REFRESH = 'Nothing is saved any more: a refresh needs the config it was drafted against.';

async function readyDraft(orgId: string, params: Promise<{ id: string }>) {
  const { id } = await params;
  // Not a uuid would be a database error, not a 404.
  const draft = z.uuid().safeParse(id).success ? await getDraft(orgId, id) : null;
  if (!draft) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (draft.status !== 'ready') {
    return NextResponse.json({ error: `This draft is ${draft.status}; only a ready draft can be reviewed.` }, { status: 409 });
  }
  return draft;
}

/**
 * The draft's sections (drafted and current text, guesses), the company
 * details the config sets today (with nothing stored, the admin's own domain
 * unless it's a consumer one),
 * the version to send back on apply, and whether that version is the pack's.
 * A refresh draft: its pending changes and the version it was drafted against.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;
  const draft = await readyDraft(orgId, params);
  if (draft instanceof NextResponse) return draft;

  const row = await getLatestOrgConfigVersion(orgId);
  if (draft.kind === 'refresh') {
    if (!row) return NextResponse.json({ error: NOTHING_TO_REFRESH }, { status: 409 });
    return NextResponse.json({ kind: 'refresh', version: row.version, baseVersion: draft.baseVersion, changes: changesFor(draft, row) });
  }
  return NextResponse.json({
    kind: 'onboarding',
    version: row?.version ?? null,
    packOwned: row?.createdBy === PACK_ACTOR,
    sections: sectionsFor(draft, row),
    details: row
      ? companyDetailsFrom(redactUrlCredentials(row.orgYaml))
      : { displayName: '', allowedEmailDomains: initialEmailDomains(admin.email), providers: [] },
  });
}

/** Validates a review as apply would (strict validation, self-lockout guard) without saving: { ok, issues }. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const draft = await readyDraft(orgId, params);
  if (draft instanceof NextResponse) return draft;
  const parsed = parseReviewBody(draft, raw);
  if (!parsed.ok) return NextResponse.json({ error: 'Invalid request body', issues: parsed.issues }, { status: 400 });

  const row = await getLatestOrgConfigVersion(orgId);
  const { review } = parsed;
  let outcome;
  if (review.kind === 'refresh') {
    if (!row) return NextResponse.json({ error: NOTHING_TO_REFRESH }, { status: 409 });
    outcome = reviewRefresh(draft, row, review.body);
  } else {
    outcome = await reviewDraft(draft, row, review.body, admin.email);
  }
  return NextResponse.json(outcome.ok ? { ok: true, issues: [], changed: outcome.changed } : { ok: false, issues: outcome.issues });
}
