import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { getOrgAccess } from '@/lib/admin';
import { recordAuditEvent, recordAuditEventBestEffort } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/require-admin';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { organizations } from '@/lib/db/schema';
import { ORG_EXPORT_FILE_LIMITS, ORG_EXPORT_FORMAT, ORG_EXPORT_RECORD_CAP, orgExportRecords, orgExportStream, tryLockOrgExport } from '@/lib/orgs/export';

/** Where a refused download sends the browser back to, with `?error=`. */
const ORG_EXPORT_PAGE = '/settings/admin/export';

/**
 * A refusal: JSON for a script, and for the page's download link (a browser
 * navigation) a redirect back to the page saying why, rather than a JSON file
 * saved as the download.
 */
function refuse(request: NextRequest, status: number, code: string, error: string): Response {
  if (request.headers.get('sec-fetch-mode') === 'navigate') {
    return new Response(null, { status: 303, headers: { Location: `${ORG_EXPORT_PAGE}?error=${code}`, 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json({ error }, { status });
}

/**
 * Next would answer HEAD by calling GET and dropping the body unread, so a
 * probe (`curl -I`, a link checker) would hold the org's export lock, a
 * lock-pool connection and an export slot until ORG_EXPORT_MAX_MS, and write
 * an `org.export` audit row.
 */
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: 'GET' } });
}

/**
 * Settings → Admin → Export data: the org's config, secret names, members,
 * dashboards (with widgets and versions), workflows, scheduled queries and
 * sessions with their messages, as gzipped JSON lines (src/lib/orgs/export.ts).
 * Owners only, their own org only, one export at a time per org. Audited
 * (org.export) before anything is read; if that write fails, nothing is sent.
 * Its end (counts, or the error) is audited too, best effort. `?files=1`
 * includes uploaded files' bytes, within ORG_EXPORT_FILE_LIMITS.
 */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  if ((await getOrgAccess(admin.email, admin.orgId))?.role !== 'owner') {
    return refuse(request, 403, 'owner', 'Only an owner of the organization can export it');
  }

  const lock = await tryLockOrgExport(admin.orgId);
  if (lock === 'org') return refuse(request, 409, 'busy', 'An export of this organization is already running. Try again when it finishes.');
  if (lock === 'server') return refuse(request, 503, 'server', 'Too many exports are running right now. Try again in a few minutes.');

  const files = request.nextUrl.searchParams.get('files') === '1' ? ORG_EXPORT_FILE_LIMITS : undefined;
  let slug: string;
  const startedAt = new Date();
  try {
    const [org] = await db.select({ slug: organizations.slug }).from(organizations).where(eq(organizations.id, admin.orgId)).limit(1);
    if (!org) throw new Error('org not found');
    slug = org.slug;
    await recordAuditEvent({
      orgId: admin.orgId,
      actorEmail: admin.email,
      action: 'org.export',
      metadata: { format: ORG_EXPORT_FORMAT, recordCap: ORG_EXPORT_RECORD_CAP, ...(files ? { files } : {}) },
    });
  } catch {
    await lock.release();
    return refuse(request, 500, 'audit', 'Could not record the export in the audit log; nothing was exported');
  }

  const json = orgExportStream({
    orgId: admin.orgId,
    records: orgExportRecords(admin.orgId, startedAt, { files }),
    files: files !== undefined,
    onClose: async ({ summary, error }) => {
      await lock.release();
      if (error !== undefined) console.error(`[org-export] org ${admin.orgId}: export stopped:`, error);
      // In the org's scope (DB_RLS): the stream ends after this handler returned.
      await runWithOrg(admin.orgId, () =>
        recordAuditEventBestEffort({
          orgId: admin.orgId,
          actorEmail: admin.email,
          action: 'org.export_end',
          metadata: { ...summary, durationMs: Date.now() - startedAt.getTime(), ...(error !== undefined ? { error: true } : {}) },
        }),
      );
    },
  });

  // Cast: TS's DOM lib types CompressionStream's writable side as BufferSource, which Uint8Array is.
  const gzip = new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>;
  return new Response(json.pipeThrough(gzip), {
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${slug}-export-${startedAt.toISOString().slice(0, 10)}.jsonl.gz"`,
      'Cache-Control': 'no-store',
    },
  });
}
