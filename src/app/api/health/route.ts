import { NextRequest, NextResponse } from 'next/server';
import { connectionStatus, type ConnectionStatusKind } from '@/components/settings/connection-status';
import { getPool } from '@/lib/db';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { getDefaultCredentials, getDefaultWarehouseFingerprint, OtherEngineConnectionError } from '@/lib/warehouse/adapters/snowflake/resolve';
import { closeSessionConnection, getOrCreateConnection } from '@/lib/warehouse/adapters/snowflake/session-connection';
import { pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { controlPlaneSecretRefs, type ControlPlane } from '@/lib/warehouse/settings/control-plane';
import type { ConnectionType } from '@/lib/warehouse/settings/spec';
import type { WarehouseAdapter } from '@/lib/warehouse/types';

/**
 * Health endpoint. Unauthenticated (exempted in `src/proxy.ts`) so kubelet
 * probes, which hit the pod directly, can reach it without a session. External
 * monitors may not: an ingress that puts an auth proxy in front of every path
 * needs a path exemption for /api/health, as it would for /mcp.
 *
 *   GET /api/health?probe=live   process is up; touches no dependency. Always 200.
 *                                Liveness — a DB or warehouse outage must not
 *                                get the pod restarted.
 *   GET /api/health?probe=ready  DB must answer `SELECT 1`; 503 otherwise.
 *                                Readiness — take the pod out of the Service.
 *   GET /api/health              DB + warehouse (if a warehouse connection is
 *                                configured, in org config or env; the
 *                                default connection, on its own engine). 503 only
 *                                when the DB is down; a warehouse failure,
 *                                including an unusable warehouse config,
 *                                reports `degraded` with 200.
 *                                To a signed-in admin, also `connections`:
 *                                their org's (see adminConnections).
 *
 * The body never carries error messages or stacks: it is unauthenticated, and a
 * driver error can echo hostnames or usernames. Nor, to anyone but an admin of
 * the org, the connections' names (W.12).
 *
 * The warehouse check never starts or resumes compute. Per engine:
 *   Any engine  with a controlPlane: its compute state read from the
 *               provider's API through the org's host policy, never a
 *               connection, ahead of the rules below. Neon, ClickHouse
 *               Cloud, Redshift Serverless and Aurora (RDS DescribeDBClusters,
 *               then DescribeDBInstances for its writer, or any available
 *               instance of a writerless one: an auto-paused cluster
 *               and instance report available, and aren't resumed); MotherDuck
 *               has none (below).
 *   Any engine  skipped without connecting, or resolving a secret, when the
 *               default connection sets `healthCheck: false` (Settings → Databases):
 *               for compute that resumes on a connection without its
 *               host saying so, such as Aurora Serverless v2 auto-pause or a custom
 *               domain in front of an engine skipped below.
 *   Snowflake   SELECT 1 on the pooled login (client.ping). Answered by cloud
 *               services; a suspended warehouse stays suspended, auto-resume or
 *               not (see runWarehouseCheck).
 *   Databricks  The SQL Warehouses API's state (client.ping): any statement starts
 *               a stopped warehouse.
 *   BigQuery    A dry run (client.ping): no slots. A real SELECT 1 bills no bytes
 *               on demand, but can scale an Editions reservation (a minute at least).
 *   MotherDuck, ClickHouse Cloud, Redshift Serverless, Neon: skipped
 *               (WAKES_ON_CONTACT): a connection or any query starts billed
 *               compute, and the connection's credentials reach no API that
 *               reads its state. A controlPlane, where the engine has one, does.
 *   MotherDuck  skipped for good: its REST API (api.motherduck.com,
 *               spec at /docs/specs) has no read that fits a controlPlane.
 *               The Duckling configuration (GET /v1/users/{username}/instances)
 *               says how big a Duckling would be, not whether the account, its
 *               database or the Postgres endpoint answers. The API documents
 *               read/write tokens only (not the read-scaling ones a connection
 *               uses by default), and such a token can write data and set its
 *               own Duckling configuration. Active accounts needs an Admin token.
 *   Postgres, MySQL, Redshift provisioned, ClickHouse self-hosted: connect and
 *               SELECT 1. Their compute doesn't start on demand (a paused Redshift
 *               cluster doesn't answer), except Aurora Serverless v2 auto-pause,
 *               which a host can't tell apart: its connection sets an aurora
 *               controlPlane, or healthCheck: false.
 */

type CheckResult = { ok: boolean; latencyMs: number };
type WarehouseResult = CheckResult | { skipped: true };
type HealthStatus = 'ok' | 'degraded' | 'error';

const DB_TIMEOUT_MS = 2_000;
const WAREHOUSE_TIMEOUT_MS = 5_000;
// The full check is reachable without auth, so one warehouse check (secret
// lookup and warehouse round-trip) serves every caller for this long instead of
// one per request. Failures and "not configured" are cached too, so a broken
// config can't be used to flood the DB or the logs.
const WAREHOUSE_CACHE_MS = 30_000;
const WAREHOUSE_CONNECTION_KEY = 'health-check-default';

// `fingerprint` is the warehouse settings the result was checked against, so a
// config change isn't hidden behind a cached result; null when the org config
// couldn't be read to compute one.
let warehouseCache: { fingerprint: string | null; result: WarehouseResult; at: number } | null = null;
// Concurrent callers on a cold or expired cache share one check. Otherwise each
// opens its own Snowflake login under WAREHOUSE_CONNECTION_KEY (the connection
// cache is only filled after login), and all but one connection leak.
let warehouseInFlight: { fingerprint: string; promise: Promise<WarehouseResult> } | null = null;

// One import shared by the warehouse check and the admin's connections, which run at once: Vitest's
// module mocks hand all but the first of concurrent imports of a module the real one (route.test.ts).
let connectionsImport: Promise<typeof import('@/lib/warehouse/connections')> | null = null;
function connectionsModule() {
  return (connectionsImport ??= import('@/lib/warehouse/connections'));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function timed(fn: () => Promise<unknown>, timeoutMs: number, label: string): Promise<CheckResult> {
  const start = Date.now();
  try {
    await withTimeout(fn(), timeoutMs);
    return { ok: true, latencyMs: Date.now() - start };
  } catch (error) {
    // Connection refusals arrive as an AggregateError with an empty message.
    const reason = error instanceof Error ? error.message || (error as { code?: string }).code || error.name : error;
    console.error(`[health] ${label} check failed:`, reason);
    return { ok: false, latencyMs: Date.now() - start };
  }
}

function checkDb(): Promise<CheckResult> {
  return timed(() => getPool().query('SELECT 1'), DB_TIMEOUT_MS, 'db');
}

function cachedWarehouse(fingerprint: string | null): WarehouseResult | null {
  if (!warehouseCache || Date.now() - warehouseCache.at >= WAREHOUSE_CACHE_MS) return null;
  return warehouseCache.fingerprint === fingerprint ? warehouseCache.result : null;
}

function rememberWarehouse(fingerprint: string | null, result: WarehouseResult): WarehouseResult {
  warehouseCache = { fingerprint, result, at: Date.now() };
  return result;
}

function configFailure(error: unknown): CheckResult {
  console.error('[health] warehouse config unusable:', error instanceof Error ? error.message : error);
  return { ok: false, latencyMs: 0 };
}

async function checkWarehouse(): Promise<WarehouseResult> {
  // An unreadable org config can't be fingerprinted, so its cached failure is
  // served for the whole TTL rather than re-reading the config per request.
  const unreadable = cachedWarehouse(null);
  if (unreadable) return unreadable;

  let fingerprint: string;
  try {
    // The deployment's own warehouse: a probe has no user, so no org of its own.
    fingerprint = await getDefaultWarehouseFingerprint(SINGLE_ORG_ID);
  } catch (error) {
    return rememberWarehouse(null, configFailure(error));
  }

  const cached = cachedWarehouse(fingerprint);
  if (cached) return cached;

  // Cleared once settled: the result lives on in warehouseCache.
  if (warehouseInFlight?.fingerprint !== fingerprint) {
    const promise = runWarehouseCheck(fingerprint).finally(() => {
      if (warehouseInFlight?.promise === promise) warehouseInFlight = null;
    });
    warehouseInFlight = { fingerprint, promise };
  }
  return warehouseInFlight.promise;
}

async function runWarehouseCheck(fingerprint: string): Promise<WarehouseResult> {
  let controlPlane;
  try {
    controlPlane = await defaultControlPlane();
    if (!controlPlane && (await healthCheckTurnedOff())) return rememberWarehouse(fingerprint, { skipped: true });
  } catch (error) {
    return rememberWarehouse(fingerprint, configFailure(error));
  }
  if (controlPlane) return rememberWarehouse(fingerprint, await checkControlPlane(controlPlane));

  let credentials;
  try {
    credentials = await getDefaultCredentials(SINGLE_ORG_ID);
  } catch (error) {
    // A default of another engine has no Snowflake login: its adapter checks it.
    if (error instanceof OtherEngineConnectionError) return rememberWarehouse(fingerprint, await checkOtherEngine());
    return rememberWarehouse(fingerprint, configFailure(error));
  }
  if (!credentials) return rememberWarehouse(fingerprint, { skipped: true });

  // A constant SELECT is answered by Snowflake's cloud services layer without
  // resuming a warehouse, so this costs no credits: ACCOUNT_USAGE.QUERY_HISTORY
  // lists such queries with no WAREHOUSE_SIZE and no QUEUED_PROVISIONING_TIME.
  const result = await timed(async () => {
    const connection = await getOrCreateConnection(WAREHOUSE_CONNECTION_KEY, credentials);
    await pooledSnowflakeClient(connection).ping();
  }, WAREHOUSE_TIMEOUT_MS, 'warehouse');
  // Drop a possibly-dead cached connection so the next check reconnects.
  if (!result.ok) void closeSessionConnection(WAREHOUSE_CONNECTION_KEY);

  return rememberWarehouse(fingerprint, result);
}

/**
 * Whether the default connection sets `healthCheck: false`. Reads
 * the stored connections only: no secret, no connection. The org's
 * fingerprint carries the config version, so turning it on or off isn't
 * hidden behind a cached result.
 */
async function healthCheckTurnedOff(): Promise<boolean> {
  const { listConnections } = await connectionsModule();
  // Default first, when there is one.
  const [first] = await listConnections(SINGLE_ORG_ID);
  return first?.default === true && first.healthCheck === false;
}

async function defaultControlPlane() {
  const { getDefaultControlPlane } = await connectionsModule();
  return getDefaultControlPlane(SINGLE_ORG_ID);
}

/**
 * The default's compute state from its control plane, in place of
 * any connection: its data-plane secrets aren't resolved and its host isn't
 * contacted, whatever WAKES_ON_CONTACT or healthCheck say. The request goes
 * through guardedFetch under the org's host policy (pinned addresses, no
 * redirects); the reply only decides ok, and never reaches the body.
 */
async function checkControlPlane({ id, controlPlane }: { id: string; controlPlane: ControlPlane }): Promise<CheckResult> {
  let read: () => Promise<void>;
  try {
    const [{ resolveConnectionSecret }, { hostPolicyForOrg }, { guardedFetch }, { readControlPlane }] = await Promise.all([
      connectionsModule(),
      import('@/lib/orgs/platform'),
      import('@/lib/net/guarded-fetch'),
      import('@/lib/warehouse/control-plane'),
    ]);
    const refs = Object.entries(controlPlaneSecretRefs(controlPlane));
    const values = await Promise.all(refs.map(([, ref]) => resolveConnectionSecret(SINGLE_ORG_ID, id, ref)));
    const secrets = Object.fromEntries(refs.map(([role], i) => [role, values[i]]));
    const fetch = guardedFetch(hostPolicyForOrg(SINGLE_ORG_ID));
    read = () => readControlPlane(controlPlane, secrets, { fetch, signal: AbortSignal.timeout(WAREHOUSE_TIMEOUT_MS) });
  } catch (error) {
    return configFailure(error);
  }
  return timed(read, WAREHOUSE_TIMEOUT_MS, 'warehouse control plane');
}

/**
 * Engines whose compute starts on a connection or any query, by the host they
 * connect to: checking them would bill it, so they are skipped. A custom domain
 * in front of one isn't recognised: its connection sets healthCheck: false. Each predicate gets the host from
 * serverlessHost: lower-cased, without a trailing dot.
 */
const WAKES_ON_CONTACT: Partial<Record<ConnectionType, (host: string) => boolean>> = {
  // Every query runs on a Duckling: a Standard one bills wall-clock time and a cooldown of a minute at least.
  // For good: MotherDuck's REST API has no read-only state read to use instead (see the top).
  motherduck: () => true,
  spreadsheet: () => true,
  // An idled Cloud service wakes on the first connection.
  clickhouse: (host) => host.endsWith('.clickhouse.cloud'),
  // Billed per query, a minute at least.
  // .com.cn: the AWS China partition.
  redshift: (host) => /\.redshift-serverless\.amazonaws\.com(\.cn)?$/.test(host),
  // A compute scaled to zero wakes on the next connection.
  postgres: (host) => host.endsWith('.neon.tech'),
};

// A fully-qualified host keeps its trailing dot (new URL('https://x.clickhouse.cloud.:8443').hostname does).
function serverlessHost(host: string | null | undefined): string {
  return (host ?? '').toLowerCase().replace(/\.$/, '');
}

/**
 * The deployment org's default connection when it isn't Snowflake: opened
 * through its adapter under the org's host policy (as the agent's run_sql
 * connects, run-connections.ts), checked under what is left of
 * WAREHOUSE_TIMEOUT_MS (skipped when nothing is) with client.ping, or SELECT 1
 * where the client has none, then closed. Only Snowflake logins are pooled, so each
 * check opens its own; the cache keeps that to one per WAREHOUSE_CACHE_MS.
 */
async function checkOtherEngine(): Promise<WarehouseResult> {
  let resolved;
  let hostPolicy;
  try {
    // Imported on use: the drivers load only for an engine that needs them.
    const [{ getDefaultConnection }, { hostPolicyForOrg }] = await Promise.all([connectionsModule(), import('@/lib/orgs/platform')]);
    resolved = await getDefaultConnection(SINGLE_ORG_ID);
    hostPolicy = hostPolicyForOrg(SINGLE_ORG_ID);
  } catch (error) {
    return configFailure(error);
  }
  if (!resolved) return configFailure(new Error('no default connection is stored'));
  const { settings, secrets } = resolved;
  const adapter = resolved.adapter as WarehouseAdapter<typeof settings>;
  if (WAKES_ON_CONTACT[resolved.type]?.(serverlessHost(adapter.host(settings)))) return { skipped: true };

  const start = Date.now();
  return timed(async () => {
    const client = await adapter.connect(settings, secrets, { hostPolicy, connectTimeoutMs: WAREHOUSE_TIMEOUT_MS });
    try {
      const left = WAREHOUSE_TIMEOUT_MS - (Date.now() - start);
      // timed() stops waiting at the deadline but cancels nothing: a connect that lands after it sends no query.
      if (left <= 0) throw new Error('connected after the deadline');
      if (client.ping) await client.ping({ timeoutMs: left });
      else await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: left });
    } finally {
      // Also after timed() gave up waiting: closed once the connect and any query settle.
      await client.close().catch(() => {});
    }
  }, WAREHOUSE_TIMEOUT_MS, 'warehouse');
}

interface ConnectionHealth {
  id: string;
  label: string;
  type: ConnectionType;
  default: boolean;
  /** As Settings → Databases shows it (connectionStatus). */
  status: ConnectionStatusKind;
  /** While failing: since when, and the stored error code (never a message). */
  failingSince?: string;
  error?: string | null;
}

/**
 * The org's connections with their status (W.12), when the caller is
 * a signed-in admin of it; null for anyone else (signed out, as probes are, or
 * not an admin), and when they can't be read (logged). Read from the app
 * database only (org.yaml and connection_state, as Settings → Databases reads
 * them): no connection opens, no secret resolves, no compute wakes. Each
 * carries its id, label, engine and status, never a setting or an error
 * message: a failing one, the error code, as Settings → Databases shows it.
 * Bounded like the checks, by the warehouse check's deadline, so a stalled app
 * database never holds the response longer than that check already may.
 */
function adminConnections(): Promise<ConnectionHealth[] | null> {
  return withTimeout(readAdminConnections(), WAREHOUSE_TIMEOUT_MS).catch((error: unknown) => {
    console.error('[health] connections not read:', error instanceof Error ? error.message : 'error');
    return null;
  });
}

async function readAdminConnections(): Promise<ConnectionHealth[] | null> {
  let orgId: string;
  try {
    const { requireAdmin } = await import('@/lib/auth/require-admin');
    const admin = await requireAdmin();
    if (admin instanceof NextResponse) return null;
    orgId = admin.orgId;
  } catch (error) {
    console.error('[health] caller not read:', error instanceof Error ? error.name : 'error');
    return null;
  }
  try {
    const [{ listPortableConnections }, { getConnectionStates }] = await Promise.all([connectionsModule(), import('@/lib/warehouse/connection-state')]);
    const [connections, states] = await Promise.all([listPortableConnections(orgId), getConnectionStates(orgId)]);
    const stateOf = new Map(states.map((s) => [s.connectionId, s]));
    return connections.map((c): ConnectionHealth => {
      const state = stateOf.get(c.id);
      // As GET /api/admin/databases sends it to the list: dates as ISO strings.
      const json = state && {
        lastTest: state.lastTest && { ...state.lastTest, at: state.lastTest.at.toISOString() },
        health: { failingSince: state.health.failingSince?.toISOString() ?? null, lastQueryError: state.health.lastQueryError },
      };
      const status = connectionStatus(c.enabled, json ?? null).kind;
      const base = { id: c.id, label: c.label, type: c.type, default: c.default, status };
      const failingSince = state?.health.failingSince;
      return status === 'failing' && failingSince ? { ...base, failingSince: failingSince.toISOString(), error: state.health.lastQueryError } : base;
    });
  } catch (error) {
    console.error('[health] connection states not read:', error instanceof Error ? error.name : 'error');
    return null;
  }
}

function respond(status: HealthStatus, checks: Record<string, unknown>, connections?: ConnectionHealth[] | null): NextResponse {
  return NextResponse.json(
    { status, checks, ...(connections && { connections }) },
    { status: status === 'error' ? 503 : 200, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function GET(request: NextRequest) {
  const probe = request.nextUrl.searchParams.get('probe');

  if (probe === 'live') return respond('ok', {});

  if (probe === 'ready') {
    const db = await checkDb();
    return respond(db.ok ? 'ok' : 'error', { db });
  }

  const [db, warehouse, connections] = await Promise.all([checkDb(), checkWarehouse(), adminConnections()]);
  const warehouseFailed = 'ok' in warehouse && !warehouse.ok;
  // A failing connection doesn't change the status: that is the deployment's, and the same for every caller.
  const status: HealthStatus = !db.ok ? 'error' : warehouseFailed ? 'degraded' : 'ok';
  return respond(status, { db, warehouse }, connections);
}
