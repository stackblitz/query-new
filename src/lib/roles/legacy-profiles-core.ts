import { is, sql, type SQL } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { normalizeEmail } from '@/lib/auth/validation';

// Profiles written before sign-in normalized emails may hold a
// mixed-case or padded email nobody can sign in as. The pure half of
// scripts/merge-mixed-case-profiles.ts: what references a profile, how a
// reference that would collide on a unique key is merged, and what to do with
// each legacy row. src/lib/roles/legacy-profiles.ts runs it.

/** A column naming a profile by id. */
export interface ProfileReference {
  table: string;
  column: string;
  /** The table has org_id: its rows say which orgs a move touches. */
  orgScoped: boolean;
  /** Has a foreign key to profiles (checked against the live catalog); false for the plain-uuid refs below. */
  fk: boolean;
}

/** A unique key (index, constraint or primary key) that includes a profile reference. */
export interface ProfileUniqueKey {
  table: string;
  column: string;
  /** The key's other columns, sorted. */
  key: string[];
  name: string;
}

// Refs that are a profile id without a foreign key, so the schema can't list
// them. page_views: analytics, no FK on purpose.
export const PLAIN_PROFILE_REFERENCES: readonly ProfileReference[] = [{ table: 'page_views', column: 'user_id', orgScoped: true, fk: false }];

function tables(schema: Record<string, unknown>) {
  return Object.values(schema)
    .filter((value): value is PgTable => is(value, PgTable))
    .map((table) => getTableConfig(table));
}

const isProfiles = (table: PgTable) => {
  const config = getTableConfig(table);
  return config.schema === 'app' && config.name === 'profiles';
};

/** Every column with a foreign key to app.profiles, plus PLAIN_PROFILE_REFERENCES, sorted. */
export function profileReferences(schema: Record<string, unknown>): ProfileReference[] {
  const refs: ProfileReference[] = [];
  for (const config of tables(schema)) {
    const orgScoped = config.columns.some((c) => c.name === 'org_id');
    for (const fk of config.foreignKeys) {
      const ref = fk.reference();
      if (!isProfiles(ref.foreignTable)) continue;
      if (ref.columns.length !== 1) throw new Error(`${config.name}: composite foreign key to profiles`);
      refs.push({ table: config.name, column: ref.columns[0].name, orgScoped, fk: true });
    }
  }
  refs.push(...PLAIN_PROFILE_REFERENCES);
  return refs.sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
}

/** Every unique key that includes a profile reference: where moving a row onto another profile can collide. */
export function profileUniqueKeys(schema: Record<string, unknown>): ProfileUniqueKey[] {
  const refs = profileReferences(schema);
  const keys: ProfileUniqueKey[] = [];
  for (const config of tables(schema)) {
    const candidates: { name: string; columns: string[] }[] = [
      ...config.indexes
        .filter((i) => i.config.unique)
        // An expression column can't be matched by name; '<expr>' makes it fail coverage loudly.
        .map((i) => ({ name: i.config.name ?? '?', columns: i.config.columns.map((c) => ('name' in c && typeof c.name === 'string' ? c.name : '<expr>')) })),
      ...config.uniqueConstraints.map((u) => ({ name: u.getName() ?? '?', columns: u.columns.map((c) => c.name) })),
      ...config.primaryKeys.map((p) => ({ name: p.getName(), columns: p.columns.map((c) => c.name) })),
      ...config.columns.filter((c) => c.primary || c.isUnique).map((c) => ({ name: `${config.name}.${c.name}`, columns: [c.name] })),
    ];
    for (const ref of refs.filter((r) => r.table === config.name)) {
      for (const candidate of candidates) {
        if (!candidate.columns.includes(ref.column)) continue;
        keys.push({ table: ref.table, column: ref.column, key: candidate.columns.filter((c) => c !== ref.column).sort(), name: candidate.name });
      }
    }
  }
  return keys;
}

/** How a column of the surviving row takes the legacy row's value when both rows collide. */
export type MergeColumn = { kind: 'rank'; order: readonly string[] } | { kind: 'least' } | { kind: 'greatest' };

/**
 * For a unique key including a profile reference: when the legacy profile and
 * the surviving one both have a row with the same key, the surviving row stays,
 * takes `merge` from the legacy one, and the legacy row is deleted.
 */
export interface ConflictRule {
  table: string;
  column: string;
  key: string[];
  /** A partial unique index's predicate, as column = value, applied to both rows. */
  where?: { column: string; equals: string };
  merge: Record<string, MergeColumn>;
  /** For docs/SECURITY.md and the dry run. */
  rule: string;
}

const ORG_ROLES = ['member', 'admin', 'owner'] as const;

export const CONFLICT_RULES: readonly ConflictRule[] = [
  {
    table: 'org_memberships', column: 'profile_id', key: ['org_id'],
    merge: { role: { kind: 'rank', order: ORG_ROLES }, created_at: { kind: 'least' } },
    rule: 'one membership per org: the higher role, the earliest created_at',
  },
  {
    table: 'session_members', column: 'user_id', key: ['session_id'],
    merge: { role: { kind: 'rank', order: ['viewer', 'editor', 'owner'] }, invited_at: { kind: 'least' }, accepted_at: { kind: 'least' } },
    rule: 'one row per session: the higher role, the earliest invited_at and accepted_at',
  },
  {
    table: 'workflow_members', column: 'user_id', key: ['workflow_id'],
    merge: { role: { kind: 'rank', order: ['editor', 'owner'] }, invited_at: { kind: 'least' } },
    rule: 'one row per workflow: the higher role, the earliest invited_at',
  },
  {
    table: 'deck_shares', column: 'user_id', key: ['deck_id'],
    merge: { role: { kind: 'rank', order: ['viewer', 'editor'] }, created_at: { kind: 'least' } },
    rule: 'one share per deck: the higher role, the earliest created_at',
  },
  {
    table: 'session_reads', column: 'user_id', key: ['session_id'], merge: { last_viewed_at: { kind: 'greatest' } },
    rule: 'one read marker per session: the latest last_viewed_at',
  },
  {
    table: 'session_pins', column: 'user_id', key: ['session_id'], merge: { created_at: { kind: 'least' } },
    rule: 'one pin per session: the earliest created_at',
  },
  {
    table: 'dashboard_bookmarks', column: 'user_id', key: ['dashboard_id'], merge: { created_at: { kind: 'least' } },
    rule: 'one bookmark per dashboard: the earliest created_at',
  },
  {
    table: 'workflow_bookmarks', column: 'user_id', key: ['workflow_id'], merge: { created_at: { kind: 'least' } },
    rule: 'one bookmark per app: the earliest created_at',
  },
  {
    table: 'artifact_reactions', column: 'user_id', key: ['artifact_id', 'emoji'], merge: {},
    rule: "the same reaction on the same artifact: the surviving profile's",
  },
  {
    table: 'artifact_reactions', column: 'user_id', key: ['emoji', 'message_id'], merge: {},
    rule: "the same reaction on the same message: the surviving profile's",
  },
  {
    table: 'message_feedback', column: 'user_id', key: ['message_id'], merge: {},
    rule: "feedback on the same message: the surviving profile's (the one its owner sees today)",
  },
  {
    table: 'notifications', column: 'user_id', key: ['comment_id'], where: { column: 'type', equals: 'comment_mention' }, merge: {},
    rule: "a mention for the same comment: the surviving profile's",
  },
  {
    table: 'agent_memories', column: 'user_id', key: ['org_id', 'path'], merge: {},
    rule: "a memory at the same path in the same org: the surviving profile's (the one its agent reads today); the legacy one is dropped",
  },
  {
    table: 'deck_themes', column: 'user_id', key: ['name', 'org_id'], merge: {},
    rule: "a theme with the same name in the same org: the surviving profile's; the legacy one is dropped",
  },
];

/** Profile-level fields, merged onto the surviving profile before the legacy row is deleted. */
export const PROFILE_MERGE: Record<string, MergeColumn> = {
  role: { kind: 'rank', order: ORG_ROLES },
  created_at: { kind: 'least' },
  // GREATEST skips NULL: an invite-made twin takes the legacy sign-in, so the
  // account it now holds isn't treated as a new sign-up.
  signed_in_at: { kind: 'greatest' },
};

const col = (alias: string, column: string) => sql`${sql.identifier(alias)}.${sql.identifier(column)}`;
const tableRef = (table: string) => sql`${sql.identifier('app')}.${sql.identifier(table)}`;

/** The merged value of `column`: survivor alias `s`, legacy alias `l`. */
export function mergeExpression(column: string, merge: MergeColumn): SQL {
  const s = col('s', column);
  const l = col('l', column);
  if (merge.kind === 'least') return sql`LEAST(${s}, ${l})`;
  if (merge.kind === 'greatest') return sql`GREATEST(${s}, ${l})`;
  const order = sql`ARRAY[${sql.join(merge.order.map((r) => sql`${r}`), sql`, `)}]::text[]`;
  // An unknown role ranks lowest (NULL sorts first), so a known one is kept.
  return sql`CASE WHEN coalesce(array_position(${order}, ${l}), 0) > coalesce(array_position(${order}, ${s}), 0) THEN ${l} ELSE ${s} END`;
}

/** mergeExpression's rank merge on values, for the dry run. */
export function mergeRank(order: readonly string[], survivor: string, legacy: string): string {
  return order.indexOf(legacy) > order.indexOf(survivor) ? legacy : survivor;
}

/** The join of the legacy row `l` with the surviving row `s` on the rule's key. */
function collides(rule: ConflictRule, legacyId: string, survivorId: string): SQL {
  const parts = [
    sql`${col('l', rule.column)} = ${legacyId}::uuid`,
    sql`${col('s', rule.column)} = ${survivorId}::uuid`,
    ...rule.key.map((k) => sql`${col('s', k)} = ${col('l', k)}`),
  ];
  if (rule.where) parts.push(sql`${col('l', rule.where.column)} = ${rule.where.equals}`, sql`${col('s', rule.where.column)} = ${rule.where.equals}`);
  return sql.join(parts, sql` AND `);
}

/**
 * The statements resolving `rule`'s collisions between the legacy profile's
 * rows and the survivor's, before the legacy rows are moved: merge into the
 * survivor's row, then delete the legacy one (returning its org_id, if any).
 */
export function conflictStatements(rule: ConflictRule, legacyId: string, survivorId: string, orgScoped: boolean): SQL[] {
  const t = tableRef(rule.table);
  const statements: SQL[] = [];
  const merged = Object.entries(rule.merge);
  if (merged.length > 0) {
    const set = sql.join(merged.map(([c, m]) => sql`${sql.identifier(c)} = ${mergeExpression(c, m)}`), sql`, `);
    statements.push(sql`UPDATE ${t} AS s SET ${set} FROM ${t} AS l WHERE ${collides(rule, legacyId, survivorId)}`);
  }
  const returning = orgScoped ? sql` RETURNING l.org_id` : sql` RETURNING NULL::uuid AS org_id`;
  statements.push(sql`DELETE FROM ${t} AS l USING ${t} AS s WHERE ${collides(rule, legacyId, survivorId)}${returning}`);
  return statements;
}

/**
 * Counts the legacy rows that collide under `rule`, for the dry run, with the
 * rows of any of `survivorIds`: the survivor and the legacy profiles merged
 * into it before this one, whose rows it will hold by then.
 */
export function conflictCountQuery(rule: ConflictRule, legacyId: string, survivorIds: readonly string[]): SQL {
  const t = tableRef(rule.table);
  const ids = sql.join(survivorIds.map((id) => sql`${id}::uuid`), sql`, `);
  const parts = [sql`${col('s', rule.column)} IN (${ids})`, ...rule.key.map((k) => sql`${col('s', k)} = ${col('l', k)}`)];
  if (rule.where) parts.push(sql`${col('l', rule.where.column)} = ${rule.where.equals}`, sql`${col('s', rule.where.column)} = ${rule.where.equals}`);
  return sql`SELECT count(*)::int AS n FROM ${t} AS l WHERE ${col('l', rule.column)} = ${legacyId}::uuid AND EXISTS (SELECT 1 FROM ${t} AS s WHERE ${sql.join(parts, sql` AND `)})`;
}

/** Moves every row of `ref` from the legacy profile to the survivor, returning each moved row's org_id (or NULL). */
export function moveStatement(ref: ProfileReference, legacyId: string, survivorId: string): SQL {
  const c = sql.identifier(ref.column);
  const returning = ref.orgScoped ? sql`org_id` : sql`NULL::uuid AS org_id`;
  return sql`UPDATE ${tableRef(ref.table)} SET ${c} = ${survivorId}::uuid WHERE ${c} = ${legacyId}::uuid RETURNING ${returning}`;
}

/** Counts each profile's rows in `ref`, for the dry run. */
export function ownedCountQuery(ref: ProfileReference, ids: string[]): SQL {
  const c = sql.identifier(ref.column);
  const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  return sql`SELECT ${c} AS profile_id, count(*)::int AS n FROM ${tableRef(ref.table)} WHERE ${c} IN (${list}) GROUP BY ${c}`;
}

/** The orgs the profile has rows in, across every org-scoped reference. */
export function orgsOfQuery(refs: ProfileReference[], profileId: string): SQL {
  const scoped = refs.filter((r) => r.orgScoped);
  return sql.join(
    scoped.map((r) => sql`SELECT org_id FROM ${tableRef(r.table)} WHERE ${sql.identifier(r.column)} = ${profileId}::uuid`),
    sql` UNION `,
  );
}

/** Foreign keys to profiles in the live catalog that the schema doesn't list, and the other way round. */
export function referenceDrift(derived: ProfileReference[], catalog: { table: string; column: string }[]): { missing: string[]; extra: string[] } {
  const name = (r: { table: string; column: string }) => `${r.table}.${r.column}`;
  const fromSchema = new Set(derived.filter((r) => r.fk).map(name));
  const fromCatalog = new Set(catalog.map(name));
  return {
    missing: [...fromCatalog].filter((n) => !fromSchema.has(n)).sort(),
    extra: [...fromSchema].filter((n) => !fromCatalog.has(n)).sort(),
  };
}

export interface ProfileRow {
  id: string;
  email: string | null;
  role: string;
  disabledAt: Date | null;
  removedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date | null;
}

export type Decision =
  | { action: 'lowercase'; target: string }
  | { action: 'merge'; target: string; survivorId: string }
  | { action: 'skip'; target: string | null; survivorId?: string; reason: string };

const inactive = (p: ProfileRow) => (p.deletedAt ? 'deleted' : p.removedAt ? 'removed' : p.disabledAt ? 'disabled' : null);

/**
 * What to do with one legacy profile, given the profile already holding its
 * normalized email (the "twin"), if any. With no twin its email is normalized
 * in place: a disabled row stays disabled, and now blocks its owner's sign-in
 * as it should. With an active twin on both sides, the legacy row is merged
 * into it. A disabled, removed or deleted row on either side was someone's
 * decision about that account: left for the operator.
 */
export function decide(legacy: ProfileRow, twin: ProfileRow | null): Decision {
  if (legacy.email === null) return { action: 'skip', target: null, reason: 'no email' };
  const target = normalizeEmail(legacy.email);
  if (target === legacy.email) return { action: 'skip', target, reason: 'already normalized' };
  if (!twin) return { action: 'lowercase', target };
  if (twin.id === legacy.id) return { action: 'skip', target, reason: 'twin is itself' };
  const legacyState = inactive(legacy);
  if (legacyState) return { action: 'skip', target, survivorId: twin.id, reason: `legacy profile is ${legacyState}; ${target} exists` };
  const twinState = inactive(twin);
  if (twinState) return { action: 'skip', target, survivorId: twin.id, reason: `${target} is ${twinState}` };
  return { action: 'merge', target, survivorId: twin.id };
}

export interface PlannedProfile {
  profile: ProfileRow;
  decision: Decision;
  /** For a merge, the survivor as this merge finds it: after the legacy profiles merged into it before this one. */
  merge?: {
    /** The survivor and those earlier legacy profiles: whose rows this one's can collide with. */
    collidesWith: string[];
    /** The survivor's profiles.role before and after this merge (PROFILE_MERGE.role). */
    role: { from: string; to: string };
  };
}

const byAge = (a: ProfileRow, b: ProfileRow) =>
  (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id.localeCompare(b.id);

/**
 * The plan for every legacy profile, oldest first, as --apply runs it. `rows`
 * holds the legacy profiles and every profile whose email is one of their
 * normalized emails. Several legacy rows of one email with no normalized row:
 * the oldest is normalized in place, and the rest merge into it.
 */
export function planLegacyProfiles(rows: ProfileRow[]): PlannedProfile[] {
  const isLegacy = (p: ProfileRow) => p.email !== null && normalizeEmail(p.email) !== p.email;
  const byEmail = new Map<string, ProfileRow>();
  for (const p of rows) if (p.email !== null && !isLegacy(p)) byEmail.set(p.email, p);
  const merged = new Map<string, { ids: string[]; role: string }>();
  const roleMerge = PROFILE_MERGE.role;
  if (roleMerge.kind !== 'rank') throw new Error('PROFILE_MERGE.role is not a rank merge');
  const plan: PlannedProfile[] = [];
  for (const profile of rows.filter(isLegacy).sort(byAge)) {
    const survivor = byEmail.get(normalizeEmail(profile.email!)) ?? null;
    const decision = decide(profile, survivor);
    if (decision.action === 'lowercase') byEmail.set(decision.target, { ...profile, email: decision.target });
    if (decision.action === 'merge' && survivor) {
      const before = merged.get(survivor.id) ?? { ids: [survivor.id], role: survivor.role };
      const role = mergeRank(roleMerge.order, before.role, profile.role);
      plan.push({ profile, decision, merge: { collidesWith: before.ids, role: { from: before.role, to: role } } });
      merged.set(survivor.id, { ids: [...before.ids, profile.id], role });
      continue;
    }
    plan.push({ profile, decision });
  }
  return plan;
}
