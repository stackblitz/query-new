import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSampleTables } from '../../../scripts/sample-data/postgres.mjs';

/**
 * The sample data loaded into a real PostgreSQL: what the renderer's
 * unit test can't show, that the server takes the DDL and the rows and answers
 * with the figures the Snowflake warehouse gives. Runs only with
 * SAMPLE_DATA_DB_TESTS=1 and SAMPLE_DATA_ADMIN_URL, a postgres:// URL for a role
 * that can create databases (a throwaway server: CI's service container or
 * `docker run postgres:16`). It creates databases of its own and drops them.
 *
 *   SAMPLE_DATA_DB_TESTS=1 SAMPLE_DATA_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
 *     npx vitest run src/lib/sample-data/postgres.db.test.ts
 */
describe.runIf(process.env.SAMPLE_DATA_DB_TESTS === '1')('the sample data on a real PostgreSQL', () => {
  const adminUrl = process.env.SAMPLE_DATA_ADMIN_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const database = `acme_freight_${randomBytes(4).toString('hex')}`;
  let admin: pg.Client;
  let client: pg.Client;

  const one = async (sql: string) => (await client.query(sql)).rows[0];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8'`);
    const url = new URL(adminUrl);
    url.pathname = `/${database}`;
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    await loadSampleTables(client);
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin?.end();
  });

  it('holds every row of the nine tables', async () => {
    const counts = await client.query(
      `SELECT 'dim_accounts' AS name, COUNT(*)::int AS n FROM marts.dim_accounts
       UNION ALL SELECT 'dim_carriers', COUNT(*)::int FROM marts.dim_carriers
       UNION ALL SELECT 'dim_calendar', COUNT(*)::int FROM marts.dim_calendar
       UNION ALL SELECT 'fct_shipments', COUNT(*)::int FROM marts.fct_shipments
       UNION ALL SELECT 'fct_invoices', COUNT(*)::int FROM marts.fct_invoices
       UNION ALL SELECT 'fct_subscriptions', COUNT(*)::int FROM marts.fct_subscriptions
       UNION ALL SELECT 'fct_revenue_daily', COUNT(*)::int FROM marts.fct_revenue_daily
       UNION ALL SELECT 'fct_shipments_legacy', COUNT(*)::int FROM marts.fct_shipments_legacy
       UNION ALL SELECT 'fct_revenue_forecast', COUNT(*)::int FROM marts.fct_revenue_forecast`,
    );
    expect(Object.fromEntries(counts.rows.map((r) => [r.name, r.n]))).toEqual({
      dim_accounts: 420,
      dim_carriers: 60,
      dim_calendar: 730,
      fct_shipments: 26427,
      fct_invoices: 6289,
      fct_subscriptions: 324,
      fct_revenue_daily: 15312,
      fct_shipments_legacy: 5144,
      fct_revenue_forecast: 144,
    });
  });

  it('gives the two totals the Snowflake warehouse is verified with', async () => {
    // packs/acme/warehouse/verify.sql reads the same figures through the semantic view.
    const total = await one(`SELECT SUM(total_revenue_usd)::text AS v FROM marts.fct_revenue_daily WHERE revenue_basis = 'recognized'`);
    const mrr = await one(`SELECT SUM(mrr_usd)::text AS v FROM marts.fct_revenue_daily WHERE revenue_basis = 'recognized' AND date_day = DATE '2026-09-30'`);
    expect(total.v).toBe('49311670.18');
    expect(mrr.v).toBe('244220.00');
  });

  it('stores an empty field as NULL, never as an empty string', async () => {
    const plans = await one(`SELECT COUNT(*) FILTER (WHERE current_plan IS NULL)::int AS missing, COUNT(*) FILTER (WHERE current_plan = '')::int AS empty FROM marts.dim_accounts`);
    const reasons = await one(`SELECT COUNT(*) FILTER (WHERE end_reason IS NULL)::int AS missing, COUNT(*) FILTER (WHERE end_reason = '')::int AS empty FROM marts.fct_subscriptions`);
    expect(plans).toEqual({ missing: 259, empty: 0 });
    expect(reasons).toEqual({ missing: 161, empty: 0 });
  });

  it('reads dates and booleans as the data means them: the September 2026 on-time rate, test accounts out', async () => {
    // packs/acme/evals/fixtures/expected-kpis.json, acme-on-time-rate-last-month.
    const september = await one(
      `SELECT COUNT(*)::int AS delivered, ROUND(AVG(CASE WHEN is_on_time THEN 1.0 ELSE 0 END), 6)::text AS on_time_rate
       FROM marts.fct_shipments
       WHERE status = 'delivered' AND NOT is_test_account AND delivered_date >= DATE '2026-09-01' AND delivered_date < DATE '2026-10-01'`,
    );
    expect(september).toEqual({ delivered: 1894, on_time_rate: '0.869588' });
  });

  it('divides one count by another without truncating to an integer', async () => {
    const ratio = await one(`SELECT (SUM(shipment_count) / SUM(active_subscriber_count)) <> TRUNC(SUM(shipment_count) / SUM(active_subscriber_count)) AS fractional FROM marts.fct_revenue_daily WHERE revenue_basis = 'recognized'`);
    expect(ratio.fractional).toBe(true);
  });

  it('finds a table by the three-part name the agent is told to write', async () => {
    expect(await one(`SELECT COUNT(*)::int AS n FROM ${database}.marts.dim_carriers`)).toEqual({ n: 60 });
  });

  it('refuses a three-part name on another database with an error the agent can act on', async () => {
    // 0A000 (feature not supported) is an input error to the adapter: the agent is told to fix its SQL.
    await expect(client.query('SELECT 1 FROM some_other_database.marts.dim_carriers')).rejects.toMatchObject({ code: '0A000' });
  });

  it('serves the comments an agent answers from', async () => {
    const comments = await one(
      `SELECT obj_description('marts.fct_revenue_daily'::regclass, 'pg_class') AS revenue,
              col_description('marts.dim_accounts'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'marts.dim_accounts'::regclass AND attname = 'is_test_account')) AS test_account`,
    );
    expect(comments.revenue).toContain("always filter revenue_basis = 'recognized'");
    expect(comments.test_account).toBe('TRUE for internal QA accounts; exclude them from every customer metric');
  });
});

/**
 * The command users run, node scripts/sample-data/postgres.mjs --load <url>, as a child process: it loads a
 * database, refuses to load it twice, reloads it with --replace, and prints no password. --replace refuses, dropping
 * nothing, when a user's view depends on a sample table or a user's table is in marts. As a role that only owns
 * the database, not a superuser, with a password unlike anything else in the output.
 */
describe.runIf(process.env.SAMPLE_DATA_DB_TESTS === '1')('the --load command on a real PostgreSQL', () => {
  const adminUrl = process.env.SAMPLE_DATA_ADMIN_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const suffix = randomBytes(4).toString('hex');
  const database = `acme_freight_cli_${suffix}`;
  const role = `acme_loader_${suffix}`;
  const password = `p@ss/${randomBytes(8).toString('hex')}`;
  const script = fileURLToPath(new URL('../../../scripts/sample-data/postgres.mjs', import.meta.url));
  let admin: pg.Client;
  let url: string;

  const load = async (...extra: string[]) => {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, '--load', url, ...extra]);
      return { code: 0, stdout, stderr };
    } catch (err) {
      const { code, stdout, stderr } = err as { code: number; stdout: string; stderr: string };
      return { code, stdout, stderr };
    }
  };
  const count = async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return (await client.query('SELECT COUNT(*)::int AS n FROM marts.fct_revenue_daily')).rows[0].n;
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    await admin.query(`CREATE DATABASE ${database} OWNER ${role} TEMPLATE template0 ENCODING 'UTF8'`);
    const target = new URL(adminUrl);
    target.username = role;
    target.password = password;
    target.pathname = `/${database}`;
    url = target.toString();
  });

  afterAll(async () => {
    await admin?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin?.query(`DROP ROLE IF EXISTS ${role}`);
    await admin?.end();
  });

  it('loads every row and prints the totals and the grants, never the password', async () => {
    const first = await load();
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain('schema marts, 9 tables, 54850 rows.');
    expect(first.stdout).toContain('Recognized revenue, all days: 49311670.18 USD. MRR on 2026-09-30: 244220.00 USD.');
    expect(first.stdout).toContain(`GRANT CONNECT ON DATABASE ${database} TO qn_reader;`);
    expect(await count()).toBe(15312);

    const again = await load();
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('already has a marts schema. Pass --replace');
    expect(await count()).toBe(15312);

    const replaced = await load('--replace');
    expect(replaced.code, replaced.stderr).toBe(0);
    expect(replaced.stdout).toMatch(/^Replaced the Acme Freight sample in /);
    expect(await count()).toBe(15312);

    for (const out of [first, again, replaced]) {
      expect(out.stdout + out.stderr).not.toContain(password);
      expect(out.stdout + out.stderr).not.toContain(encodeURIComponent(password));
    }
  }, 120_000);

  it("--replace keeps a user's view on the sample and a user's table in marts, and fails changing nothing", async () => {
    const owner = new pg.Client({ connectionString: url });
    await owner.connect();
    try {
      await owner.query('CREATE VIEW public.my_report AS SELECT date_day, SUM(total_revenue_usd) AS total FROM marts.fct_revenue_daily GROUP BY date_day');
      const viewBlocked = await load('--replace');
      expect(viewBlocked.code).toBe(1);
      expect(viewBlocked.stderr).toContain("--replace won't drop the marts schema");
      expect(viewBlocked.stderr).toContain('my_report');
      expect(viewBlocked.stderr).toContain('Nothing was changed.');
      expect((await owner.query('SELECT COUNT(*)::int AS n FROM public.my_report')).rows[0].n).toBe(638);
      expect(await count()).toBe(15312);
      await owner.query('DROP VIEW public.my_report');

      await owner.query('CREATE TABLE marts.my_own_table (id int)');
      await owner.query('INSERT INTO marts.my_own_table VALUES (1)');
      const tableBlocked = await load('--replace');
      expect(tableBlocked.code).toBe(1);
      expect(tableBlocked.stderr).toContain("--replace won't drop the marts schema");
      expect(tableBlocked.stderr).toContain('my_own_table');
      expect((await owner.query('SELECT id FROM marts.my_own_table')).rows).toEqual([{ id: 1 }]);
      expect(await count()).toBe(15312);

      for (const out of [viewBlocked, tableBlocked]) expect(out.stdout + out.stderr).not.toContain(password);
    } finally {
      await owner.end();
    }
  }, 120_000);
});
