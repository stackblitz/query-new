import { describe, expect, it } from 'vitest';
import { loadMigrations, resolveConnectionConfig, splitStatements } from '../../../scripts/migrate.mjs';

/**
 * drizzle's purge_daily_usage_connection migration against a real
 * Postgres, on a copy of warehouse_query_daily_usage in a schema of its own (the
 * shared test database's table is already migrated), published for UPDATE and
 * DELETE as a replica would be. From main's (org_id, day) key it keeps a primary
 * key at every step, an older build's purge upsert works until the key swap and
 * a new build's from the new index on; from the earlier versions of this
 * migration (no primary key) it ends the same. A second run changes nothing.
 * Runs only with RETENTION_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.RETENTION_DB_TESTS === '1')('the daily usage connection migration against Postgres', async () => {
  const { default: pg } = await import('pg');
  const migration = loadMigrations().find((m: { tag: string }) => m.tag.endsWith('_purge_daily_usage_connection'))!;
  const statements: string[] = splitStatements(migration.sql);
  const ORG = '00000000-0000-4000-8000-000000001654';

  const STARTS = {
    main: `CONSTRAINT warehouse_query_daily_usage_org_id_day_pk PRIMARY KEY (org_id, day)`,
    // The first version: NULLS NOT DISTINCT unique constraint, primary key dropped.
    nullsNotDistinct: `connection_id text, CONSTRAINT warehouse_query_daily_usage_org_day_connection_key UNIQUE NULLS NOT DISTINCT (org_id, day, connection_id)`,
    // The second: a unique index on coalesce(connection_id, ''), primary key dropped.
    expressionIndex: `connection_id text`,
  } as const;

  it.each(Object.keys(STARTS) as (keyof typeof STARTS)[])('ends with the (org_id, day, connection_id) primary key from %s', async (start) => {
    const client = new pg.Client(resolveConnectionConfig());
    const schema = `dat1654_${crypto.randomUUID().replaceAll('-', '')}`;
    const table = `"${schema}"."warehouse_query_daily_usage"`;
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`CREATE TABLE ${table} (org_id uuid NOT NULL, day date NOT NULL, query_count integer NOT NULL, duration_ms bigint NOT NULL, ${STARTS[start]})`);
      if (start === 'expressionIndex') {
        await client.query(`CREATE UNIQUE INDEX warehouse_query_daily_usage_org_day_connection_key ON ${table} (org_id, day, coalesce(connection_id, ''))`);
      }
      if (start === 'main') {
        await client.query(`INSERT INTO ${table} VALUES ($1, '2031-07-01', 5, 7000), ($1, '2031-07-02', 1, 100)`, [ORG]);
      } else {
        await client.query(`INSERT INTO ${table} VALUES ($1, '2031-07-01', 5, 7000, NULL), ($1, '2031-07-01', 2, 2000, 'wh-a'), ($1, '2031-07-02', 1, 100, NULL)`, [ORG]);
      }
      await client.query(`CREATE PUBLICATION "${schema}" FOR TABLE ${table} WITH (publish = 'insert, update, delete')`);

      const primaryKeys = async () =>
        (await client.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'p'`, [table])).rows.map((r) => r.def);
      // In a transaction rolled back, so the rows stay as they were.
      const attempt = async (text: string) => {
        await client.query('BEGIN');
        try {
          await client.query(text, [ORG]);
        } finally {
          await client.query('ROLLBACK');
        }
      };
      const published = () => attempt(`WITH u AS (UPDATE ${table} SET duration_ms = duration_ms WHERE org_id = $1) DELETE FROM ${table} WHERE org_id = $1`);
      // The purge's rollup as an older build and this one write it.
      const oldUpsert = () =>
        attempt(`INSERT INTO ${table} AS u (org_id, day, query_count, duration_ms) VALUES ($1, '2031-07-01', 1, 1)
          ON CONFLICT (org_id, day) DO UPDATE SET query_count = u.query_count + excluded.query_count`);
      const newUpsert = () =>
        attempt(`INSERT INTO ${table} AS u (org_id, day, connection_id, query_count, duration_ms) VALUES ($1, '2031-07-01', '', 1, 1)
          ON CONFLICT (org_id, day, connection_id) DO UPDATE SET query_count = u.query_count + excluded.query_count`);

      const swap = statements.findIndex((s) => s.includes('PRIMARY KEY USING INDEX'));
      const newIndex = statements.findIndex((s) => /CREATE UNIQUE INDEX CONCURRENTLY/.test(s));
      expect(newIndex).toBeGreaterThanOrEqual(0);
      expect(swap).toBeGreaterThan(newIndex);
      for (const [i, statement] of statements.entries()) {
        await client.query(statement.replaceAll('"app"', `"${schema}"`));
        if (start !== 'main') continue;
        expect(await primaryKeys()).toHaveLength(1);
        await published();
        if (i < swap) await oldUpsert();
        else await expect(oldUpsert()).rejects.toMatchObject({ code: '42P10' });
        if (i >= newIndex) await newUpsert();
        else await expect(newUpsert()).rejects.toMatchObject({ code: '42P10' });
      }
      for (const statement of statements) await client.query(statement.replaceAll('"app"', `"${schema}"`));

      expect(await primaryKeys()).toEqual(['PRIMARY KEY (org_id, day, connection_id)']);
      // The default identity (the primary key), not the backfill's full-row one.
      expect((await client.query(`SELECT relreplident FROM pg_class WHERE oid = $1::regclass`, [table])).rows).toEqual([{ relreplident: 'd' }]);
      const indexes = (await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname = $1`, [schema])).rows.map((r) => r.indexname);
      expect(indexes).toEqual(['warehouse_query_daily_usage_org_id_day_connection_id_pk']);
      const column = (await client.query(`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'connection_id'`, [schema])).rows;
      expect(column).toEqual([{ is_nullable: 'NO', column_default: "''::text" }]);
      const rows = (await client.query(`SELECT day::text, connection_id, query_count FROM ${table} ORDER BY day, connection_id`)).rows;
      expect(rows).toEqual(
        start === 'main'
          ? [{ day: '2031-07-01', connection_id: '', query_count: 5 }, { day: '2031-07-02', connection_id: '', query_count: 1 }]
          : [{ day: '2031-07-01', connection_id: '', query_count: 5 }, { day: '2031-07-01', connection_id: 'wh-a', query_count: 2 }, { day: '2031-07-02', connection_id: '', query_count: 1 }],
      );
      await published();
      await newUpsert();
      await expect(oldUpsert()).rejects.toMatchObject({ code: '42P10' });
    } finally {
      await client.query(`DROP PUBLICATION IF EXISTS "${schema}"`);
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    }
  });
});
