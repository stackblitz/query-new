import { and, desc, eq, lt, max, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { ORG_CONFIG_CHANNEL } from '@/lib/db/pg-notify';
import { auditEvents, orgConfigVersions } from '@/lib/db/schema';
import { UNBOUND_CONNECTION_PREFIX } from '@/lib/dashboards/unbound-connection';
import { invalidateOrgConfigCache } from './current';
import { hostPolicyForOrg, usesDeploymentSettings } from '@/lib/orgs/platform';
import { pinUnsetSavedSql } from '@/lib/warehouse/pin-unset-saved-sql';
import { pinUnsetEvalKpis } from '@/lib/evals/pin-unset-kpis';
import { orgConnections } from './connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from './connections-schema';
import { evalCaseConnectionIssues } from './eval-connections';
import {
  OrgConfigError,
  parseOrgConfigFiles,
  readStoredOrgConfig,
  withIssueLines,
  type OrgConfigFiles,
  type OrgConfigIssue,
  type StoredOrgConfigFiles,
} from './loader';
import { outboundHostIssues } from './outbound-hosts';
import { keptEvalCaseDialectIssues } from './eval-connections';
import { savedSqlConnectionIssues } from './saved-sql-connections';
import type { OrgConfig, OrgYaml } from './schema';
import { envRefRefusal } from './secrets';
import { ORG_CONFIG_SCHEMA_VERSION } from './schema';
import { connectionDialect } from '../warehouse/dialect-hints';
import type { ConnectionType } from '../warehouse/settings';
import type { SqlDialect } from '../warehouse/types';

// Server-only: versioned storage of the org config files in
// app.org_config_versions. Append-only, like dashboard_versions; the current
// config is the org's highest version (see ./current.ts for the cached read).
// Version numbers are global, not per org: the unique key is still on version
// alone, and older builds sharing the database number versions that way.

export interface SaveOrgConfigInput {
  orgYaml?: string;
  semanticYaml?: string;
  knowledgeMd?: string;
  /**
   * Undefined keeps the latest version's evals.yaml (none for the first one):
   * the settings forms that save the other files don't carry it, and an empty
   * default would wipe the org's cases on every such save. Kept by a save that
   * moves the default connection, its KPIs with no connection are pinned to the
   * outgoing one.
   */
  evalsYaml?: string;
  /**
   * The pack sync's: this save keeps the evals.yaml the version it replaces stores, which a save
   * that moved the default pinned from this version's file (evalsYamlPin). Recorded for the new
   * version too, so the next sync still keeps it while the pack ships that file.
   */
  evalsPinnedFrom?: number;
  /**
   * The pack sync's: an evals.yaml case on a connection org.yaml lacks or has disabled is logged once
   * the save commits, not refused. Refused, the deploy would keep the earlier pack's
   * org.yaml too, with no admin there to hear why; such a case errors when run, naming the reason.
   */
  warnOnEvalCaseConnections?: boolean;
  /** Email of the admin saving. */
  actor: string;
  note?: string | null;
  /** Recorded in app.audit_events in the save's transaction, so a save is never unaudited. */
  audit?: { action: string; target?: string | null; metadata?: Record<string, unknown> | null };
  /**
   * More writes in the save's transaction, after the version and its audit row
   * (accepting a proposal marks it decided). A throw rolls the save back and is rethrown.
   */
  inTransaction?: (tx: OrgConfigTx, version: number) => Promise<void>;
}

export type OrgConfigTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface OrgConfigVersionSummary {
  id: string;
  version: number;
  createdAt: Date;
  createdBy: string | null;
  note: string | null;
}

export type OrgConfigVersionRow = typeof orgConfigVersions.$inferSelect;

export interface OrgConfigVersionListItem extends OrgConfigVersionSummary {
  /** The ORG_CONFIG_SCHEMA_VERSION of the build that saved it. */
  schemaVersion: number;
}

// Serializes writers so two saves can't both compute the same next version, and the
// startup pin of unset saved SQL with them (src/lib/warehouse/pin-off-snowflake-defaults.ts).
export const SAVE_LOCK_KEY = 'query-new:org-config-versions';

/**
 * The audit action recording that a version's evals.yaml is version `pinnedFrom`'s with its eval
 * KPIs pinned, metadata `{ pinnedFrom, version }`; target the connection a save pinned
 * them to, null when a pack save carried an earlier pin. Read by evalsYamlPin.
 */
export const EVALS_PIN_ACTION = 'org_config.evals_pin';

/**
 * Validates the files (throws OrgConfigError listing every issue, a connection
 * saved SQL still runs on that they drop or retype included) and stores them as the
 * org's first version, only while the org has no version yet; returns null
 * (writing nothing) when it has one. The check runs under the same lock as
 * every save, so replicas seeding at the same time, or an admin saving
 * meanwhile, can't produce a second version or overwrite a real config.
 */
export async function seedOrgConfigIfEmpty(orgId: string, input: SaveOrgConfigInput): Promise<OrgConfigVersionSummary | null> {
  return insertVersion(orgId, input, null);
}

/**
 * Validates the files (throws OrgConfigError listing every issue, a connection
 * saved SQL still runs on that they drop or retype included) and stores them as the
 * next version, only while the org's highest version is still
 * `expectedVersion`; returns null (writing nothing) once anyone else has
 * saved. The check runs under the save lock, so a decision made from a read of
 * that version can't overwrite a save that landed after the read.
 */
export async function saveOrgConfigIfLatest(
  orgId: string,
  input: SaveOrgConfigInput,
  expectedVersion: number,
): Promise<OrgConfigVersionSummary | null> {
  return insertVersion(orgId, input, expectedVersion);
}

/**
 * `expectedVersion`: null saves only while the org has no version; otherwise
 * compared with the org's highest version. Every process is told via NOTIFY on commit.
 */
async function insertVersion(
  orgId: string,
  input: SaveOrgConfigInput,
  expectedVersion: number | null,
): Promise<OrgConfigVersionSummary | null> {
  const files = {
    orgYaml: input.orgYaml ?? '',
    semanticYaml: input.semanticYaml ?? '',
    knowledgeMd: input.knowledgeMd ?? '',
  };
  const config = parseOrgConfigForSave(orgId, { ...files, evalsYaml: input.evalsYaml });
  let evalWarnings: OrgConfigIssue[] = [];

  // The widgets the save's revisit of a skipped org unbound; null when it revisited none.
  let revisited: number | null = null;
  const saved = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
    const [orgMax] = await tx
      .select({ maxVersion: max(orgConfigVersions.version) })
      .from(orgConfigVersions)
      .where(eq(orgConfigVersions.orgId, orgId));
    if ((orgMax?.maxVersion ?? null) !== expectedVersion) return null;
    // Under the lock, `expectedVersion` is still the latest: the version this save replaces.
    const [previous] =
      expectedVersion === null
        ? []
        : await tx
            .select({
              orgYaml: orgConfigVersions.orgYaml,
              semanticYaml: orgConfigVersions.semanticYaml,
              knowledgeMd: orgConfigVersions.knowledgeMd,
              evalsYaml: orgConfigVersions.evalsYaml,
              schemaVersion: orgConfigVersions.schemaVersion,
            })
            .from(orgConfigVersions)
            .where(and(eq(orgConfigVersions.orgId, orgId), eq(orgConfigVersions.version, expectedVersion)));
    // Every writer of org.yaml comes through here, so who may sign in and the email sender stay an
    // owner's whatever the page (signInOwnerRefusal): a page that edits only its own section edits it
    // in place, and an auth, org or email value aliased to a node there (a YAML anchor) changes with
    // it. Compared with `previous`, read under the lock. The pack is the deployment's, not an admin's;
    // a first version is written only by the pack and by routes that make this check themselves. The
    // actor's access was just read by requireAdmin, so it is usually cached.
    if (previous && previous.orgYaml !== files.orgYaml) {
      const [{ PACK_ACTOR }, { signInOwnerRefusal }] = await Promise.all([import('./bootstrap'), import('./org-yaml-checks')]);
      const ownerOnly = input.actor === PACK_ACTOR ? null : await signInOwnerRefusal(orgId, input.actor, previous, config);
      if (ownerOnly) throw new OrgConfigError([{ file: 'org.yaml', path: '', message: ownerOnly }]);
    }
    // Every writer of evals.yaml comes through here (the import, a restore, the file editor, the pack),
    // so a case it adds on a connection the org.yaml it saves lacks or has disabled is refused for each
    // of them, not only in the file editor. Cases kept from `previous`, read under
    // the lock, aren't: those, and an evals.yaml the save keeps (or pins), are the org.yaml check's below.
    if (input.evalsYaml !== undefined && input.evalsYaml !== previous?.evalsYaml) {
      const issues = evalCaseConnectionIssues(orgId, config.org, input.evalsYaml, previous?.evalsYaml ?? '');
      if (issues.length > 0 && !input.warnOnEvalCaseConnections) throw new OrgConfigError(issues);
      evalWarnings = issues;
    }
    // Until the one-time pin has committed, this org's unset SQL may be Snowflake SQL
    // it would pin: pinned first as it would be, so this save can't move it to the outgoing
    // default of another engine, after which the step would skip the org. Read in this
    // transaction, under the lock the step holds until it commits; a failed read fails the save.
    const { unsetSavedSqlFollowsDefault } = await import('@/lib/warehouse/pin-off-snowflake-defaults');
    if (!(await unsetSavedSqlFollowsDefault(tx))) {
      const history = previous && expectedVersion !== null ? [previous, ...(await orgConfigHistory(tx, orgId, expectedVersion))] : [];
      const legacy = legacyUnsetSqlPinTarget(orgId, history);
      if (legacy !== undefined) await pinUnsetSavedSql(tx, orgId, legacy.id);
    }
    // Every writer of org.yaml comes through here (the Databases page, the import, the
    // file editor, a version restore), so the pin can't be skipped by one of them.
    const outgoingDefault = unsetSqlPinTarget(orgId, previous ?? null, files);
    if (outgoingDefault !== undefined) await pinUnsetSavedSql(tx, orgId, outgoingDefault);
    // Eval KPIs with no connection are pinned in the evals.yaml this save keeps from the version it
    // replaces. One it changes is taken as written. A pin is recorded, for the pack sync.
    let evalsYaml = input.evalsYaml ?? previous?.evalsYaml;
    let pinnedFrom: number | undefined;
    let pinnedTo: string | undefined;
    if (previous && expectedVersion !== null && evalsYaml === previous.evalsYaml) {
      pinnedFrom = input.evalsPinnedFrom;
      const kept = keptEvalsYaml(orgId, previous, files);
      if (kept !== evalsYaml) {
        pinnedFrom ??= expectedVersion;
        pinnedTo = outgoingDefault;
        evalsYaml = kept;
      }
    }
    // Checked under the lock, so a save that landed meanwhile can't have changed the connections first;
    // after the pin, so SQL it just pinned to a connection this save drops counts too.
    if (previous?.orgYaml !== files.orgYaml) {
      const orphaned = await savedSqlConnectionIssues(tx, orgId, config.org, previous ?? null, evalsYaml);
      // An evals.yaml this save keeps wasn't validated with its org.yaml above: a case it
      // makes fail would refuse every later Config files save, so this one names it instead.
      const kept = previous && input.evalsYaml === undefined ? keptEvalCaseDialectIssues(orgId, config.org, previous, evalsYaml ?? '') : [];
      const issues = [...orphaned, ...kept];
      if (issues.length > 0) throw new OrgConfigError(withIssueLines(files.orgYaml, issues));
    }
    // org-scope: the next version number is global (the unique key is on version alone).
    const [maxRow] = await tx.select({ maxVersion: max(orgConfigVersions.version) }).from(orgConfigVersions);
    const version = (maxRow?.maxVersion ?? 0) + 1;
    const [row] = await tx
      .insert(orgConfigVersions)
      .values({ orgId, version, ...files, evalsYaml: evalsYaml ?? '', schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdBy: input.actor, note: input.note ?? null })
      .returning({
        id: orgConfigVersions.id,
        version: orgConfigVersions.version,
        createdAt: orgConfigVersions.createdAt,
        createdBy: orgConfigVersions.createdBy,
        note: orgConfigVersions.note,
      });
    if (input.audit) {
      await tx.insert(auditEvents).values({
        orgId,
        actorEmail: input.actor,
        action: input.audit.action,
        target: input.audit.target ?? null,
        // version last: caller metadata can't replace it.
        metadata: { ...input.audit.metadata, version },
      });
    }
    if (pinnedFrom !== undefined) {
      await tx.insert(auditEvents).values({ orgId, actorEmail: input.actor, action: EVALS_PIN_ACTION, target: pinnedTo ?? null, metadata: { pinnedFrom, version } });
    }
    // An org the one-time widget unbind skipped for unreadable connections is revisited by the save
    // that makes them read, not only at the next start, which a hosted deployment's admin
    // can't trigger. Imported here: that module imports SAVE_LOCK_KEY from this one.
    const { revisitSkippedOrgOnSave } = await import('@/lib/dashboards/unbind-foreign-connections');
    revisited = await revisitSkippedOrgOnSave(tx, orgId, { orgYaml: files.orgYaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
    await input.inTransaction?.(tx, version);
    // Queued with the transaction: delivered only if it commits.
    await tx.execute(sql`SELECT pg_notify(${ORG_CONFIG_CHANNEL}, ${String(version)})`);
    return row;
  });

  // This process doesn't have to wait for its own NOTIFY to round-trip.
  if (saved) invalidateOrgConfigCache();
  if (saved && evalWarnings.length > 0) {
    const cases = evalWarnings.map((i) => (i.line ? `evals.yaml:${i.line} ${i.message}` : i.message)).join('; ');
    console.warn(`[org-config] Saved version ${saved.version} with evals.yaml cases that will error when run: ${cases}`);
  }
  // Logged once the save commits, as the start-time revisit is. Assigned in the transaction's
  // callback, which TypeScript doesn't follow.
  const unbound = revisited as number | null;
  if (saved && unbound !== null) {
    console.log(`[dashboards] Org ${orgId}: revisited by the unbind on saving its config, unbound ${unbound} widget(s) on an id it has no connection for`);
  }
  return saved;
}

/**
 * The connection a save of `files` over `previous` (null: the org's first version) pins saved SQL
 * with no connection to: the default it ran on, when the save moves it, to another id or to another
 * engine under the same id. Undefined when it doesn't.
 */
export function unsetSqlPinTarget(orgId: string, previous: StoredOrgConfigFiles | null, files: Omit<StoredOrgConfigFiles, 'schemaVersion'>): string | undefined {
  // Before its first version, the deployment's own org runs it on the env fallback; a tenant has none.
  const outgoing = previous
    ? unsetSqlConnection(orgId, previous)
    : usesDeploymentSettings(orgId)
      ? { id: LEGACY_WAREHOUSE_CONNECTION_ID, type: 'snowflake' as const }
      : undefined;
  if (outgoing === undefined) return undefined;
  const incoming = unsetSqlConnection(orgId, { ...files, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
  // A retyped default moves it too: pinned, the SQL is what the retype guard counts, instead of
  // running unchecked on the new engine in its old dialect.
  if (incoming?.id === outgoing.id && incoming.type === outgoing.type) return undefined;
  return outgoing.id;
}

/**
 * The evals.yaml a save of `files` over `previous` stores when it keeps `previous`'s: when
 * the save moves the default (unsetSqlPinTarget), whatever its engine, its KPIs with referenceSql
 * and no connection pinned there, where they graded (runner.ts grades them on a default of any
 * engine), instead of grading on the new default. Only those whose SQL is a query in
 * that default's dialect: saving checks a KPI without connection as Snowflake SQL, and one pinned
 * to a PostgreSQL default in SQL only Snowflake reads would refuse every later save of the file.
 * Also the editor's live check (orgConfigFileIssues), so it counts the cases the save does.
 */
export function keptEvalsYaml(orgId: string, previous: StoredOrgConfigFiles & { evalsYaml: string }, files: Omit<StoredOrgConfigFiles, 'schemaVersion'>): string {
  const outgoing = unsetSqlPinTarget(orgId, previous, files);
  if (outgoing === undefined) return previous.evalsYaml;
  return pinUnsetEvalKpis(previous.evalsYaml, outgoing, storedConnectionDialect(previous, outgoing));
}

/**
 * The SQL dialect of `files`' connection `id`, one unsetSqlConnection returned: with none stored,
 * the env fallback's (Snowflake).
 */
function storedConnectionDialect(files: StoredOrgConfigFiles, id: string): SqlDialect {
  const connection = storedConnections(files)?.find((c) => c.id === id);
  return connection ? connectionDialect(connection.type, connection.type === 'mysql' ? connection.settings : undefined) : 'snowflake';
}

/**
 * The pin recorded for `latest`'s evals.yaml (EVALS_PIN_ACTION), for the pack sync, which
 * must not take it for a change to the pack: the version whose evals.yaml was pinned, the file the
 * pack shipped before the pin, and that file. Null when none was recorded: the stored file is as
 * its writer saved it. Recorded versions never change, so this needs no lock.
 */
export async function evalsYamlPin(orgId: string, latest: OrgConfigVersionRow): Promise<{ from: number; evalsYaml: string } | null> {
  const [pin] = await db
    .select({ metadata: auditEvents.metadata })
    .from(auditEvents)
    .where(and(eq(auditEvents.orgId, orgId), eq(auditEvents.action, EVALS_PIN_ACTION), sql`${auditEvents.metadata}->>'version' = ${String(latest.version)}`))
    .limit(1);
  const from = pin?.metadata?.pinnedFrom;
  if (typeof from !== 'number') return null;
  const [row] = await db
    .select({ evalsYaml: orgConfigVersions.evalsYaml })
    .from(orgConfigVersions)
    .where(and(eq(orgConfigVersions.orgId, orgId), eq(orgConfigVersions.version, from)));
  return row ? { from, evalsYaml: row.evalsYaml } : null;
}

/**
 * Where the one-time pin sets saved SQL with no connection. `id` is what it stores:
 * `ranOn`, or when that isn't a Snowflake connection now an unbound id (portable.ts's
 * `unbound:snowflake:<id>`) that no connection can ever take. `ranOn` is the Snowflake connection
 * that SQL last ran on, null when none is known.
 */
export interface LegacyPinTarget {
  id: string;
  ranOn: string | null;
}

/**
 * Whether saved SQL with no connection keeps running on the default under `current` (null: before
 * the org's first version): a Snowflake default, or the deployment org's env fallback. That SQL is
 * Snowflake SQL, and there it runs where it always has, so the one-time pin leaves the org alone.
 */
export function unsetSqlStaysOnDefault(orgId: string, current: StoredOrgConfigFiles | null): boolean {
  if (!current) return usesDeploymentSettings(orgId);
  return unsetSqlConnection(orgId, current)?.type === 'snowflake';
}

/**
 * Where the one-time pin sets the saved SQL with no connection of an org, from
 * `history`, its versions newest (the current one) first, empty before its first. Undefined when
 * unsetSqlStaysOnDefault. Otherwise the current default is none, another engine, or sections this
 * build can't read, and main refused that SQL: it last ran on the newest Snowflake default in
 * `history` (unset SQL followed the default, and main ran it only on Snowflake).
 *   - That connection is still a Snowflake connection under that id (enabled or not: disabled, it
 *     fails naming it until re-enabled): pinned there, where it came from.
 *   - It is now another engine, or gone: `unbound:snowflake:<id>`. Run on another engine it would
 *     be in the wrong dialect, and an id re-added later need not be the database it ran on.
 *   - None is known (no version had a Snowflake default, or one this build can't read stands
 *     before any): `unbound:snowflake:warehouse`, the id the SQL of before connections names. A
 *     live Snowflake connection that was never its default isn't where it came from either.
 * Before its first version the deployment's own org ran it on the env fallback, which its first
 * database replaces under the id `warehouse`.
 */
export function legacyUnsetSqlPinTarget(orgId: string, history: readonly StoredOrgConfigFiles[]): LegacyPinTarget | undefined {
  const current = history[0] ?? null;
  if (unsetSqlStaysOnDefault(orgId, current)) return undefined;
  const ranOn = lastSnowflakeDefault(orgId, history);
  const live = ranOn !== null && current !== null && (storedConnections(current)?.some((c) => c.id === ranOn && c.type === 'snowflake') ?? false);
  return { id: live ? ranOn : `${UNBOUND_CONNECTION_PREFIX}snowflake:${ranOn ?? LEGACY_WAREHOUSE_CONNECTION_ID}`, ranOn };
}

/**
 * The newest Snowflake default in `history` (newest first), where unset SQL last ran while main ran it only
 * on Snowflake; with none, the env fallback of the deployment's own org. Null when none is known.
 */
export function lastSnowflakeDefault(orgId: string, history: readonly StoredOrgConfigFiles[]): string | null {
  for (const files of history) {
    // What it ran on before a version this build can't read is no evidence of where it ran after.
    if (storedConnections(files) === null) return null;
    const ran = unsetSqlConnection(orgId, files);
    if (ran?.type === 'snowflake') return ran.id;
  }
  return usesDeploymentSettings(orgId) ? LEGACY_WAREHOUSE_CONNECTION_ID : null;
}

/** The connections `files` stores, null when the sections can't be read. */
function storedConnections(files: StoredOrgConfigFiles) {
  const { connections, warehouse } = readStoredOrgConfig(files).sections;
  if (connections instanceof OrgConfigError || warehouse instanceof OrgConfigError) return null;
  return orgConnections({ connections: connections as OrgYaml['connections'], warehouse: warehouse as OrgYaml['warehouse'] });
}

/**
 * The org's stored org.yaml versions, newest first; with `below`, only those older than that
 * version; with `limit`, at most that many. In `q`'s transaction when it is one.
 */
export async function orgConfigHistory(q: Pick<OrgConfigTx, 'execute'>, orgId: string, below?: number, limit?: number): Promise<StoredOrgConfigFiles[]> {
  const { rows } = await q.execute<{ org_yaml: string; schema_version: number }>(sql`
    SELECT org_yaml, schema_version FROM app.org_config_versions
     WHERE org_id = ${orgId}${below === undefined ? sql`` : sql` AND version < ${below}`}
     ORDER BY version DESC${limit === undefined ? sql`` : sql` LIMIT ${limit}`}`);
  return rows.map((r) => ({ orgYaml: r.org_yaml, semanticYaml: '', knowledgeMd: '', schemaVersion: r.schema_version }));
}

/**
 * legacyUnsetSqlPinTarget for the org as it is now: where saved SQL that records no connection
 * because it predates recording one (a chat answer before #657) runs. Undefined: on the default.
 */
export async function legacyUnsetSqlTargetNow(orgId: string): Promise<LegacyPinTarget | undefined> {
  // The latest version first, as the step reads it: only an org whose default isn't Snowflake needs the rest.
  const [current] = await orgConfigHistory(db, orgId, undefined, 1);
  if (unsetSqlStaysOnDefault(orgId, current ?? null)) return undefined;
  return legacyUnsetSqlPinTarget(orgId, await orgConfigHistory(db, orgId));
}

/**
 * The connection saved SQL with no connection runs on under `files`, id and engine: the
 * default, or with nothing stored LEGACY_WAREHOUSE_CONNECTION_ID (the SNOWFLAKE_* env
 * fallback), which only the deployment's own org has. Undefined when the sections can't
 * be read or name no default this build knows: there is nothing to pin to.
 */
export function unsetSqlConnection(orgId: string, files: StoredOrgConfigFiles): { id: string; type: ConnectionType } | undefined {
  const { connections, warehouse } = readStoredOrgConfig(files).sections;
  if (connections instanceof OrgConfigError || warehouse instanceof OrgConfigError) return undefined;
  // As savedSqlConnectionIds reads it: were a tenant's empty org.yaml `warehouse`, deleting a
  // last connection with that id would move nothing and pin nothing, and re-adding it as
  // another engine would pin unset SQL to it with no `before` for the retype guard to count.
  if (!connections && !warehouse) return usesDeploymentSettings(orgId) ? { id: LEGACY_WAREHOUSE_CONNECTION_ID, type: 'snowflake' } : undefined;
  const found = orgConnections({ connections: connections as OrgYaml['connections'], warehouse: warehouse as OrgYaml['warehouse'] }).find((c) => c.default);
  return found && { id: found.id, type: found.type };
}

/**
 * What a save checks without the database: strict validation of the files,
 * for an org other than the deployment's own no env secret refs, and no
 * outbound host the org's host policy refuses (connections' hosts included).
 * Throws OrgConfigError listing every issue, each with its org.yaml line.
 */
export function parseOrgConfigForSave(orgId: string, files: OrgConfigFiles): OrgConfig {
  const config = parseOrgConfigFiles(files, { envFallbackConnection: usesDeploymentSettings(orgId) });
  // resolveSecretRef and the requests refuse these too; refused here so the admin hears it on save.
  const issues = [...(usesDeploymentSettings(orgId) ? [] : envRefIssues(config.org, '')), ...outboundHostIssues(config.org, hostPolicyForOrg(orgId))];
  if (issues.length > 0) throw new OrgConfigError(withIssueLines(files.orgYaml, issues));
  return config;
}

/**
 * Every secret reference (a `...Ref` key) in org.yaml that reads the env:
 * only the deployment's own org may (src/lib/orgs/platform.ts). Names the ref, which is never a value.
 */
function envRefIssues(value: unknown, path: string): OrgConfigIssue[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => envRefIssues(item, `${path}[${i}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const childPath = path ? `${path}.${key}` : key;
    if (key.endsWith('Ref') && typeof child === 'string' && child.startsWith('env:')) {
      return [{ file: 'org.yaml' as const, path: childPath, message: envRefRefusal(child) }];
    }
    return envRefIssues(child, childPath);
  });
}

/** The org's versions, newest first, without the file texts. */
export async function listOrgConfigVersions(orgId: string): Promise<OrgConfigVersionListItem[]> {
  return db
    .select({
      id: orgConfigVersions.id,
      version: orgConfigVersions.version,
      createdAt: orgConfigVersions.createdAt,
      createdBy: orgConfigVersions.createdBy,
      note: orgConfigVersions.note,
      schemaVersion: orgConfigVersions.schemaVersion,
    })
    .from(orgConfigVersions)
    .where(eq(orgConfigVersions.orgId, orgId))
    .orderBy(desc(orgConfigVersions.version));
}

/** The org's `version`; null when there is none, or it belongs to another org. */
export async function getOrgConfigVersion(orgId: string, version: number): Promise<OrgConfigVersionRow | null> {
  const [row] = await db
    .select()
    .from(orgConfigVersions)
    .where(and(eq(orgConfigVersions.orgId, orgId), eq(orgConfigVersions.version, version)));
  return row ?? null;
}

/**
 * The org's version saved before `version`, or null with none. Not
 * `version - 1`: numbers are global, so another org's saves fall between.
 */
export async function getPreviousOrgConfigVersion(orgId: string, version: number): Promise<OrgConfigVersionRow | null> {
  const [row] = await db
    .select()
    .from(orgConfigVersions)
    .where(and(eq(orgConfigVersions.orgId, orgId), lt(orgConfigVersions.version, version)))
    .orderBy(desc(orgConfigVersions.version))
    .limit(1);
  return row ?? null;
}

/**
 * The org's highest version, or null when it has saved nothing. The eval
 * harness (evals/harness/global-setup.ts, the pack preflight) and the pack
 * bootstrap pass the deployment's own org.
 */
export async function getLatestOrgConfigVersion(orgId: string): Promise<OrgConfigVersionRow | null> {
  const [row] = await db
    .select()
    .from(orgConfigVersions)
    .where(eq(orgConfigVersions.orgId, orgId))
    .orderBy(desc(orgConfigVersions.version))
    .limit(1);
  return row ?? null;
}
