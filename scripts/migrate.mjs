import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'drizzle');
const MIGRATION_LOCK = 'query-new:database-migrations';
const LOCK_WAIT_TIMEOUT = '5min';
const LOCK_WAIT_MS = 5 * 60 * 1000;
const LOCK_POLL_MS = 500;
const LOCK_TIMEOUT = '10s';
const STATEMENT_TIMEOUT = '120s';
// A VALIDATE CONSTRAINT or a concurrent index build scans its whole table but
// blocks no app reads or writes, so on the largest tables it may outlast
// STATEMENT_TIMEOUT; this bounds it. Meanwhile it holds the migrator lock (a
// second deploy's migrator gives up after LOCK_WAIT_TIMEOUT) and blocks
// autovacuum and DDL on that table.
const VALIDATE_STATEMENT_TIMEOUT = '30min';

function formatList(values) {
  return values.length > 0 ? values.join(', ') : 'none';
}

export function validateMigrationFiles(journal, sqlFiles, snapshotFiles) {
  if (!Array.isArray(journal.entries) || journal.entries.length === 0) {
    throw new Error('Migration journal has no entries.');
  }

  const expectedSqlFiles = new Set();
  const timestamps = new Set();
  const tags = new Set();
  let previousTimestamp = -1;

  journal.entries.forEach((entry, index) => {
    if (entry.idx !== index) {
      throw new Error(`Migration ${entry.tag} has idx ${entry.idx}; expected ${index}.`);
    }
    if (!Number.isSafeInteger(entry.when) || entry.when <= previousTimestamp) {
      throw new Error(`Migration ${entry.tag} does not have a strictly increasing timestamp.`);
    }
    if (timestamps.has(entry.when) || tags.has(entry.tag)) {
      throw new Error(`Migration ${entry.tag} has a duplicate tag or timestamp.`);
    }

    expectedSqlFiles.add(`${entry.tag}.sql`);
    timestamps.add(entry.when);
    tags.add(entry.tag);
    previousTimestamp = entry.when;
  });

  const actualSqlFiles = new Set(sqlFiles);
  const missing = [...expectedSqlFiles].filter((file) => !actualSqlFiles.has(file));
  const unjournaled = [...actualSqlFiles].filter((file) => !expectedSqlFiles.has(file));
  if (missing.length > 0 || unjournaled.length > 0) {
    throw new Error(
      `Migration files do not match the journal. Missing: ${formatList(missing)}. ` +
        `Unjournaled: ${formatList(unjournaled)}.`,
    );
  }

  const latestEntry = journal.entries.at(-1);
  const latestSnapshot = `${String(latestEntry.idx).padStart(4, '0')}_snapshot.json`;
  if (!snapshotFiles.includes(latestSnapshot)) {
    throw new Error(`Latest schema snapshot is missing: drizzle/meta/${latestSnapshot}.`);
  }
}

export function getPendingMigrations(migrations, appliedTimestamps) {
  const applied = new Set([...appliedTimestamps].map(String));
  return migrations.filter((migration) => !applied.has(String(migration.when)));
}

// The desktop shell tells "update the app" from a failed migration by it.
export const SCHEMA_NEWER_EXIT_CODE = 2;
const SCHEMA_NEWER_CODE = 'QN_SCHEMA_NEWER';

/**
 * How the database's recorded migrations compare with the journal's:
 * `{ status: 'current' | 'older' | 'newer', dbVersion, appVersion }`,
 * versions being journal `when`s (what record() stores as created_at), the
 * one order validateMigrationFiles keeps strict: tags aren't (two 0125s).
 * newer: a migration recorded after the journal's last, i.e. by a newer build.
 * Unknown ones before it don't count (renumbered migrations; another
 * preview branch's): nothing tells them from a newer build's. older: a journal
 * migration not applied yet, as getPendingMigrations judges it. newer wins: a
 * newer build applies what is missing itself. dbVersion is the latest recorded
 * (null: none), so an older database can have the app's.
 * Copied in src/lib/db/schema-version.ts, which ships inside the server bundle; keep in sync.
 */
export function schemaStatus(migrations, appliedTimestamps) {
  const appVersion = migrations.reduce((max, migration) => Math.max(max, Number(migration.when)), -Infinity);
  const applied = [...appliedTimestamps].map(Number);
  const dbVersion = applied.length > 0 ? Math.max(...applied) : null;
  /** @type {'current' | 'older' | 'newer'} */
  let status = 'current';
  if (dbVersion !== null && dbVersion > appVersion) status = 'newer';
  else if (getPendingMigrations(migrations, applied).length > 0) status = 'older';
  return { status, dbVersion, appVersion };
}

/** Copied in src/lib/db/schema-version.ts; keep in sync. */
export function schemaNewerMessage({ dbVersion, appVersion }) {
  return `Update query.new to continue: a newer version migrated this database (schema ${dbVersion}; this version's is ${appVersion}).`;
}

export function loadMigrations(migrationsDir = MIGRATIONS_DIR) {
  const metaDir = path.join(migrationsDir, 'meta');
  const journal = JSON.parse(readFileSync(path.join(metaDir, '_journal.json'), 'utf8'));
  const sqlFiles = readdirSync(migrationsDir).filter((file) => file.endsWith('.sql'));
  const snapshotFiles = readdirSync(metaDir).filter((file) => file.endsWith('_snapshot.json'));

  validateMigrationFiles(journal, sqlFiles, snapshotFiles);

  const migrations = journal.entries.map((entry) => {
    const sql = readFileSync(path.join(migrationsDir, `${entry.tag}.sql`), 'utf8');
    return {
      tag: entry.tag,
      when: entry.when,
      hash: createHash('sha256').update(sql).digest('hex'),
      sql,
    };
  });
  for (const migration of migrations) validateConcurrentStatements(migration);
  return migrations;
}

/** @param {Record<string, string | undefined>} [env] */
function requiredEnvironment(name, env = process.env) {
  const value = env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

// Copy of resolveDbConnectionConfig in src/lib/db/connection-config.ts: this
// file ships alone into the image and cannot import TypeScript. Keep in sync.
/** @param {Record<string, string | undefined>} [env] */
export function resolveConnectionConfig(
  env = process.env,
  { readFile = (file) => readFileSync(file, 'utf8'), warn = console.warn } = {},
) {
  const connection = env.DATABASE_URL
    ? { connectionString: env.DATABASE_URL }
    : {
        host: requiredEnvironment('DATABASE_HOST', env),
        port: Number(env.DATABASE_PORT || 5432),
        user: requiredEnvironment('DATABASE_USER', env),
        password: requiredEnvironment('DATABASE_PASSWORD', env),
        database: requiredEnvironment('DATABASE_NAME', env),
      };

  if (env.DATABASE_SSL !== 'true') return { ...connection, ssl: false };

  const rejectUnauthorized = env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false';
  if (!rejectUnauthorized) {
    warn(
      '[db] DATABASE_SSL_REJECT_UNAUTHORIZED=false: the database TLS certificate is NOT verified. ' +
        'Set DATABASE_SSL_CA instead.',
    );
  }

  const caPath = env.DATABASE_SSL_CA;
  let ca;
  if (caPath) {
    try {
      ca = readFile(caPath);
    } catch (error) {
      throw new Error(`DATABASE_SSL_CA: cannot read ${caPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { ...connection, ssl: ca ? { rejectUnauthorized, ca } : { rejectUnauthorized } };
}

// A migration whose first line is PER_STATEMENT_DIRECTIVE runs each statement
// (split on drizzle's breakpoints) in its own transaction, or outside one for a
// concurrent index statement, so it never holds more than the locks of one
// statement. Use it for DDL on busy tables: one transaction holding many tables'
// locks until it commits can deadlock with app transactions that write those
// tables in another order. Each statement must be safe to re-run, even after
// later ones (IF NOT EXISTS, duplicate_object guards; never drop and recreate
// the same object): a failure part-way leaves the statements before it
// committed and the rerun repeats them, and another migrator may run between
// statements.
export const PER_STATEMENT_DIRECTIVE = '-- migrate:per-statement';
// Short: while a statement waits for its table, that table's new queries
// queue behind it. This bounds how long each attempt waits for the lock (not
// how long a statement holds it once granted: a validating scan keeps it until
// done). Retried below. Under Postgres's default deadlock_timeout (1s), so the
// migrator usually gives up first; an app transaction that was already
// waiting when the migrator started waiting can still be the deadlock victim.
const PER_STATEMENT_LOCK_TIMEOUT = '900ms';
// Waits between attempts of a per-statement statement that hit a lock timeout
// or a deadlock; the last failure is thrown.
const PER_STATEMENT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

export function isPerStatement(sql) {
  return sql.trimStart().split('\n', 1)[0].trim() === PER_STATEMENT_DIRECTIVE;
}

/** The statements between drizzle's breakpoints, without chunks that are only comments. */
export function splitStatements(sql) {
  return sql
    .split('--> statement-breakpoint')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.split('\n').some((line) => line.trim() && !line.trim().startsWith('--')));
}

/**
 * Pending migrations in the order they run: consecutive ordinary migrations
 * share one transaction, as before; each per-statement migration runs alone.
 */
export function planMigrationBatches(pending) {
  const batches = [];
  for (const migration of pending) {
    if (isPerStatement(migration.sql)) {
      batches.push({ perStatement: true, migrations: [migration] });
    } else if (batches.length > 0 && !batches.at(-1).perStatement) {
      batches.at(-1).migrations.push(migration);
    } else {
      batches.push({ perStatement: false, migrations: [migration] });
    }
  }
  return batches;
}

/**
 * The lock_timeout for one per-statement statement. VALIDATE CONSTRAINT takes
 * SHARE UPDATE EXCLUSIVE, which app reads and writes don't wait behind, so it
 * can wait as long as an ordinary migration: past deadlock_timeout, which is
 * when Postgres cancels an autovacuum holding the same lock.
 */
export function perStatementLockTimeout(statement) {
  // A concurrent build's waits (its SHARE UPDATE EXCLUSIVE lock, and older
  // snapshots near its end) block no app traffic, and a timeout throws the
  // whole build away, so it may wait as long as for the migrator lock.
  if (concurrentIndex(statement)) return LOCK_WAIT_TIMEOUT;
  return isValidate(statement) ? LOCK_TIMEOUT : PER_STATEMENT_LOCK_TIMEOUT;
}

/** The statement_timeout for one per-statement statement: longer for VALIDATE CONSTRAINT and concurrent index builds (see VALIDATE_STATEMENT_TIMEOUT). */
export function perStatementStatementTimeout(statement) {
  return isValidate(statement) || concurrentIndex(statement) ? VALIDATE_STATEMENT_TIMEOUT : STATEMENT_TIMEOUT;
}

// The statement with comments blanked out, quoted names and strings kept:
// migration headers describe later statements too, so only the code counts.
function codeOf(statement) {
  return statement.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (token) =>
    token.startsWith('--') || token.startsWith('/*') ? ' ' : token,
  );
}

const IDENT = String.raw`(?:"(?:[^"]|"")*"|[\p{L}_][\p{L}\p{N}_$]*)`;

function isValidate(statement) {
  // VALIDATE must be its own ALTER statement/chunk, not embedded in DO or a
  // multi-action ALTER (the per-statement migrations keep that contract).
  return new RegExp(String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${IDENT}(?:\s*\.\s*${IDENT})?\s+VALIDATE\s+CONSTRAINT\b`, 'iu').test(codeOf(statement));
}

const unquote = (ident) => (ident.startsWith('"') ? ident.slice(1, -1).replace(/""/g, '"') : ident.toLowerCase());
const quoteIdent = (name) => `"${name.replace(/"/g, '""')}"`;

const CREATE_CONCURRENTLY = new RegExp(
  String.raw`^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})\s+ON\s+(?:ONLY\s+)?(${IDENT})\s*\.\s*${IDENT}`,
  'iu',
);
const DROP_CONCURRENTLY = new RegExp(String.raw`^\s*DROP\s+INDEX\s+CONCURRENTLY\s+(?:IF\s+EXISTS\s+)?(${IDENT})\s*\.\s*(${IDENT})`, 'iu');

/**
 * A CREATE INDEX CONCURRENTLY or DROP INDEX CONCURRENTLY statement, which
 * Postgres refuses inside a transaction block: `{ action, schema, name }` of
 * its index, or null for any other statement. The table (or index, for a drop)
 * must be schema-qualified, so an INVALID leftover can be found by name.
 */
export function concurrentIndex(statement) {
  const code = codeOf(statement);
  const create = CREATE_CONCURRENTLY.exec(code);
  if (create) return { action: 'create', schema: unquote(create[2]), name: unquote(create[1]) };
  const drop = DROP_CONCURRENTLY.exec(code);
  if (drop) return { action: 'drop', schema: unquote(drop[1]), name: unquote(drop[2]) };
  return null;
}

/**
 * Throws unless every CONCURRENTLY in `migration` is a statement the migrator
 * can run outside a transaction: alone in a chunk of a per-statement migration,
 * with a schema-qualified name. An ordinary migration runs in one transaction,
 * where Postgres would refuse it at deploy time; this fails `--check` instead.
 */
export function validateConcurrentStatements(migration) {
  const perStatement = isPerStatement(migration.sql);
  for (const statement of perStatement ? splitStatements(migration.sql) : [migration.sql]) {
    if (!/\bCONCURRENTLY\b/i.test(codeOf(statement))) continue;
    if (!perStatement) {
      throw new Error(`Migration ${migration.tag} uses CONCURRENTLY, which only a ${PER_STATEMENT_DIRECTIVE} migration can run.`);
    }
    if (!concurrentIndex(statement)) {
      throw new Error(
        `Migration ${migration.tag}: CONCURRENTLY is supported only as CREATE [UNIQUE] INDEX CONCURRENTLY <name> ON <schema>.<table> or DROP INDEX CONCURRENTLY <schema>.<name>: ${statement.slice(0, 120)}`,
      );
    }
    // Several statements in one query run as one implicit transaction, where
    // Postgres refuses CONCURRENTLY.
    const statements = codeOf(statement).replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, '""').split(';').filter((s) => s.trim());
    if (statements.length !== 1) {
      throw new Error(`Migration ${migration.tag}: a CONCURRENTLY statement must be alone in its chunk: ${statement.slice(0, 120)}`);
    }
  }
}

/**
 * lock_not_available (lock_timeout) or deadlock_detected raised by a migration's
 * own statement: safe to retry it, since per-statement migrations are
 * idempotent. Not the wait for the migrator lock, which has its own timeout.
 */
export function isRetryableLockError(error) {
  return error?.fromStatement === true && (error.code === '55P03' || error.code === '40P01');
}

async function applyMigrations(migrations, { refuseNewer = false } = {}) {
  const { config } = await import('dotenv');
  config({ path: path.resolve(process.cwd(), '.env.local'), quiet: true });

  const { default: pg } = await import('pg');
  const pool = new pg.Pool(resolveConnectionConfig());
  const client = await pool.connect();

  // Serializes migrators (and older builds' ones, which take the transaction-level
  // lock on the same key: the two conflict). Polled outside any transaction, so a
  // waiting migrator holds no snapshot: a CREATE INDEX CONCURRENTLY waits for
  // every older snapshot to end, and a waiter blocked inside a statement would
  // deadlock with the build that holds the lock.
  async function acquireMigratorLock() {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [MIGRATION_LOCK]);
      if (rows[0].locked) return;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`Another migrator held ${MIGRATION_LOCK} for over ${LOCK_WAIT_TIMEOUT}.`), { code: '55P03' });
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }

  async function releaseMigratorLock() {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK]);
    } catch (error) {
      // Only on a broken connection, whose session (and lock) is gone anyway.
      console.error('Failed to release the migrator lock:', error);
    }
  }

  // One transaction: serialized with every other migrator, timeouts set, the
  // migrations table in place. `work` gets the migrations still pending.
  async function inTransaction(work, lockTimeout = LOCK_TIMEOUT, statementTimeout = STATEMENT_TIMEOUT) {
    await acquireMigratorLock();
    try {
      await client.query('BEGIN');
      // Fail fast instead of queueing DDL behind live traffic.
      await client.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
      await client.query(`SET LOCAL statement_timeout = '${statementTimeout}'`);
      await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
      await client.query(`
        CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
          id SERIAL PRIMARY KEY,
          hash text NOT NULL,
          created_at bigint
        )
      `);
      const result = await client.query(
        'SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at',
      );
      const applied = result.rows.map((row) => row.created_at);
      const value = await work(getPendingMigrations(migrations, applied), applied);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Failed to roll back the migration transaction:', rollbackError);
      }
      throw error;
    } finally {
      await releaseMigratorLock();
    }
  }

  // A concurrent index statement can't run in a transaction block; it runs
  // under the same migrator lock, with session-level timeouts reset after.
  async function outsideTransaction(work, lockTimeout, statementTimeout) {
    await acquireMigratorLock();
    try {
      await client.query(`SET lock_timeout = '${lockTimeout}'`);
      await client.query(`SET statement_timeout = '${statementTimeout}'`);
      const result = await client.query('SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at');
      return await work(getPendingMigrations(migrations, result.rows.map((row) => row.created_at)));
    } finally {
      try {
        await client.query('RESET lock_timeout');
        await client.query('RESET statement_timeout');
      } catch (error) {
        console.error('Failed to reset the migrator session timeouts:', error);
      }
      await releaseMigratorLock();
    }
  }

  // An interrupted CREATE INDEX CONCURRENTLY leaves an INVALID index that IF
  // NOT EXISTS would then keep; drop it so the retry builds a usable one.
  async function dropInvalidIndex({ schema, name }) {
    const invalid = await client.query(
      `SELECT 1 FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND NOT i.indisvalid`,
      [schema, name],
    );
    if (invalid.rowCount === 0) return;
    console.warn(`Dropping INVALID index ${schema}.${name} left by an interrupted build before rebuilding it.`);
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(schema)}.${quoteIdent(name)}`);
  }

  async function record(migration) {
    await client.query(
      'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
      [migration.hash, migration.when],
    );
  }

  const stillPending = (pending, migration) => pending.some((p) => String(p.when) === String(migration.when));

  try {
    const batches = await inTransaction(async (pending, applied) => {
      // Judged when planning, under the migrator lock. Later batches take the
      // lock again without re-judging; a newer migrator racing in between is
      // caught by the server's own check at start (schema-version.ts).
      const version = refuseNewer ? schemaStatus(migrations, applied) : null;
      if (version?.status === 'newer') {
        throw Object.assign(new Error(schemaNewerMessage(version)), { code: SCHEMA_NEWER_CODE });
      }
      return planMigrationBatches(pending);
    });
    if (batches.length === 0) {
      console.log('Database migrations are already up to date.');
      return;
    }

    let applied = 0;
    for (const batch of batches) {
      if (!batch.perStatement) {
        applied += await inTransaction(async (pending) => {
          let n = 0;
          for (const migration of batch.migrations) {
            if (!stillPending(pending, migration)) continue;
            console.log(`Applying ${migration.tag}...`);
            await client.query(migration.sql);
            await record(migration);
            n += 1;
          }
          return n;
        });
        continue;
      }

      const [migration] = batch.migrations;
      const statements = splitStatements(migration.sql);
      console.log(`Applying ${migration.tag} (${statements.length} statements, each committed on its own)...`);
      let done = false;
      for (const statement of statements) {
        const concurrent = concurrentIndex(statement);
        const run = concurrent ? outsideTransaction : inTransaction;
        for (let attempt = 0; ; attempt += 1) {
          try {
            done = await run(async (pending) => {
              // Another migrator finished it meanwhile.
              if (!stillPending(pending, migration)) return true;
              try {
                if (concurrent?.action === 'create') await dropInvalidIndex(concurrent);
                await client.query(statement);
              } catch (error) {
                if (error && typeof error === 'object') error.fromStatement = true;
                throw error;
              }
              return false;
            }, perStatementLockTimeout(statement), perStatementStatementTimeout(statement));
            break;
          } catch (error) {
            if (!isRetryableLockError(error) || attempt >= PER_STATEMENT_RETRY_DELAYS_MS.length) throw error;
            const delay = PER_STATEMENT_RETRY_DELAYS_MS[attempt];
            console.warn(`${migration.tag}: ${error.code === '40P01' ? 'deadlock' : 'lock timeout'}, retrying in ${delay} ms`);
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
        if (done) break;
      }
      applied += await inTransaction(async (pending) => {
        if (!stillPending(pending, migration)) return 0;
        await record(migration);
        return 1;
      });
    }

    if (applied > 0) {
      console.log(`Applied ${applied} migration${applied === 1 ? '' : 's'}.`);
    } else {
      console.log('Database migrations are already up to date.');
    }
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const migrations = loadMigrations();
  if (process.argv.includes('--check')) {
    console.log(`Validated ${migrations.length} journaled migrations.`);
    return;
  }
  // --desktop: the desktop shell's step before it starts the server,
  // which refuses an older database there. A newer one is refused here too,
  // with SCHEMA_NEWER_EXIT_CODE. Without it, as before: Kubernetes' init
  // container migrates while old pods still serve, and a rollback's migrator
  // finds a newer database and leaves it be.
  await applyMigrations(migrations, { refuseNewer: process.argv.includes('--desktop') });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error('Database migration failed:', error);
    process.exitCode = error?.code === SCHEMA_NEWER_CODE ? SCHEMA_NEWER_EXIT_CODE : 1;
  });
}
