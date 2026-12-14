import { describe, expect, it, vi } from 'vitest';
import {
  concurrentIndex,
  getPendingMigrations,
  isPerStatement,
  isRetryableLockError,
  loadMigrations,
  perStatementLockTimeout,
  perStatementStatementTimeout,
  planMigrationBatches,
  resolveConnectionConfig,
  schemaNewerMessage,
  schemaStatus,
  splitStatements,
  validateConcurrentStatements,
  validateMigrationFiles,
} from '../../../scripts/migrate.mjs';
import { resolveDbConnectionConfig } from './connection-config';
import { compareSchemaVersion, schemaNewerMessage as serverSchemaNewerMessage } from './schema-version';

const journal = {
  entries: [
    { idx: 0, when: 100, tag: '0000_first' },
    { idx: 1, when: 200, tag: '0001_second' },
  ],
};

describe('migration validation', () => {
  it('accepts a complete journal with a current snapshot', () => {
    expect(() =>
      validateMigrationFiles(
        journal,
        ['0000_first.sql', '0001_second.sql'],
        ['0000_snapshot.json', '0001_snapshot.json'],
      ),
    ).not.toThrow();
  });

  it('rejects SQL files that are not in the journal', () => {
    expect(() =>
      validateMigrationFiles(
        journal,
        ['0000_first.sql', '0001_second.sql', '0002_missing.sql'],
        ['0001_snapshot.json'],
      ),
    ).toThrow('Unjournaled: 0002_missing.sql');
  });
});

describe('pending migrations', () => {
  it('applies a missing older migration even when a newer one is recorded', () => {
    const migrations = [
      { tag: 'older', when: 100 },
      { tag: 'newer', when: 200 },
    ];

    expect(getPendingMigrations(migrations, ['200'])).toEqual([{ tag: 'older', when: 100 }]);
  });
});

// The desktop shell judges with migrate.mjs, the server with its copy.
describe('schema status', () => {
  const migrations = [{ tag: 'a', when: 100 }, { tag: 'b', when: 200 }];

  it.each([[[]], [['100', '200']], [['200']], [['100', '150', '200']], [['100', '200', '300']], [['300']]])(
    'agrees with the server copy for %j',
    (applied) => {
      expect(schemaStatus(migrations, applied)).toEqual(compareSchemaVersion(migrations, applied));
    },
  );

  it('words the update prompt as the server does', () => {
    const version = schemaStatus(migrations, ['300']);
    expect(version.status).toBe('newer');
    expect(schemaNewerMessage(version)).toBe(serverSchemaNewerMessage(version));
  });
});

describe('per-statement migrations', () => {
  const plain = (tag: string) => ({ tag, when: tag.length, sql: 'CREATE TABLE x ();' });
  const split = (tag: string) => ({ tag, when: tag.length, sql: '-- migrate:per-statement\n-- why\nALTER TABLE a ADD COLUMN b int;' });

  it('reads the directive from the first line only', () => {
    expect(isPerStatement('-- migrate:per-statement\nALTER TABLE a ADD COLUMN b int;')).toBe(true);
    expect(isPerStatement('\n  -- migrate:per-statement  \nSELECT 1;')).toBe(true);
    expect(isPerStatement('-- header\n-- migrate:per-statement\nSELECT 1;')).toBe(false);
    expect(isPerStatement('CREATE TABLE x ();')).toBe(false);
  });

  it('splits on breakpoints and drops comment-only chunks', () => {
    const sql = '-- migrate:per-statement\n-- header\n--> statement-breakpoint\nALTER TABLE a ADD COLUMN b int;--> statement-breakpoint\n-- note\nDO $$ BEGIN\n  SELECT 1;\nEND $$;\n--> statement-breakpoint\n';
    expect(splitStatements(sql)).toEqual(['ALTER TABLE a ADD COLUMN b int;', '-- note\nDO $$ BEGIN\n  SELECT 1;\nEND $$;']);
  });

  it('keeps consecutive ordinary migrations in one transaction and runs each per-statement one alone', () => {
    const pending = [plain('a'), plain('bb'), split('ccc'), split('dddd'), plain('eeeee')];
    expect(planMigrationBatches(pending).map((b) => [b.perStatement, b.migrations.map((m) => m.tag)])).toEqual([
      [false, ['a', 'bb']],
      [true, ['ccc']],
      [true, ['dddd']],
      [false, ['eeeee']],
    ]);
  });

  it('plans ordinary migrations exactly as before: one transaction for all of them', () => {
    expect(planMigrationBatches([plain('a'), plain('bb')])).toEqual([{ perStatement: false, migrations: [plain('a'), plain('bb')] }]);
    expect(planMigrationBatches([])).toEqual([]);
  });

  it("waits longer only for statements that don't block app traffic", () => {
    expect(perStatementLockTimeout('ALTER TABLE "app"."runs" VALIDATE CONSTRAINT "runs_org_id_organizations_id_fk";')).toBe('10s');
    expect(perStatementLockTimeout('ALTER TABLE "app"."runs" ADD COLUMN IF NOT EXISTS "x" int;')).toBe('900ms');
    // A full-table VALIDATE blocks no app traffic, so it gets longer than the usual 120s.
    expect(perStatementStatementTimeout('ALTER TABLE "app"."runs" VALIDATE CONSTRAINT "runs_org_id_organizations_id_fk";')).toBe('30min');
    expect(perStatementStatementTimeout('ALTER TABLE "app"."runs" ADD COLUMN IF NOT EXISTS "x" int;')).toBe('120s');
  });

  it('does not grant scan timeouts to an ADD COLUMN beneath a VALIDATE header', () => {
    const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0059_org_id_root_tables');
    const [first] = splitStatements(migration.sql);
    expect(first).toContain('VALIDATE CONSTRAINT');
    expect(first).toContain('ADD COLUMN');
    expect(perStatementLockTimeout(first)).toBe('900ms');
    expect(perStatementStatementTimeout(first)).toBe('120s');
  });

  it('recognizes only the ALTER action, not comments, quoted names or string values', () => {
    for (const statement of [
      '-- VALIDATE CONSTRAINT\nALTER TABLE app.runs ADD COLUMN x int;',
      '/* VALIDATE CONSTRAINT */ ALTER TABLE app.runs ADD COLUMN x int;',
      'ALTER TABLE app.runs ADD COLUMN "VALIDATE CONSTRAINT" text;',
      "SELECT 'VALIDATE CONSTRAINT';",
    ]) {
      expect(perStatementLockTimeout(statement)).toBe('900ms');
      expect(perStatementStatementTimeout(statement)).toBe('120s');
    }
    const validate = '-- ADD COLUMN\n/* validation scan */ ALTER TABLE ONLY "app"."runs" VALIDATE CONSTRAINT fk;';
    expect(perStatementLockTimeout(validate)).toBe('10s');
    expect(perStatementStatementTimeout(validate)).toBe('30min');
    for (const statement of [
      'ALTER TABLE IF EXISTS app.runs VALIDATE CONSTRAINT fk;',
      'ALTER TABLE app.table$name VALIDATE CONSTRAINT fk;',
      'ALTER TABLE app.événements VALIDATE CONSTRAINT fk;',
      'ALTER TABLE "a--b"."x/*y" VALIDATE CONSTRAINT fk;',
    ]) {
      expect(perStatementLockTimeout(statement)).toBe('10s');
      expect(perStatementStatementTimeout(statement)).toBe('30min');
    }
  });

  it("retries only lock timeouts and deadlocks of the migration's own statement", () => {
    expect(isRetryableLockError({ code: '55P03', fromStatement: true })).toBe(true);
    expect(isRetryableLockError({ code: '40P01', fromStatement: true })).toBe(true);
    // The wait for the migrator lock times out with 55P03 too; that isn't retried.
    expect(isRetryableLockError({ code: '55P03' })).toBe(false);
    expect(isRetryableLockError({ code: '42P07', fromStatement: true })).toBe(false);
    expect(isRetryableLockError(new Error('boom'))).toBe(false);
  });

  it('recognizes concurrent index statements and names their index', () => {
    expect(concurrentIndex('CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_runs_org_created" ON "app"."runs" USING btree ("org_id","created_at");')).toEqual({
      action: 'create',
      schema: 'app',
      name: 'idx_runs_org_created',
    });
    expect(concurrentIndex('-- why\ncreate unique index concurrently Idx_X on ONLY App.Runs (a);')).toEqual({ action: 'create', schema: 'app', name: 'idx_x' });
    expect(concurrentIndex('DROP INDEX CONCURRENTLY IF EXISTS "app"."idx ""odd"""')).toEqual({ action: 'drop', schema: 'app', name: 'idx "odd"' });
    for (const statement of [
      'CREATE INDEX "idx_runs_org_created" ON "app"."runs" ("org_id");',
      '-- CREATE INDEX CONCURRENTLY x ON app.runs (a)\nALTER TABLE app.runs ADD COLUMN x int;',
      "SELECT 'CREATE INDEX CONCURRENTLY x ON app.runs (a)';",
      'ALTER TABLE "app"."runs" VALIDATE CONSTRAINT "runs_org_id_organizations_id_fk";',
    ]) {
      expect(concurrentIndex(statement)).toBeNull();
    }
  });

  it('lets a concurrent index build wait and run long, since it blocks no app traffic', () => {
    const build = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_runs_org_created" ON "app"."runs" USING btree ("org_id","created_at");';
    // A lock timeout would throw the whole build away.
    expect(perStatementLockTimeout(build)).toBe('5min');
    expect(perStatementStatementTimeout(build)).toBe('30min');
  });

  it('refuses CONCURRENTLY outside a per-statement migration, or without a schema-qualified name', () => {
    const ok = { tag: 'ok', sql: '-- migrate:per-statement\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "i" ON "app"."runs" ("org_id");' };
    expect(() => validateConcurrentStatements(ok)).not.toThrow();
    expect(() => validateConcurrentStatements({ tag: 'plain', sql: 'CREATE INDEX CONCURRENTLY "i" ON "app"."runs" ("org_id");' })).toThrow(
      /plain uses CONCURRENTLY, which only a -- migrate:per-statement migration can run/,
    );
    expect(() => validateConcurrentStatements({ tag: 'bare', sql: '-- migrate:per-statement\nCREATE INDEX CONCURRENTLY "i" ON "runs" ("org_id");' })).toThrow(
      /bare: CONCURRENTLY is supported only as/,
    );
    expect(() => validateConcurrentStatements({ tag: 'note', sql: '-- built CONCURRENTLY later\nCREATE INDEX "i" ON "app"."runs" ("org_id");' })).not.toThrow();
    // Two statements in one query run as an implicit transaction.
    expect(() =>
      validateConcurrentStatements({
        tag: 'two',
        sql: '-- migrate:per-statement\nCREATE INDEX CONCURRENTLY "i" ON "app"."runs" ("org_id"); CREATE INDEX "j" ON "app"."runs" ("user_id");',
      }),
    ).toThrow(/two: a CONCURRENTLY statement must be alone in its chunk/);
    expect(() =>
      validateConcurrentStatements({ tag: 'semi', sql: '-- migrate:per-statement\nCREATE INDEX CONCURRENTLY "i;x" ON "app"."runs" ("org_id") WHERE note <> \';\';' }),
    ).not.toThrow();
  });

  it('builds the org_id indexes concurrently', () => {
    const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0067_org_id_indexes');
    const statements = splitStatements(migration.sql);
    expect(isPerStatement(migration.sql)).toBe(true);
    expect(statements.map((s: string) => concurrentIndex(s)?.name)).toEqual([
      'idx_claude_calls_org_created',
      'idx_mcp_audit_org_created',
      'idx_page_views_org_created',
      'idx_runs_org_created',
      'idx_runs_org_completed',
      'idx_sessions_org_updated',
    ]);
  });

  it('builds the runs message_id index concurrently', () => {
    const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0069_runs_message_id_index');
    const statements = splitStatements(migration.sql);
    expect(isPerStatement(migration.sql)).toBe(true);
    expect(statements.map((s: string) => concurrentIndex(s))).toEqual([{ action: 'create', schema: 'app', name: 'idx_runs_message_id' }]);
  });

  // The dashboard PATCH writes dashboards then sessions in one transaction; one
  // migration transaction locking sessions then dashboards could deadlock it.
  it('creates the deleted-profile triggers one table per statement', () => {
    const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0095_refuse_deleted_profile_grants');
    expect(isPerStatement(migration.sql)).toBe(true);
    const tables = splitStatements(migration.sql)
      .filter((s: string) => /\bTRIGGER\b/.test(s.replace(/--[^\n]*/g, '')))
      .map((s: string) => [...s.matchAll(/\bON "app"\."(\w+)"/g)].map((m) => m[1]));
    expect(tables.every((t: string[]) => t.length === 1)).toBe(true);
    expect(tables.flat().sort()).toEqual(
      [
        'api_tokens', 'dashboards', 'deck_shares', 'decks', 'labels', 'org_memberships',
        'scheduled_queries', 'session_members', 'sessions', 'workflow_members', 'workflows',
      ].sort(),
    );
  });

  // Each chunk of a per-statement migration runs in its own transaction, so a
  // chunk with two statements would hold both statements' locks together, and a
  // breakpoint inside a $$ body or a string would split a statement.
  it('gives every per-statement migration in drizzle/ one statement per chunk', () => {
    const perStatement = loadMigrations().filter((m: { tag: string; sql: string }) => isPerStatement(m.sql));
    expect(perStatement.length).toBeGreaterThan(0);
    for (const migration of perStatement) {
      for (const chunk of splitStatements(migration.sql)) {
        const dollarQuotes = chunk.split('$$').length - 1;
        expect(dollarQuotes % 2, `${migration.tag}: unbalanced $$ in ${chunk.slice(0, 80)}`).toBe(0);
        const code = chunk
          .replace(/\$\$[\s\S]*?\$\$/g, () => ' ')
          .replace(/'(?:[^']|'')*'/g, () => "''")
          .replace(/--[^\n]*/g, () => '');
        expect(code.split(';').filter((s: string) => s.trim()).length, `${migration.tag}: ${chunk.slice(0, 80)}`).toBe(1);
      }
    }
  });

  // Since Postgres 15 a function's SET clause naming a custom parameter needs
  // superuser or GRANT SET ON PARAMETER; the prod migrator has neither, so
  // 0084's failed there with 42501 while superuser databases ran it. A function
  // sets one with set_config in its body instead.
  it('gives no function in drizzle/ a SET clause naming a custom app.* parameter', () => {
    for (const migration of loadMigrations() as { tag: string; sql: string }[]) {
      const code = migration.sql.replace(/--[^\n]*/g, () => '');
      for (const header of code.match(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION[\s\S]*?\bAS\s+\$/gi) ?? []) {
        expect(header, `${migration.tag}: ${header.slice(0, 120)}`).not.toMatch(/\bSET\s+"?app\./i);
      }
    }
  });

  // Previews share one database, and branches add run surfaces on their own. A
  // literal list (what drizzle-kit emits, as 0039 and 0108 did) drops the values
  // another branch added, so from 0128 on the list is composed from the
  // constraint's current definition.
  it('composes runs_surface_check from its current definition in every migration from 0128 on', () => {
    const changes = (loadMigrations() as { tag: string; sql: string }[])
      .filter((m) => m.tag >= '0128' && /runs_surface_check/.test(m.sql.replace(/--[^\n]*/g, () => '')));
    expect(changes.map((m) => m.tag)).toContain('0128_session_monitors');
    for (const migration of changes) {
      expect(migration.sql, `${migration.tag} rewrites runs_surface_check without reading it`).toMatch(/pg_get_constraintdef/);
    }
  });
});

// migrate.mjs duplicates src/lib/db/connection-config.ts; these keep the twins in step.
describe('migration connection config', () => {
  const discrete = {
    DATABASE_HOST: 'db.internal',
    DATABASE_USER: 'app',
    DATABASE_PASSWORD: 'secret',
    DATABASE_NAME: 'querynew',
  };
  const envs: Record<string, Record<string, string>> = {
    'ssl off': discrete,
    'url, verify by default': { DATABASE_URL: 'postgres://u:p@h/d', DATABASE_SSL: 'true' },
    'CA loaded': { ...discrete, DATABASE_SSL: 'true', DATABASE_SSL_CA: '/app/certs/ca.pem' },
    'opt-out': { ...discrete, DATABASE_SSL: 'true', DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' },
  };

  for (const [name, env] of Object.entries(envs)) {
    it(`matches the app resolver: ${name}`, () => {
      const options = { readFile: () => 'PEM', warn: vi.fn() };
      expect(resolveConnectionConfig(env, options)).toEqual(resolveDbConnectionConfig(env, options));
    });
  }

  it('still requires the discrete vars when DATABASE_URL is unset', () => {
    expect(() => resolveConnectionConfig({ ...discrete, DATABASE_HOST: '' })).toThrow(
      'Missing required environment variable: DATABASE_HOST',
    );
  });
});

describe('seed-default-org (npm run db:push)', () => {
  it("applies 0058's organizations table and the single-tenant org, so pushed databases satisfy the org foreign keys", async () => {
    const { seedStatements } = await import('../../../scripts/seed-default-org.mjs');
    const statements: string[] = seedStatements();
    expect(statements).toHaveLength(3);
    expect(statements[0]).toBe('CREATE SCHEMA IF NOT EXISTS "app"');
    expect(statements[1]).toContain('CREATE TABLE IF NOT EXISTS "app"."organizations"');
    expect(statements[2]).toContain("'00000000-0000-0000-0000-000000000001'");
    expect(statements[2]).toContain('ON CONFLICT ("id") DO NOTHING');
  });
});
