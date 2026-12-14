import snowflake from 'snowflake-sdk';
import { DecryptedCredentials } from '@/types';
// Relative: the eval harness's config loads this without the @ alias (evals-config-load.test.ts).
import { QueryTimeoutError } from '../../errors';
import { SERVER_TIMEOUT_MARGIN_MS, type QueryDeadline } from '../../deadlines';

// Configure snowflake-sdk.
// ocspFailOpen: since 3.4.0 the driver checks no certificate revocation by
// default. This keeps the fail-open OCSP check that 2.x ran by default. OCSP is
// deprecated in favour of the certRevocationCheckMode (CRL) connection option.
snowflake.configure({ logLevel: 'ERROR', ocspFailOpen: true });

// The secret values each connection logged in with, so a client of a pooled
// connection redacts them from its errors too (adapters/snowflake.ts).
const loginSecrets = new WeakMap<snowflake.Connection, readonly string[]>();

/** The password, private key or token `connection` logged in with; none for one this module didn't open. */
export function connectionLoginSecrets(connection: snowflake.Connection): readonly string[] {
  return loginSecrets.get(connection) ?? [];
}

export async function createConnection(
  credentials: DecryptedCredentials,
  extraOptions: Partial<snowflake.ConnectionOptions> = {}
): Promise<snowflake.Connection> {
  return new Promise((resolve, reject) => {
    const connectionOptions: snowflake.ConnectionOptions = {
      ...extraOptions,
      account: credentials.account,
      username: credentials.username,
      warehouse: credentials.warehouse,
      database: credentials.database,
      schema: credentials.schema,
      role: credentials.role,
    };

    if (credentials.token) {
      connectionOptions.authenticator = 'PROGRAMMATIC_ACCESS_TOKEN';
      connectionOptions.token = credentials.token;
    } else if (credentials.privateKey) {
      connectionOptions.authenticator = 'SNOWFLAKE_JWT';
      connectionOptions.privateKey = credentials.privateKey;
    } else if (credentials.password) {
      connectionOptions.password = credentials.password;
    }

    const connection = snowflake.createConnection(connectionOptions);

    connection.connect((err, conn) => {
      if (err) {
        // The cause keeps the SDK's error code (e.g. 390100) for callers that explain it.
        reject(new Error(`Failed to connect to Snowflake: ${err.message}`, { cause: err }));
      } else {
        loginSecrets.set(conn, [credentials.password, credentials.privateKey, credentials.token].filter((s): s is string => Boolean(s)));
        resolve(conn);
      }
    });
  });
}

export async function destroyConnection(
  connection: snowflake.Connection
): Promise<void> {
  return new Promise((resolve, reject) => {
    connection.destroy((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

/** Snowflake's ceiling for STATEMENT_TIMEOUT_IN_SECONDS, and what 0 means. */
const MAX_STATEMENT_TIMEOUT_S = 604_800;
/** SHOW PARAMETERS unanswered this long: no server-side limit for this statement, and the next one asks again. */
const SHOW_PARAMETERS_TIMEOUT_MS = 10_000;

const sessionStatementTimeouts = new WeakMap<snowflake.Connection, Promise<number | undefined>>();

/**
 * The session's STATEMENT_TIMEOUT_IN_SECONDS, as set on the session, the user
 * or the account, read once per connection. Undefined when it can't be read;
 * that isn't kept, so the next statement asks again.
 */
function sessionStatementTimeout(connection: snowflake.Connection): Promise<number | undefined> {
  const cached = sessionStatementTimeouts.get(connection);
  if (cached) return cached;
  const reading = new Promise<number | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), SHOW_PARAMETERS_TIMEOUT_MS);
    const done = (value: number | undefined) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      connection.execute({
        sqlText: "SHOW PARAMETERS LIKE 'STATEMENT_TIMEOUT_IN_SECONDS' IN SESSION",
        complete: (err, _stmt, rows) => {
          const value = Number((rows as { value?: unknown }[] | undefined)?.[0]?.value);
          done(!err && Number.isInteger(value) && value >= 0 ? value : undefined);
        },
      });
    } catch {
      done(undefined);
    }
  });
  sessionStatementTimeouts.set(connection, reading);
  void reading.then((value) => {
    if (value === undefined) sessionStatementTimeouts.delete(connection);
  });
  return reading;
}

/**
 * The statement parameter that has Snowflake stop a statement the client
 * cancels at `timeoutMs` itself, SERVER_TIMEOUT_MARGIN_MS later, for when this
 * process is gone by then. A statement parameter, not ALTER
 * SESSION: a pooled connection's session is left as it was for its next use.
 * It overrides the session, user and account values, so it is never above the
 * session's own: a lower limit the customer set still wins (a warehouse's
 * limit applies anyway). None when the session's value can't be read.
 */
export async function statementTimeoutParameters(
  connection: snowflake.Connection,
  timeoutMs: number,
): Promise<{ STATEMENT_TIMEOUT_IN_SECONDS: number } | undefined> {
  return statementTimeoutSecondsParameters(connection, Math.ceil((timeoutMs + SERVER_TIMEOUT_MARGIN_MS) / 1000));
}

/**
 * STATEMENT_TIMEOUT_IN_SECONDS = `seconds` as a statement parameter, never above
 * the session's own, by the rule of statementTimeoutParameters: a lower limit
 * the customer set wins, and none is sent when the session's can't be read.
 */
export async function statementTimeoutSecondsParameters(
  connection: snowflake.Connection,
  seconds: number,
): Promise<{ STATEMENT_TIMEOUT_IN_SECONDS: number } | undefined> {
  const session = await sessionStatementTimeout(connection);
  if (session === undefined) return undefined;
  const ours = Math.min(seconds, MAX_STATEMENT_TIMEOUT_S);
  return { STATEMENT_TIMEOUT_IN_SECONDS: session === 0 ? ours : Math.min(ours, session) };
}

/**
 * The statement `start` executes, under `deadline` as the adapter's runQuery
 * runs its own (adapters/snowflake.ts): at timeoutMs, or when the signal
 * aborts, the call rejects with QueryTimeoutError and the statement is
 * cancelled on Snowflake. `start` gets the statementTimeoutParameters to send
 * with it. An aborted signal sends nothing. No deadline: `start` as is.
 */
export function withStatementDeadline<T>(
  connection: snowflake.Connection,
  deadline: QueryDeadline | undefined,
  start: (
    resolve: (value: T) => void,
    reject: (error: Error) => void,
    parameters?: Record<string, number>,
  ) => Pick<snowflake.RowStatement, 'cancel'>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!deadline) {
      start(resolve, reject);
      return;
    }
    const { timeoutMs, signal } = deadline;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    let settled = false;
    let statement: Pick<snowflake.RowStatement, 'cancel'> | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const stop = (reason: 'timeout' | 'aborted') =>
      settle(() => {
        reject(new QueryTimeoutError(reason, ms));
        // Best effort: the statement may already have finished on Snowflake.
        try {
          statement?.cancel(() => {});
        } catch {
          // Nothing to cancel.
        }
      });
    const timer = setTimeout(() => stop('timeout'), ms);
    const onAbort = () => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    void statementTimeoutParameters(connection, ms).then((parameters) => {
      // Stopped while the session's limit was read: nothing is sent.
      if (settled) return;
      try {
        statement = start(
          (value) => settle(() => resolve(value)),
          (error) => settle(() => reject(error)),
          parameters,
        );
      } catch (error) {
        settle(() => reject(error));
      }
    });
  });
}

/**
 * Snowflake's own statement timeout (000630, SQLSTATE 57014) as ours: a lower
 * session, user or warehouse STATEMENT_TIMEOUT_IN_SECONDS than the deadline's
 * (statementTimeoutParameters) stops the statement first. Every
 * path that runs a statement maps it, so run_sql, saved charts, workflow apps,
 * downloads and dashboards report the same timeout.
 */
export function statementTimeout(err: Error): QueryTimeoutError | undefined {
  if (Number((err as { code?: unknown }).code) !== 630) return undefined;
  const seconds = Number(/timeout of (\d+) second/.exec(err.message)?.[1]);
  // Says where the limit came from: raising the parameter may be the fix, not narrowing the query.
  const after = seconds > 0 ? ` after ${seconds}s` : '';
  return new QueryTimeoutError('timeout', seconds * 1000, { cause: err, message: `Query timed out${after} at Snowflake's STATEMENT_TIMEOUT_IN_SECONDS` });
}

export async function executeQuery(
  connection: snowflake.Connection,
  sql: string,
  binds?: (string | number | boolean | null)[],
  deadline?: QueryDeadline,
): Promise<{ columns: string[]; rows: Record<string, unknown>[] }> {
  return withStatementDeadline(connection, deadline, (resolve, reject, parameters) =>
    connection.execute({
      sqlText: sql,
      binds: binds,
      parameters,
      complete: (err, stmt, rows) => {
        if (err) {
          reject(statementTimeout(err) ?? new Error(`Query execution failed: ${err.message}`, { cause: err }));
        } else {
          const stmtColumns = stmt?.getColumns() || [];
          const columns = stmtColumns.map((col) => col.getName());
          resolve({
            columns,
            rows: (rows as Record<string, unknown>[]) || [],
          });
        }
      },
    }),
  );
}
