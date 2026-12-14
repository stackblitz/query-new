#!/usr/bin/env node
/**
 * The Acme Freight sample data for PostgreSQL: the marts tables of
 * scripts/acme/generate.mjs, rendered for an engine with no semantic view.
 *
 *   node scripts/sample-data/postgres.mjs          # write postgres-setup.sql
 *   node scripts/sample-data/postgres.mjs --check  # exit 1 if postgres-setup.sql is stale
 *
 * The generator is imported, never edited or run: its tables, comments and
 * rows are the one source, and the Snowflake warehouse is built from the same.
 * What changes here:
 *   - only MARTS: RAW and STAGING are source layers, and their views are
 *     Snowflake SQL;
 *   - names in lower case, as PostgreSQL folds them: its catalog lookups are
 *     exact-case, so an upper-case name in a comment would send the agent to a
 *     table describe_table can't find;
 *   - the comments carry what CUBE_REVENUE_DAILY carried: nothing else reaches
 *     every agent mode on a config without cubes.
 * src/lib/sample-data/postgres.test.ts fails while postgres-setup.sql is stale.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../acme/expected-kpis.mjs';
import { END, START, TABLES, generateAcmeDataset } from '../acme/generate.mjs';

export const SAMPLE_SCHEMA = 'marts';

const SOURCE_TABLES = TABLES.filter((t) => t.schema === 'MARTS');

/** PostgreSQL's type for one of the generator's. numeric at every scale: an integer column would truncate a ratio of two counts. */
function pgType(type) {
  const mapped = type
    .replace(/^VARCHAR/, 'text')
    .replace(/^NUMBER\((\d+),(\d+)\)/, 'numeric($1,$2)')
    .replace(/^TIMESTAMP_NTZ/, 'timestamp')
    .replace(/^DATE/, 'date')
    .replace(/^BOOLEAN/, 'boolean');
  if (!/^(text|numeric\(\d+,\d+\)|timestamp|date|boolean)( NOT NULL)?$/.test(mapped)) throw new Error(`No PostgreSQL type for "${type}"`);
  return mapped;
}

// A name with an underscore is a table or column wherever a comment has it; a plain word (STATUS, PLAN) may be prose.
const IDENTIFIERS = new Set(SOURCE_TABLES.flatMap((t) => [t.name, ...t.columns.map((c) => c.name)]).filter((name) => name.includes('_')));

const pgComment = (text) =>
  text
    .replace(/\bCUBE_REVENUE_DAILY\b/g, 'fct_revenue_daily')
    .replace(/\bMARTS\.([A-Z0-9_]+)\b/g, (_, name) => `${SAMPLE_SCHEMA}.${name.toLowerCase()}`)
    .replace(/\b[A-Z][A-Z0-9_]+\b/g, (token) => (IDENTIFIERS.has(token) ? token.toLowerCase() : token));

// The semantic view's own comment, its required filter and the three metrics only it defined, on the table it read.
// Written by hand: postgres.test.ts fails when it names a column the table lacks or another date range than the rows have.
const TABLE_COMMENTS = {
  FCT_REVENUE_DAILY:
    `Daily revenue and Acme Connect MRR, ${START} to ${END}, one row per day x revenue basis x region x segment; test accounts and cancellations excluded. ` +
    'The reporting source for total, freight and subscription revenue, gross margin, shipment volume, MRR, ARR, subscribers and MRR movement by day, month, region or segment. ' +
    "Every row is present twice, once per revenue_basis: always filter revenue_basis = 'recognized' (freight on delivery date, the reported basis) or 'booked' (freight on booking date, for bookings questions only), or every figure doubles. " +
    'Revenue, cost, margin, shipment and MRR-movement columns are flows: sum them over the days of the period. ' +
    'mrr_usd and active_subscriber_count are levels: read one day per period and never sum them across days; filter is_latest_record_month = TRUE for a single month or the current value, is_last_day_of_month = TRUE for month-end trends. ' +
    'Gross margin percent = SUM(gross_margin_usd) / SUM(freight_revenue_usd) over the period, never an average of daily ratios. ARR = MRR x 12. ' +
    'Net new MRR = new_mrr_usd + expansion_mrr_usd + reactivation_mrr_usd - contraction_mrr_usd - churned_mrr_usd. ' +
    'Not for per-account, carrier, lane or mode detail (fct_shipments, fct_subscriptions), billing and receivables (fct_invoices) or plan figures (fct_revenue_forecast).',
};

/**
 * @typedef {{ name: string, type: string, comment: string | null }} PostgresColumn
 * @typedef {{ name: string, comment: string, columns: PostgresColumn[], rows: (string | null)[][] }} PostgresTable
 */

/** @type {PostgresTable[] | undefined} */
let tables;

/**
 * The marts tables as PostgreSQL holds them: lower-case names, mapped types, rewritten comments, and each row as text, an empty field NULL.
 * @returns {PostgresTable[]}
 */
export function postgresTables() {
  if (tables) return tables;
  const files = generateAcmeDataset();
  tables = SOURCE_TABLES.map((t) => ({
    name: t.name.toLowerCase(),
    comment: TABLE_COMMENTS[t.name] ?? pgComment(t.comment),
    columns: t.columns.map((col) => ({ name: col.name.toLowerCase(), type: pgType(col.type), comment: col.comment ? pgComment(col.comment) : null })),
    rows: parseCsv(files[t.file]).map((record) => t.columns.map((col) => (record[col.name] === '' ? null : record[col.name]))),
  }));
  return tables;
}

const sqlString = (s) => "'" + s.replace(/'/g, "''") + "'";

/** The schema, its tables and their comments. No database, role or grant: where it is loaded, and for whom, is the loader's. */
export function renderPostgresSetupSql() {
  const lines = [
    '-- GENERATED by scripts/sample-data/postgres.mjs. Do not edit: change the renderer and rerun it.',
    '--',
    '-- Acme Freight sample data for PostgreSQL: the marts schema of scripts/acme/generate.mjs,',
    '-- with the comments an agent answers from. Rows are inserted by the loader, not from here.',
    '',
    `CREATE SCHEMA ${SAMPLE_SCHEMA};`,
    `COMMENT ON SCHEMA ${SAMPLE_SCHEMA} IS ${sqlString('Acme Freight reporting tables. Fictional sample data.')};`,
  ];
  for (const t of postgresTables()) {
    const name = `${SAMPLE_SCHEMA}.${t.name}`;
    lines.push('', `CREATE TABLE ${name} (`, ...t.columns.map((col, i) => `  ${col.name} ${col.type}${i < t.columns.length - 1 ? ',' : ''}`), ');');
    lines.push(`COMMENT ON TABLE ${name} IS ${sqlString(t.comment)};`);
    for (const col of t.columns) if (col.comment) lines.push(`COMMENT ON COLUMN ${name}.${col.name} IS ${sqlString(col.comment)};`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Creates the schema and inserts every row through `client`, a connected pg client on the database to load. One
 * statement per table: each column travels as one text[] and is cast by the server, so no value passes through a
 * JavaScript number or Date, and the bind count is the column count however many rows there are.
 * The caller owns the transaction, the database and who may read it.
 */
export async function loadSampleTables(client) {
  await client.query(renderPostgresSetupSql());
  for (const t of postgresTables()) {
    const aliases = t.columns.map((_, i) => `c${i}`);
    await client.query(
      `INSERT INTO ${SAMPLE_SCHEMA}.${t.name} (${t.columns.map((col) => col.name).join(', ')})
       SELECT ${t.columns.map((col, i) => `c${i}::${col.type.replace(' NOT NULL', '')}`).join(', ')}
       FROM unnest(${aliases.map((_, i) => `$${i + 1}::text[]`).join(', ')}) AS rows(${aliases.join(', ')})`,
      t.columns.map((_, i) => t.rows.map((row) => row[i])),
    );
  }
}

const cents = (usd) => Math.round(Number(usd) * 100);
const usd = (c) => (c / 100).toFixed(2);

/** What a load is verified against, from the data itself: the two totals packs/acme/warehouse/verify.sql checks in Snowflake. */
export function sampleChecks() {
  const revenue = postgresTables().find((t) => t.name === 'fct_revenue_daily');
  const at = Object.fromEntries(revenue.columns.map((col, i) => [col.name, i]));
  const recognized = revenue.rows.filter((row) => row[at.revenue_basis] === 'recognized');
  return {
    lastDay: END,
    totalRevenueRecognized: usd(recognized.reduce((sum, row) => sum + cents(row[at.total_revenue_usd]), 0)),
    mrrOnLastDay: usd(recognized.filter((row) => row[at.date_day] === END).reduce((sum, row) => sum + cents(row[at.mrr_usd]), 0)),
  };
}

const SETUP_SQL_FILE = fileURLToPath(new URL('./postgres-setup.sql', import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sql = renderPostgresSetupSql();
  if (process.argv.includes('--check')) {
    let committed = null;
    try {
      committed = readFileSync(SETUP_SQL_FILE, 'utf8');
    } catch {
      // Missing counts as stale.
    }
    if (committed !== sql) {
      console.error('scripts/sample-data/postgres-setup.sql is stale: run node scripts/sample-data/postgres.mjs');
      process.exit(1);
    }
    console.log('scripts/sample-data/postgres-setup.sql is up to date');
  } else {
    writeFileSync(SETUP_SQL_FILE, sql);
    console.log('Wrote scripts/sample-data/postgres-setup.sql');
  }
}
