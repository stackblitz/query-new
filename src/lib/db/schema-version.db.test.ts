import { describe, expect, it } from 'vitest';
import { loadMigrations, resolveConnectionConfig } from '../../../scripts/migrate.mjs';
import { readSchemaVersion } from './schema-version';

/**
 * readSchemaVersion against a real Postgres that scripts/migrate.mjs migrated
 * to this build. Rows are added and removed in a transaction that is
 * rolled back. The unit suite has no database, so this runs only with
 * SCHEMA_VERSION_DB_TESTS=1 and DATABASE_URL.
 */

describe.runIf(process.env.SCHEMA_VERSION_DB_TESTS === '1')('schema version against Postgres', async () => {
  const { default: pg } = await import('pg');
  const latest = loadMigrations().at(-1)!;

  async function inRolledBackTransaction(run: (query: NonNullable<Parameters<typeof readSchemaVersion>[0]>) => Promise<void>) {
    const client = new pg.Client(resolveConnectionConfig());
    await client.connect();
    try {
      await client.query('BEGIN');
      await run((text) => client.query(text));
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  }

  it('reads a migrated database as current, then newer and older as rows change', async () => {
    await inRolledBackTransaction(async (query) => {
      expect(await readSchemaVersion(query)).toEqual({ status: 'current', dbVersion: latest.when, appVersion: latest.when });

      await query(`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('later', ${latest.when + 1})`);
      expect(await readSchemaVersion(query)).toMatchObject({ status: 'newer', dbVersion: latest.when + 1 });

      await query(`DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= ${latest.when}`);
      expect(await readSchemaVersion(query)).toMatchObject({ status: 'older' });
    });
  });
});
