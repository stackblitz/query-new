import { NextResponse } from 'next/server';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/require-admin';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { EmailFormSchema, emailSaveIssue, EmailYamlEditError, setEmailInOrgYaml } from '@/lib/org-config/email-form';
import { saveCompanyFirst } from '@/lib/org-config/first-version';
import { OrgConfigError, parseOrgConfigFiles, readStoredOrgConfig } from '@/lib/org-config/loader';
import { signInOwnerRefusal } from '@/lib/org-config/org-yaml-checks';
import { ORG_CONFIG_SCHEMA_VERSION, type EmailSection } from '@/lib/org-config/schema';
import { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } from '@/lib/org-config/store';
import { usesDeploymentSettings } from '@/lib/orgs/platform';

// Settings → Admin → Email: read and save org.yaml's `email` section alone.
// Admin-only, checked on the real session email (impersonation doesn't apply);
// a save that changes the section is an owner's (signInOwnerRefusal), as the
// sender delivers sign-in links. No credential passes through here: the Resend key and SMTP password are
// "secret:NAME" references, and the values are stored with
// PUT /api/admin/org-secrets/[name]. A save applies to the next email without a
// restart: it NOTIFYs every process, which drops the cached org config.
//
// With nothing stored, an org other than the deployment's saves its first
// version here: email-link sign-in can't be saved on Company & sign-in without
// a sender, and that org's sign-in never falls back to a stored policy's
// absence (envFallback in src/lib/auth/config.ts), so a first version holding
// only the sender changes nothing about who may sign in. The deployment's own
// org starts on Company & sign-in: its first version replaces the env and pack
// sign-in fallback.

const SaveBodySchema = z.strictObject({
  /** The version the form was loaded from (null = nothing was stored); the save is refused if anyone saved since. */
  expectedVersion: z.number().int().positive().nullable(),
  email: z.unknown(),
});

const STALE = 'The org config was saved by someone else since you opened this page. Reload to see their changes.';

function issuesResponse(error: z.ZodError) {
  return NextResponse.json(
    // Path and message only: zod's issue objects can carry the input.
    { error: 'Invalid email settings', issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
    { status: 400 },
  );
}

/**
 * The stored `email` section (null when none is saved, or when it doesn't
 * validate: `error` says why), the version it came from (sent back on save),
 * whether that version is the deployment's pack, and whether this org falls
 * back to the deployment's sender without one (`deploymentDefaults`). Read from
 * the latest row itself, so the section and the version come from one save.
 */
export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const row = await getLatestOrgConfigVersion(orgId);
  let email: EmailSection | null = null;
  let error: string | null = null;
  if (row) {
    const section = readStoredOrgConfig(row).sections.email;
    if (section instanceof OrgConfigError) error = section.message;
    else email = section ?? null;
  }
  return NextResponse.json({
    version: row?.version ?? null,
    packOwned: row?.createdBy === PACK_ACTOR,
    email,
    error,
    deploymentDefaults: usesDeploymentSettings(orgId),
  });
}

/**
 * Saves a new org config version whose org.yaml differs from the current one
 * only in the `email` section, only if the current version is still the one the
 * form loaded, its secrets exist, and the whole config still validates.
 */
export async function PUT(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const body = SaveBodySchema.safeParse(raw);
  if (!body.success) return issuesResponse(body.error);
  const form = EmailFormSchema.safeParse(body.data.email);
  if (!form.success) return issuesResponse(form.error);
  const row = await getLatestOrgConfigVersion(orgId);
  if (!row && usesDeploymentSettings(orgId)) {
    return NextResponse.json({ error: saveCompanyFirst('edit the email settings here') }, { status: 409 });
  }
  if ((row?.version ?? null) !== body.data.expectedVersion) {
    return NextResponse.json({ error: STALE }, { status: 409 });
  }
  if (row && row.schemaVersion !== ORG_CONFIG_SCHEMA_VERSION) {
    // Its file text is in another schema's shape; editing it here would save
    // that shape under this build's schema version.
    return NextResponse.json(
      { error: `The current org config was saved under schema ${row.schemaVersion}, and this build edits schema ${ORG_CONFIG_SCHEMA_VERSION}. Save it through the org config import instead.` },
      { status: 409 },
    );
  }

  const issue = await emailSaveIssue(orgId, form.data);
  if (issue) return NextResponse.json({ error: 'Invalid email settings', issues: [issue] }, { status: 400 });

  let orgYaml: string;
  try {
    orgYaml = setEmailInOrgYaml(row?.orgYaml ?? '', form.data);
  } catch (err) {
    if (err instanceof EmailYamlEditError) return NextResponse.json({ error: err.message }, { status: 400 });
    throw err;
  }
  const files = { orgYaml, semanticYaml: row?.semanticYaml ?? '', knowledgeMd: row?.knowledgeMd ?? '' };

  try {
    // Strict, as on import: the whole config must validate, not just this section.
    const config = parseOrgConfigFiles(files);
    const ownerOnly = await signInOwnerRefusal(orgId, admin.email, row, config);
    if (ownerOnly) return NextResponse.json({ error: ownerOnly }, { status: 403 });
    const input = { ...files, actor: admin.email, note: 'email settings' };
    const saved = row ? await saveOrgConfigIfLatest(orgId, input, row.version) : await seedOrgConfigIfEmpty(orgId, input);
    if (!saved) return NextResponse.json({ error: STALE }, { status: 409 });
    await recordAuditEventBestEffort({ orgId, actorEmail: admin.email, action: 'email_settings.update', target: null, metadata: { version: saved.version } });
    return NextResponse.json({ version: saved.version });
  } catch (err) {
    if (err instanceof OrgConfigError) {
      return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    }
    throw err;
  }
}
