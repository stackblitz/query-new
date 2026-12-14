import { createHash } from 'node:crypto';
import snowflake from 'snowflake-sdk';
import { orgConnections, type OrgConnection } from '@/lib/org-config/connections';
import { LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import { OrgConfigError } from '@/lib/org-config/loader';
import {
  hasWarehouseConnection,
  resolveWarehouseSettings,
  snowflakeSection,
  type WarehouseConfig,
  type WarehouseSection,
} from '@/lib/org-config/warehouse';
import { CONNECTION_SPECS, type ConnectionType } from '@/lib/warehouse/settings';
import { PrivateKeyError, toSnowflakePrivateKey } from './private-key';
import { queryErrorCode } from '../../query-errors';
import { getOrCreateConnection, retireConnection } from './session-connection';
import { DecryptedCredentials } from '@/types';
import type { QueryDeadline } from '@/lib/warehouse/deadlines';
import type { WarehousePurpose } from '@/lib/warehouse/types';
import { usesDeploymentSettings } from '@/lib/orgs/platform';

/** A stored warehouse section that can't produce credentials. Never carries a secret value. */
export class WarehouseConnectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WarehouseConnectionError';
  }
}

/**
 * The connection is another engine than Snowflake: the agent's SQL tools and
 * saved SQL run on it through its adapter (src/lib/warehouse/run-connections.ts,
 * src/lib/warehouse/saved-sql.ts), never through a Snowflake login.
 */
export class OtherEngineConnectionError extends WarehouseConnectionError {
  constructor(message: string) {
    super(message);
    this.name = 'WarehouseConnectionError';
  }
}

/**
 * Credentials for `cfg`'s warehouse section when it has one, otherwise the
 * SNOWFLAKE_* env exactly as before (the migration window). A configured
 * warehouse never falls back to env: if its secret can't be resolved this
 * throws, naming the reference, never its value. `secret:` references are `orgId`'s.
 * Only the deployment's own org falls back to env (src/lib/orgs/platform.ts).
 */
export async function resolveWarehouseCredentials(orgId: string, cfg?: WarehouseConfig): Promise<DecryptedCredentials | null> {
  const settings = resolveWarehouseSettings(cfg, usesDeploymentSettings(orgId));

  if (settings.source === 'env') {
    const { account, username, token, password } = settings;
    if (!account || !username || (!token && !password)) {
      return null;
    }
    return {
      account,
      username,
      token,
      password: token ? undefined : password,
      warehouse: settings.warehouse,
      database: settings.database,
      schema: settings.schema,
    };
  }

  const { connection } = settings;
  const { mode, secretRef, privateKeyPassphraseRef } = connection.auth;
  const secret = await resolveWarehouseSecret(secretRef, orgId);
  const passphrase =
    mode === 'keypair' && privateKeyPassphraseRef ? await resolveWarehouseSecret(privateKeyPassphraseRef, orgId) : undefined;
  return warehouseSectionCredentials(connection, secret, passphrase);
}

/**
 * Credentials for a warehouse section whose secrets are already resolved:
 * `secret` holds auth.secretRef's value, `passphrase` privateKeyPassphraseRef's
 * (keypair only). Throws WarehouseConnectionError for a private key that can't
 * be read, naming the reference, never its value.
 */
export function warehouseSectionCredentials(
  connection: Omit<WarehouseSection, 'type'>,
  secret: string,
  passphrase?: string,
): DecryptedCredentials {
  const { mode, secretRef } = connection.auth;
  let privateKey: string | undefined;
  if (mode === 'keypair') {
    try {
      privateKey = toSnowflakePrivateKey(secret, passphrase);
    } catch (error) {
      // No cause: nothing from parsing the key is passed on.
      const reason = error instanceof PrivateKeyError ? error.message : 'could not be read';
      throw new WarehouseConnectionError(`Warehouse connection: the private key in "${secretRef}" ${reason}`);
    }
  }

  return {
    account: connection.account,
    username: connection.username,
    token: mode === 'pat' ? secret : undefined,
    password: mode === 'password' ? secret : undefined,
    privateKey,
    warehouse: connection.warehouse,
    database: connection.database,
    schema: connection.schema,
    role: connection.role,
  };
}

async function resolveWarehouseSecret(ref: string, orgId: string): Promise<string> {
  // Imported lazily so importers of this module don't pull in the DB client.
  const { OrgSecretError, resolveSecretRef } = await import('@/lib/org-config/secrets');
  try {
    return await resolveSecretRef(ref, orgId);
  } catch (error) {
    // OrgSecretError messages name the reference and never a value; anything
    // else (DB or decrypt failure) is summarised rather than echoed.
    const reason = error instanceof OrgSecretError ? error.message : `secret reference "${ref}" could not be resolved`;
    throw new WarehouseConnectionError(`Warehouse connection: ${reason}`, { cause: error });
  }
}

/**
 * The connection-pool key for `cfg`'s warehouse connection: a digest of its
 * non-secret settings (account, user, role, warehouse, database, schema, auth
 * mode and secret references), so equal settings share one login.
 *
 * Not per user: queries run as the service user (warehouse.runAs), and no
 * caller sets session state on the connection (the SQL tools run a single
 * read-only statement: no USE, SET or ALTER SESSION), so users can share it.
 * A secret rotated under the same reference keeps the id; the pool rebuilds
 * on the changed credentials instead.
 */
export function warehouseConnectionId(cfg: WarehouseConfig | undefined, deploymentEnv: boolean): string {
  const settings = resolveWarehouseSettings(cfg, deploymentEnv);
  let identity: unknown;
  if (settings.source === 'org-config') {
    identity = settings.connection;
  } else {
    const { token, password, ...env } = settings;
    identity = { ...env, auth: token ? 'pat' : password ? 'password' : null };
  }
  return `snowflake-${createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16)}`;
}

type PooledWarehouse = { connectionId: string; credentials: DecryptedCredentials };

/**
 * `connection` and `section` are undefined only for the env fallback (nothing
 * stored); `section` alone is undefined for a connection of another engine.
 */
type SelectedConnection = { connection?: OrgConnection; section?: WarehouseSection };

/** The org's stored `warehouse` and `connections` sections: what its connections are read from (orgConnections). */
async function getWarehouseConfig(orgId: string): Promise<WarehouseConfig> {
  // Imported lazily, as in catalog.ts, so this module doesn't pull in the DB/LISTEN client.
  const { getOrgSection } = await import('@/lib/org-config/current');
  const [connections, warehouse] = await Promise.all([getOrgSection(orgId, 'connections'), getOrgSection(orgId, 'warehouse')]);
  return { org: { connections, warehouse } };
}

/**
 * The connection a query runs on: `connectionId`, else the org's
 * default, with the Snowflake section it connects with when it is Snowflake.
 * With nothing stored, the SNOWFLAKE_* env fallback is the default connection
 * (LEGACY_WAREHOUSE_CONNECTION_ID). Throws WarehouseConnectionError for a
 * connection that can't be used: unknown or disabled.
 */
function selectConnection(cfg: WarehouseConfig, connectionId?: string): SelectedConnection {
  if (!cfg.org.connections && !cfg.org.warehouse && (connectionId === undefined || connectionId === LEGACY_WAREHOUSE_CONNECTION_ID)) {
    return {};
  }
  const connections = orgConnections(cfg.org);
  const connection = connectionId === undefined ? connections.find((c) => c.default) : connections.find((c) => c.id === connectionId);
  if (!connection) {
    throw new WarehouseConnectionError(
      connectionId === undefined
        ? 'Warehouse connection: no default connection: the stored default is of a type this build does not know (a newer build saved it), so it is left out'
        : `Warehouse connection: no connection "${connectionId}"`,
    );
  }
  if (!connection.enabled) throw new WarehouseConnectionError(`Warehouse connection: connection "${connection.id}" is disabled`);
  // The legacy section as stored, so its login id (a digest of it) can't change.
  return { connection, section: cfg.org.connections ? snowflakeSection(connection) : cfg.org.warehouse };
}

/**
 * `selected` for the paths that connect with a Snowflake section: everything
 * in this module. Throws OtherEngineConnectionError for another engine, which
 * its adapter reaches instead (connectWarehouse's `chosen.type` says which).
 */
function snowflakeOnly(selected: SelectedConnection): SelectedConnection {
  const { connection, section } = selected;
  if (connection && !section) {
    throw new OtherEngineConnectionError(
      `Warehouse connection: connection "${connection.id}" is ${CONNECTION_SPECS[connection.type].label}, not Snowflake`,
    );
  }
  return selected;
}

/**
 * The id of the connection `connectionId` names, else of the org's default (the
 * env fallback's is LEGACY_WAREHOUSE_CONNECTION_ID): what saved SQL records, and
 * the check that a posted id is one of the org's usable connections (W.8), of
 * any engine. Throws WarehouseConnectionError, naming the connection.
 */
export async function resolveConnectionId(orgId: string, connectionId?: string): Promise<string> {
  return selectConnection(await getWarehouseConfig(orgId), connectionId).connection?.id ?? LEGACY_WAREHOUSE_CONNECTION_ID;
}


/** The pooled login for `selected`; null when it is the env fallback and the env configures none. */
async function resolvePooledWarehouse(orgId: string, { connection, section }: SelectedConnection): Promise<PooledWarehouse | null> {
  const sectionCfg = { org: { warehouse: section } };
  const credentials = await resolveWarehouseCredentials(orgId, sectionCfg);
  if (!credentials) return null;
  // Equal settings in two orgs still resolve each org's own secrets: never one login.
  const deploymentEnv = usesDeploymentSettings(orgId);
  const digest = warehouseConnectionId(sectionCfg, deploymentEnv);
  let loginId = deploymentEnv ? digest : `${digest}-${orgId}`;
  // The default keeps the settings-only id, so moving `warehouse` into `connections` keeps its login;
  // any other connection's is its own, so two connections with equal settings never share (or retire) one.
  if (connection && !connection.default) loginId += `-${connection.id}`;
  return { connectionId: loginId, credentials };
}

/**
 * The org's default connection's credentials: its saved `warehouse` section or
 * default Snowflake connection, else the SNOWFLAKE_* env. Null when nothing
 * configures one. Throws WarehouseConnectionError for a stored connection that
 * can't be used (another engine included), and OrgConfigError for a section
 * that doesn't validate; other sections don't matter.
 */
export async function getDefaultCredentials(
  // Required: a missing org must not fall back to the deployment's (whose env
  // it would read). The eval harness and pack eval cases pass SINGLE_ORG_ID.
  orgId: string,
): Promise<DecryptedCredentials | null> {
  return (await resolvePooledWarehouse(orgId, snowflakeOnly(selectConnection(await getWarehouseConfig(orgId)))))?.credentials ?? null;
}

/**
 * The credentials connectWarehouse logs in to connection `connectionId` with
 * (default: the org's default), as getDefaultCredentials reads the default's.
 * Null for the env fallback when the env configures none; throws as it does.
 */
export async function getConnectionCredentials(orgId: string, connectionId?: string): Promise<DecryptedCredentials | null> {
  return (await resolvePooledWarehouse(orgId, snowflakeOnly(selectConnection(await getWarehouseConfig(orgId), connectionId))))?.credentials ?? null;
}

/**
 * Whether a warehouse is configured: at least one enabled stored connection
 * (`connections`, or the `warehouse` section read as one), else the
 * SNOWFLAKE_* env. Without one there are no SQL tools and the landing page
 * asks for a connection. Reads no secret and opens no connection. A section
 * that doesn't validate, or a config that can't be read, counts as configured:
 * the SQL tools then report the actual problem instead of vanishing.
 */
export async function isWarehouseConfigured(orgId: string): Promise<boolean> {
  let cfg: WarehouseConfig;
  try {
    cfg = await getWarehouseConfig(orgId);
  } catch {
    return true;
  }
  // A stored connections section always has an enabled default (saving requires one), unless a
  // read left it out (a type a newer build saved): configured too, so the tools report that.
  if (cfg.org.connections) return true;
  if (cfg.org.warehouse) return orgConnections(cfg.org).some((c) => c.enabled);
  return hasWarehouseConnection(resolveWarehouseSettings(cfg, usesDeploymentSettings(orgId)));
}

/**
 * The default connection's id for SQL a user saves outside an agent run (a
 * widget, a scheduled query): it runs there from then on, wherever the default
 * moves (W.8). A default of another engine is recorded too: its SQL is written
 * for that engine, and its refresh names it. Undefined when the
 * default can't be used or its section doesn't validate: the row then records
 * none and runs on the default, as before, rather than the save failing.
 */
export async function defaultConnectionIdForSave(orgId: string): Promise<string | undefined> {
  try {
    return selectConnection(await getWarehouseConfig(orgId)).connection?.id ?? LEGACY_WAREHOUSE_CONNECTION_ID;
  } catch (error) {
    if (error instanceof WarehouseConnectionError || error instanceof OrgConfigError) return undefined;
    throw error;
  }
}

// The id each org's default connection, and each other connection by id, was
// last pooled under. When its settings change, its old login is retired (closed
// after the grace period) rather than left to the idle sweep, which could close
// it under a run still using it. Per org and connection, so one change never
// retires another's login: only the default's login id lacks a connection id
// (resolvePooledWarehouse), so it is keyed as the default, and a default that
// moves to another connection retires the old default's login.
const pooledConnectionIds = new Map<string, string>();

function connectPooled(
  orgId: string,
  { connection }: SelectedConnection,
  { connectionId, credentials }: PooledWarehouse,
  deadline?: Partial<QueryDeadline>,
): Promise<snowflake.Connection> {
  const key = JSON.stringify([orgId, connection && !connection.default ? connection.id : null]);
  const previous = pooledConnectionIds.get(key);
  if (previous && previous !== connectionId) retireConnection(previous);
  pooledConnectionIds.set(key, connectionId);
  return getOrCreateConnection(connectionId, credentials, deadline);
}

/**
 * Identifies what getDefaultCredentials() would connect with, without
 * resolving the secret: the org config version plus the non-secret warehouse
 * settings. Cheap (the config is cached per process), so callers can key a
 * cache on it. A secret rotated under the same reference doesn't change it.
 */
export async function getDefaultWarehouseFingerprint(orgId: string): Promise<string> {
  const { getOrgConfigVersion } = await import('@/lib/org-config/current');
  const cfg = await getWarehouseConfig(orgId);
  const version = await getOrgConfigVersion(orgId);
  const settings = resolveWarehouseSettings(cfg, usesDeploymentSettings(orgId));
  if (settings.source === 'org-config') return JSON.stringify({ version, ...settings });
  const { token, password, ...env } = settings;
  return JSON.stringify({ version, ...env, hasSecret: Boolean(token || password) });
}

/** Whose Snowflake identity queries run as (warehouse.runAs). */
export type WarehouseRunAs = WarehouseSection['runAs'];

/** The purposes that re-run saved SQL, which runs on the org's default when it records no connection. */
const SAVED_SQL_PURPOSES: ReadonlySet<WarehousePurpose> = new Set(['download', 'artifact-query', 'workflow-app', 'dashboard-refresh', 'scheduled-query']);

/**
 * Who is asking for a warehouse connection and on whose behalf. The run-as
 * policy picks the connection from it: `service` ignores it; it carries what a
 * per-user policy would read (`owner`: ownerId's identity, `viewer`:
 * requesterId's).
 */
export interface WarehouseContext {
  purpose: WarehousePurpose;
  /** The org whose warehouse settings and secrets apply. */
  orgId: string;
  /** The user whose action this is; null when nobody asked (the scheduler). */
  requesterId: string | null;
  /** The owner of the session, dashboard, workflow or scheduled query the queries serve. */
  ownerId: string;
}

/**
 * Filled in by connectWarehouse with the id of the connection it selected (as
 * resolveConnectionId), from the same config read as the login: what SQL run
 * on the returned connection records (W.8). `type` is its engine ('snowflake'
 * for the env fallback): any other, and there is no Snowflake login, so the
 * caller runs the SQL through that engine's adapter (saved-sql.ts).
 */
export interface ChosenConnection {
  id?: string;
  type?: ConnectionType;
}

/**
 * The connection `connectionId` names (default: the org's default connection)
 * for `ctx` under its run-as policy; null when nothing configures one. Throws
 * WarehouseConnectionError or OrgConfigError for a connection that can't be
 * used, OtherEngineConnectionError for another engine than Snowflake (with
 * `chosen` filled in first), and what the login throws.
 * For callers that report the reason (the scheduler); others use resolveWarehouse.
 * Saved SQL with no connection (`connectionId` undefined, a SAVED_SQL_PURPOSES
 * purpose) on a default of another engine is refused with a WarehouseConnectionError,
 * `chosen` left empty, until the one-time pin has run.
 *
 * With nothing stored, the SNOWFLAKE_* env fallback is a service user too.
 * A login is waited on until `deadline` or its signal (getOrCreateConnection).
 */
export async function connectWarehouse(
  ctx: WarehouseContext,
  connectionId?: string,
  chosen?: ChosenConnection,
  deadline?: Partial<QueryDeadline>,
): Promise<snowflake.Connection | null> {
  const picked = selectConnection(await getWarehouseConfig(ctx.orgId), connectionId);
  if (connectionId === undefined && picked.connection && picked.connection.type !== 'snowflake' && SAVED_SQL_PURPOSES.has(ctx.purpose)) {
    // Imported on use: it pulls in the DB client.
    const { unsetSavedSqlFollowsDefault } = await import('@/lib/warehouse/pin-off-snowflake-defaults');
    if (!(await unsetSavedSqlFollowsDefault())) {
      throw new WarehouseConnectionError(
        `Warehouse connection: saved SQL with no connection doesn't run on the default "${picked.connection.id}" (${CONNECTION_SPECS[picked.connection.type].label}) until the one-time pin of such SQL has run`,
      );
    }
  }
  if (chosen) {
    chosen.id = picked.connection?.id ?? LEGACY_WAREHOUSE_CONNECTION_ID;
    chosen.type = picked.connection?.type ?? 'snowflake';
  }
  const selected = snowflakeOnly(picked);
  const runAs: WarehouseRunAs = selected.section?.runAs ?? 'service';
  switch (runAs) {
    case 'service': {
      // Every request runs as the service user, whoever asks: one pooled login per connection.
      const warehouse = await resolvePooledWarehouse(ctx.orgId, selected);
      return warehouse ? connectPooled(ctx.orgId, selected, warehouse, deadline) : null;
    }
    default: {
      // The schema accepts only the modes handled above; fail closed on any other.
      const unsupported: never = runAs;
      throw new WarehouseConnectionError(`Warehouse connection: runAs "${String(unsupported)}" is not supported (${ctx.purpose})`);
    }
  }
}

/**
 * connectWarehouse(ctx) for callers that degrade without a warehouse: an agent
 * run without working SQL tools, a 503 from a route. The pooled connection is
 * rebuilt when the credentials change (changed warehouse settings or a rotated
 * secret), so a change applies on the next query.
 *
 * Never throws: a connection or configuration failure is logged (reason only,
 * never a secret) and returns null. A failed login is logged as its code: the
 * SDK's text can name the account and user, and isn't redacted. A
 * connection of another engine returns null unlogged when `chosen` is given
 * (its `type` says so) or with quietOtherEngine.
 */
export async function resolveWarehouse(
  ctx: WarehouseContext,
  connectionId?: string,
  chosen?: ChosenConnection,
  { quietOtherEngine = false, deadline }: { quietOtherEngine?: boolean; deadline?: Partial<QueryDeadline> } = {},
): Promise<snowflake.Connection | null> {
  try {
    return await connectWarehouse(ctx, connectionId, chosen, deadline);
  } catch (error) {
    // An agent run on another engine's default: its tools connect through the adapter instead.
    if ((quietOtherEngine || chosen) && error instanceof OtherEngineConnectionError) return null;
    const reason = error instanceof WarehouseConnectionError || error instanceof OrgConfigError ? error.message : queryErrorCode(error);
    console.error(`Failed to resolve the warehouse connection (${ctx.purpose}):`, reason);
    return null;
  }
}
