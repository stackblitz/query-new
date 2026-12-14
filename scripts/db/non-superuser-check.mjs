// Migrates a fresh database as a role without superuser privileges, as a
// deployment's migration role should be, so a migration that needs superuser
// fails here and not in a deployment's migration job (0084's 42501 in #565). See docs/DEBUGGING.md.
//
//   ADMIN_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     node scripts/db/non-superuser-check.mjs <scratch-db> [--suites]
//
// As the superuser in ADMIN_DATABASE_URL: (re)creates <scratch-db> and applies
// scripts/db/non-superuser-roles.sql. Then as query_owner: node
// scripts/migrate.mjs fresh, again (a no-op) and --check. --suites also runs
// every *.db.test.ts suite as query_owner, the way a deployment's app connects. Not
// src/lib/db/rls-enforce.test.ts: it seeds through FORCE ROW LEVEL SECURITY,
// which applies to the table owner, so it needs a superuser.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROLES_SQL = path.join(ROOT, 'scripts/db/non-superuser-roles.sql');
const OWNER = 'query_owner';

/** The admin URL pointed at `database`, signed in as `user` (password = user, as the roles script sets). */
export function roleUrl(adminUrl, database, user) {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  if (user) {
    url.username = user;
    url.password = user;
  }
  return url.toString();
}

/** Every *_DB_TESTS flag the real-DB suites are gated on, each set to 1. */
export function dbTestFlags(files, read = (file) => readFileSync(file, 'utf8')) {
  const flags = new Set();
  for (const file of files) {
    for (const match of read(file).matchAll(/process\.env\.([A-Z_]*DB_TESTS)\b/g)) flags.add(match[1]);
  }
  return Object.fromEntries([...flags].sort().map((flag) => [flag, '1']));
}

async function main() {
  const args = process.argv.slice(2);
  const database = args.find((arg) => !arg.startsWith('--'));
  const suites = args.includes('--suites');
  const adminUrl = process.env.ADMIN_DATABASE_URL;
  if (!database || !adminUrl || !/^[a-z0-9_]+$/.test(database)) {
    console.error('usage: ADMIN_DATABASE_URL=<superuser url> node scripts/db/non-superuser-check.mjs <scratch_db> [--suites]');
    process.exit(2);
  }

  const { default: pg } = await import('pg');
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${database}"`);
  } finally {
    await admin.end();
  }
  const scratch = new pg.Client({ connectionString: roleUrl(adminUrl, database) });
  await scratch.connect();
  try {
    await scratch.query(readFileSync(ROLES_SQL, 'utf8'));
  } finally {
    await scratch.end();
  }

  const ownerUrl = roleUrl(adminUrl, database, OWNER);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const { rows } = await owner.query(
      `SELECT current_user AS who, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    // A superuser or RLS-bypassing role here would pass what a deployment refuses.
    if (rows[0].who !== OWNER || rows[0].rolsuper || rows[0].rolbypassrls) {
      throw new Error(`expected ${OWNER} without SUPERUSER or BYPASSRLS, got ${JSON.stringify(rows[0])}`);
    }
  } finally {
    await owner.end();
  }

  const env = { ...process.env, DATABASE_URL: ownerUrl, DATABASE_SSL: 'false' };
  let failed = false;
  const step = (name, command, commandArgs, { extraEnv = {}, expectOutput } = {}) => {
    const result = spawnSync(command, commandArgs, { cwd: process.cwd(), env: { ...env, ...extraEnv }, stdio: suites && command === 'npx' ? 'inherit' : 'pipe', encoding: 'utf8' });
    const ok = result.status === 0 && (!expectOutput || (result.stdout ?? '').includes(expectOutput));
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (as ${OWNER})`);
    if (!ok) {
      failed = true;
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
      // Drop pg's stack frames and error fields; keep what failed and why.
      const lines = output.split('\n').filter((line) => !/^\s+(at |\w+: )|^\s*[{}]\s*$/.test(line));
      if (lines.length) console.log(lines.slice(-10).join('\n'));
    }
    return ok;
  };

  const migrate = path.join('scripts', 'migrate.mjs');
  if (step(`migrate (fresh ${database})`, process.execPath, [migrate])) {
    step('migrate rerun is a no-op', process.execPath, [migrate], { expectOutput: 'Database migrations are already up to date.' });
  }
  step('migrate --check', process.execPath, [migrate, '--check']);

  if (suites && !failed) {
    const files = execFileSync('git', ['ls-files', 'src/**/*.db.test.ts'], { cwd: process.cwd(), encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    step('DB suites', 'npx', ['vitest', 'run', ...files], { extraEnv: dbTestFlags(files) });
  }
  process.exit(failed ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('non-superuser-check failed:', err.message);
    process.exit(1);
  });
}
