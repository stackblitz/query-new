import { eq, inArray, sql } from 'drizzle-orm';
import { insertAuditEvents } from '@/lib/audit';
import { normalizeEmail } from '@/lib/auth/validation';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import * as schema from '@/lib/db/schema';
import { profiles, SINGLE_ORG_ID } from '@/lib/db/schema';
import { ROLE_LOCK_KEY } from './bootstrap';
import {
  CONFLICT_RULES,
  conflictCountQuery,
  conflictStatements,
  decide,
  mergeExpression,
  moveStatement,
  orgsOfQuery,
  ownedCountQuery,
  planLegacyProfiles,
  PROFILE_MERGE,
  profileReferences,
  referenceDrift,
  type PlannedProfile,
  type ProfileReference,
} from './legacy-profiles-core';

// Runs the plan of legacy-profiles-core.ts against the database, for
// scripts/merge-mixed-case-profiles.ts. Profiles are global and a
// legacy profile's rows can be in any org, so every query here is cross-org.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Q = Pick<typeof db, 'execute'>;

export const LEGACY_PROFILES_ACTOR = 'system:merge-mixed-case-profiles';
const CROSS_ORG_REASON = "merging a legacy mixed-case profile: the profile's rows in every org";

const profileColumns = {
  id: profiles.id,
  email: profiles.email,
  role: profiles.role,
  disabledAt: profiles.disabledAt,
  removedAt: profiles.removedAt,
  deletedAt: profiles.deletedAt,
  createdAt: profiles.createdAt,
};

export const REFERENCES: ProfileReference[] = profileReferences(schema);

/**
 * Foreign keys to profiles the live database has and the schema doesn't (or
 * the reverse). Either way the merge can't account for every row: a missing
 * one would be cascaded away or block the delete.
 */
export async function catalogDrift(q: Q = db): Promise<{ missing: string[]; extra: string[] }> {
  const rows = await q.execute<{ table: string; column: string }>(sql`
    SELECT cc.relname AS "table", a.attname AS "column" FROM pg_constraint con
      JOIN pg_class cc ON cc.oid = con.conrelid
      JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      JOIN pg_class pc ON pc.oid = con.confrelid
      JOIN pg_namespace pn ON pn.oid = pc.relnamespace
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
     WHERE con.contype = 'f' AND pn.nspname = 'app' AND pc.relname = 'profiles' AND cn.nspname = 'app'`);
  return referenceDrift(REFERENCES, rows.rows);
}

export interface LegacyProfileReport extends PlannedProfile {
  /** `table.column` → rows naming the legacy profile; only non-zero counts. */
  owns: Record<string, number>;
  /** For a merge: `table (key)` → legacy rows colliding with the survivor's (as earlier merges leave it). */
  conflicts: Record<string, number>;
}

/**
 * Every profile whose email sign-in can't match (not lowercase, or padded),
 * with what it owns and what --apply would do. Reads only.
 */
export async function findLegacyProfiles(): Promise<LegacyProfileReport[]> {
  return runCrossOrg(CROSS_ORG_REASON, async () => {
    // SQL only narrows (any non-ASCII email is a candidate: lower() and \s
    // can miss what trim()/toLowerCase() change); normalizeEmail decides.
    const legacy = (
      await db
        .select(profileColumns)
        .from(profiles)
        .where(sql`${profiles.email} <> lower(${profiles.email}) OR ${profiles.email} ~ '^\\s|\\s$' OR octet_length(${profiles.email}) <> length(${profiles.email})`)
    ).filter((p) => normalizeEmail(p.email!) !== p.email);
    if (legacy.length === 0) return [];
    // Their twins by normalizeEmail, as sign-in and decide() normalize: SQL's
    // lower()/btrim() differ on non-ASCII case and non-space whitespace.
    const ids = legacy.map((p) => p.id);
    const targets = [...new Set(legacy.map((p) => normalizeEmail(p.email!)))];
    const twins = await db.select(profileColumns).from(profiles).where(inArray(profiles.email, targets));
    const plan = planLegacyProfiles([...legacy, ...twins.filter((t) => !ids.includes(t.id))]);

    const owns = new Map<string, Record<string, number>>(ids.map((id) => [id, {}]));
    for (const ref of REFERENCES) {
      const rows = await db.execute<{ profile_id: string; n: number }>(ownedCountQuery(ref, ids));
      for (const row of rows.rows) owns.get(row.profile_id)![`${ref.table}.${ref.column}`] = row.n;
    }
    const reports: LegacyProfileReport[] = [];
    for (const entry of plan) {
      const conflicts: Record<string, number> = {};
      const survivorId = entry.decision.action === 'skip' ? entry.decision.survivorId : entry.decision.action === 'merge' ? entry.decision.survivorId : undefined;
      const collidesWith = entry.merge?.collidesWith ?? (survivorId ? [survivorId] : []);
      if (collidesWith.length > 0) {
        for (const rule of CONFLICT_RULES) {
          const [{ n }] = (await db.execute<{ n: number }>(conflictCountQuery(rule, entry.profile.id, collidesWith))).rows;
          if (n > 0) conflicts[`${rule.table} (${rule.key.join(', ')})`] = n;
        }
      }
      reports.push({ ...entry, owns: owns.get(entry.profile.id) ?? {}, conflicts });
    }
    return reports;
  });
}

export type ApplyOutcome =
  | { action: 'lowercased'; email: string; orgs: string[] }
  | { action: 'merged'; email: string; survivorId: string; moved: Record<string, number>; dropped: Record<string, number>; orgs: string[] }
  | { action: 'skipped'; reason: string };

const count = (into: Record<string, number>, key: string, n: number) => {
  if (n > 0) into[key] = (into[key] ?? 0) + n;
};

/**
 * Normalizes or merges one legacy profile, in one transaction: decided again
 * on the rows as they are now, under the role lock, so a rerun or a profile
 * already merged is a no-op. Audited in every org the profile has rows in
 * (the deployment's own org when none: profiles.role is its role there).
 */
export async function applyLegacyProfile(legacyId: string): Promise<ApplyOutcome> {
  return runCrossOrg(CROSS_ORG_REASON, () =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);
      const [legacy] = await tx.select(profileColumns).from(profiles).where(eq(profiles.id, legacyId)).for('update');
      if (!legacy) return { action: 'skipped', reason: 'profile no longer exists' } as const;
      const first = decide(legacy, null);
      if (first.action === 'skip') return { action: 'skipped', reason: first.reason } as const;
      const [twin] = await tx.select(profileColumns).from(profiles).where(eq(profiles.email, first.target)).for('update');
      const decision = decide(legacy, twin ?? null);
      if (decision.action === 'skip') return { action: 'skipped', reason: decision.reason } as const;

      const orgs = new Set((await tx.execute<{ org_id: string }>(orgsOfQuery(REFERENCES, legacy.id))).rows.map((r) => r.org_id));
      if (decision.action === 'lowercase') {
        await tx.update(profiles).set({ email: decision.target, updatedAt: new Date() }).where(eq(profiles.id, legacy.id));
        const auditOrgs = orgs.size > 0 ? [...orgs] : [SINGLE_ORG_ID];
        await audit(tx, auditOrgs, 'profile.legacy_email_normalized', decision.target, () => ({ profileId: legacy.id }));
        await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
        return { action: 'lowercased', email: decision.target, orgs: auditOrgs } as const;
      }

      const survivorId = decision.survivorId;
      // Per org, for that org's audit row: only its own rows' counts.
      const perOrg = new Map<string, { moved: Record<string, number>; dropped: Record<string, number> }>();
      const tally = (orgId: string | null, kind: 'moved' | 'dropped', key: string) => {
        if (!orgId) return;
        if (!perOrg.has(orgId)) perOrg.set(orgId, { moved: {}, dropped: {} });
        count(perOrg.get(orgId)![kind], key, 1);
      };
      const moved: Record<string, number> = {};
      const dropped: Record<string, number> = {};
      for (const rule of CONFLICT_RULES) {
        const ref = REFERENCES.find((r) => r.table === rule.table && r.column === rule.column);
        if (!ref) throw new Error(`No reference ${rule.table}.${rule.column} for its conflict rule`);
        const statements = conflictStatements(rule, legacy.id, survivorId, ref.orgScoped);
        for (const statement of statements.slice(0, -1)) await tx.execute(statement);
        const deleted = (await tx.execute<{ org_id: string | null }>(statements.at(-1)!)).rows;
        count(dropped, rule.table, deleted.length);
        for (const row of deleted) tally(row.org_id, 'dropped', rule.table);
      }
      for (const ref of REFERENCES) {
        const key = `${ref.table}.${ref.column}`;
        const rows = (await tx.execute<{ org_id: string | null }>(moveStatement(ref, legacy.id, survivorId))).rows;
        count(moved, key, rows.length);
        for (const row of rows) tally(row.org_id, 'moved', key);
      }

      const [before] = await tx.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, survivorId));
      const set = sql.join(Object.entries(PROFILE_MERGE).map(([c, m]) => sql`${sql.identifier(c)} = ${mergeExpression(c, m)}`), sql`, `);
      await tx.execute(sql`
        UPDATE ${profiles} AS s SET ${set}, active_org_id = coalesce(s.active_org_id, l.active_org_id), updated_at = now()
          FROM ${profiles} AS l WHERE s.id = ${survivorId}::uuid AND l.id = ${legacy.id}::uuid`);
      const [after] = await tx.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, survivorId));
      // Every reference was moved above, so nothing cascades: a reference the
      // schema doesn't know would have stopped the run at catalogDrift.
      await tx.delete(profiles).where(eq(profiles.id, legacy.id));

      const roleChange = before.role !== after.role ? { from: before.role, to: after.role } : undefined;
      if (orgs.size === 0 || roleChange) orgs.add(SINGLE_ORG_ID);
      await audit(tx, [...orgs], 'profile.legacy_merged', decision.target, (orgId) => ({
        legacyProfileId: legacy.id,
        profileId: survivorId,
        moved: perOrg.get(orgId)?.moved ?? {},
        dropped: perOrg.get(orgId)?.dropped ?? {},
        ...(roleChange && orgId === SINGLE_ORG_ID ? { roleChange } : {}),
      }));
      await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
      return { action: 'merged', email: decision.target, survivorId, moved, dropped, orgs: [...orgs] } as const;
    }),
  );
}

// Metadata never holds the legacy email: account deletion pseudonymizes audit
// rows by the normalized email (`target` here), and would miss `Bob@Acme.com`.
async function audit(tx: Tx, orgIds: string[], action: string, target: string, metadata: (orgId: string) => Record<string, unknown>) {
  for (const orgId of orgIds) {
    await runWithOrg(orgId, () => insertAuditEvents(tx, [{ orgId, actorEmail: LEGACY_PROFILES_ACTOR, action, target, metadata: metadata(orgId) }]));
  }
}
