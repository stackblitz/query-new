import { NextResponse } from 'next/server';
import { consumerDomainSaveRefusal } from '@/lib/auth/consumer-email-domains';
import { requireAdmin } from '@/lib/auth/require-admin';
import { diffOrgConfigFiles } from '@/lib/org-config/diff';
import { checkRestore } from '@/lib/org-config/restore';
import { getLatestOrgConfigVersion, getOrgConfigVersion, getPreviousOrgConfigVersion, type OrgConfigVersionRow } from '@/lib/org-config/store';
import { redactUrlCredentials } from '@/lib/org-config/redact-url-credentials';

// Settings → Admin → Config history: one version's changes, file by file,
// against the version before it (?against=previous, the default) or the
// current one (?against=current), and whether it can be restored. Admin-only,
// checked on the real session email (impersonation doesn't apply).

function meta(row: OrgConfigVersionRow) {
  return { version: row.version, createdAt: row.createdAt, createdBy: row.createdBy, note: row.note, schemaVersion: row.schemaVersion };
}

export async function GET(request: Request, { params }: { params: Promise<{ version: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const { version: param } = await params;
  const version = Number(param);
  const against = new URL(request.url).searchParams.get('against') ?? 'previous';
  if (!Number.isSafeInteger(version) || version < 1 || (against !== 'previous' && against !== 'current')) {
    return NextResponse.json({ error: 'Expected a version number and ?against=previous or ?against=current' }, { status: 400 });
  }

  const [row, latest] = await Promise.all([getOrgConfigVersion(orgId, version), getLatestOrgConfigVersion(orgId)]);
  if (!row || !latest) return NextResponse.json({ error: `Version ${version} not found` }, { status: 404 });

  // The org's version before this one; its first is compared with nothing.
  const base = against === 'current' ? latest : await getPreviousOrgConfigVersion(orgId, version);
  // From base to this version: against the current one, what restoring it would change.
  // Without the credentials a URL in a version saved before they were refused may hold.
  const redacted = (r: OrgConfigVersionRow) => ({ ...r, orgYaml: redactUrlCredentials(r.orgYaml) });
  const files = diffOrgConfigFiles(base && redacted(base), redacted(row));

  const check = checkRestore(row, latest);
  // Restoring a sign-in change that allows these needs the admin's confirmation, as the restore route checks.
  const consumerDomains = check.ok && check.changesSignIn
    ? (consumerDomainSaveRefusal(check.signIn.org.allowedEmailDomains, { alreadyAllowed: check.allowedNow })?.consumerDomains ?? [])
    : [];
  return NextResponse.json({
    version: meta(row),
    against: base && meta(base),
    latestVersion: latest.version,
    files,
    restore: check.ok
      ? { ok: true, changesSignIn: check.changesSignIn, consumerDomains }
      : { ok: false, reason: check.reason, message: check.message, issues: check.issues },
  });
}
