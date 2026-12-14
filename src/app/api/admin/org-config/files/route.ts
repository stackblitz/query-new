import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { CONFIG_FILE_KEYS, CONFIG_FILE_MAX_CHARS, CONFIG_FILE_NAMES } from '@/lib/org-config/config-files';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { redactUrlCredentials } from '@/lib/org-config/redact-url-credentials';

// Settings → Admin → Config files: GET reads the latest version's files
// with what the page needs to edit them; PUT ./[file] saves one, POST
// ../validate checks one. Admin-only, checked on the real session email: the
// files go into every agent prompt and decide who may sign in.
//
// Not the export (GET ..): its body is meant to be PUT back as it is, so it
// can't carry fields the import would refuse.

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const row = await getLatestOrgConfigVersion(orgId);
  return NextResponse.json({
    // Keys the page's local drafts, so one org's draft never shows in another.
    orgId,
    // The signed-in admin's profile id, likewise: a shared browser keeps each admin's drafts apart.
    userId: admin.profileId,
    version: row?.version ?? null,
    createdAt: row?.createdAt ?? null,
    createdBy: row?.createdBy ?? null,
    // Saving makes the latest version an admin's, which stops the
    // deployment's pack from updating the config on later deploys.
    packManaged: row?.createdBy === PACK_ACTOR,
    // Saved by a newer build: this one refuses to save over it.
    newerSchema: row ? row.schemaVersion > ORG_CONFIG_SCHEMA_VERSION : false,
    // Credentials a URL holds in a version saved before they were refused aren't shown; saving the file drops them.
    files: Object.fromEntries(CONFIG_FILE_NAMES.map((file) => [file, file === 'org.yaml' ? redactUrlCredentials(row?.orgYaml ?? '') : (row?.[CONFIG_FILE_KEYS[file]] ?? '')])),
    maxChars: CONFIG_FILE_MAX_CHARS,
  });
}
