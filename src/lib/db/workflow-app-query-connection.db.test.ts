import { describe, expect, it } from 'vitest';
import { loadMigrations, resolveConnectionConfig, splitStatements } from '../../../scripts/migrate.mjs';

/**
 * drizzle/0097's backfill (W.8) against a real, migrated Postgres:
 * workflow app query entries that hold SQL get the legacy connection
 * 'warehouse' and keep everything else; entries with a connection or without
 * SQL are left as they are, and a workflow with nothing to set is not written.
 * Only in orgs whose latest org.yaml has no `connections` section: elsewhere
 * the default may be another connection, so entries stay unset.
 * A second run changes nothing, not even an entry since moved to another
 * connection. Runs in a transaction that is rolled back, only with
 * WORKFLOW_APP_CONNECTION_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.WORKFLOW_APP_CONNECTION_DB_TESTS === '1')('the workflow app query connection backfill against Postgres', async () => {
  const { default: pg } = await import('pg');
  const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0097_workflow_app_query_connection')!;

  const LEGACY = { sql: 'SELECT * FROM t WHERE n = :n', description: 'Rows', params: { n: { type: 'number', default: 1 } }, columns: ['N'] };
  const APPS = {
    // Saved by an older build: gets 'warehouse'; the rest of each entry stays.
    mixed: {
      legacy: LEGACY,
      connected: { sql: 'SELECT 2', connectionId: 'sales' },
      blank: { sql: '   ' },
      noSql: { description: 'not a query' },
      notObject: 'junk',
    },
    // Nothing to set: not written.
    allConnected: { a: { sql: 'SELECT 1', connectionId: 'finance' } },
    empty: {},
  };

  it('sets the entries with SQL to the warehouse connection, and re-runs as a no-op', async () => {
    const client = new pg.Client(resolveConnectionConfig());
    await client.connect();
    try {
      await client.query('BEGIN');
      const one = async (text: string, values: unknown[] = []) => (await client.query(text, values)).rows[0];
      const org = await one(`INSERT INTO app.organizations (slug, name) VALUES ($1, 'W.8 workflow apps') RETURNING id`, [`w8-apps-${crypto.randomUUID()}`]);
      const user = await one(`INSERT INTO app.profiles (email) VALUES ($1) RETURNING id`, [`w8-apps-${crypto.randomUUID()}@example.test`]);
      const ids: Record<string, string> = {};
      for (const [name, appQueries] of Object.entries(APPS)) {
        ids[name] = (await one(
          `INSERT INTO app.workflows (org_id, user_id, name, system_prompt, app_queries) VALUES ($1, $2, $3, 'p', $4) RETURNING id`,
          [org.id, user.id, name, appQueries],
        )).id;
      }
      const state = async () => Object.fromEntries(
        (await client.query(`SELECT id, app_queries, ctid::text AS ctid FROM app.workflows WHERE org_id = $1`, [org.id])).rows
          .map((r) => [Object.keys(ids).find((k) => ids[k] === r.id)!, { appQueries: r.app_queries, ctid: r.ctid }]),
      );
      const run = async () => {
        for (const statement of splitStatements(migration.sql)) await client.query(statement);
      };

      const before = await state();
      await run();
      const after = await state();

      expect(after.mixed.appQueries).toEqual({ ...APPS.mixed, legacy: { ...LEGACY, connectionId: 'warehouse' } });
      expect(after.allConnected).toEqual(before.allConnected);
      expect(after.empty).toEqual(before.empty);

      // Orgs by their latest org.yaml: a `connections` section (default `sales`, a non-default
      // `warehouse`) leaves entries unset and the row unwritten; a legacy-only latest version pins.
      const versions: Record<string, string[]> = {
        connectionsDefaultSales: [
          'warehouse:\n  type: snowflake\n',
          'connections:\n  sales: { type: snowflake, label: S, default: true }\n  warehouse: { type: snowflake, label: W, enabled: true }\n',
        ],
        backToLegacy: ['connections:\n  sales: { type: snowflake, label: S, default: true }\n', 'warehouse:\n  type: snowflake\n'],
      };
      const orgRows: Record<string, { org: string; workflow: string }> = {};
      for (const [name, yamls] of Object.entries(versions)) {
        const o = await one(`INSERT INTO app.organizations (slug, name) VALUES ($1, 'W.8 workflow apps') RETURNING id`, [`w8-apps-${crypto.randomUUID()}`]);
        for (const yaml of yamls) {
          await client.query(
            `INSERT INTO app.org_config_versions (org_id, version, org_yaml) VALUES ($1, (SELECT COALESCE(max(version), 0) + 1 FROM app.org_config_versions), $2)`,
            [o.id, yaml],
          );
        }
        const wf = await one(
          `INSERT INTO app.workflows (org_id, user_id, name, system_prompt, app_queries) VALUES ($1, $2, $3, 'p', $4) RETURNING id`,
          [o.id, user.id, name, { legacy: LEGACY }],
        );
        orgRows[name] = { org: o.id, workflow: wf.id };
      }
      const row = async (name: string) =>
        one(`SELECT app_queries, ctid::text AS ctid FROM app.workflows WHERE id = $1`, [orgRows[name].workflow]);
      const unpinnedBefore = await row('connectionsDefaultSales');
      await run();
      expect(await row('connectionsDefaultSales')).toEqual(unpinnedBefore);
      expect((await row('backToLegacy')).app_queries).toEqual({ legacy: { ...LEGACY, connectionId: 'warehouse' } });

      // Re-run: nothing is written, an entry moved since included.
      await client.query(`UPDATE app.workflows SET app_queries = jsonb_set(app_queries, '{legacy,connectionId}', '"finance"') WHERE id = $1`, [ids.mixed]);
      const moved = await state();
      await run();
      expect(await state()).toEqual(moved);
      expect(moved.mixed.appQueries.legacy.connectionId).toBe('finance');
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });
});
