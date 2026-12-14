import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TABLES } from '../../../scripts/acme/generate.mjs';
import { SAMPLE_SCHEMA, postgresTables, renderPostgresSetupSql, sampleChecks } from '../../../scripts/sample-data/postgres.mjs';

// The Acme Freight sample data as PostgreSQL holds it: the marts
// tables of scripts/acme/generate.mjs, lower-cased, with comments an agent can
// answer from without the Snowflake semantic view.

const tables = postgresTables();
const table = (name: string) => {
  const found = tables.find((t) => t.name === name);
  if (!found) throw new Error(`no table ${name}`);
  return found;
};
const column = (t: ReturnType<typeof table>, name: string) => t.columns.findIndex((c) => c.name === name);
const sql = renderPostgresSetupSql();
const comments = tables.flatMap((t) => [t.comment, ...t.columns.map((c) => c.comment)]).filter((c): c is string => Boolean(c));

describe('the tables', () => {
  it('are the nine reporting tables, in lower case, with no source or staging layer', () => {
    expect(SAMPLE_SCHEMA).toBe('marts');
    expect(tables.map((t) => t.name)).toEqual([
      'dim_accounts',
      'dim_carriers',
      'dim_calendar',
      'fct_shipments',
      'fct_invoices',
      'fct_subscriptions',
      'fct_revenue_daily',
      'fct_shipments_legacy',
      'fct_revenue_forecast',
    ]);
    for (const t of tables) for (const c of t.columns) expect(c.name, `${t.name}.${c.name}`).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it('use PostgreSQL types: numeric at every scale, so a count never divides as an integer', () => {
    const type = (t: string, c: string) => table(t).columns[column(table(t), c)].type;
    expect(type('fct_shipments', 'revenue_usd')).toBe('numeric(18,2)');
    expect(type('fct_shipments', 'distance_km')).toBe('numeric(9,0)');
    expect(type('fct_shipments', 'booked_at')).toBe('timestamp');
    expect(type('fct_shipments', 'booked_date')).toBe('date');
    expect(type('fct_shipments', 'is_on_time')).toBe('boolean');
    expect(type('dim_accounts', 'account_id')).toBe('text NOT NULL');
    expect(sql).not.toMatch(/NUMBER\(|TIMESTAMP_NTZ|VARCHAR/);
  });

  it('keep every row of the generated data', () => {
    expect(Object.fromEntries(tables.map((t) => [t.name, t.rows.length]))).toEqual({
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

  it('read an empty field as NULL in every column, text columns included', () => {
    const nulls = (t: string, c: string) => table(t).rows.filter((row) => row[column(table(t), c)] === null).length;
    // Accounts with no subscription, and subscription periods still open.
    expect(nulls('dim_accounts', 'current_plan')).toBe(259);
    expect(nulls('fct_subscriptions', 'end_reason')).toBe(161);
    for (const t of tables) for (const row of t.rows) expect(row, t.name).not.toContain('');
  });
});

describe('the comments', () => {
  it('name no semantic view, which PostgreSQL does not have', () => {
    for (const comment of comments) expect(comment).not.toMatch(/CUBE_REVENUE_DAILY|semantic view/i);
  });

  it('name tables and columns as PostgreSQL does: lower case, never an upper-case schema', () => {
    // Every table and column name of the source that has an underscore: plain words (STATUS, PLAN) stay prose.
    const names = new Set(TABLES.flatMap((t) => [t.name, ...t.columns.map((c) => c.name)]).filter((n) => n.includes('_')));
    for (const comment of comments) {
      expect(comment).not.toMatch(/\bMARTS\./);
      for (const token of comment.match(/\b[A-Z][A-Z0-9_]+\b/g) ?? []) expect(names.has(token), `${token} in: ${comment}`).toBe(false);
    }
  });

  it('carry the rules the semantic view carried, on the table every revenue question reads', () => {
    const comment = table('fct_revenue_daily').comment;
    expect(comment).toContain("revenue_basis = 'recognized'");
    expect(comment).toMatch(/never sum/i);
    expect(comment).toContain('is_latest_record_month');
    expect(comment).toContain('is_last_day_of_month');
    expect(comment).toMatch(/gross margin percent/i);
    expect(comment).toMatch(/ARR = /);
    expect(comment).toMatch(/net new MRR = /i);
  });

  // fct_revenue_daily's comment is written by hand, not derived from the generator's: these two fail when the data moves on without it.
  it('give fct_revenue_daily the date range its rows have', () => {
    const revenue = table('fct_revenue_daily');
    const days = revenue.rows.map((row) => row[column(revenue, 'date_day')] as string).sort();
    expect(revenue.comment).toContain(`${days[0]} to ${days.at(-1)}`);
  });

  it('name only columns and tables that exist, in the comment written by hand', () => {
    const revenue = table('fct_revenue_daily');
    const known = new Set([...tables.map((t) => t.name), ...revenue.columns.map((c) => c.name)]);
    const named = revenue.comment.match(/\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [];
    expect(named.length).toBeGreaterThan(10);
    for (const name of named) expect(known.has(name), name).toBe(true);
  });

  it('send revenue questions on the other tables to fct_revenue_daily', () => {
    for (const name of ['fct_shipments', 'fct_invoices', 'fct_subscriptions', 'fct_revenue_forecast']) {
      expect(table(name).comment, name).toContain('fct_revenue_daily');
    }
    expect(table('fct_shipments_legacy').comment).toContain('marts.fct_shipments replaces it');
  });
});

describe('the setup SQL', () => {
  it('creates and documents each table in the marts schema', () => {
    expect(sql).toContain('CREATE SCHEMA marts;');
    for (const t of tables) {
      expect(sql).toContain(`CREATE TABLE marts.${t.name} (`);
      expect(sql).toContain(`COMMENT ON TABLE marts.${t.name} IS `);
    }
    expect(sql).toContain("COMMENT ON COLUMN marts.dim_accounts.is_test_account IS 'TRUE for internal QA accounts; exclude them from every customer metric';");
    expect(sql).not.toMatch(/CREATE (DATABASE|ROLE|STAGE)|\bGRANT\b|COPY INTO/);
  });

  it('matches the committed file (run node scripts/sample-data/postgres.mjs)', () => {
    const committed = readFileSync(fileURLToPath(new URL('../../../scripts/sample-data/postgres-setup.sql', import.meta.url)), 'utf8');
    expect(committed).toBe(sql);
  });
});

describe('the checks a load is verified with', () => {
  it('are the totals the Snowflake warehouse is verified with', () => {
    // packs/acme/warehouse/verify.sql: the same two figures, read there through the semantic view.
    expect(sampleChecks()).toMatchObject({ totalRevenueRecognized: '49311670.18', mrrOnLastDay: '244220.00', lastDay: '2026-09-30' });
  });
});
