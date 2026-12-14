import { NextResponse } from 'next/server';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/require-admin';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { CONFIG_FILE_MAX_CHARS } from '@/lib/org-config/config-files';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import { applySemanticEdit, SemanticEditSchema, semanticItems, semanticSections } from '@/lib/org-config/semantic-form';
import { getLatestOrgConfigVersion, saveOrgConfigIfLatest } from '@/lib/org-config/store';
import { OrgYamlEditError } from '@/lib/org-config/warehouse-form';
import { storedConnections } from '../databases/shared';

// Settings → Admin → Semantic layer: GET lists semantic.yaml's
// items (cubes, metrics, routing rules, glossary, ...) and sections
// (compositeGuidance and the lists of strings); PUT makes one item's or
// section's edit and saves it as the next version. Admin-only, checked on the real session email: the
// semantic layer goes into every agent prompt. GET also lists org.yaml's
// connections, which an entry's connection picks from.
//
// Only semantic.yaml changes, so the import's other checks (sign-in lockout,
// LLM settings) have nothing to look at: strict validation of the whole
// config is the check, as for the knowledge editor.

const SaveBodySchema = z.strictObject({
  /** The version the page loaded; the save is refused if another one landed since. */
  expectedVersion: z.number().int().positive(),
  edit: SemanticEditSchema,
});

function staleVersion(latest: number | null) {
  return NextResponse.json(
    { error: `Someone saved the org config since you opened it (it is now version ${latest}). Reload to see their changes; your edit was not saved.`, version: latest },
    { status: 409 },
  );
}

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const row = await getLatestOrgConfigVersion(orgId);
  if (!row) return NextResponse.json({ version: null, packManaged: false, items: semanticItems(''), sections: semanticSections(''), connections: [] });
  try {
    // Ids, names and engines only: a connection's settings stay on the Databases page. Unreadable ones read as none, so the field is hidden and the stored values kept.
    const connections = storedConnections(row).connections.map(({ id, label, type }) => ({ id, label, type }));
    // Saving over the pack's version stops the pack from updating the config on later deploys.
    return NextResponse.json({
      version: row.version,
      packManaged: row.createdBy === PACK_ACTOR,
      items: semanticItems(row.semanticYaml),
      sections: semanticSections(row.semanticYaml),
      connections,
    });
  } catch (err) {
    if (err instanceof OrgYamlEditError) return NextResponse.json({ error: err.message }, { status: 409 });
    throw err;
  }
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
  const body = SaveBodySchema.safeParse(raw);
  if (!body.success) {
    return NextResponse.json(
      { error: 'Invalid request body', issues: body.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      { status: 400 },
    );
  }

  const latest = await getLatestOrgConfigVersion(orgId);
  if (!latest) {
    return NextResponse.json({ error: 'No org config is saved yet. Draft or import one before editing its semantic layer.' }, { status: 409 });
  }
  if (latest.version !== body.data.expectedVersion) return staleVersion(latest.version);
  // Its other files are in a shape this build may not know; re-saving them
  // would stamp them with this build's (older) schema version.
  if (latest.schemaVersion > ORG_CONFIG_SCHEMA_VERSION) {
    return NextResponse.json({ error: `Org config version ${latest.version} was saved by a newer version of the app. Edit it there.` }, { status: 409 });
  }

  let semanticYaml: string;
  try {
    semanticYaml = applySemanticEdit(latest.semanticYaml, body.data.edit);
  } catch (err) {
    if (err instanceof OrgYamlEditError) return NextResponse.json({ error: err.message }, { status: 400 });
    throw err;
  }
  // As the Config files page refuses a semantic.yaml over its bound.
  const max = CONFIG_FILE_MAX_CHARS['semantic.yaml'];
  if (semanticYaml.length > max) {
    return NextResponse.json({ error: `semantic.yaml would be ${semanticYaml.length.toLocaleString('en-US')} characters; the limit is ${max.toLocaleString('en-US')}` }, { status: 413 });
  }
  const files = { orgYaml: latest.orgYaml, semanticYaml, knowledgeMd: latest.knowledgeMd };
  try {
    parseOrgConfigFiles(files);
  } catch (err) {
    if (err instanceof OrgConfigError) return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    throw err;
  }
  if (semanticYaml === latest.semanticYaml) return NextResponse.json({ error: `Nothing to save: the ${'section' in body.data.edit ? 'section' : 'item'} is unchanged.` }, { status: 400 });

  // Read back before saving: an edit this page couldn't then list is refused, not saved and answered with a 500.
  let read: { items: ReturnType<typeof semanticItems>; sections: ReturnType<typeof semanticSections> };
  try {
    read = { items: semanticItems(semanticYaml), sections: semanticSections(semanticYaml) };
  } catch (err) {
    return NextResponse.json({ error: `The edit can't be shown here once saved (${err instanceof Error ? err.message : String(err)}); it was not saved` }, { status: 400 });
  }

  let saved: Awaited<ReturnType<typeof saveOrgConfigIfLatest>>;
  try {
    // The save refuses what parseOrgConfigFiles doesn't check (outbound hosts, env refs): the same 400.
    saved = await saveOrgConfigIfLatest(orgId, { ...files, actor: admin.email, note: 'Edited the semantic layer in Settings' }, latest.version);
  } catch (err) {
    if (err instanceof OrgConfigError) return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    throw err;
  }
  if (!saved) return staleVersion((await getLatestOrgConfigVersion(orgId))?.version ?? null);
  await recordAuditEventBestEffort({ orgId, actorEmail: admin.email, action: 'semantic_layer.update', target: null, metadata: { version: saved.version } });
  return NextResponse.json({ version: saved.version, ...read });
}
