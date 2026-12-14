import { NextResponse } from 'next/server';
import { z } from 'zod';
import { consumerDomainSaveRefusal, initialEmailDomains } from '@/lib/auth/consumer-email-domains';
import { findSelfLockout } from '@/lib/auth/lockout';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/require-admin';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { OrgConfigError, parseOrgConfigFiles, readStoredOrgConfig } from '@/lib/org-config/loader';
import { signInOwnerRefusal } from '@/lib/org-config/org-yaml-checks';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import { resolveSecretRef } from '@/lib/org-config/secrets';
import { setSignInInOrgYaml, SignInFormSchema, signInFormFromSections, SignInYamlEditError, type SignInForm } from '@/lib/org-config/sign-in-form';
import { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } from '@/lib/org-config/store';
import { usesDeploymentSettings } from '@/lib/orgs/platform';

// Settings → Admin → Company & sign-in: read and save org.displayName,
// org.allowedEmailDomains and auth.providers alone. Admin-only, checked on the
// real session email (impersonation doesn't apply); a save that changes the
// domains or providers is an owner's (signInOwnerRefusal). Client secrets never pass
// through here: providers hold "secret:NAME" references, and the values are
// stored with PUT /api/admin/org-secrets/[name].
//
// A save applies to sign-in without a restart: it NOTIFYs every process, which
// drops the cached org config, and getAuthSettings() re-resolves whenever the
// sign-in sections it gets back are a new object (src/lib/auth/config.ts).
//
// With nothing stored this saves the install's first version: a new install's
// first admin (src/lib/auth/setup.ts) starts here, and the first stored
// sign-in policy has to say who may sign in. The other settings pages refuse
// until it exists (saveCompanyFirst).

const SaveBodySchema = z.strictObject({
  /** The version the form was loaded from (null = nothing was stored); the save is refused if anyone saved since. */
  expectedVersion: z.number().int().positive().nullable(),
  signIn: z.unknown(),
  /** Required to save a consumer email domain (gmail.com, ...): it admits anyone with an address there. */
  allowConsumerDomain: z.boolean().optional(),
});

const STALE = 'The org config was saved by someone else since you opened this page. Reload to see their changes.';

function issuesResponse(error: z.ZodError) {
  return NextResponse.json(
    { error: 'Invalid sign-in settings', issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
    { status: 400 },
  );
}

/**
 * The stored sign-in settings as the form edits them, the version they came
 * from (sent back on save) and whether that version is the deployment's pack
 * (saving makes it admin-owned). With nothing stored: the admin's own domain
 * and no providers, as a first version would start, but no domain when the
 * admin's is a consumer one (boss@gmail.com): saving that would admit every
 * Gmail user. Read from the latest row itself rather than
 * the cached config, so the settings and the version can't come from two
 * different saves; each section is still validated on its own. leftOut names
 * the stored sign-in methods a read leaves out (turnOffUnsafeSecretRefs in
 * src/lib/org-config/loader.ts): the form doesn't show them, so saving from it
 * removes them, and the admin is told so. deploymentSignIn says whether the
 * deployment's AUTH_* methods apply when none is listed: only for the
 * deployment's own org (envFallback in src/lib/auth/config.ts).
 */
export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const row = await getLatestOrgConfigVersion(orgId);
  let signIn: SignInForm | null = row ? null : { allowedEmailDomains: initialEmailDomains(admin.email), providers: [] };
  let error: string | null = null;
  const leftOut: string[] = [];
  if (row) {
    const onTurnedOff = (_file: string, path: string, reason: string) => {
      if (path.startsWith('auth.')) leftOut.push(`${path} ${reason}`);
    };
    const { org, auth: authSection } = readStoredOrgConfig(row, { onTurnedOff }).sections;
    if (org instanceof OrgConfigError) error = org.message;
    else if (authSection instanceof OrgConfigError) error = authSection.message;
    else signIn = signInFormFromSections({ org, auth: authSection });
  }
  return NextResponse.json({
    version: row?.version ?? null,
    packOwned: row?.createdBy === PACK_ACTOR,
    signIn,
    error,
    leftOut,
    deploymentSignIn: usesDeploymentSettings(orgId),
    email: admin.email,
  });
}

/**
 * Saves a new org config version whose org.yaml differs from the current one
 * only in the sign-in fields (comments and everything else kept), only if the
 * current version is still the one the form loaded, and only if the saving
 * admin could still sign in afterwards.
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
  const form = SignInFormSchema.safeParse(body.data.signIn);
  if (!form.success) return issuesResponse(form.error);
  const consumer = consumerDomainSaveRefusal(form.data.allowedEmailDomains, { allowConsumerDomain: body.data.allowConsumerDomain });
  if (consumer) {
    return NextResponse.json({ error: consumer.message, consumerDomains: consumer.consumerDomains }, { status: 400 });
  }

  const row = await getLatestOrgConfigVersion(orgId);
  if ((row?.version ?? null) !== body.data.expectedVersion) {
    return NextResponse.json({ error: STALE }, { status: 409 });
  }
  // The declared pack is the deployment org's (src/lib/orgs/platform.ts): another org's first save is its own.
  const pack = usesDeploymentSettings(orgId) ? process.env.ORG_CONFIG_PACK?.trim() : undefined;
  if (!row && pack) {
    // The declared pack is this install's config, and a pack bootstrap that
    // failed at start (src/instrumentation.ts only logs it) leaves the store
    // empty. A first version saved here would be admin-owned, and bootstrap
    // never seeds over one (src/lib/org-config/bootstrap.ts).
    return NextResponse.json(
      { error: `ORG_CONFIG_PACK=${pack} declares this install's org config, but it has not been seeded yet. Check the server log for the pack bootstrap error and restart.` },
      { status: 409 },
    );
  }
  if (row && row.schemaVersion !== ORG_CONFIG_SCHEMA_VERSION) {
    // Its file text is in another schema's shape; editing it here would save
    // that shape under this build's schema version.
    return NextResponse.json(
      { error: `The current org config was saved under schema ${row.schemaVersion}, and this build edits schema ${ORG_CONFIG_SCHEMA_VERSION}. Save it through the org config import instead.` },
      { status: 409 },
    );
  }

  let orgYaml: string;
  try {
    orgYaml = setSignInInOrgYaml(row?.orgYaml ?? '', form.data);
  } catch (err) {
    if (err instanceof SignInYamlEditError) return NextResponse.json({ error: err.message }, { status: 400 });
    throw err;
  }
  const files = { orgYaml, semanticYaml: row?.semanticYaml ?? '', knowledgeMd: row?.knowledgeMd ?? '' };

  try {
    // Strict, as on import: the whole config must validate, not just these fields.
    const config = parseOrgConfigFiles(files);
    const ownerOnly = await signInOwnerRefusal(orgId, admin.email, row, config);
    if (ownerOnly) return NextResponse.json({ error: ownerOnly }, { status: 403 });
    const lockout = await findSelfLockout(admin.email, { org: config.org.org, auth: config.org.auth }, process.env, (ref) => resolveSecretRef(ref, orgId), config.org.email, orgId);
    if (lockout) return NextResponse.json({ error: lockout }, { status: 400 });

    const input = { ...files, actor: admin.email, note: 'company & sign-in settings' };
    const saved = row ? await saveOrgConfigIfLatest(orgId, input, row.version) : await seedOrgConfigIfEmpty(orgId, input);
    if (!saved) return NextResponse.json({ error: STALE }, { status: 409 });
    await recordAuditEventBestEffort({ orgId, actorEmail: admin.email, action: 'sign_in_settings.update', target: null, metadata: { version: saved.version, allowedEmailDomains: config.org.org?.allowedEmailDomains ?? [] } });
    return NextResponse.json({ version: saved.version });
  } catch (err) {
    if (err instanceof OrgConfigError) {
      return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    }
    throw err;
  }
}
