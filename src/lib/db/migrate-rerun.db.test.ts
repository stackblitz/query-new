import { describe, expect, it } from 'vitest';
import { loadMigrations, resolveConnectionConfig, splitStatements } from '../../../scripts/migrate.mjs';

/**
 * Migrations the shared preview database may have applied under an older
 * journal timestamp, re-run against a real, migrated Postgres: each
 * must succeed and leave its table's constraints and indexes as they were. Each
 * runs in a transaction that is rolled back. The unit suite has no database, so
 * this runs only with MIGRATE_RERUN_DB_TESTS=1 and DATABASE_URL.
 */

const RERUNNABLE = [
  { tag: '0071_session_plans', table: 'session_plans' },
  { tag: '0072_org_config_proposals', table: 'org_config_proposals' },
  { tag: '0090_org_secrets_per_org_names', table: 'org_secrets' },
];

describe.runIf(process.env.MIGRATE_RERUN_DB_TESTS === '1')('re-running renumbered migrations against Postgres', async () => {
  const { default: pg } = await import('pg');
  const migrations = loadMigrations();

  async function shape(client: InstanceType<typeof pg.Client>, table: string) {
    const { rows } = await client.query(
      `SELECT 'constraint ' || conname || ' ' || pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass
       UNION ALL
       SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'app' AND tablename = $2
       ORDER BY 1`,
      [`"app"."${table}"`, table],
    );
    return rows.map((row) => row.def);
  }

  it.each(RERUNNABLE)('$tag runs again as a no-op', async ({ tag, table }) => {
    const migration = migrations.find((m: { tag: string; sql: string }) => m.tag === tag);
    expect(migration).toBeDefined();
    const client = new pg.Client(resolveConnectionConfig());
    await client.connect();
    try {
      await client.query('BEGIN');
      const before = await shape(client, table);
      expect(before.length).toBeGreaterThan(0);
      await client.query(migration!.sql);
      expect(await shape(client, table)).toEqual(before);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  // The shared preview database ran an earlier 0090 (then 0089) that swapped
  // org_secrets' primary key to (org_id, name).
  describe('0090_org_secrets_per_org_names on the shared preview database', () => {
    const ORG_A = '00000000-0000-0000-0000-000000000001';
    const ORG_B = 'a1541000-0000-4000-8000-00000000000b';
    const migration = () => migrations.find((m: { tag: string }) => m.tag === '0090_org_secrets_per_org_names')!;
    const insertSecret = (orgId: string, name: string, conflict: string) =>
      `INSERT INTO app.org_secrets (org_id, name, ciphertext, iv, auth_tag, key_version)
       VALUES ('${orgId}', '${name}', '\\x01', '\\x02', '\\x03', 1) ${conflict}`;

    async function withPreviewState(run: (client: InstanceType<typeof pg.Client>, prodShape: string[]) => Promise<void>) {
      const client = new pg.Client(resolveConnectionConfig());
      await client.connect();
      try {
        await client.query('BEGIN');
        const prodShape = await shape(client, 'org_secrets');
        // Back to the predecessor's schema, then the old migration by hand.
        await client.query('DROP INDEX app.org_secrets_org_id_name_key');
        await client.query('ALTER TABLE "app"."org_secrets" DROP CONSTRAINT IF EXISTS "org_secrets_pkey"');
        await client.query('ALTER TABLE "app"."org_secrets" ADD CONSTRAINT "org_secrets_org_id_name_pk" PRIMARY KEY ("org_id","name")');
        await run(client, prodShape);
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    }

    it('restores the name-only primary key, so older builds can upsert on name', async () => {
      await withPreviewState(async (client, prodShape) => {
        await client.query(insertSecret(ORG_A, 'DAT_1541_ONE', ''));
        await client.query(migration().sql);
        expect(await shape(client, 'org_secrets')).toEqual(prodShape);
        expect(prodShape).toContain('constraint org_secrets_pkey PRIMARY KEY (name)');
        expect(prodShape.some((def) => def.includes('org_secrets_org_id_name_key'))).toBe(true);
        await client.query(insertSecret(ORG_A, 'DAT_1541_ONE', 'ON CONFLICT ("name") DO UPDATE SET key_version = 2'));
        const { rows } = await client.query("SELECT key_version FROM app.org_secrets WHERE name = 'DAT_1541_ONE'");
        expect(rows).toEqual([{ key_version: 2 }]);
        // Re-running it changes nothing.
        await client.query(migration().sql);
        expect(await shape(client, 'org_secrets')).toEqual(prodShape);
      });
    });

    it('warns and keeps the per-org key when a name is already held by two orgs', async () => {
      await withPreviewState(async (client) => {
        // That 0090 ran before 0119, whose index refuses a v1 name in two orgs.
        await client.query('DROP INDEX app.org_secrets_v1_name_key');
        await client.query(`INSERT INTO app.organizations (id, slug, name) VALUES ('${ORG_B}', 'org-b-0090', 'Org B (0090)')`);
        await client.query(insertSecret(ORG_A, 'DAT_1541_SHARED', ''));
        await client.query(insertSecret(ORG_B, 'DAT_1541_SHARED', ''));
        const before = await shape(client, 'org_secrets');
        const warnings: string[] = [];
        client.on('notice', (notice) => warnings.push(`${notice.severity}: ${notice.message}`));
        await client.query(migration().sql);
        expect(warnings).toEqual([expect.stringMatching(/^WARNING: org_secrets: a secret name is held by more than one org/)]);
        const after = await shape(client, 'org_secrets');
        expect(after).toContain('constraint org_secrets_org_id_name_pk PRIMARY KEY (org_id, name)');
        expect(after.filter((def) => !before.includes(def))).toEqual([
          expect.stringContaining('CREATE UNIQUE INDEX org_secrets_org_id_name_key'),
        ]);
        await client.query(insertSecret(ORG_B, 'DAT_1541_SHARED', 'ON CONFLICT (org_id, name) DO UPDATE SET key_version = 2'));
        const { rows } = await client.query(
          "SELECT org_id, key_version FROM app.org_secrets WHERE name = 'DAT_1541_SHARED' ORDER BY org_id",
        );
        expect(rows).toEqual([
          { org_id: ORG_A, key_version: 1 },
          { org_id: ORG_B, key_version: 2 },
        ]);
      });
    });
  });

  // v1 names unique across orgs, on a database that may already
  // hold a name in two orgs (the preview state above).
  describe('0119_org_secrets_v1_name_key', () => {
    const ORG_A = '00000000-0000-0000-0000-000000000001';
    const ORG_B = 'a1542000-0000-4000-8000-00000000000b';
    const migration = () => migrations.find((m: { tag: string }) => m.tag === '0119_org_secrets_v1_name_key')!;
    const insertSecret = (orgId: string, name: string, keyVersion: number) =>
      `INSERT INTO app.org_secrets (org_id, name, ciphertext, iv, auth_tag, key_version)
       VALUES ('${orgId}', '${name}', '\\x01', '\\x02', '\\x03', ${keyVersion})`;

    async function beforeIt(run: (client: InstanceType<typeof pg.Client>, prodShape: string[]) => Promise<void>) {
      const client = new pg.Client(resolveConnectionConfig());
      await client.connect();
      try {
        await client.query('BEGIN');
        const prodShape = await shape(client, 'org_secrets');
        await client.query('DROP INDEX app.org_secrets_v1_name_key');
        await run(client, prodShape);
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    }

    it('builds the index, which refuses a second v1 row of a name once the name-only key is gone, and re-runs as a no-op', async () => {
      await beforeIt(async (client, prodShape) => {
        await client.query(migration().sql);
        expect(await shape(client, 'org_secrets')).toEqual(prodShape);
        expect(prodShape).toContain('index CREATE UNIQUE INDEX org_secrets_v1_name_key ON app.org_secrets USING btree (name) WHERE (key_version = 1)');
        await client.query(migration().sql);
        expect(await shape(client, 'org_secrets')).toEqual(prodShape);

        await client.query('ALTER TABLE "app"."org_secrets" DROP CONSTRAINT "org_secrets_pkey"');
        await client.query(`INSERT INTO app.organizations (id, slug, name) VALUES ('${ORG_B}', 'org-b-0119', 'Org B (0119)')`);
        await client.query(insertSecret(ORG_A, 'DAT_1542_ONE', 1));
        await client.query('SAVEPOINT v1_copy');
        await expect(client.query(insertSecret(ORG_B, 'DAT_1542_ONE', 1))).rejects.toMatchObject({ code: '23505', constraint: 'org_secrets_v1_name_key' });
        await client.query('ROLLBACK TO SAVEPOINT v1_copy');
        // v2 rows of the name are left out of it.
        await client.query(insertSecret(ORG_B, 'DAT_1542_ONE', 2));
        await expect(client.query("UPDATE app.org_secrets SET key_version = 1 WHERE name = 'DAT_1542_ONE' AND org_id = $1", [ORG_B])).rejects.toMatchObject({
          code: '23505',
          constraint: 'org_secrets_v1_name_key',
        });
      });
    });

    it('warns and builds nothing when a v1 name is already held by two orgs', async () => {
      await beforeIt(async (client) => {
        await client.query('ALTER TABLE "app"."org_secrets" DROP CONSTRAINT "org_secrets_pkey"');
        await client.query(`INSERT INTO app.organizations (id, slug, name) VALUES ('${ORG_B}', 'org-b-0119', 'Org B (0119)')`);
        await client.query(insertSecret(ORG_A, 'DAT_1542_SHARED', 1));
        await client.query(insertSecret(ORG_B, 'DAT_1542_SHARED', 1));
        const before = await shape(client, 'org_secrets');
        const warnings: string[] = [];
        client.on('notice', (notice) => warnings.push(`${notice.severity}: ${notice.message}`));
        await client.query(migration().sql);
        expect(warnings).toEqual([expect.stringMatching(/^WARNING: org_secrets: a v1 secret name is held by more than one org/)]);
        expect(await shape(client, 'org_secrets')).toEqual(before);
      });
    });
  });

  // 0127 adds stop_start_id to a table that already has rows: the
  // rewrite fills it from the existing rows, stop rows only, and leaves 0110's
  // index in place for builds that still read it.
  describe('0127_audit_events_stop_start_id_column on a table with rows', () => {
    const ORG_A = '00000000-0000-0000-0000-000000000001';
    // The migrator runs the CONCURRENTLY build outside a transaction; inside
    // this rolled-back one Postgres refuses CONCURRENTLY, so the test drops it.
    const statements = () =>
      splitStatements(migrations.find((m: { tag: string }) => m.tag === '0127_audit_events_stop_start_id_column')!.sql)
        .map((statement: string) => statement.replace(/\bINDEX CONCURRENTLY\b/, 'INDEX'));

    it('fills stop_start_id for stop rows only, keeps 0110\'s index, and re-runs as a no-op', async () => {
      const client = new pg.Client(resolveConnectionConfig());
      await client.connect();
      try {
        await client.query('BEGIN');
        const migratedShape = await shape(client, 'audit_events');
        expect(migratedShape.some((def) => def.includes('idx_audit_events_stop_start_id ON'))).toBe(true);
        expect(migratedShape.some((def) => def.includes('idx_audit_events_stop_start_id_col ON'))).toBe(true);
        // Back to the table before 0127 (dropping the column drops its index), then rows an older build wrote.
        await client.query('ALTER TABLE "app"."audit_events" DROP COLUMN "stop_start_id"');
        const [stopId, startId, otherId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        const insert = async (action: string, metadata: Record<string, unknown> | null) =>
          (await client.query(
            `INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, 'admin@acme.com', $2, 'member@acme.com', $3) RETURNING id`,
            [ORG_A, action, metadata],
          )).rows[0].id as string;
        const rows = {
          stop: await insert('impersonation.stop', { startId: stopId }),
          start: await insert('impersonation.start', { startId: startId }),
          other: await insert('org_config.save', { startId: otherId }),
          stopWithoutStartId: await insert('impersonation.stop', {}),
          noMetadata: await insert('profile.disable', null),
        };
        const filled = async () => {
          const { rows: found } = await client.query('SELECT id, stop_start_id FROM app.audit_events WHERE id = ANY($1::uuid[])', [Object.values(rows)]);
          return Object.fromEntries(Object.entries(rows).map(([name, id]) => [name, found.find((r) => r.id === id)!.stop_start_id]));
        };
        const expected = { stop: stopId, start: null, other: null, stopWithoutStartId: null, noMetadata: null };

        for (const statement of statements()) await client.query(statement);
        expect(await filled()).toEqual(expected);
        expect(await shape(client, 'audit_events')).toEqual(migratedShape);

        // Re-run: nothing changes.
        for (const statement of statements()) await client.query(statement);
        expect(await filled()).toEqual(expected);
        expect(await shape(client, 'audit_events')).toEqual(migratedShape);
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    });
  });
});
