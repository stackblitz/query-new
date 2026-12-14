import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { CROSS_SITE_REFUSED, isSameOriginRequest } from '@/lib/http/same-origin';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { MANIFEST_UPLOAD_MAX_BYTES, ManifestTooLargeError, manifestText, parseDbtManifest } from '@/lib/onboarding/dbt-manifest';
import { startOrgConfigDraft } from '@/lib/onboarding/run';
import { getRunningDraftId } from '@/lib/onboarding/store';
import type { DraftKind } from '@/lib/onboarding/types';
import { cappedStream } from '@/lib/read-capped';
import { isWarehouseConfigured } from '@/lib/warehouse/adapters/snowflake/resolve';

// A dbt manifest uploaded for the drafter, for orgs whose dbt repo
// isn't connected or doesn't commit target/. It is parsed in this request and
// handed to the draft it starts; neither the file nor its text is stored, only
// its name and size (the draft's source). Admin-only. src/proxy.ts skips this
// path: the proxy buffers at most 10 MB of a body, which would cut a larger
// manifest short, so this route makes the proxy's cross-site check itself.

// Room for the multipart boundary and headers around the file.
const MULTIPART_OVERHEAD_BYTES = 16 * 1024;
const TOO_LARGE = `The manifest must be ${MANIFEST_UPLOAD_MAX_BYTES / 1024 / 1024} MB or smaller`;
const RUNNING = 'A draft is already running.';

/** An upload refused once its draft was claimed: the draft fails with this message, the request with this status. */
class UploadRefused extends Error {
  constructor(readonly status: 400 | 413, message: string) {
    super(message);
  }
}

async function readManifest(file: File) {
  try {
    // JSON.parse is synchronous: at the 64 MB cap it holds the event loop for a few hundred ms
    // (~0.2-0.35 s measured locally). Uploads are parsed one at a time (see POST), so that is the worst case.
    return parseDbtManifest(await manifestText(file));
  } catch (error) {
    if (error instanceof ManifestTooLargeError) throw new UploadRefused(413, error.message);
    const reason = error instanceof SyntaxError ? 'not valid JSON' : (error instanceof Error ? error.message : String(error)).replace(/^Not a dbt manifest: /, '');
    throw new UploadRefused(400, `Not a dbt manifest: ${reason}`);
  }
}

/**
 * Starts a draft from the uploaded manifest (multipart field `file`:
 * manifest.json, or gzipped) and returns its id (202). Field `kind`
 * (optional): 'refresh' or 'onboarding'; unset, a refresh once a config is
 * saved and an onboarding draft before.
 */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: CROSS_SITE_REFUSED }, { status: 403 });
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const limit = MANIFEST_UPLOAD_MAX_BYTES + MULTIPART_OVERHEAD_BYTES;
  if (Number(request.headers.get('content-length')) > limit) return NextResponse.json({ error: TOO_LARGE }, { status: 413 });
  // Not reading the body while a draft runs; startOrgConfigDraft is the check that holds under a race.
  const runningId = await getRunningDraftId(orgId);
  if (runningId) return NextResponse.json({ error: RUNNING, id: runningId }, { status: 409 });
  // Streamed into formData() rather than buffered first: the file is the one copy of the body held.
  const { body, exceeded } = cappedStream(request, limit);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { 'Content-Type': request.headers.get('content-type') ?? '' } }).formData();
  } catch {
    if (exceeded()) return NextResponse.json({ error: TOO_LARGE }, { status: 413 });
    return NextResponse.json({ error: 'Expected multipart form data' }, { status: 400 });
  }
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return NextResponse.json({ error: 'Choose a manifest.json (or manifest.json.gz) to upload' }, { status: 400 });
  }
  if (file.size > MANIFEST_UPLOAD_MAX_BYTES) return NextResponse.json({ error: TOO_LARGE }, { status: 413 });
  const kindField = form.get('kind');
  if (kindField !== null && kindField !== 'refresh' && kindField !== 'onboarding') {
    return NextResponse.json({ error: 'kind must be "refresh" or "onboarding"' }, { status: 400 });
  }

  if (!(await isWarehouseConfigured(orgId))) {
    return NextResponse.json({ error: 'No warehouse is configured. Set one up in Settings → Databases first.' }, { status: 409 });
  }
  const stored = await getLatestOrgConfigVersion(orgId);
  const kind: DraftKind = (kindField as DraftKind | null) ?? (stored ? 'refresh' : 'onboarding');
  if (kind === 'refresh' && !stored) {
    return NextResponse.json({ error: 'Nothing is saved yet to refresh. Draft the first org config instead.' }, { status: 409 });
  }
  let result;
  try {
    // Parsed once the draft is claimed, so concurrent uploads are parsed one at a time.
    result = await startOrgConfigDraft({ email: admin.email, profileId: admin.profileId, orgId }, kind, async () => ({
      manifest: await readManifest(file),
      from: { from: 'upload', name: file.name.slice(0, 200), bytes: file.size },
    }));
  } catch (error) {
    if (error instanceof UploadRefused) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
  if (!result.started) return NextResponse.json({ error: RUNNING, id: result.runningId }, { status: 409 });
  return NextResponse.json({ id: result.id, kind }, { status: 202 });
}
