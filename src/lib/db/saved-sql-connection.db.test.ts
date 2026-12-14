import { describe, expect, it } from 'vitest';
import { loadMigrations, resolveConnectionConfig, splitStatements } from '../../../scripts/migrate.mjs';
import { widgetHasSql } from '@/lib/dashboards/data-sources';

/**
 * drizzle/0098's backfill (W.8) against a real, migrated Postgres:
 * rows that hold SQL get the legacy connection 'warehouse', rows without SQL
 * keep null, and a second run changes nothing, not even a row since moved to
 * another connection. The widgets it selects are those widgetHasSql says run
 * SQL. Runs in a transaction that is rolled back, only with
 * SAVED_SQL_CONNECTION_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.SAVED_SQL_CONNECTION_DB_TESTS === '1')('the saved-SQL connection backfill against Postgres', async () => {
  const { default: pg } = await import('pg');
  const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0098_saved_sql_connection')!;

  const WIDGETS = {
    bareQuery: { query: 'select 1', data_source: null, config: { type: 'bar' } },
    snowflakeSource: { query: null, data_source: { kind: 'snowflake', query: 'select 2' }, config: { type: 'bar' } },
    grainsOnly: { query: null, data_source: null, config: { type: 'line', granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: 'select 3' }] } } },
    aggregateOnly: { query: null, data_source: null, config: { type: 'line', aggregate: { query: 'select 4' } } },
    toolSource: { query: null, data_source: { kind: 'tool', tool: 'get_cloud_spend', args: {} }, config: { type: 'bar' } },
    // data_source wins over the legacy column: the query never runs.
    toolOverQuery: { query: 'select 5', data_source: { kind: 'tool', tool: 'get_cloud_spend', args: {} }, config: { type: 'bar' } },
    inline: { query: null, data_source: null, config: { type: 'bar', data: [{ x: 1 }] } },
  } as const;

  it('sets the rows with SQL to the warehouse connection, and re-runs as a no-op', async () => {
    const client = new pg.Client(resolveConnectionConfig());
    await client.connect();
    try {
      await client.query('BEGIN');
      const one = async (text: string, values: unknown[] = []) => (await client.query(text, values)).rows[0];
      const org = await one(`INSERT INTO app.organizations (slug, name) VALUES ($1, 'W.8 backfill') RETURNING id`, [`w8-${crypto.randomUUID()}`]);
      const user = await one(`INSERT INTO app.profiles (email) VALUES ($1) RETURNING id`, [`w8-${crypto.randomUUID()}@example.test`]);
      const session = await one(`INSERT INTO app.sessions (org_id, user_id) VALUES ($1, $2) RETURNING id`, [org.id, user.id]);
      const withSql = await one(`INSERT INTO app.artifacts (session_id, type, data, query) VALUES ($1, 'chart', '{}', 'select 1') RETURNING id`, [session.id]);
      const withoutSql = await one(`INSERT INTO app.artifacts (session_id, type, data) VALUES ($1, 'kpi', '{}') RETURNING id`, [session.id]);
      const dashboard = await one(`INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'W.8') RETURNING id`, [org.id, user.id, session.id]);
      const widgetIds: Record<string, string> = {};
      for (const [name, w] of Object.entries(WIDGETS)) {
        widgetIds[name] = (await one(
          `INSERT INTO app.dashboard_widgets (dashboard_id, type, config, position, query, data_source) VALUES ($1, 'chart', $2, '{"x":0,"y":0,"w":6,"h":4}', $3, $4) RETURNING id`,
          [dashboard.id, w.config, w.query, w.data_source],
        )).id;
      }
      const sq = await one(
        `INSERT INTO app.scheduled_queries (org_id, user_id, name, sql_query, cron_expression, schedule_label, threshold_metric, threshold_operator, threshold_value)
         VALUES ($1, $2, 'W.8', 'select 1', '0 9 * * *', 'Daily', 'row_count', 'gt', 0) RETURNING id`,
        [org.id, user.id],
      );
      const run = await one(`INSERT INTO app.scheduled_query_runs (scheduled_query_id, status) VALUES ($1, 'completed') RETURNING id`, [sq.id]);

      const state = async () => ({
        artifacts: Object.fromEntries((await client.query(`SELECT id, connection_id FROM app.artifacts WHERE session_id = $1`, [session.id])).rows.map((r) => [r.id, r.connection_id])),
        widgetRows: (await client.query(`SELECT id, connection_id FROM app.dashboard_widgets WHERE dashboard_id = $1`, [dashboard.id])).rows,
        scheduledQuery: (await one(`SELECT connection_id FROM app.scheduled_queries WHERE id = $1`, [sq.id])).connection_id,
        run: (await one(`SELECT connection_id FROM app.scheduled_query_runs WHERE id = $1`, [run.id])).connection_id,
      });
      const widgetConnections = async () => {
        const rows = (await state()).widgetRows;
        return Object.fromEntries(Object.entries(widgetIds).map(([name, id]) => [name, rows.find((r) => r.id === id)!.connection_id]));
      };

      // Rows an older build wrote: no connection recorded.
      expect(await widgetConnections()).toEqual(Object.fromEntries(Object.keys(WIDGETS).map((name) => [name, null])));
      for (const statement of splitStatements(migration.sql)) await client.query(statement);

      const after = await state();
      expect(after.artifacts).toEqual({ [withSql.id]: 'warehouse', [withoutSql.id]: null });
      expect(await widgetConnections()).toEqual({
        bareQuery: 'warehouse',
        snowflakeSource: 'warehouse',
        grainsOnly: 'warehouse',
        aggregateOnly: 'warehouse',
        toolSource: null,
        toolOverQuery: null,
        inline: null,
      });
      expect([after.scheduledQuery, after.run]).toEqual(['warehouse', 'warehouse']);

      // The SQL and the code select the same widgets.
      for (const [name, w] of Object.entries(WIDGETS)) {
        expect([name, widgetHasSql({ type: 'chart', config: w.config, query: w.query, queryParams: null, dataSource: w.data_source as never })])
          .toEqual([name, (await widgetConnections())[name] === 'warehouse']);
      }

      // Re-run: nothing changes, a row moved since included.
      await client.query(`UPDATE app.artifacts SET connection_id = 'finance' WHERE id = $1`, [withSql.id]);
      const widgetsBefore = await widgetConnections();
      for (const statement of splitStatements(migration.sql)) await client.query(statement);
      expect((await state()).artifacts).toEqual({ [withSql.id]: 'finance', [withoutSql.id]: null });
      expect(await widgetConnections()).toEqual(widgetsBefore);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });
});
