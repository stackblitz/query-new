import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { evalCaseOverrides, profiles } from '@/lib/db/schema';
import type { RepoCatalogEntry } from './catalog';
import { OverridePatchSchema, validateOverridePatch, type OverrideIssue, type OverridePatch } from './override-schema';

// eval_case_overrides: edits of the deployment pack's repo eval
// cases. Every read and write is org-scoped; the admin routes call these in
// the request's org scope, and getEvalOverridesForRun scopes itself for the
// harness. Validation against the case (override-schema.ts) is the caller's,
// re-apply's excepted.

export type EvalOverrideRow = typeof evalCaseOverrides.$inferSelect;
/** An override as the admin page shows it: with the email of who saved it last (null once their account is gone). */
export type EvalOverrideListItem = EvalOverrideRow & { updatedByEmail: string | null };

/** The org's overrides of `pack`'s cases, by case id. */
export async function listEvalOverrides(orgId: string, pack: string): Promise<EvalOverrideListItem[]> {
  const rows = await db
    .select({ override: evalCaseOverrides, updatedByEmail: profiles.email })
    .from(evalCaseOverrides)
    .leftJoin(profiles, eq(profiles.id, evalCaseOverrides.updatedBy))
    .where(and(eq(evalCaseOverrides.orgId, orgId), eq(evalCaseOverrides.pack, pack)))
    .orderBy(asc(evalCaseOverrides.caseId));
  return rows.map((r) => ({ ...r.override, updatedByEmail: r.updatedByEmail }));
}

/** One case's override, or null. */
export async function getEvalOverride(orgId: string, pack: string, caseId: string): Promise<EvalOverrideRow | null> {
  const [row] = await db
    .select()
    .from(evalCaseOverrides)
    .where(and(eq(evalCaseOverrides.orgId, orgId), eq(evalCaseOverrides.pack, pack), eq(evalCaseOverrides.caseId, caseId)))
    .limit(1);
  return row ?? null;
}

/** Saves the case's override (a validated patch), creating it or replacing its patch, switch and hash. */
export async function upsertEvalOverride(input: {
  orgId: string;
  pack: string;
  caseId: string;
  patch: OverridePatch;
  disabled: boolean;
  baseHash: string;
  actorId: string;
}): Promise<EvalOverrideRow> {
  const [row] = await db
    .insert(evalCaseOverrides)
    .values({
      orgId: input.orgId,
      pack: input.pack,
      caseId: input.caseId,
      baseHash: input.baseHash,
      patch: input.patch,
      disabled: input.disabled,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    })
    .onConflictDoUpdate({
      target: [evalCaseOverrides.orgId, evalCaseOverrides.pack, evalCaseOverrides.caseId],
      set: { baseHash: input.baseHash, patch: input.patch, disabled: input.disabled, updatedBy: input.actorId, updatedAt: sql`now()` },
    })
    .returning();
  return row;
}

/** Deletes the case's override; the deleted row, or null when there was none. */
export async function discardEvalOverride(orgId: string, pack: string, caseId: string): Promise<EvalOverrideRow | null> {
  const [row] = await db
    .delete(evalCaseOverrides)
    .where(and(eq(evalCaseOverrides.orgId, orgId), eq(evalCaseOverrides.pack, pack), eq(evalCaseOverrides.caseId, caseId)))
    .returning();
  return row ?? null;
}

export type ReapplyResult =
  | { ok: true; row: EvalOverrideRow; previousHash: string }
  | { ok: false; reason: 'not_found' }
  /** Another save or re-apply changed the override meanwhile. */
  | { ok: false; reason: 'conflict' }
  /** The patch no longer fits the case as the repo has it now (a field became code, the case isn't editable...). */
  | { ok: false; reason: 'invalid'; error: string; issues?: OverrideIssue[] };

/**
 * Ties the case's override to `entry`'s current hash, so a stale one applies
 * again, as it is: refused when its patch isn't valid for the case as the repo
 * now has it. Conditional on the hash it read, so a concurrent save isn't
 * overwritten.
 */
export async function reapplyEvalOverride(input: { orgId: string; pack: string; entry: RepoCatalogEntry; actorId: string }): Promise<ReapplyResult> {
  const { orgId, pack, entry } = input;
  const current = await getEvalOverride(orgId, pack, entry.id);
  if (!current) return { ok: false, reason: 'not_found' };
  const valid = validateOverridePatch(entry, current.patch);
  if (!valid.ok) return { ok: false, reason: 'invalid', error: valid.error, ...(valid.issues && { issues: valid.issues }) };
  const [row] = await db
    .update(evalCaseOverrides)
    // Only the hash moves: a save racing this one keeps its own (validated) patch.
    .set({ baseHash: entry.hash, updatedBy: input.actorId, updatedAt: sql`now()` })
    .where(and(eq(evalCaseOverrides.orgId, orgId), eq(evalCaseOverrides.id, current.id), eq(evalCaseOverrides.baseHash, current.baseHash)))
    .returning();
  if (!row) return { ok: false, reason: 'conflict' };
  return { ok: true, row, previousHash: current.baseHash };
}

/** An override as the harness reads it. */
export interface EvalOverrideForRun {
  caseId: string;
  baseHash: string;
  disabled: boolean;
  /** Null when the stored patch doesn't pass today's field rules; patchError says why, and the repo version runs. */
  patch: OverridePatch | null;
  patchError?: string;
}

/**
 * The org's overrides of `pack`'s cases for an eval run (the nightly harness),
 * read in the org's own scope from any caller's. Every one is
 * returned: the harness decides per case with its live hash (override-state.ts).
 */
export async function getEvalOverridesForRun(orgId: string, pack: string): Promise<EvalOverrideForRun[]> {
  const rows = await runWithOrg(orgId, () =>
    db
      .select({ caseId: evalCaseOverrides.caseId, baseHash: evalCaseOverrides.baseHash, disabled: evalCaseOverrides.disabled, patch: evalCaseOverrides.patch })
      .from(evalCaseOverrides)
      .where(and(eq(evalCaseOverrides.orgId, orgId), eq(evalCaseOverrides.pack, pack)))
      .orderBy(asc(evalCaseOverrides.caseId)),
  );
  return rows.map((r) => {
    const parsed = OverridePatchSchema.safeParse(r.patch);
    if (parsed.success) return { caseId: r.caseId, baseHash: r.baseHash, disabled: r.disabled, patch: parsed.data };
    const patchError = parsed.error.issues.map((i) => `${i.path.join('.') || '(patch)'}: ${i.message}`).join('; ');
    return { caseId: r.caseId, baseHash: r.baseHash, disabled: r.disabled, patch: null, patchError };
  });
}
