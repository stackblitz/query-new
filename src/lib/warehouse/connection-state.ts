import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { connectionState, orgSecrets } from '@/lib/db/schema';
import { orgConnections, type OrgConnection } from '@/lib/org-config/connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import { resolveWarehouseSettings } from '@/lib/org-config/warehouse';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import type { DecryptedCredentials } from '@/types';
import { redactSecrets } from './checks';
import { storedErrorCode } from './query-errors';
import { connectionSecretRefs, type ConnectionSettings, type ConnectionType } from './settings';

// Per-connection state that isn't config (W.6), in
// app.connection_state: the last "Test connection", the last schema refresh
// and health from query outcomes (W.12, recordQueryHealth; ./query-health.ts
// decides which outcomes count), all written here. Settings → Databases (W.10)
// and health (W.12) read it with getConnectionStates.
//
// Writes are best-effort: a failed write is logged and never fails the action
// it records. A stored error has the connection's secrets and hosts redacted
// as the adapters redact their messages (redactSecrets); when the values to
// redact can't be read, UNREDACTED_ERROR is stored in its place, never the
// unredacted error.
//
// `at` is when the operation started, and only a strictly later one replaces
// it: of two results, the one started first can't overwrite the other however
// late it finishes. Two started in the same millisecond can't be ordered, so
// the first recorded stays, and recording the same result twice changes nothing.
//
// A connection removed from org.yaml keeps its row, which the reader ignores:
// ids are fixed once saved, and a test of a connection not saved yet (W.10)
// must not be swept before its save lands. The org's deletion purges the rows.
//
// Each result is stored with the fingerprint of the settings it was recorded
// for, and read only while that matches the connection's current
// fingerprint: after an edit of its settings, or a delete and re-add of its id
// with other settings, it reads as never tested. The fingerprint hashes the
// type, the engine settings (which hold secret references, never values) and,
// per `secret:` reference, when that org secret was last set, so storing a new
// value behind the same name resets it too. An `env:` value can't be
// versioned: rotating it in the deployment's env keeps the status, as does a
// re-added id with the same settings and the same stored secrets, which is
// then the same connection.

const MAX_ERROR_LENGTH = 1_000;

/** Stored for a failure whose message couldn't be redacted. */
export const UNREDACTED_ERROR = 'Failed. The details are not stored: the values to redact from them could not be read.';

/** The values to redact from a stored error: secrets and hosts. Called only when there is an error. */
export type RedactionValues = () => Promise<readonly (string | undefined)[]>;

export interface ConnectionTestOutcome {
  ok: boolean;
  latencyMs: number;
  /** Why it failed; ignored when ok. */
  error?: string;
}

export interface SchemaRefreshOutcome {
  ok: boolean;
  error?: string;
  /** How many tables it listed, when it counted them (Settings → Databases' Refresh); ignored unless ok. */
  tableCount?: number;
}

export interface ConnectionState {
  connectionId: string;
  lastTest: { at: Date; ok: boolean; latencyMs: number | null; error: string | null } | null;
  lastSchemaRefresh: { at: Date; ok: boolean; error: string | null; tableCount: number | null } | null;
  health: {
    consecutiveFailures: number;
    failingSince: Date | null;
    lastQueryOkAt: Date | null;
    lastQueryErrorAt: Date | null;
    lastQueryError: string | null;
    failureNotifiedAt: Date | null;
  };
}

/** What a Snowflake connection's errors must not carry: its token, password or key, and its account (the host). */
export function snowflakeRedactions(credentials: DecryptedCredentials | null, account?: string): (string | undefined)[] {
  return [credentials?.token, credentials?.password, credentials?.privateKey, credentials?.account, account];
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A connection to fingerprint: its saved settings, or null for the deployment's SNOWFLAKE_* env fallback. */
export interface FingerprintedConnection {
  type: ConnectionType;
  settings: ConnectionSettings | null;
}

const FINGERPRINT_VERSION = 1;
const SECRET_REF = 'secret:';

/** `value` with object keys sorted and undefined dropped, so equal settings serialize the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
  );
}

function secretRefsOf(connection: FingerprintedConnection): string[] {
  return connection.settings ? Object.values(connectionSecretRefs(connection.type, connection.settings)) : [];
}

/** When each named org secret was last set, in microseconds, as text; absent when it isn't stored. */
async function secretVersions(orgId: string, refs: readonly string[]): Promise<Map<string, string>> {
  const names = [...new Set(refs.filter((r) => r.startsWith(SECRET_REF)).map((r) => r.slice(SECRET_REF.length)))];
  if (names.length === 0) return new Map();
  const rows = await runWithOrg(orgId, () =>
    db
      .select({ name: orgSecrets.name, version: sql<string>`(extract(epoch from ${orgSecrets.updatedAt}) * 1000000)::bigint::text` })
      .from(orgSecrets)
      .where(and(eq(orgSecrets.orgId, orgId), inArray(orgSecrets.name, names))),
  );
  return new Map(rows.map((r) => [`${SECRET_REF}${r.name}`, r.version]));
}

function digest(connection: FingerprintedConnection, versions: Map<string, string>): string {
  // The env fallback's non-secret settings only: its token and password are values.
  const env = connection.settings ? null : resolveWarehouseSettings(undefined, true);
  const settings =
    env?.source === 'env' ? { account: env.account, username: env.username, warehouse: env.warehouse, database: env.database, schema: env.schema } : connection.settings;
  const secrets = secretRefsOf(connection)
    .sort()
    .map((ref) => [ref, versions.get(ref) ?? null]);
  const payload = JSON.stringify(canonical({ v: FINGERPRINT_VERSION, type: connection.type, env: !connection.settings, settings, secrets }));
  return createHash('sha256').update(payload).digest('base64url');
}

/**
 * The fingerprint of `connection` as it is now, to record with a result: read
 * it before the operation starts, so a secret set during it leaves the old
 * version. Null, logged, when the secrets' versions can't be read; record
 * nothing then.
 */
export async function connectionFingerprint(orgId: string, connection: FingerprintedConnection): Promise<string | null> {
  try {
    return digest(connection, await secretVersions(orgId, secretRefsOf(connection)));
  } catch (error) {
    console.error(`[connection-state] fingerprint not read: ${describe(error)}`);
    return null;
  }
}

async function storedError(connectionId: string, error: string | undefined, redact: RedactionValues): Promise<string | null> {
  if (!error) return null;
  let values: readonly (string | undefined)[];
  try {
    values = await redact();
  } catch (e) {
    console.error(`[connection-state] error of connection "${connectionId}" stored without its details: ${describe(e)}`);
    return UNREDACTED_ERROR;
  }
  return redactSecrets(error, values).slice(0, MAX_ERROR_LENGTH);
}

/** A connection reads as failing (failingSince set) after this many counted query failures in a row (W.12, query-health.ts). */
export const QUERY_FAILURES_UNTIL_FAILING = 3;

/** A query's outcome as health records it: `code` is the adapter's errorCode, never the message. */
export type QueryHealthOutcome = { ok: true } | { ok: false; code: string };

/**
 * Records the outcome of a query on `connectionId` that started at `at`, as
 * `fingerprint` (connectionFingerprint), in its health (W.12). A failure is
 * one the caller counts (sign-in, the network or the engine, never the SQL's own):
 * QUERY_FAILURES_UNTIL_FAILING of them in a row set failingSince to the start
 * of the last one. A success clears failingSince, the count, the error and
 * failureNotifiedAt, so the next failure notifies again. The stored error is
 * the code alone, kept to a code's characters as query history keeps it
 * (storedErrorCode): a server can fill it with anything.
 *
 * Health recorded as another fingerprint is replaced, as a new connection's,
 * by a result started after everything it holds. With the same fingerprint, a
 * failure started before the last recorded success is dropped (the connection
 * answered since), as is a success started before the last recorded failure;
 * failures among themselves are counted in whatever order they finish.
 *
 * Resolves whether the row changed: false when the result was dropped or the
 * write failed (logged). Never throws.
 */
export async function recordQueryHealth(orgId: string, connectionId: string, fingerprint: string, outcome: QueryHealthOutcome, at: Date = new Date()): Promise<boolean> {
  const t = connectionState;
  const same = sql`${t.healthFingerprint} IS NOT DISTINCT FROM excluded.health_fingerprint`;
  const latest = sql`coalesce(greatest(${t.lastQueryOkAt}, ${t.lastQueryErrorAt}), '-infinity'::timestamptz)`;
  try {
    const rows = await runWithOrg(orgId, () => {
      if (outcome.ok) {
        return db
          .insert(t)
          .values({ orgId, connectionId, lastQueryOkAt: at, healthFingerprint: fingerprint })
          .onConflictDoUpdate({
            target: [t.orgId, t.connectionId],
            set: {
              consecutiveFailures: 0,
              failingSince: null,
              lastQueryError: null,
              failureNotifiedAt: null,
              lastQueryOkAt: sql`CASE WHEN ${same} THEN greatest(${t.lastQueryOkAt}, excluded.last_query_ok_at) ELSE excluded.last_query_ok_at END`,
              lastQueryErrorAt: sql`CASE WHEN ${same} THEN ${t.lastQueryErrorAt} END`,
              healthFingerprint: sql`excluded.health_fingerprint`,
              updatedAt: sql`now()`,
            },
            setWhere: sql`CASE WHEN ${same} THEN ${t.lastQueryErrorAt} IS NULL OR ${t.lastQueryErrorAt} < excluded.last_query_ok_at ELSE ${latest} < excluded.last_query_ok_at END`,
          })
          .returning({ connectionId: t.connectionId });
      }
      const failures = sql`(CASE WHEN ${same} THEN ${t.consecutiveFailures} + 1 ELSE 1 END)`;
      return db
        .insert(t)
        .values({
          orgId,
          connectionId,
          consecutiveFailures: 1,
          failingSince: QUERY_FAILURES_UNTIL_FAILING <= 1 ? at : null,
          lastQueryErrorAt: at,
          lastQueryError: storedErrorCode(outcome.code),
          healthFingerprint: fingerprint,
        })
        .onConflictDoUpdate({
          target: [t.orgId, t.connectionId],
          set: {
            consecutiveFailures: failures,
            failingSince: sql`CASE WHEN ${same} AND ${t.failingSince} IS NOT NULL THEN ${t.failingSince} WHEN ${failures} >= ${QUERY_FAILURES_UNTIL_FAILING} THEN excluded.last_query_error_at END`,
            lastQueryOkAt: sql`CASE WHEN ${same} THEN ${t.lastQueryOkAt} END`,
            lastQueryErrorAt: sql`CASE WHEN ${same} THEN greatest(${t.lastQueryErrorAt}, excluded.last_query_error_at) ELSE excluded.last_query_error_at END`,
            // The latest failure's code: one that started earlier and finished late keeps the stored one.
            lastQueryError: sql`CASE WHEN ${same} AND ${t.lastQueryErrorAt} > excluded.last_query_error_at THEN ${t.lastQueryError} ELSE excluded.last_query_error END`,
            failureNotifiedAt: sql`CASE WHEN ${same} THEN ${t.failureNotifiedAt} END`,
            healthFingerprint: sql`excluded.health_fingerprint`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`CASE WHEN ${same} THEN ${t.lastQueryOkAt} IS NULL OR ${t.lastQueryOkAt} < excluded.last_query_error_at ELSE ${latest} < excluded.last_query_error_at END`,
        })
        .returning({ connectionId: t.connectionId });
    });
    return rows.length > 0;
  } catch (error) {
    console.error(`[connection-state] query health of connection "${connectionId}" not saved: ${describe(error)}`);
    return false;
  }
}

/** A transaction of the app database, to claim a failure notice in (claimFailureNotice). */
export type ConnectionStateTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Health recorded as `fingerprint` that is failing and whose admins weren't told yet. */
function failureNoticeDueWhere(orgId: string, connectionId: string, fingerprint: string) {
  const t = connectionState;
  return and(eq(t.orgId, orgId), eq(t.connectionId, connectionId), eq(t.healthFingerprint, fingerprint), isNotNull(t.failingSince), isNull(t.failureNotifiedAt));
}

/**
 * Whether `connectionId`'s health, recorded as `fingerprint`, is failing and
 * its admins weren't told yet (W.12): a read, to skip the notice's
 * lookups and transaction on every other failure. claimFailureNotice decides.
 */
export async function failureNoticeDue(orgId: string, connectionId: string, fingerprint: string): Promise<boolean> {
  const rows = await runWithOrg(orgId, () =>
    db.select({ connectionId: connectionState.connectionId }).from(connectionState).where(failureNoticeDueWhere(orgId, connectionId, fingerprint)),
  );
  return rows.length > 0;
}

/**
 * Claims the admins' notice of `connectionId`'s failing episode (W.12):
 * sets failureNotifiedAt when its health, recorded as
 * `fingerprint`, is failing (failingSince) and not yet notified. Of two claims
 * racing, the row lock lets one through. A success clears failureNotifiedAt
 * with failingSince (recordQueryHealth), so the next episode is claimed again.
 * Resolves when it started failing and its error code, or null when there is
 * nothing to claim. Call in the transaction that writes the notices, inside
 * runWithOrg(orgId), so a notice that isn't written leaves it unclaimed.
 */
export async function claimFailureNotice(
  tx: ConnectionStateTx,
  orgId: string,
  connectionId: string,
  fingerprint: string,
): Promise<{ failingSince: Date; lastQueryError: string | null } | null> {
  const t = connectionState;
  const [claimed] = await tx
    .update(t)
    .set({ failureNotifiedAt: sql`now()`, updatedAt: sql`now()` })
    .where(failureNoticeDueWhere(orgId, connectionId, fingerprint))
    .returning({ failingSince: t.failingSince, lastQueryError: t.lastQueryError });
  return claimed?.failingSince ? { failingSince: claimed.failingSince, lastQueryError: claimed.lastQueryError } : null;
}

/** Records a "Test connection" of `connectionId` as `fingerprint` (connectionFingerprint), started at `at`. Never throws. */
export async function recordConnectionTest(
  orgId: string,
  connectionId: string,
  fingerprint: string,
  outcome: ConnectionTestOutcome,
  redact: RedactionValues,
  at: Date = new Date(),
): Promise<void> {
  try {
    const set = {
      lastTestAt: at,
      lastTestOk: outcome.ok,
      lastTestLatencyMs: Math.max(0, Math.round(outcome.latencyMs)),
      lastTestError: outcome.ok ? null : await storedError(connectionId, outcome.error, redact),
      lastTestFingerprint: fingerprint,
    };
    await runWithOrg(orgId, () =>
      db
        .insert(connectionState)
        .values({ orgId, connectionId, ...set })
        .onConflictDoUpdate({
          target: [connectionState.orgId, connectionState.connectionId],
          set: { ...set, updatedAt: sql`now()` },
          // Strictly later only (see the header): the test started last stays.
          setWhere: sql`${connectionState.lastTestAt} IS NULL OR ${connectionState.lastTestAt} < excluded.last_test_at`,
        }),
    );
  } catch (error) {
    console.error(`[connection-state] test of connection "${connectionId}" not saved: ${describe(error)}`);
  }
}

/** Records a schema refresh of `connectionId` as `fingerprint` (connectionFingerprint), started at `at`. Never throws. */
export async function recordSchemaRefresh(
  orgId: string,
  connectionId: string,
  fingerprint: string,
  outcome: SchemaRefreshOutcome,
  redact: RedactionValues,
  at: Date = new Date(),
): Promise<void> {
  try {
    const set = {
      lastSchemaRefreshAt: at,
      lastSchemaRefreshOk: outcome.ok,
      lastSchemaRefreshError: outcome.ok ? null : await storedError(connectionId, outcome.error, redact),
      lastSchemaRefreshFingerprint: fingerprint,
      lastSchemaTableCount: outcome.ok && outcome.tableCount !== undefined ? Math.max(0, Math.round(outcome.tableCount)) : null,
    };
    await runWithOrg(orgId, () =>
      db
        .insert(connectionState)
        .values({ orgId, connectionId, ...set })
        .onConflictDoUpdate({
          target: [connectionState.orgId, connectionState.connectionId],
          set: { ...set, updatedAt: sql`now()` },
          setWhere: sql`${connectionState.lastSchemaRefreshAt} IS NULL OR ${connectionState.lastSchemaRefreshAt} < excluded.last_schema_refresh_at`,
        }),
    );
  } catch (error) {
    console.error(`[connection-state] schema refresh of connection "${connectionId}" not saved: ${describe(error)}`);
  }
}

/**
 * What a schema refresh starting now records as: the org's default connection,
 * as connectWarehouse picks it, of any engine, with its fingerprint.
 * Read it before the refresh starts; null records nothing. Never throws.
 */
export async function defaultSchemaRefreshTarget(orgId: string): Promise<{ connectionId: string; fingerprint: string } | null> {
  let connection: ConfiguredConnection | undefined;
  try {
    connection = (await configuredConnections(orgId)).find((c) => c.default);
  } catch (error) {
    console.error(`[connection-state] schema refresh of the default connection not saved: ${describe(error)}`);
    return null;
  }
  if (!connection) return null;
  const fingerprint = await connectionFingerprint(orgId, connection);
  return fingerprint ? { connectionId: connection.id, fingerprint } : null;
}

/**
 * The account of the org's Snowflake connection `connectionId` (default: its
 * default connection) as configured (its saved settings, else the SNOWFLAKE_*
 * env in the deployment's org), read without its secret; undefined when none
 * says one. Throws as getOrgSection does.
 */
export async function snowflakeAccount(orgId: string, connectionId?: string): Promise<string | undefined> {
  if (connectionId !== undefined) {
    const connection = (await configuredConnections(orgId)).find((c) => c.id === connectionId);
    if (connection?.type !== 'snowflake') return undefined;
    if (connection.settings) return (connection.settings as ConnectionSettings<'snowflake'>).account;
    const env = resolveWarehouseSettings(undefined, true);
    return env.source === 'env' ? env.account : undefined;
  }
  const { getOrgSection } = await import('@/lib/org-config/current');
  const [connections, warehouse] = await Promise.all([getOrgSection(orgId, 'connections'), getOrgSection(orgId, 'warehouse')]);
  const settings = resolveWarehouseSettings(connections || warehouse ? { org: { connections, warehouse } } : undefined, usesDeploymentSettings(orgId));
  return settings.source === 'org-config' ? settings.connection.account : settings.account;
}

/**
 * The org's connections as org.yaml stores them, disabled ones included; with
 * nothing stored, the deployment's own org has the SNOWFLAKE_* env fallback as
 * its default connection (src/lib/warehouse/adapters/snowflake/resolve.ts), with null settings.
 */
async function configuredConnections(orgId: string): Promise<ConfiguredConnection[]> {
  // Imported on use, as in ./connections.ts, so importing this module doesn't open the LISTEN client.
  const { getOrgSection } = await import('@/lib/org-config/current');
  const [connections, warehouse] = await Promise.all([getOrgSection(orgId, 'connections'), getOrgSection(orgId, 'warehouse')]);
  if (!connections && !warehouse) {
    return usesDeploymentSettings(orgId) ? [{ id: LEGACY_WAREHOUSE_CONNECTION_ID, type: 'snowflake', default: true, settings: null }] : [];
  }
  return orgConnections({ connections, warehouse });
}

type ConfiguredConnection = Pick<OrgConnection, 'id' | 'type' | 'default'> & FingerprintedConnection;

/**
 * The org's connection `connectionId` as configured now (disabled or not), to
 * fingerprint; undefined when it configures none by that id. Throws as
 * getOrgSection does.
 */
export async function configuredConnection(orgId: string, connectionId: string): Promise<FingerprintedConnection | undefined> {
  const connection = (await configuredConnections(orgId)).find((c) => c.id === connectionId);
  return connection && { type: connection.type, settings: connection.settings };
}

/**
 * The state of each connection the org configures, in org.yaml's order: for
 * Settings → Databases (W.10) and health (W.12). A connection never tested or
 * refreshed has null there, as has one whose test or refresh was recorded for
 * other settings (see the header), and its health is then clear; rows of
 * connections no longer configured are not returned. Throws on a DB error or
 * a stored config that doesn't validate.
 */
export async function getConnectionStates(orgId: string): Promise<ConnectionState[]> {
  const configured = await configuredConnections(orgId);
  if (configured.length === 0) return [];
  const [rows, versions] = await Promise.all([
    runWithOrg(orgId, () => db.select().from(connectionState).where(eq(connectionState.orgId, orgId))),
    secretVersions(orgId, configured.flatMap(secretRefsOf)),
  ]);
  const byId = new Map(rows.map((r) => [r.connectionId, r]));
  return configured.map((connection) => {
    const { id } = connection;
    const row = byId.get(id);
    const current = digest(connection, versions);
    const health = row?.healthFingerprint === current ? row : undefined;
    return {
      connectionId: id,
      lastTest:
        row?.lastTestAt && row.lastTestFingerprint === current
          ? { at: row.lastTestAt, ok: row.lastTestOk ?? false, latencyMs: row.lastTestLatencyMs, error: row.lastTestError }
          : null,
      lastSchemaRefresh:
        row?.lastSchemaRefreshAt && row.lastSchemaRefreshFingerprint === current
          ? { at: row.lastSchemaRefreshAt, ok: row.lastSchemaRefreshOk ?? false, error: row.lastSchemaRefreshError, tableCount: row.lastSchemaTableCount }
          : null,
      health: {
        consecutiveFailures: health?.consecutiveFailures ?? 0,
        failingSince: health?.failingSince ?? null,
        lastQueryOkAt: health?.lastQueryOkAt ?? null,
        lastQueryErrorAt: health?.lastQueryErrorAt ?? null,
        lastQueryError: health?.lastQueryError ?? null,
        failureNotifiedAt: health?.failureNotifiedAt ?? null,
      },
    };
  });
}
