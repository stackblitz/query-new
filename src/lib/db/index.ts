import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';
import { resolveDbConnectionConfig } from './connection-config';
import { rlsMode } from './org-context';
import { RlsPool } from './rls';
import { installQueryErrorRedaction } from './query-error-redaction';
import { boundByStatementDeadline } from './statement-deadline';

const { Pool } = pg;

declare global {
  // eslint-disable-next-line no-var
  var _pgPool: pg.Pool | undefined;
  // eslint-disable-next-line no-var
  var _pgLockPool: pg.Pool | undefined;
  // eslint-disable-next-line no-var
  var _pgCheckLockPool: pg.Pool | undefined;
}

type Env = Record<string, string | undefined>;

function poolMax(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(raw)}`);
  return n;
}

/**
 * Connections per process: DB_POOL_MAX for the app pool, DB_LOCK_POOL_MAX for
 * the advisory-lock pool; unset or blank, 10 and 20. Anything else throws,
 * like DB_RLS, rather than falling back as the MCP knobs do (mcp-server/env.ts):
 * a pool size is sized against the server's max_connections (an embedded
 * desktop Postgres, a shared RDS), and a typo quietly giving the default could
 * overshoot it. getPool() runs on import, so both are checked at startup.
 *
 * Both need at least 2. The hourly org-deletion pass holds one lock
 * connection while purgeOrgNow (src/lib/orgs/deletion.ts) checks out another
 * per org. Some transactions query through `db` while they hold an app
 * connection: createCaseRun's admitRun (src/lib/evals/runner.ts),
 * notifyEvalRegressions' listUsers (src/lib/evals/regressions.ts). With 1,
 * that second checkout times out and the work fails every time.
 */
export function dbPoolSizes(env: Env = process.env): { app: number; lock: number } {
  return { app: poolMax(env, 'DB_POOL_MAX', 10, 2), lock: poolMax(env, 'DB_LOCK_POOL_MAX', 20, 2) };
}

export function getPool(): pg.Pool {
  if (globalThis._pgPool) return globalThis._pgPool;
  const { app } = dbPoolSizes();

  // DB_RLS=enforce scopes each transaction to the current org (src/lib/db/rls.ts);
  // off, the default, is the stock pool. The lock pool stays stock: it only
  // takes advisory locks, on no table.
  // boundByStatementDeadline: a caller that stops waiting (a stream's access
  // recheck) has the server cancel what it sent, not hold a connection.
  const pool = boundByStatementDeadline(new (rlsMode() === 'enforce' ? RlsPool : Pool)({
    ...resolveDbConnectionConfig(),
    max: app,
    // Bound every query and checkout so one hung call can't stall its caller
    // forever: run events are written one at a time, so a stuck insert would
    // block every later event of the run. statement_timeout is enforced by the
    // server; query_timeout also frees a client stuck on a dead connection.
    statement_timeout: 60_000,
    query_timeout: 65_000,
    connectionTimeoutMillis: 10_000,
  }));

  globalThis._pgPool = pool;
  return pool;
}

/**
 * Separate pool for scheduler advisory locks. A lock pins its connection for
 * the whole job, and the job itself queries through getPool(); sharing one pool
 * would let enough concurrent jobs hold every connection and starve their own
 * queries. No statement timeout: lock holders sit idle for the job's duration.
 */
export function getLockPool(): pg.Pool {
  if (globalThis._pgLockPool) return globalThis._pgLockPool;

  const pool = new Pool({
    ...resolveDbConnectionConfig(),
    max: dbPoolSizes().lock,
    connectionTimeoutMillis: 10_000,
  });

  globalThis._pgLockPool = pool;
  return pool;
}

/**
 * User-created checks never use maintenance/export advisory connections.
 * Not configurable: 12 is MAX_CHECK_RUNS_IN_FLIGHT (scheduler/check-admission.ts),
 * which admission counts before checkout, so a check never waits for a
 * connection; that limit is deployment-wide and must match on every replica.
 */
export function getCheckLockPool(): pg.Pool {
  globalThis._pgCheckLockPool ??= new Pool({
    ...resolveDbConnectionConfig(),
    max: 12,
    connectionTimeoutMillis: 10_000,
  });
  return globalThis._pgCheckLockPool;
}

installQueryErrorRedaction();

export const db = drizzle(getPool(), { schema });
