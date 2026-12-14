import { afterAll, describe, expect, it, vi } from 'vitest';
import { widgetHasSql } from '@/lib/dashboards/data-sources';

// After the one-time pin, as from then on: before it, a save pins as it would
// (pin-off-snowflake-defaults.db.test.ts, on a database of its own).
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault: async () => true }));

/**
 * pinUnsetSavedSql against a real, migrated Postgres: the org's
 * saved SQL with no connection gets the outgoing default; rows with a
 * connection, rows without SQL and other orgs' rows are left as they are. The
 * widgets it selects are those widgetHasSql says run SQL. Binding a widget to
 * the default it ran on is no move, so a certification stands. Runs
 * in a transaction that is rolled back, only with PIN_UNSET_SAVED_SQL_DB_TESTS=1
 * and DATABASE_URL.
 */
describe.runIf(process.env.PIN_UNSET_SAVED_SQL_DB_TESTS === '1')('pinning unset saved SQL against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { sql } = await import('drizzle-orm');
  const { pinUnsetSavedSql } = await import('./pin-unset-saved-sql');
  const { saveOrgConfigIfLatest, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { saveOrgConfigFile } = await import('@/lib/org-config/save-file');

  afterAll(async () => {
    await getPool().end();
    await getLockPool().end();
  });

  const WIDGETS = {
    bareQuery: { query: 'select 1', data_source: null, config: { type: 'bar' } },
    snowflakeSource: { query: null, data_source: { kind: 'snowflake', query: 'select 2' }, config: { type: 'bar' } },
    sqlSource: { query: null, data_source: { kind: 'sql', query: 'select 3' }, config: { type: 'bar' } },
    grainsOnly: { query: null, data_source: null, config: { type: 'line', granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: 'select 4' }] } } },
    aggregateOnly: { query: null, data_source: null, config: { type: 'line', aggregate: { query: 'select 5' } } },
    toolSource: { query: null, data_source: { kind: 'tool', tool: 'get_cloud_spend', args: {} }, config: { type: 'bar' } },
    toolOverQuery: { query: 'select 6', data_source: { kind: 'tool', tool: 'get_cloud_spend', args: {} }, config: { type: 'bar' } },
    inline: { query: null, data_source: null, config: { type: 'bar', data: [{ x: 1 }] } },
  } as const;
  const APP_QUERIES = {
    unset: { sql: 'SELECT 1', description: 'Rows' },
    connected: { sql: 'SELECT 2', connectionId: 'sales' },
    blank: { sql: '  ' },
    noSql: { description: 'not a query' },
    notObject: 'junk',
  };

  it('pins the org\'s unset saved SQL to the outgoing default and nothing else', async () => {
    const rollback = new Error('rollback');
    try {
      await db.transaction(async (tx) => {
        const one = async (text: ReturnType<typeof sql>) => ((await tx.execute(text)) as unknown as { rows: Record<string, unknown>[] }).rows[0] as Record<string, string>;
        const seed = async (tag: string) => {
          const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-${tag}-${crypto.randomUUID()}`}, 'Unset SQL pin') RETURNING id`);
          const user = await one(sql`INSERT INTO app.profiles (email) VALUES (${`pin-${crypto.randomUUID()}@example.test`}) RETURNING id`);
          const session = await one(sql`INSERT INTO app.sessions (org_id, user_id) VALUES (${org.id}, ${user.id}) RETURNING id`);
          const withSql = await one(sql`INSERT INTO app.artifacts (session_id, type, data, query) VALUES (${session.id}, 'chart', '{}', 'select 1') RETURNING id`);
          const withoutSql = await one(sql`INSERT INTO app.artifacts (session_id, type, data) VALUES (${session.id}, 'kpi', '{}') RETURNING id`);
          const connected = await one(sql`INSERT INTO app.artifacts (session_id, type, data, query, connection_id) VALUES (${session.id}, 'chart', '{}', 'select 1', 'sales') RETURNING id`);
          const dashboard = await one(sql`INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES (${org.id}, ${user.id}, ${session.id}, 'pin') RETURNING id`);
          const widgets: Record<string, string> = {};
          for (const [name, w] of Object.entries(WIDGETS)) {
            widgets[name] = (await one(sql`INSERT INTO app.dashboard_widgets (dashboard_id, type, config, position, query, data_source)
              VALUES (${dashboard.id}, 'chart', ${JSON.stringify(w.config)}::jsonb, '{"x":0,"y":0,"w":6,"h":4}', ${w.query}, ${w.data_source && JSON.stringify(w.data_source)}::jsonb) RETURNING id`)).id;
          }
          const sq = await one(sql`INSERT INTO app.scheduled_queries (org_id, user_id, name, sql_query, cron_expression, schedule_label, threshold_metric, threshold_operator, threshold_value)
            VALUES (${org.id}, ${user.id}, 'pin', 'select 1', '0 9 * * *', 'Daily', 'row_count', 'gt', 0) RETURNING id`);
          const run = await one(sql`INSERT INTO app.scheduled_query_runs (scheduled_query_id, status) VALUES (${sq.id}, 'completed') RETURNING id`);
          const workflow = await one(sql`INSERT INTO app.workflows (org_id, user_id, name, system_prompt, app_queries) VALUES (${org.id}, ${user.id}, 'pin', 'p', ${JSON.stringify(APP_QUERIES)}::jsonb) RETURNING id`);
          return { org: org.id, artifacts: { withSql: withSql.id, withoutSql: withoutSql.id, connected: connected.id }, widgets, sq: sq.id, run: run.id, workflow: workflow.id };
        };
        const state = async (s: Awaited<ReturnType<typeof seed>>) => {
          const conn = async (table: string, id: string) => (await one(sql`SELECT connection_id FROM ${sql.raw(`app.${table}`)} WHERE id = ${id}`)).connection_id;
          return {
            artifacts: Object.fromEntries(await Promise.all(Object.entries(s.artifacts).map(async ([k, id]) => [k, await conn('artifacts', id)]))),
            widgets: Object.fromEntries(await Promise.all(Object.entries(s.widgets).map(async ([k, id]) => [k, await conn('dashboard_widgets', id)]))),
            scheduledQuery: await conn('scheduled_queries', s.sq),
            run: await conn('scheduled_query_runs', s.run),
            appQueries: (await one(sql`SELECT app_queries FROM app.workflows WHERE id = ${s.workflow}`)).app_queries,
          };
        };

        const mine = await seed('mine');
        const other = await seed('other');
        const otherBefore = await state(other);
        await pinUnsetSavedSql(tx, mine.org, 'finance');

        const after = await state(mine);
        expect(after.artifacts).toEqual({ withSql: 'finance', withoutSql: null, connected: 'sales' });
        expect(after.widgets).toEqual({
          bareQuery: 'finance',
          snowflakeSource: 'finance',
          sqlSource: 'finance',
          grainsOnly: 'finance',
          aggregateOnly: 'finance',
          toolSource: null,
          toolOverQuery: null,
          inline: null,
        });
        for (const [name, w] of Object.entries(WIDGETS)) {
          expect([name, widgetHasSql({ type: 'chart', config: w.config, query: w.query, queryParams: null, dataSource: w.data_source as never })])
            .toEqual([name, after.widgets[name] === 'finance']);
        }
        expect([after.scheduledQuery, after.run]).toEqual(['finance', 'finance']);
        expect(after.appQueries).toEqual({ ...APP_QUERIES, unset: { ...APP_QUERIES.unset, connectionId: 'finance' } });
        expect(await state(other)).toEqual(otherBefore);
        throw rollback;
      });
    } catch (err) {
      if (err !== rollback) throw err;
    }
  });

  const connections = (defaultId: string) => `connections:
  finance:
    type: snowflake
    label: Finance
    description: Marts.
${defaultId === 'finance' ? '    default: true\n' : ''}    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: secret:SF_TOKEN }
  app_db:
    type: postgres
    label: App
    description: Live tables.
${defaultId === 'app_db' ? '    default: true\n' : ''}    host: db.acme.com
    database: app
    user: r
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }
`;

  it('pins in an org.yaml save that names another default, as an import, file edit or restore makes, and only there', async () => {
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-save-${crypto.randomUUID()}`}, 'Unset SQL save') RETURNING id`);
    const user = await one(sql`INSERT INTO app.profiles (email) VALUES (${`pin-${crypto.randomUUID()}@example.test`}) RETURNING id`);
    const session = await one(sql`INSERT INTO app.sessions (org_id, user_id) VALUES (${org.id}, ${user.id}) RETURNING id`);
    const artifact = async () => (await one(sql`INSERT INTO app.artifacts (session_id, type, data, query) VALUES (${session.id}, 'chart', '{}', 'select 1') RETURNING id`)).id;
    const connectionOf = async (id: string) => (await one(sql`SELECT connection_id FROM app.artifacts WHERE id = ${id}`)).connection_id;

    const v1 = await seedOrgConfigIfEmpty(org.id, { orgYaml: connections('finance'), actor: 'a@example.test' });
    const before = await artifact();
    const v2 = await saveOrgConfigIfLatest(org.id, { orgYaml: connections('finance').replace('Marts.', 'Revenue marts.'), actor: 'a@example.test' }, v1!.version);
    expect(await connectionOf(before)).toBeNull();

    const v3 = await saveOrgConfigIfLatest(org.id, { orgYaml: connections('app_db'), actor: 'a@example.test' }, v2!.version);
    expect(await connectionOf(before)).toBe('finance');

    const after = await artifact();
    await saveOrgConfigIfLatest(org.id, { orgYaml: connections('finance'), actor: 'a@example.test', note: 'rollback to v1' }, v3!.version);
    expect([await connectionOf(before), await connectionOf(after)]).toEqual(['finance', 'app_db']);
  });

  // #881: the hash covers a widget's connection, but pinning one to where it ran moves nothing.
  it("keeps the certification of a dashboard whose unset widget the save binds to the default it ran on", async () => {
    const { ensureVersionForLiveState } = await import('@/lib/dashboard/version-manager');
    const { computeCertificationContentHash, revokeCertificationIfChanged } = await import('@/lib/dashboards/certification');
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-certified-${crypto.randomUUID()}`}, 'Certified pin') RETURNING id`);
    const user = await one(sql`INSERT INTO app.profiles (email) VALUES (${`pin-${crypto.randomUUID()}@example.test`}) RETURNING id`);
    const session = await one(sql`INSERT INTO app.sessions (org_id, user_id) VALUES (${org.id}, ${user.id}) RETURNING id`);
    const v1 = await seedOrgConfigIfEmpty(org.id, { orgYaml: connections('finance'), actor: 'a@example.test' });
    const dashboard = await one(sql`INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES (${org.id}, ${user.id}, ${session.id}, 'Revenue') RETURNING id`);
    const widget = await one(sql`INSERT INTO app.dashboard_widgets (dashboard_id, type, title, config, position, query)
      VALUES (${dashboard.id}, 'kpi', 'Users', '{}', '{"x":0,"y":0,"w":3,"h":2}', 'select count(*) from users') RETURNING id`);
    const versionId = await ensureVersionForLiveState(dashboard.id, user.id, org.id);
    const hash = await computeCertificationContentHash(dashboard.id, org.id);
    await db.execute(sql`UPDATE app.dashboards SET certified_by = ${user.id}, certified_at = now(), certified_content_hash = ${hash}, certified_version_id = ${versionId}
      WHERE id = ${dashboard.id}`);
    const state = async () => one(sql`SELECT w.connection_id, d.certified_by IS NOT NULL AS certified
      FROM app.dashboard_widgets w JOIN app.dashboards d ON d.id = w.dashboard_id WHERE w.id = ${widget.id}`);

    // The save moving the default pins the widget to finance, where it ran: still certified, and nothing to revoke.
    await saveOrgConfigIfLatest(org.id, { orgYaml: connections('app_db'), actor: 'a@example.test' }, v1!.version);
    expect(await state()).toEqual({ connection_id: 'finance', certified: true });
    expect(await revokeCertificationIfChanged(dashboard.id, org.id)).toBe(false);
    expect(await state()).toEqual({ connection_id: 'finance', certified: true });

    // Moved off where it ran, it revokes: the check above is not vacuous.
    await db.execute(sql`UPDATE app.dashboard_widgets SET connection_id = 'app_db' WHERE id = ${widget.id}`);
    expect(await revokeCertificationIfChanged(dashboard.id, org.id)).toBe(true);
    expect(await state()).toEqual({ connection_id: 'app_db', certified: false });
  });

  const evals = 'cases:\n  - id: arr # ARR\n    question: ARR?\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 1 AS arr" }\n        - name: Seats\n          column: SEATS\n          referenceSql: SELECT 2\n';
  const pinned = evals.replace('"SELECT 1 AS arr" }', '"SELECT 1 AS arr", connection: finance }').replace('SELECT 2\n', 'SELECT 2\n          connection: finance\n');

  it('pins the eval KPIs with no connection in the evals.yaml such a save keeps', async () => {
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-evals-${crypto.randomUUID()}`}, 'Evals pin') RETURNING id`);
    const stored = async () => (await one(sql`SELECT evals_yaml FROM app.org_config_versions WHERE org_id = ${org.id} ORDER BY version DESC LIMIT 1`)).evals_yaml;

    const v1 = await seedOrgConfigIfEmpty(org.id, { orgYaml: connections('finance'), evalsYaml: evals, actor: 'a@example.test' });
    expect(await stored()).toBe(evals);
    // A Config files save of org.yaml, which carries the latest evals.yaml as it is.
    const v2 = await saveOrgConfigFile(org.id, { file: 'org.yaml', content: connections('app_db'), expectedVersion: v1!.version, actor: 'a@example.test' });
    expect(v2.kind).toBe('saved');
    expect(await stored()).toBe(pinned);
    // Moved back, each KPI keeps the connection it names.
    await saveOrgConfigIfLatest(org.id, { orgYaml: connections('finance'), actor: 'a@example.test' }, (v2 as { saved: { version: number } }).saved.version);
    expect(await stored()).toBe(pinned);
  });

  it('keeps that pin through the next pack sync, whose pack still ships the file unpinned', async () => {
    const { syncOrgConfigFromPack } = await import('@/lib/org-config/bootstrap');
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-pack-${crypto.randomUUID()}`}, 'Pack pin') RETURNING id`);
    const latest = async () => one(sql`SELECT version, evals_yaml FROM app.org_config_versions WHERE org_id = ${org.id} ORDER BY version DESC LIMIT 1`);
    const pack = (defaultId: string, evalsYaml = evals) => ({ label: 'packs/custom', read: () => ({ orgYaml: connections(defaultId), semanticYaml: '', knowledgeMd: '', evalsYaml }) });

    expect(await syncOrgConfigFromPack(org.id, pack('finance'))).toBe('seeded');
    const seeded = await latest();
    expect(await syncOrgConfigFromPack(org.id, pack('app_db'))).toBe('updated');
    const moved = await latest();
    expect(moved.evals_yaml).toBe(pinned);
    // The save recorded the pin, in its transaction.
    const pins = async () =>
      ((await db.execute(sql`SELECT actor_email, target, metadata FROM app.audit_events WHERE org_id = ${org.id} AND action = 'org_config.evals_pin' ORDER BY created_at`)) as unknown as { rows: unknown[] }).rows;
    expect(await pins()).toEqual([{ actor_email: 'bootstrap:pack', target: 'finance', metadata: { pinnedFrom: seeded.version, version: moved.version } }]);
    // Every replica of the rollout, and the next deploy: no new version undoing the pin.
    expect(await syncOrgConfigFromPack(org.id, pack('app_db'))).toBe('configured');
    expect(await latest()).toEqual(moved);
    // The pack moving the default back keeps it too, and the version it saves carries the record.
    expect(await syncOrgConfigFromPack(org.id, pack('finance'))).toBe('updated');
    const back = await latest();
    expect(back.evals_yaml).toBe(pinned);
    expect((await pins()).at(-1)).toEqual({ actor_email: 'bootstrap:pack', target: null, metadata: { pinnedFrom: seeded.version, version: back.version } });
    expect(await syncOrgConfigFromPack(org.id, pack('finance'))).toBe('configured');
    // A pack that edits evals.yaml is stored as written.
    const edited = evals.replace('# ARR', '# ARR, edited');
    expect(await syncOrgConfigFromPack(org.id, pack('finance', edited))).toBe('updated');
    expect((await latest()).evals_yaml).toBe(edited);
  });

  it('keeps that pin through the audit log\'s retention purge while it is the latest version\'s', async () => {
    const { syncOrgConfigFromPack } = await import('@/lib/org-config/bootstrap');
    const { purgeTable } = await import('@/lib/scheduler/retention-purge');
    const { auditEvents } = await import('@/lib/db/schema');
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-pack-purge-${crypto.randomUUID()}`}, 'Pack pin purge') RETURNING id`);
    const latest = async () => one(sql`SELECT version, evals_yaml FROM app.org_config_versions WHERE org_id = ${org.id} ORDER BY version DESC LIMIT 1`);
    const pins = async () => Number((await one(sql`SELECT count(*)::int AS n FROM app.audit_events WHERE org_id = ${org.id} AND action = 'org_config.evals_pin'`)).n);
    const pack = (defaultId: string) => ({ label: 'packs/custom', read: () => ({ orgYaml: connections(defaultId), semanticYaml: '', knowledgeMd: '', evalsYaml: evals }) });
    // The cutoff a purge 401 days on uses, at the default 400 days of audit log: every row so far is past it.
    const purge = () => purgeTable(auditEvents, org.id, new Date(Date.now() + 86_400_000));

    expect(await syncOrgConfigFromPack(org.id, pack('finance'))).toBe('seeded');
    expect(await syncOrgConfigFromPack(org.id, pack('app_db'))).toBe('updated');
    const moved = await latest();
    expect(moved.evals_yaml).toBe(pinned);
    // The pack and the config stay as they are past the audit log's retention.
    await purge();
    expect(await pins()).toBe(1);
    expect(await syncOrgConfigFromPack(org.id, pack('app_db'))).toBe('configured');
    expect(await latest()).toEqual(moved);
    // Once a later version carries the pin, the earlier record is purged like any other.
    expect(await syncOrgConfigFromPack(org.id, pack('finance'))).toBe('updated');
    expect(await pins()).toBe(2);
    await purge();
    expect(await pins()).toBe(1);
    expect(await syncOrgConfigFromPack(org.id, pack('finance'))).toBe('configured');
    expect((await latest()).evals_yaml).toBe(pinned);
  });

  it('stores the pack\'s file once the pack has shipped the pin itself, then deletes it', async () => {
    const { syncOrgConfigFromPack } = await import('@/lib/org-config/bootstrap');
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-pack-copied-${crypto.randomUUID()}`}, 'Pack pin copied') RETURNING id`);
    const latest = async () => one(sql`SELECT version, evals_yaml FROM app.org_config_versions WHERE org_id = ${org.id} ORDER BY version DESC LIMIT 1`);
    const pack = (defaultId: string, evalsYaml: string) => ({ label: 'packs/custom', read: () => ({ orgYaml: connections(defaultId), semanticYaml: '', knowledgeMd: '', evalsYaml }) });

    // 1. The pack ships `evals`, its KPIs with no connection, on finance.
    expect(await syncOrgConfigFromPack(org.id, pack('finance', evals))).toBe('seeded');
    // 2. It moves the default, still shipping `evals`: the save pins them.
    expect(await syncOrgConfigFromPack(org.id, pack('app_db', evals))).toBe('updated');
    expect((await latest()).evals_yaml).toBe(pinned);
    // 3. The author copies the pin into the pack, as the docs ask: saved, so the pin record ends here.
    expect(await syncOrgConfigFromPack(org.id, pack('app_db', pinned))).toBe('updated');
    const copied = await latest();
    expect(copied.evals_yaml).toBe(pinned);
    expect(await syncOrgConfigFromPack(org.id, pack('app_db', pinned))).toBe('configured');
    expect(await latest()).toEqual(copied);
    // 4. The author deletes the connections so the KPIs follow the default: `evals` again, byte for byte.
    // 5. Stored as written, not taken for the pin.
    expect(await syncOrgConfigFromPack(org.id, pack('app_db', evals))).toBe('updated');
    expect((await latest()).evals_yaml).toBe(evals);
    expect(await syncOrgConfigFromPack(org.id, pack('app_db', evals))).toBe('configured');
  });

  it('stores a pack edit deleting a connection the pack set in the commit that moved the default', async () => {
    const { syncOrgConfigFromPack } = await import('@/lib/org-config/bootstrap');
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-pack-same-commit-${crypto.randomUUID()}`}, 'Pack pin same commit') RETURNING id`);
    const latest = async () => one(sql`SELECT evals_yaml FROM app.org_config_versions WHERE org_id = ${org.id} ORDER BY version DESC LIMIT 1`);
    const pack = (defaultId: string, evalsYaml: string) => ({ label: 'packs/custom', read: () => ({ orgYaml: connections(defaultId), semanticYaml: '', knowledgeMd: '', evalsYaml }) });

    expect(await syncOrgConfigFromPack(org.id, pack('finance', evals))).toBe('seeded');
    // The pack names finance on each KPI itself, byte for byte what a pin would write, as it moves the default.
    expect(await syncOrgConfigFromPack(org.id, pack('app_db', pinned))).toBe('updated');
    expect((await latest()).evals_yaml).toBe(pinned);
    // No save pinned anything: the pack deleting those lines later is stored.
    expect(await syncOrgConfigFromPack(org.id, pack('app_db', evals))).toBe('updated');
    expect((await latest()).evals_yaml).toBe(evals);
  });

  it('stores a pack edit that deletes a KPI\'s connection, which no save pinned', async () => {
    const { syncOrgConfigFromPack } = await import('@/lib/org-config/bootstrap');
    const one = async (text: ReturnType<typeof sql>) => ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows[0];
    const org = await one(sql`INSERT INTO app.organizations (slug, name) VALUES (${`pin-pack-edit-${crypto.randomUUID()}`}, 'Pack pin edit') RETURNING id`);
    const latest = async () => one(sql`SELECT org_yaml, evals_yaml FROM app.org_config_versions WHERE org_id = ${org.id} ORDER BY version DESC LIMIT 1`);
    const pack = (orgYaml: string, evalsYaml: string) => ({ label: 'packs/custom', read: () => ({ orgYaml, semanticYaml: '', knowledgeMd: '', evalsYaml }) });

    // The pack names finance on each KPI itself: `pinned` is `evals` as a move off finance would pin it.
    expect(await syncOrgConfigFromPack(org.id, pack(connections('finance'), pinned))).toBe('seeded');
    // The next pack deletes those connections, with the default unchanged: they follow it, as written.
    expect(await syncOrgConfigFromPack(org.id, pack(connections('finance'), evals))).toBe('updated');
    expect((await latest()).evals_yaml).toBe(evals);
    // With an org.yaml change in the same pack too.
    expect(await syncOrgConfigFromPack(org.id, pack(connections('finance'), pinned))).toBe('updated');
    const relabeled = connections('finance').replace('label: Finance', 'label: Finance marts');
    expect(await syncOrgConfigFromPack(org.id, pack(relabeled, evals))).toBe('updated');
    expect(await latest()).toEqual({ org_yaml: relabeled, evals_yaml: evals });
    expect(await syncOrgConfigFromPack(org.id, pack(relabeled, evals))).toBe('configured');
  });
});
