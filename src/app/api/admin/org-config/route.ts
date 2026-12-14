import { NextResponse } from 'next/server';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { invalidateAuthSettingsCache } from '@/lib/auth/config';
import { requireAdmin } from '@/lib/auth/require-admin';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import { IMPORT_CONFIRM_WORDING, orgYamlSaveRefusal } from '@/lib/org-config/org-yaml-checks';
import { redactUrlCredentials } from '@/lib/org-config/redact-url-credentials';
import { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } from '@/lib/org-config/store';

// Export (GET) and import (PUT) of the org config files. Admin-only, checked
// on the real session email (impersonation doesn't apply here).

const MAX_FILE_CHARS = 1_000_000;

const STALE = 'The org config was saved by someone else while this import was checked. Export it again and re-apply your changes.';

// Strict, so a typo'd file key ("orgYml") fails instead of saving that file
// as empty. The metadata keys GET adds are accepted so an export can be PUT
// back as-is. version, createdAt and createdBy describe the old version and
// are dropped; note is kept, so re-importing an export saves the old
// version's note on the new one unless the admin edits it first.
// allowSelfLockout confirms saving sign-in settings that don't admit the
// saving admin; allowOffHostKey confirms sending llm's API key to a new base
// URL off api.anthropic.com, api.openai.com, openrouter.ai and Bedrock; allowConsumerDomain confirms allowing
// a consumer email domain (gmail.com, ...), as Company & sign-in asks. None is
// part of the config, and none is stored.
const ImportBodySchema = z
  .strictObject({
    orgYaml: z.string().max(MAX_FILE_CHARS).optional(),
    semanticYaml: z.string().max(MAX_FILE_CHARS).optional(),
    knowledgeMd: z.string().max(MAX_FILE_CHARS).optional(),
    // Absent keeps the current evals.yaml: exports from before it existed don't carry it.
    evalsYaml: z.string().max(MAX_FILE_CHARS).optional(),
    note: z.string().max(1000).nullish(),
    version: z.number().int().positive().nullish(),
    createdAt: z.string().nullish(),
    createdBy: z.string().nullish(),
    allowSelfLockout: z.boolean().optional(),
    allowOffHostKey: z.boolean().optional(),
    allowConsumerDomain: z.boolean().optional(),
  })
  .transform(({ orgYaml, semanticYaml, knowledgeMd, evalsYaml, note, allowSelfLockout, allowOffHostKey, allowConsumerDomain }) => ({
    files: { orgYaml, semanticYaml, knowledgeMd, evalsYaml, note },
    allowSelfLockout: allowSelfLockout === true,
    allowOffHostKey: allowOffHostKey === true,
    allowConsumerDomain: allowConsumerDomain === true,
  }));

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const row = await getLatestOrgConfigVersion(orgId);
  if (!row) {
    return NextResponse.json({
      version: null,
      orgYaml: '',
      semanticYaml: '',
      knowledgeMd: '',
      evalsYaml: '',
      createdAt: null,
      createdBy: null,
      note: null,
    });
  }
  return NextResponse.json({
    version: row.version,
    // A version saved before URL credentials were refused may still hold some; PUT back, it saves without them.
    orgYaml: redactUrlCredentials(row.orgYaml),
    semanticYaml: row.semanticYaml,
    knowledgeMd: row.knowledgeMd,
    evalsYaml: row.evalsYaml,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    note: row.note,
  });
}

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
  const body = ImportBodySchema.safeParse(raw);
  if (!body.success) {
    return NextResponse.json(
      { error: 'Invalid request body', issues: body.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      { status: 400 },
    );
  }

  const email = admin.email;
  try {
    const config = parseOrgConfigFiles(body.data.files);
    const row = await getLatestOrgConfigVersion(orgId);
    const refusal = await orgYamlSaveRefusal({
      orgId,
      email,
      config,
      stored: row,
      confirmed: { allowSelfLockout: body.data.allowSelfLockout, allowConsumerDomain: body.data.allowConsumerDomain, allowOffHostKey: body.data.allowOffHostKey },
      howToConfirm: IMPORT_CONFIRM_WORDING,
    });
    if (refusal) {
      // The import's caller reads the request fields to send from the message.
      const { confirm: _confirm, status = 400, ...shown } = refusal;
      return NextResponse.json(shown, { status });
    }
    // Only over the version the checks above read: the consumer-domain and
    // off-host-key exemptions trust it, so a save that landed meanwhile is a conflict.
    const input = { ...body.data.files, actor: email };
    const saved = row ? await saveOrgConfigIfLatest(orgId, input, row.version) : await seedOrgConfigIfEmpty(orgId, input);
    if (!saved) return NextResponse.json({ error: STALE }, { status: 409 });
    invalidateAuthSettingsCache();
    await recordAuditEventBestEffort({ orgId, actorEmail: email, action: 'org_config.import', target: `v${saved.version}`, metadata: { previousVersion: row?.version ?? null } });
    return NextResponse.json(saved);
  } catch (err) {
    if (err instanceof OrgConfigError) {
      return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    }
    throw err;
  }
}
