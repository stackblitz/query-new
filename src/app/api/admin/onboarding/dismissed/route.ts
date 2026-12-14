import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/require-admin';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import { getLatestOrgConfigVersion, saveOrgConfigIfLatest } from '@/lib/org-config/store';
import { bringBackChanges, dismissedChanges } from '@/lib/onboarding/refresh';

// Settings → Draft org config → Dismissed proposals: GET lists the
// refresh proposals an admin left out when saving a refresh
// (org.yaml's onboarding.dismissedChanges); POST brings some back, saving the
// next version without them, so the next refresh proposes them again.
// Admin-only, checked on the real session email, in the admin's org.

/** The version the list was loaded from; refused if another one landed since. */
const expectedVersion = z.number().int().positive();

// `all` rather than every id: the stored list has no limit, the ids list does.
const BringBackBodySchema = z.union([
  z.strictObject({ expectedVersion, ids: z.array(z.string().min(1).max(1_000)).min(1).max(5_000) }),
  z.strictObject({ expectedVersion, all: z.literal(true) }),
]);

const STALE = 'The org config was saved by someone else since you opened this page. Reload to see their changes.';

/** What the page lists: the stored value of a dismissal is not shown. */
const listed = (orgYaml: string) => dismissedChanges(orgYaml).map(({ id, label }) => ({ id, label }));

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const row = await getLatestOrgConfigVersion(orgId);
  if (!row) return NextResponse.json({ version: null, dismissed: [] });
  return NextResponse.json({ version: row.version, dismissed: listed(row.orgYaml) });
}

export async function POST(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const body = BringBackBodySchema.safeParse(raw);
  if (!body.success) {
    return NextResponse.json(
      { error: 'Invalid request body', issues: body.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      { status: 400 },
    );
  }

  const latest = await getLatestOrgConfigVersion(orgId);
  if (!latest || latest.version !== body.data.expectedVersion) return NextResponse.json({ error: STALE }, { status: 409 });
  // Its files are in a shape this build may not know; re-saving them would stamp them with this build's schema version.
  if (latest.schemaVersion > ORG_CONFIG_SCHEMA_VERSION) {
    return NextResponse.json({ error: `Org config version ${latest.version} was saved by a newer version of the app. Bring these back there.` }, { status: 409 });
  }
  const dismissed = new Set(dismissedChanges(latest.orgYaml).map((d) => d.id));
  const ids = 'all' in body.data ? [...dismissed] : body.data.ids;
  if (ids.length === 0) return NextResponse.json({ error: 'Nothing is dismissed' }, { status: 400 });
  const unknown = ids.filter((id) => !dismissed.has(id));
  if (unknown.length > 0) return NextResponse.json({ error: `Not dismissed: ${unknown.join(', ')}` }, { status: 400 });

  const files = { orgYaml: bringBackChanges(latest.orgYaml, new Set(ids)), semanticYaml: latest.semanticYaml, knowledgeMd: latest.knowledgeMd };
  let saved: Awaited<ReturnType<typeof saveOrgConfigIfLatest>>;
  try {
    parseOrgConfigFiles(files);
    // The save refuses what parseOrgConfigFiles doesn't check (outbound hosts, env refs): the same 400.
    saved = await saveOrgConfigIfLatest(orgId, { ...files, actor: admin.email, note: 'brought back dismissed refresh proposals' }, latest.version);
  } catch (err) {
    if (err instanceof OrgConfigError) return NextResponse.json({ error: 'Invalid org config', issues: err.issues }, { status: 400 });
    throw err;
  }
  if (!saved) return NextResponse.json({ error: STALE }, { status: 409 });
  return NextResponse.json({ version: saved.version, dismissed: listed(files.orgYaml) });
}
