import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { organizations, platformOrgLimits } from '@/lib/db/schema';
import { insertAuditEvents } from '@/lib/audit';
import { LimitsSectionSchema, type LimitsSection } from '@/lib/org-config/schema';

// Per-org limit overrides set by platform admins, in
// platform_org_limits rather than the org config, so nothing an org's admins
// can save, import or restore reaches them. For each org.yaml `limits` key,
// the lower of the org's own value and the override applies; for an org other
// than the deployment's, the override also stands in for the tenant default as
// the most the org may set, which is how platform staff grant a higher quota
// (mergeLimits in src/lib/agent/org-run-limits.ts).
//
// The keys are LimitsSectionSchema's, so a key added to org.yaml `limits` can
// be overridden with no change here.

export type LimitKey = keyof LimitsSection;
export const LIMIT_KEYS = Object.keys(LimitsSectionSchema.shape) as LimitKey[];

/** What a platform admin may save: every key optional, a positive integer each; unset = no override. */
export const PlatformLimitsSchema = LimitsSectionSchema;

/**
 * The stored overrides, leniently: a key this build doesn't know (saved by a
 * newer one) or a malformed value is skipped rather than failing every limit
 * read in the org.
 */
export function parseStoredOverrides(stored: unknown): LimitsSection {
  const out: Record<string, number> = {};
  if (typeof stored !== 'object' || stored === null) return out;
  for (const key of LIMIT_KEYS) {
    const value = (stored as Record<string, unknown>)[key];
    if (Number.isInteger(value) && (value as number) > 0) out[key] = value as number;
  }
  return out as LimitsSection;
}

/**
 * How long a read is reused. Every run start and warehouse query reads the
 * limits, so this saves a round trip on each; a change made in another process
 * applies within it. A change made here applies at once.
 */
export const OVERRIDES_TTL_MS = 30_000;

const cache = new Map<string, { readAt: number; value: Promise<LimitsSection> }>();

/** Forget every cached read. For tests. */
export function clearPlatformLimitsCache(): void {
  cache.clear();
}

/** The org's stored overrides ({} for none), read now in the org's own scope: for the console, which must not show a stale value. */
export async function readStoredOverrides(orgId: string): Promise<LimitsSection> {
  const [row] = await runWithOrg(orgId, () =>
    db.select({ limits: platformOrgLimits.limits }).from(platformOrgLimits).where(eq(platformOrgLimits.orgId, orgId)).limit(1),
  );
  return parseStoredOverrides(row?.limits);
}

/** The org's platform overrides ({} for none), for the limit checks: cached for OVERRIDES_TTL_MS. A DB error rejects. */
export function readPlatformLimitOverrides(orgId: string, now = Date.now()): Promise<LimitsSection> {
  const hit = cache.get(orgId);
  if (hit && now - hit.readAt < OVERRIDES_TTL_MS) return hit.value;
  const value = readStoredOverrides(orgId);
  const entry = { readAt: now, value };
  cache.set(orgId, entry);
  value.catch(() => {
    if (cache.get(orgId) === entry) cache.delete(orgId);
  });
  return value;
}

/**
 * Replaces the org's overrides with `limits` (validated by the caller with
 * PlatformLimitsSchema) and audits it in the org, in one transaction. Returns
 * what was there before.
 */
export async function setPlatformLimitOverrides(
  orgId: string,
  limits: LimitsSection,
  actorEmail: string,
): Promise<{ before: LimitsSection; after: LimitsSection }> {
  const after = parseStoredOverrides(limits);
  const before = await runWithOrg(orgId, () =>
    db.transaction(async (tx) => {
      // The org's row, not the overrides' (there may be none yet), so saves for
      // one org are serialised and each audit row's `before` is right. NO KEY,
      // so inserts referencing the org aren't blocked.
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId)).for('no key update');
      const [row] = await tx
        .select({ limits: platformOrgLimits.limits })
        .from(platformOrgLimits)
        .where(eq(platformOrgLimits.orgId, orgId));
      await tx
        .insert(platformOrgLimits)
        .values({ orgId, limits: after, updatedBy: actorEmail })
        .onConflictDoUpdate({ target: platformOrgLimits.orgId, set: { limits: after, updatedBy: actorEmail, updatedAt: sql`now()` } });
      const previous = parseStoredOverrides(row?.limits);
      await insertAuditEvents(tx, [
        { orgId, actorEmail, action: 'org.platform_limits', target: orgId, metadata: { platformAdmin: true, before: previous, after } },
      ]);
      return previous;
    }),
  );
  cache.delete(orgId);
  return { before, after };
}
