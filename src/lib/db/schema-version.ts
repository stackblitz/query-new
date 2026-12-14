import journal from '../../../drizzle/meta/_journal.json';

export type SchemaStatus = 'current' | 'older' | 'newer';

/** Versions are journal `when`s; dbVersion is the latest recorded, null when nothing is. */
export interface SchemaVersion {
  status: SchemaStatus;
  dbVersion: number | null;
  appVersion: number;
}

type Query = (text: string) => Promise<{ rows: Record<string, unknown>[] }>;

// The schema this build expects: the journal is bundled in at build time, so
// it holds wherever the server runs from, with or without drizzle/ beside it.
const APP_MIGRATIONS: readonly { when: number }[] = journal.entries;

/**
 * schemaStatus in scripts/migrate.mjs, which says why it judges as it does;
 * keep the two in sync (migrate-script.test.ts compares them). A copy, not an
 * import: the server bundle would take in the migrator, pg import and all.
 */
export function compareSchemaVersion(
  migrations: readonly { when: number | string }[],
  appliedTimestamps: Iterable<number | string>,
): SchemaVersion {
  const appVersion = migrations.reduce((max, migration) => Math.max(max, Number(migration.when)), -Infinity);
  const applied = new Set([...appliedTimestamps].map(Number));
  const dbVersion = applied.size > 0 ? Math.max(...applied) : null;
  let status: SchemaStatus = 'current';
  if (dbVersion !== null && dbVersion > appVersion) status = 'newer';
  else if (migrations.some((migration) => !applied.has(Number(migration.when)))) status = 'older';
  return { status, dbVersion, appVersion };
}

/** schemaNewerMessage in scripts/migrate.mjs; keep in sync. */
export function schemaNewerMessage({ dbVersion, appVersion }: SchemaVersion): string {
  return `Update query.new to continue: a newer version migrated this database (schema ${dbVersion}; this version's is ${appVersion}).`;
}

async function poolQuery(text: string) {
  const { getPool } = await import('./index');
  return getPool().query(text);
}

/** The app database against this build, from what scripts/migrate.mjs records. */
export async function readSchemaVersion(query: Query = poolQuery): Promise<SchemaVersion> {
  // Absent until the first migration: a new database, or one only db:push set up.
  const { rows } = await query("SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present");
  const applied = rows[0]?.present
    ? (await query('SELECT created_at FROM drizzle.__drizzle_migrations')).rows.map((row) => row.created_at as string)
    : [];
  return compareSchemaVersion(APP_MIGRATIONS, applied);
}

/**
 * Fails the start of a desktop server whose database isn't at this build's
 * schema. The desktop shell migrates first (`node scripts/migrate.mjs
 * --desktop`), so this only catches a newer database, or a shell that skipped
 * that step. Server mode checks nothing and queries nothing, as before: the
 * init container (or the self-host entrypoint) migrates, and during a rolling
 * deploy the old pods serve on the new schema, which migrations must keep
 * working for them, so a newer database is no reason to stop.
 */
export async function checkSchemaVersionAtStartup(query?: Query): Promise<void> {
  // Read directly until the capabilities module owns QN_MODE.
  if (process.env.QN_MODE !== 'desktop') return;
  const version = await readSchemaVersion(query);
  if (version.status === 'newer') throw new Error(schemaNewerMessage(version));
  if (version.status === 'older') {
    throw new Error(
      `The database is older than this version of query.new (schema ${version.dbVersion ?? 'none'}; this version's is ${version.appVersion}): ` +
        'run node scripts/migrate.mjs --desktop before starting the server.',
    );
  }
}
