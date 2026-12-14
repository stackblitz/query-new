import { NextResponse } from 'next/server';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { invalidateAuthSettingsCache } from '@/lib/auth/config';
import { requireAdmin } from '@/lib/auth/require-admin';
import { OrgConfigError } from '@/lib/org-config/loader';
import { orgYamlSaveRefusal, PAGE_CONFIRM_WORDING } from '@/lib/org-config/org-yaml-checks';
import { checkRestore } from '@/lib/org-config/restore';
import { getLatestOrgConfigVersion, getOrgConfigVersion, saveOrgConfigIfLatest } from '@/lib/org-config/store';

// Settings → Admin → Config history: restore a version by saving its files
// again as a new version (history is append-only; nothing is deleted), noted
// "rollback to vN". Admin-only, checked on the real session email
// (impersonation doesn't apply). Like any admin save, the new version is
// admin-owned, so a deployment's pack stops re-syncing over it.

const BodySchema = z.strictObject({
  /** The latest version when the admin chose to restore; refused if anyone saved since. */
  expectedVersion: z.number().int().positive(),
  // The admin's confirmations past the org.yaml checks, as for a file save (see org-yaml-checks.ts).
  allowSelfLockout: z.boolean().optional(),
  allowConsumerDomain: z.boolean().optional(),
  allowOffHostKey: z.boolean().optional(),
});

const STALE = 'The org config was saved by someone else since you opened this page. Reload to see their changes.';

export async function POST(request: Request, { params }: { params: Promise<{ version: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;
  const { email } = admin;

  const { version: param } = await params;
  const version = Number(param);
  if (!Number.isSafeInteger(version) || version < 1) {
    return NextResponse.json({ error: 'Expected a version number' }, { status: 400 });
  }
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

  const [target, latest] = await Promise.all([getOrgConfigVersion(orgId, version), getLatestOrgConfigVersion(orgId)]);
  if (!target || !latest) return NextResponse.json({ error: `Version ${version} not found` }, { status: 404 });
  if (latest.version !== body.data.expectedVersion) return NextResponse.json({ error: STALE }, { status: 409 });

  const check = checkRestore(target, latest);
  if (!check.ok) {
    // A newer schema is a conflict with this build, not a bad request: another build can restore it.
    const status = check.reason === 'newer-schema' ? 409 : 400;
    return NextResponse.json({ error: check.message, reason: check.reason, issues: check.issues }, { status });
  }

  // The checks a file save of org.yaml runs, over the latest version (which the
  // save below must still be the latest). Like a save of the other files, a
  // restore that leaves org.yaml as it is skips them.
  if (check.files.orgYaml !== latest.orgYaml) {
    const { allowSelfLockout, allowConsumerDomain, allowOffHostKey } = body.data;
    const refusal = await orgYamlSaveRefusal({
      orgId,
      email,
      config: check.config,
      stored: latest,
      confirmed: { allowSelfLockout, allowConsumerDomain, allowOffHostKey },
      howToConfirm: PAGE_CONFIRM_WORDING,
    });
    if (refusal) {
      const { status = 400, ...shown } = refusal;
      return NextResponse.json(shown, { status });
    }
  }

  let saved: Awaited<ReturnType<typeof saveOrgConfigIfLatest>>;
  try {
    // checkRestore validates strictly; the save also refuses outbound hosts and env refs the org may not use.
    saved = await saveOrgConfigIfLatest(orgId, { ...check.files, actor: email, note: `rollback to v${version}` }, latest.version);
  } catch (err) {
    if (err instanceof OrgConfigError) return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    throw err;
  }
  if (!saved) return NextResponse.json({ error: STALE }, { status: 409 });
  invalidateAuthSettingsCache();
  await recordAuditEventBestEffort({ orgId, actorEmail: email, action: 'org_config.rollback', target: `v${saved.version}`, metadata: { restoredVersion: version, previousVersion: latest.version } });
  return NextResponse.json({ version: saved.version });
}
