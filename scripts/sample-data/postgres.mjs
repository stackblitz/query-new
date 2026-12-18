#!/usr/bin/env node
/**
 * The Acme Freight sample data for PostgreSQL: the marts tables of
 * scripts/acme/generate.mjs, rendered for an engine with no semantic view.
 *
 *   node scripts/sample-data/postgres.mjs          # write postgres-setup.sql
 *   node scripts/sample-data/postgres.mjs --check  # exit 1 if postgres-setup.sql is stale
 *   node scripts/sample-data/postgres.mjs --load <postgres-url> [--replace]
 *                                                   # create the marts schema in that database and load every row
 *
 * --load refuses a database that already has a marts schema; --replace drops and reloads it, but only when it is
 * this sample's (its schema comment says so). It drops only the sample's nine tables and then the empty schema, never
 * with CASCADE, so another object in marts, or one depending on its tables, makes it refuse with nothing dropped. The URL
 * may leave the password out: pg then reads PGPASSWORD. Nothing printed names the password.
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
import pg from 'pg';
import { parseCsv } from '../acme/expected-kpis.mjs';
import { END, START, TABLES, generateAcmeDataset } from '../acme/generate.mjs';

export const SAMPLE_SCHEMA = 'marts';
/** The schema's comment: how --replace tells this sample's schema from someone else's. */
export const SAMPLE_SCHEMA_COMMENT = 'Acme Freight reporting tables. Fictional sample data.';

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
    '-- with the comments an agent answers from. Rows are inserted by the loader, not from here:',
    '-- node scripts/sample-data/postgres.mjs --load <postgres-url>',
    '',
    `CREATE SCHEMA ${SAMPLE_SCHEMA};`,
    `COMMENT ON SCHEMA ${SAMPLE_SCHEMA} IS ${sqlString(SAMPLE_SCHEMA_COMMENT)};`,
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

export const USAGE = `Usage:
  node scripts/sample-data/postgres.mjs                     write postgres-setup.sql
  node scripts/sample-data/postgres.mjs --check             exit 1 if postgres-setup.sql is stale
  node scripts/sample-data/postgres.mjs --load <url> [--replace]
      load the sample into the database <url> names (postgres://user[:password]@host[:port]/database;
      without a password, PGPASSWORD is read). Refuses a database with a ${SAMPLE_SCHEMA} schema;
      --replace drops and reloads it when it is this sample's and nothing else is in it or depends on it.`;

export class UsageError extends Error {}

/** An argument as a message may show it: one that is, or holds, a URL is masked, since it may carry a password. */
const shownArg = (arg) => (/:\/\/|@|^postgres/i.test(arg) ? `${/^--[\w-]+=/.test(arg) ? arg.slice(0, arg.indexOf('=') + 1) : ''}<url>` : arg);

/**
 * The command line, as { mode: 'write' | 'check' } or { mode: 'load', url, replace }. Throws UsageError, whose
 * message never repeats the URL: it may hold a password.
 */
export function parseArgs(argv) {
  let mode = 'write';
  let url;
  let replace = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check' || arg === '--load') {
      if (mode !== 'write') throw new UsageError('Pass one of --check and --load.');
      mode = arg.slice(2);
      if (arg === '--load') {
        url = argv[++i];
        if (url === undefined || url.startsWith('--')) throw new UsageError('--load needs a postgres:// URL.');
      }
    } else if (arg === '--replace') {
      replace = true;
    } else {
      throw new UsageError(`Unknown argument "${shownArg(arg)}".`);
    }
  }
  if (replace && mode !== 'load') throw new UsageError('--replace only goes with --load.');
  if (mode !== 'load') return { mode };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new UsageError('--load needs a postgres:// URL, e.g. postgres://querynew@localhost:5432/acme.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') throw new UsageError('--load needs a postgres:// or postgresql:// URL.');
  if (!parsed.hostname) throw new UsageError('The --load URL names no host.');
  if (decode(parsed.pathname.slice(1)) === '') throw new UsageError('The --load URL names no database: add /<database> after the host.');
  return { mode, url, replace };
}

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** user@host:port/database, for messages: never the password. */
export function describeTarget(url) {
  const parsed = new URL(url);
  const user = parsed.username ? `${decode(parsed.username)}@` : '';
  return `${user}${parsed.hostname}:${parsed.port || '5432'}/${databaseOf(url)}`;
}

const databaseOf = (url) => decode(new URL(url).pathname.slice(1));

/** `text` with the URL's password taken out, as written and decoded. */
export function redact(text, url) {
  let password = '';
  try {
    password = new URL(url).password;
  } catch {
    return text;
  }
  if (!password) return text;
  let out = text;
  for (const secret of new Set([password, decode(password)])) out = out.split(secret).join('***');
  return out;
}

const quoteIdent = (name) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : '"' + name.replace(/"/g, '""') + '"');

/** The statements that give Query a read-only role on the loaded schema, as the Databases setup guide has them. */
export function grantHint(database, role = 'qn_reader') {
  const db = quoteIdent(database);
  return [
    `CREATE ROLE ${role} LOGIN PASSWORD '<choose a password>';`,
    `GRANT CONNECT ON DATABASE ${db} TO ${role};`,
    `GRANT USAGE ON SCHEMA ${SAMPLE_SCHEMA} TO ${role};`,
    `GRANT SELECT ON ALL TABLES IN SCHEMA ${SAMPLE_SCHEMA} TO ${role};`,
    `ALTER ROLE ${role} SET default_transaction_read_only = on;`,
  ].join('\n');
}

/** The database already has a marts schema, and --replace wasn't passed or it isn't this sample's. */
export class SchemaExistsError extends Error {}

/**
 * Loads the sample through `client` in one transaction: refuses an existing marts schema unless `replace` (and then
 * only this sample's, whose tables and then schema it drops first, refusing if anything else needs them), inserts every row, and checks the totals against sampleChecks() before
 * committing. Rolls back on any failure, so the database is loaded completely or not at all.
 * @returns {Promise<{ tables: number, rows: number, replaced: boolean, totalRevenueRecognized: string, mrrOnLastDay: string, lastDay: string }>}
 */
export async function loadSampleDatabase(client, { replace = false } = {}) {
  await client.query('BEGIN');
  try {
    const existing = await client.query(`SELECT obj_description(oid, 'pg_namespace') AS comment FROM pg_namespace WHERE nspname = $1`, [SAMPLE_SCHEMA]);
    const replaced = existing.rows.length > 0;
    if (replaced) {
      if (!replace) throw new SchemaExistsError(`The database already has a ${SAMPLE_SCHEMA} schema. Pass --replace to drop and reload the sample, or load into another database.`);
      if (existing.rows[0].comment !== SAMPLE_SCHEMA_COMMENT) {
        throw new SchemaExistsError(`The ${SAMPLE_SCHEMA} schema here isn't this sample's (its comment differs), so --replace won't drop it. Load into another database.`);
      }
      // Never CASCADE: a user's object in the schema, or a view on one of its tables, makes PostgreSQL refuse the drop,
      // and the rollback below keeps everything.
      try {
        await client.query(`DROP TABLE IF EXISTS ${postgresTables().map((t) => `${SAMPLE_SCHEMA}.${t.name}`).join(', ')}`);
        await client.query(`DROP SCHEMA ${SAMPLE_SCHEMA}`);
      } catch (err) {
        if (err?.code !== '2BP01') throw err; // dependent_objects_still_exist
        const detail = err.detail ? ` (${err.detail.split('\n').join('; ')})` : '';
        throw new SchemaExistsError(
          `--replace won't drop the ${SAMPLE_SCHEMA} schema: ${err.message}${detail}. Nothing was changed. Move or drop those objects, or load into another database.`,
        );
      }
    }
    await loadSampleTables(client);
    const expected = sampleChecks();
    const totals = (
      await client.query(
        `SELECT SUM(total_revenue_usd)::text AS total, SUM(mrr_usd) FILTER (WHERE date_day = $1::date)::text AS mrr
         FROM ${SAMPLE_SCHEMA}.fct_revenue_daily WHERE revenue_basis = 'recognized'`,
        [expected.lastDay],
      )
    ).rows[0];
    if (totals.total !== expected.totalRevenueRecognized || totals.mrr !== expected.mrrOnLastDay) {
      throw new Error(`The loaded totals (${totals.total}, ${totals.mrr}) differ from the sample's (${expected.totalRevenueRecognized}, ${expected.mrrOnLastDay}); nothing was kept.`);
    }
    await client.query('COMMIT');
    const tables = postgresTables();
    return { ...expected, tables: tables.length, rows: tables.reduce((n, t) => n + t.rows.length, 0), replaced };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function loadCommand({ url, replace }) {
  const target = describeTarget(url);
  const client = new pg.Client({ connectionString: url });
  client.on('error', () => {}); // A dropped connection fails the pending query, which reports it.
  try {
    await client.connect();
    const result = await loadSampleDatabase(client, { replace });
    console.log(`${result.replaced ? 'Replaced' : 'Loaded'} the Acme Freight sample in ${target}: schema ${SAMPLE_SCHEMA}, ${result.tables} tables, ${result.rows} rows.`);
    console.log(`Recognized revenue, all days: ${result.totalRevenueRecognized} USD. MRR on ${result.lastDay}: ${result.mrrOnLastDay} USD.`);
    console.log(`\nFor a read-only role to connect Query with, run as a superuser on ${databaseOf(url)}${result.replaced ? ' (after --replace, the GRANT lines again: dropping the schema dropped its grants)' : ''}:\n`);
    console.log(grantHint(databaseOf(url)));
  } finally {
    await client.end().catch(() => {});
  }
}

const SETUP_SQL_FILE = fileURLToPath(new URL('./postgres-setup.sql', import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`${err.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (args.mode === 'load') {
    try {
      await loadCommand(args);
    } catch (err) {
      console.error(`Could not load the sample into ${describeTarget(args.url)}: ${redact(err instanceof Error ? err.message : String(err), args.url)}`);
      process.exit(1);
    }
    process.exit(0);
  }
  const sql = renderPostgresSetupSql();
  if (args.mode === 'check') {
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
