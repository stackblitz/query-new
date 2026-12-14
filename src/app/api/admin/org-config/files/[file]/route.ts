import { NextResponse } from 'next/server';
import { z } from 'zod';
import { invalidateAuthSettingsCache } from '@/lib/auth/config';
import { requireAdmin } from '@/lib/auth/require-admin';
import { CONFIG_FILE_KEYS, CONFIG_FILE_REQUEST_MAX_CHARS, isConfigFileName } from '@/lib/org-config/config-files';
import { saveCompanyFirst } from '@/lib/org-config/first-version';
import { orgYamlSaveRefusal, PAGE_CONFIRM_WORDING, type OrgYamlSaveRefusal } from '@/lib/org-config/org-yaml-checks';
import { saveOrgConfigFile } from '@/lib/org-config/save-file';

// PUT /api/admin/org-config/files/{org.yaml|semantic.yaml|knowledge.md|evals.yaml}:
// saves that one file as the next org config version; the others are kept as the
// latest version has them, never taken from the client. See
// src/lib/org-config/save-file.ts for how a version that landed meanwhile is
// handled (saved over when it left this file alone, a 409 conflict otherwise).
// Admin-only, checked on the real session email.

const SaveBodySchema = z.strictObject({
  content: z.string(),
  /** The version the edit was made on. */
  expectedVersion: z.number().int().positive(),
  note: z.string().trim().max(1000).optional(),
  // org.yaml only: the admin's confirmations past the import's checks (see org-yaml-checks.ts).
  allowSelfLockout: z.boolean().optional(),
  allowConsumerDomain: z.boolean().optional(),
  allowOffHostKey: z.boolean().optional(),
});

export async function PUT(request: Request, { params }: { params: Promise<{ file: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const { file } = await params;
  if (!isConfigFileName(file)) return NextResponse.json({ error: 'Unknown config file' }, { status: 404 });

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const body = SaveBodySchema.safeParse(raw);
  if (!body.success) {
    return NextResponse.json(
      { error: 'Invalid request body', issues: body.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      { status: 400 },
    );
  }
  const { content, expectedVersion, note, allowSelfLockout, allowConsumerDomain, allowOffHostKey } = body.data;
  const max = CONFIG_FILE_REQUEST_MAX_CHARS[file];
  if (content.length > max) {
    return NextResponse.json({ error: `${file} is ${content.length.toLocaleString('en-US')} characters; the limit is ${max.toLocaleString('en-US')}` }, { status: 413 });
  }

  const result = await saveOrgConfigFile(orgId, {
    file,
    content,
    expectedVersion,
    actor: admin.email,
    note: note || null,
    // org.yaml decides who may sign in and where the LLM key goes: the import's checks apply.
    check:
      file === 'org.yaml'
        ? (config, latest) =>
            orgYamlSaveRefusal({
              orgId,
              email: admin.email,
              config,
              stored: latest,
              confirmed: { allowSelfLockout, allowConsumerDomain, allowOffHostKey },
              howToConfirm: PAGE_CONFIRM_WORDING,
            })
        : undefined,
  });

  switch (result.kind) {
    case 'saved':
      if (file === 'org.yaml') invalidateAuthSettingsCache();
      return NextResponse.json({
        version: result.saved.version,
        createdAt: result.saved.createdAt,
        createdBy: result.saved.createdBy,
        rebasedFrom: result.rebasedFrom,
      });
    case 'no-config':
      return NextResponse.json({ error: saveCompanyFirst(`edit ${file} here`), reason: 'no-config' }, { status: 409 });
    case 'newer-schema':
      return NextResponse.json(
        { error: `Org config version ${result.version} was saved by a newer version of the app. Edit it there.`, reason: 'newer-schema', version: result.version },
        { status: 409 },
      );
    case 'conflict':
      return NextResponse.json(
        {
          error: `${file} was changed in version ${result.latest.version} since you started editing (version ${expectedVersion}). Your edit was not saved.`,
          reason: 'conflict',
          version: result.latest.version,
          createdBy: result.latest.createdBy,
          createdAt: result.latest.createdAt,
          // The file as it is now and as the edit started from (null: that version isn't this org's), for the page's diffs.
          theirs: result.latest[CONFIG_FILE_KEYS[file]],
          base: result.base,
        },
        { status: 409 },
      );
    case 'unchanged':
      return NextResponse.json({ error: `Nothing to save: ${file} is already this in version ${result.version}.`, reason: 'unchanged', version: result.version }, { status: 400 });
    case 'invalid':
      return NextResponse.json({ error: 'Invalid org config', issues: result.issues }, { status: 400 });
    case 'refused': {
      // Only org.yaml has a check: orgYamlSaveRefusal's.
      const { status = 400, ...refusal } = result.refusal as OrgYamlSaveRefusal;
      return NextResponse.json(refusal, { status });
    }
    case 'busy':
      return NextResponse.json(
        { error: 'Other saves kept landing while this one was checked. Try again.', reason: 'busy', version: result.version },
        { status: 409 },
      );
  }
}
