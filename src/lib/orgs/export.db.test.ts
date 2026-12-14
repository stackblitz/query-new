import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Reading the org's connections reads its config; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));

/**
 * The org export against a real, migrated Postgres: every section, paged past
 * EXPORT_PAGE_SIZE, only the org's own rows, no secret values, thumbnails or
 * uploaded files' bytes unless asked for, and one export at a time per org. The unit suite has no database, so this
 * runs only with ORG_EXPORT_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.ORG_EXPORT_DB_TESTS === '1')('org export against Postgres', async () => {
  const { sql, inArray } = await import('drizzle-orm');
  const { db, getLockPool, getPool } = await import('@/lib/db');
  const { organizations, orgMemberships, orgSecrets, profiles } = await import('@/lib/db/schema');
  const { EXPORT_PAGE_SIZE, orgExportRecords, orgExportStream, tryLockOrgExport } = await import('./export');
  type OrgExportFileLimits = import('./export').OrgExportFileLimits;

  const orgs: string[] = [];
  const users: string[] = [];
  const run = crypto.randomUUID().slice(0, 8);
  const SESSIONS = EXPORT_PAGE_SIZE + 7;
  const FINANCE_YAML = 'connections:\n  finance:\n    type: snowflake\n    label: Finance\n    default: true\n    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: D\n    schema: S\n    auth: { mode: pat, secretRef: secret:EXPORT_PAT }\n';
  // A URL with credentials in it beside the connection a widget names (W.8).
  const ORG_YAML = `org: { appUrl: "https://admin:hunter2@q.acme.com" }\n${FINANCE_YAML}`;
  const COLORS = { ink: '#000', muted: '#111', faint: '#222', accent: '#333', warm: '#444', rule: '#555', background: '#fff' };
  // Each org's files hold its tag, so one org's bytes can't pass for another's.
  const themeOf = (tag: string) => ({ colors: COLORS, fontStack: 'sans', logo: { mediaType: 'image/png', base64: `LOGOBYTES${tag}` } });
  /** Per org: rows another org's links point at. */
  const seeded: Record<string, { label: string; session: string; dashboard: string }> = {};

  async function seedOrg(tag: string) {
    const [org] = await db.insert(organizations).values({ slug: `exp-${tag}-${run}`, name: `Export ${tag}` }).returning({ id: organizations.id });
    orgs.push(org.id);
    const [user] = await db.insert(profiles).values({ email: `exp-${tag}-${run}@example.test` }).returning({ id: profiles.id });
    users.push(user.id);
    await db.insert(orgMemberships).values({ orgId: org.id, profileId: user.id, role: 'owner' });
    await db.execute(sql`
      INSERT INTO app.sessions (org_id, user_id, title)
      SELECT ${org.id}::uuid, ${user.id}::uuid, ${tag} || ' session ' || g FROM generate_series(1, ${SESSIONS}) g`);
    // The first session gets a conversation longer than a page.
    await db.execute(sql`
      INSERT INTO app.messages (session_id, role, content)
      SELECT (SELECT id FROM app.sessions WHERE org_id = ${org.id}::uuid ORDER BY id LIMIT 1), 'user', 'message ' || g
      FROM generate_series(1, ${EXPORT_PAGE_SIZE + 2}) g`);
    const dash = await db.execute<{ id: string }>(sql`
      INSERT INTO app.dashboards (org_id, user_id, session_id, title, thumbnail)
      SELECT ${org.id}::uuid, ${user.id}::uuid, id, ${tag} || ' dashboard', 'data:image/png;base64,THUMB'
      FROM app.sessions WHERE org_id = ${org.id}::uuid ORDER BY id LIMIT 1 RETURNING id`);
    await db.execute(sql`
      INSERT INTO app.dashboard_widgets (dashboard_id, type, config, position, query, connection_id) VALUES (${dash.rows[0].id}, 'kpi', '{}', '{"x":0,"y":0,"w":1,"h":1}', 'SELECT 1', 'finance')`);
    await db.execute(sql`
      INSERT INTO app.dashboard_versions (dashboard_id, version_number, snapshot, author_kind, thumbnail)
      VALUES (${dash.rows[0].id}, 1, '{"schema_version":1,"dashboard":{"title":"snap","thumbnail":"data:image/png;base64,THUMB"},"widgets":[]}', 'agent', 'data:image/png;base64,THUMB')`);
    // A deck with an image slide; its images and the theme's logo are bytes, in the deck and in its version's snapshot.
    const deck = await db.execute<{ id: string }>(sql`
      INSERT INTO app.decks (org_id, user_id, session_id, title, theme, thumbnail)
      SELECT ${org.id}::uuid, ${user.id}::uuid, id, ${tag} || ' deck', ${JSON.stringify(themeOf(tag))}::jsonb, 'data:image/png;base64,THUMB'
      FROM app.sessions WHERE org_id = ${org.id}::uuid ORDER BY id LIMIT 1 RETURNING id`);
    const asset = await db.execute<{ id: string }>(sql`
      INSERT INTO app.deck_assets (deck_id, media_type, data, caption) VALUES (${deck.rows[0].id}, 'image/png', 'ASSETBYTES' || ${tag}, 'Revenue chart') RETURNING id`);
    const assetId = asset.rows[0].id;
    await db.execute(sql`
      INSERT INTO app.deck_slides (deck_id, type, config, asset_id)
      VALUES (${deck.rows[0].id}, 'image', ${JSON.stringify({ schema_version: 1, type: 'image', assetId })}::jsonb, ${assetId})`);
    const snapshot = {
      schema_version: 1,
      deck: { title: 'snap', subtitle: null, theme: themeOf(tag), approvedOutline: null, visibility: 'private' },
      slides: [],
      assets: [{ id: assetId, media_type: 'image/png', data: `ASSETBYTES${tag}`, caption: 'Revenue chart', alt_text: null, source_note: null }],
    };
    await db.execute(sql`
      INSERT INTO app.deck_versions (deck_id, version_number, snapshot, author_kind, thumbnail)
      VALUES (${deck.rows[0].id}, 1, ${JSON.stringify(snapshot)}::jsonb, 'agent', 'data:image/png;base64,THUMB')`);
    // An older version, with an image since replaced and another logo: their bytes are only here.
    const replaced = crypto.randomUUID();
    const older = {
      ...snapshot,
      deck: { ...snapshot.deck, theme: { ...themeOf(tag), logo: { mediaType: 'image/png', base64: `OLDLOGO${tag}` } } },
      slides: [{ id: crypto.randomUUID(), sort_order: 0, type: 'image', config: { schema_version: 1, type: 'image', assetId: replaced }, kicker: null, speaker_notes: '', source_label: null, query: null, asset_id: replaced }],
      assets: [{ id: replaced, media_type: 'image/png', data: `OLDIMAGE${tag}`, caption: 'Old chart', alt_text: null, source_note: null }],
    };
    await db.execute(sql`
      INSERT INTO app.deck_versions (deck_id, version_number, snapshot, author_kind)
      VALUES (${deck.rows[0].id}, 2, ${JSON.stringify(older)}::jsonb, 'agent')`);
    // A paper with an image (paper_assets).
    const paper = await db.execute<{ id: string }>(sql`
      INSERT INTO app.papers (org_id, user_id, session_id, title)
      SELECT ${org.id}::uuid, ${user.id}::uuid, id, ${tag} || ' paper' FROM app.sessions WHERE org_id = ${org.id}::uuid ORDER BY id LIMIT 1 RETURNING id`);
    await db.execute(sql`
      INSERT INTO app.paper_assets (paper_id, org_id, content, content_type, sha256, bytes)
      VALUES (${paper.rows[0].id}, ${org.id}, convert_to('PAPERIMG' || ${tag}, 'UTF8'), 'image/png', 'def456', 9)`);
    await db.execute(sql`
      INSERT INTO app.deck_themes (org_id, user_id, name, theme) VALUES (${org.id}, ${user.id}, ${tag} || ' theme', ${JSON.stringify(themeOf(tag))}::jsonb)`);
    // A chart's own copy of its SQL, the only one left once its SQL is edited.
    const session = await db.execute<{ id: string }>(sql`SELECT id FROM app.sessions WHERE org_id = ${org.id}::uuid ORDER BY id LIMIT 1`);
    await db.execute(sql`
      INSERT INTO app.artifacts (session_id, type, title, data, query) VALUES (${session.rows[0].id}, 'chart', ${tag} || ' chart', '{}', 'SELECT revenue FROM ' || ${tag})`);
    const label = await db.execute<{ id: string }>(sql`
      INSERT INTO app.labels (org_id, name, owner_user_id) VALUES (${org.id}, ${tag} || ' label', ${user.id}) RETURNING id`);
    // On every session, so its links (read by byKey on session_id) run past a page.
    await db.execute(sql`
      INSERT INTO app.session_labels (session_id, label_id) SELECT id, ${label.rows[0].id} FROM app.sessions WHERE org_id = ${org.id}::uuid`);
    await db.execute(sql`INSERT INTO app.dashboard_labels (dashboard_id, label_id) VALUES (${dash.rows[0].id}, ${label.rows[0].id})`);
    seeded[tag] = { label: label.rows[0].id, session: session.rows[0].id, dashboard: dash.rows[0].id };
    await db.execute(sql`
      INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES (${org.id}, ${user.id}, '/memories/prefs.md', ${tag} || ' memory')`);
    await db.execute(sql`
      INSERT INTO app.custom_fonts (org_id, family, file_name, media_type, byte_size, data, uploaded_by)
      VALUES (${org.id}, 'Faustina', 'faustina.woff2', 'font/woff2', 9, convert_to('FONTBYTES' || ${tag}, 'UTF8'), ${user.id})`);
    await db.execute(sql`
      INSERT INTO app.brand_assets (org_id, kind, content, content_type, sha256, created_by)
      VALUES (${org.id}, 'logo', convert_to('BRANDBYTES' || ${tag}, 'UTF8'), 'image/png', 'abc123', 'owner@example.test')`);
    await db.execute(sql`
      INSERT INTO app.workflows (org_id, user_id, name, system_prompt, app_queries)
      VALUES (${org.id}, ${user.id}, ${tag} || ' app', 'p', '{"revenue":{"sql":"SELECT 1"}}')`);
    await db.execute(sql`
      INSERT INTO app.scheduled_queries (org_id, user_id, name, sql_query, cron_expression, schedule_label, threshold_metric, threshold_operator, threshold_value)
      VALUES (${org.id}, ${user.id}, ${tag} || ' schedule', 'SELECT 1', '0 * * * *', 'hourly', 'row_count', 'gt', 0)`);
    await db.execute(sql`
      INSERT INTO app.scheduled_query_checks (scheduled_query_id, org_id, label, sql_query, threshold_metric, threshold_operator, threshold_value, cron_expression, schedule_label)
      SELECT id, org_id, 'Check 1', 'SELECT 1', 'row_count', 'gt', 0, '0 * * * *', 'hourly' FROM app.scheduled_queries WHERE org_id = ${org.id}::uuid`);
    // Versions are numbered globally: under saveOrgConfig's lock (SAVE_LOCK_KEY in src/lib/org-config/store.ts), as other suites may number one at the same time.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('query-new:org-config-versions'))`);
      await tx.execute(sql`
        INSERT INTO app.org_config_versions (org_id, version, org_yaml, knowledge_md, evals_yaml)
        VALUES (${org.id}, (SELECT coalesce(max(version), 0) + 1 FROM app.org_config_versions), ${ORG_YAML}, ${tag} || ' knowledge', '# ' || ${tag} || ' evals')`);
    });
    await db.insert(orgSecrets).values({
      orgId: org.id,
      name: `EXP_${tag.toUpperCase()}_${run}`,
      ciphertext: Buffer.from('CIPHERTEXT'),
      iv: Buffer.from('IV'),
      authTag: Buffer.from('TAG'),
      keyVersion: 1,
    });
    return org.id;
  }

  let a = '';
  beforeAll(async () => {
    a = await seedOrg('a');
    await seedOrg('b');
    // a's label on b's session and dashboard: links that cross orgs are not a's to export.
    await db.execute(sql`INSERT INTO app.session_labels (session_id, label_id) VALUES (${seeded.b.session}, ${seeded.a.label})`);
    await db.execute(sql`INSERT INTO app.dashboard_labels (dashboard_id, label_id) VALUES (${seeded.b.dashboard}, ${seeded.a.label})`);
  }, 60_000);

  afterAll(async () => {
    if (!orgs.length) return;
    for (const table of ['org_secrets', 'org_config_versions', 'scheduled_queries', 'workflows', 'agent_memories', 'custom_fonts', 'brand_assets', 'labels', 'deck_themes', 'decks', 'dashboards', 'sessions', 'audit_events']) {
      await db.execute(sql`DELETE FROM ${sql.identifier('app')}.${sql.identifier(table)} WHERE org_id IN ${orgs}`);
    }
    await db.delete(orgMemberships).where(inArray(orgMemberships.orgId, orgs));
    await db.delete(profiles).where(inArray(profiles.id, users));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
    await getPool().end();
    await getLockPool().end();
  });

  async function exportOf(orgId: string, files?: OrgExportFileLimits) {
    const out: { type: string; data: Record<string, unknown> }[] = [];
    const records = files ? orgExportRecords(orgId, new Date(), { files }) : orgExportRecords(orgId, new Date());
    const text = await new Response(orgExportStream({ orgId, records, onClose: () => {}, ...(files ? { files: true } : {}) })).text();
    for (const line of text.trimEnd().split('\n')) out.push(JSON.parse(line));
    return { records: out, text };
  }

  it("exports every section of the org, past a page, and nothing of another org's", async () => {
    const { records, text } = await exportOf(a);
    const counts = records.at(-1)!.data.counts;
    expect(records[0].type).toBe('manifest');
    expect(records[0].data.org).toMatchObject({ id: a, slug: `exp-a-${run}` });
    expect(counts).toEqual({
      manifest: 1,
      org_config: 1,
      secret: 1,
      member: 1,
      dashboard: 1,
      dashboard_widget: 1,
      dashboard_version: 1,
      paper: 1,
      deck: 1,
      deck_slide: 1,
      deck_asset: 1,
      deck_version: 2,
      deck_theme: 1,
      workflow: 1,
      scheduled_query: 1,
      scheduled_query_check: 1,
      session: SESSIONS,
      message: EXPORT_PAGE_SIZE + 2,
      artifact: 1,
      label: 1,
      session_label: SESSIONS,
      dashboard_label: 1,
      agent_memory: 1,
      custom_font: 1,
      brand_asset: 1,
    });
    expect(records.at(-1)!.data.truncated).toBe(false);
    expect(new Set(records.filter((r) => r.type === 'session').map((r) => r.data.id)).size).toBe(SESSIONS);
    expect(new Set(records.filter((r) => r.type === 'session_label').map((r) => r.data.sessionId)).size).toBe(SESSIONS);
    expect(records.find((r) => r.type === 'workflow')!.data.appQueries).toEqual({ revenue: { sql: 'SELECT 1' } });
    // A widget names its connection's label and type with the id (W.8), as a dashboard export does.
    expect(records.find((r) => r.type === 'dashboard_widget')!.data).toMatchObject({
      connectionId: 'finance',
      connection: { id: 'finance', label: 'Finance', type: 'snowflake' },
    });
    // org.yaml without the credentials a URL in it holds.
    expect(records.find((r) => r.type === 'org_config')!.data.files).toMatchObject({
      'org.yaml': `org: { appUrl: "https://q.acme.com" }\n${FINANCE_YAML}`,
      'knowledge.md': 'a knowledge',
      'evals.yaml': '# a evals',
    });
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('b session');
    expect(text).not.toContain('b dashboard');
    // A chart's saved SQL, decks with their slides' images by id, labels with what carries them, memories.
    expect(records.find((r) => r.type === 'artifact')!.data).toMatchObject({ sessionId: seeded.a.session, type: 'chart', query: 'SELECT revenue FROM a' });
    const asset = records.find((r) => r.type === 'deck_asset')!.data;
    expect(asset).toMatchObject({ mediaType: 'image/png', caption: 'Revenue chart' });
    expect(records.find((r) => r.type === 'deck_slide')!.data).toMatchObject({ type: 'image', assetId: asset.id });
    expect(records.find((r) => r.type === 'deck')!.data).toMatchObject({ title: 'a deck' });
    expect(records.find((r) => r.type === 'session_label')!.data).toMatchObject({ sessionId: seeded.a.session, labelId: seeded.a.label });
    expect(records.find((r) => r.type === 'dashboard_label')!.data).toMatchObject({ dashboardId: seeded.a.dashboard, labelId: seeded.a.label });
    expect(records.find((r) => r.type === 'agent_memory')!.data).toMatchObject({ path: '/memories/prefs.md', content: 'a memory' });
    for (const needle of ['b deck', 'b theme', 'b chart', 'FROM b', 'b label', 'b memory', seeded.b.session, seeded.b.dashboard]) expect(text).not.toContain(needle);
  });

  it("leaves uploaded files' bytes out: deck images and logos, fonts, brand assets", async () => {
    const { records, text } = await exportOf(a);
    // The manifest names what is left out, and that chat uploads are not.
    expect(records[0].data.notes).toBe("Secret values are never exported: `secret` records list names only. Thumbnails and paper images are left out (a paper's `content` names its images by `assetId`), and so are the bytes of deck images, deck theme logos, custom fonts and brand assets: their records describe them. Files uploaded in chat (images and PDFs in a message's `metadata`) are included as stored.");
    for (const needle of ['ASSETBYTES', 'LOGOBYTES', 'FONTBYTES', 'BRANDBYTES', 'PAPERIMG', 'OLDIMAGE', 'OLDLOGO', 'paper_asset', '"type":"Buffer"', 'base64', 'fileSkipped']) expect(text).not.toContain(needle);
    // Without the option, `end` and the manifest are as before it existed.
    expect(records.at(-1)!.data).not.toHaveProperty('files');
    expect(records[0].data).not.toHaveProperty('files');
    const logo = { mediaType: 'image/png' };
    expect(records.find((r) => r.type === 'deck')!.data.theme).toEqual({ colors: COLORS, fontStack: 'sans', logo });
    expect(records.find((r) => r.type === 'deck_theme')!.data.theme).toEqual({ colors: COLORS, fontStack: 'sans', logo });
    expect(records.find((r) => r.type === 'deck_asset')!.data).not.toHaveProperty('data');
    // A version's snapshot keeps everything but the bytes.
    expect(records.find((r) => r.type === 'deck_version' && r.data.versionNumber === 1)!.data.snapshot).toEqual({
      schema_version: 1,
      deck: { title: 'snap', subtitle: null, theme: { colors: COLORS, fontStack: 'sans', logo }, approvedOutline: null, visibility: 'private' },
      slides: [],
      assets: [{ id: records.find((r) => r.type === 'deck_asset')!.data.id, media_type: 'image/png', caption: 'Revenue chart', alt_text: null, source_note: null }],
    });
    expect(records.find((r) => r.type === 'custom_font')!.data).toEqual(expect.objectContaining({ family: 'Faustina', fileName: 'faustina.woff2', mediaType: 'font/woff2', byteSize: 9 }));
    expect(records.find((r) => r.type === 'custom_font')!.data).not.toHaveProperty('data');
    expect(records.find((r) => r.type === 'brand_asset')!.data).toMatchObject({ kind: 'logo', contentType: 'image/png', sha256: 'abc123' });
    expect(records.find((r) => r.type === 'brand_asset')!.data).not.toHaveProperty('content');
  });

  it("includes uploaded files' bytes as base64 when asked, the org's own only, and counts the ones too large", async () => {
    // Files of 9 bytes (the paper's image), 6 (the deck's logo, its image, the older version's image and logo,
    // the saved theme's logo), the font's 10 (at the limit) and the brand logo's 11.
    const { records, text } = await exportOf(a, { maxFileBytes: 10, maxTotalBytes: 1000 });
    const one = (type: string) => records.find((r) => r.type === type)!.data;
    expect(records[0].data.files).toEqual({ maxFileBytes: 10, maxTotalBytes: 1000 });
    // A deck's image slide renders from the export alone: its asset's type and bytes.
    const asset = one('deck_asset');
    expect(one('deck_slide').assetId).toBe(asset.id);
    expect(`data:${asset.mediaType};base64,${asset.data}`).toBe('data:image/png;base64,ASSETBYTESa');
    const logo = { mediaType: 'image/png', base64: 'LOGOBYTESa' };
    expect(one('deck').theme).toEqual({ colors: COLORS, fontStack: 'sans', logo });
    expect(one('deck_theme').theme).toEqual({ colors: COLORS, fontStack: 'sans', logo });
    expect(Buffer.from(one('custom_font').data as string, 'base64').toString()).toBe('FONTBYTESa');
    expect(one('brand_asset')).toMatchObject({ kind: 'logo', fileSkipped: 'too_large' });
    expect(one('brand_asset')).not.toHaveProperty('content');
    expect(records.at(-1)!.data.files).toEqual({ included: 7, bytes: 49, skipped: { too_large: 1 } });
    // A paper's image renders from the export alone: the asset its content names.
    const image = one('paper_asset');
    expect(image).toMatchObject({ paperId: one('paper').id, contentType: 'image/png', sha256: 'def456', bytes: 9 });
    expect(Buffer.from(image.content as string, 'base64').toString()).toBe('PAPERIMGa');
    // The current version repeats none of the deck's bytes; the older one has what only it holds, so it can be restored.
    const version = (n: number) => records.find((r) => r.type === 'deck_version' && r.data.versionNumber === n)!.data.snapshot as { deck: { theme: { logo: unknown } }; assets: Record<string, unknown>[] };
    expect(JSON.stringify(version(1))).not.toMatch(/BYTES/);
    expect(version(2).assets).toEqual([{ id: expect.any(String), media_type: 'image/png', caption: 'Old chart', alt_text: null, source_note: null }]);
    expect(version(2).deck.theme.logo).toEqual({ mediaType: 'image/png', base64: 'OLDLOGOa' });
    // Its image comes as a record of its own, after it.
    const v2 = records.find((r) => r.type === 'deck_version' && r.data.versionNumber === 2)!;
    expect(records.filter((r) => r.type === 'deck_version_asset').map((r) => r.data)).toEqual([{ id: version(2).assets[0].id, deckId: one('deck').id, deckVersionId: v2.data.id, data: 'OLDIMAGEa' }]);
    expect(records[records.indexOf(v2) + 1].type).toBe('deck_version_asset');
    // Another org's files are not read.
    for (const needle of ['ASSETBYTESb', 'LOGOBYTESb', 'FONTBYTESb', 'BRANDBYTESb', 'PAPERIMGb', 'OLDIMAGEb', 'OLDLOGOb', Buffer.from('FONTBYTESb').toString('base64'), Buffer.from('PAPERIMGb').toString('base64')]) expect(text).not.toContain(needle);
  });

  it('leaves out the files past the total, keeping the ones before it', async () => {
    // The paper's image (9) and the deck's logo (6) fill it.
    const { records } = await exportOf(a, { maxFileBytes: 100, maxTotalBytes: 15 });
    const one = (type: string) => records.find((r) => r.type === type)!.data;
    expect(Buffer.from(one('paper_asset').content as string, 'base64').toString()).toBe('PAPERIMGa');
    expect((one('deck').theme as { logo: unknown }).logo).toEqual({ mediaType: 'image/png', base64: 'LOGOBYTESa' });
    for (const type of ['deck_asset', 'deck_theme', 'custom_font', 'brand_asset']) expect(one(type).fileSkipped).toBe('total_limit');
    expect((one('deck_theme').theme as { logo: unknown }).logo).toEqual({ mediaType: 'image/png' });
    // The deck's image was past the total, so the current version doesn't try its copy (it wouldn't fit either); the older one tries its image and logo.
    const version = (n: number) => records.find((r) => r.type === 'deck_version' && r.data.versionNumber === n)!.data.snapshot as { deck: { theme: { logo: unknown } }; assets: Record<string, unknown>[] };
    expect(version(1).deck.theme.logo).toEqual({ mediaType: 'image/png' });
    expect(version(2).deck.theme.logo).toEqual({ mediaType: 'image/png', fileSkipped: 'total_limit' });
    const v2 = records.find((r) => r.type === 'deck_version' && r.data.versionNumber === 2)!;
    expect(records.filter((r) => r.type === 'deck_version_asset').map((r) => r.data)).toEqual([{ id: version(2).assets[0].id, deckId: one('deck').id, deckVersionId: v2.data.id, fileSkipped: 'total_limit' }]);
    expect(records.at(-1)!.data.files).toEqual({ included: 2, bytes: 15, skipped: { total_limit: 6 } });
  });

  it('lists secrets by name only, and leaves thumbnails out', async () => {
    const { records, text } = await exportOf(a);
    expect(records.find((r) => r.type === 'secret')!.data).toEqual({ name: `EXP_A_${run}`, updatedAt: expect.any(String) });
    for (const needle of ['CIPHERTEXT', 'ciphertext', 'authTag', 'THUMB', 'thumbnail']) expect(text).not.toContain(needle);
    // A version's snapshot keeps everything but the dashboard's thumbnail.
    expect(records.find((r) => r.type === 'dashboard_version')!.data.snapshot).toEqual({ schema_version: 1, dashboard: { title: 'snap' }, widgets: [] });
  });

  it('runs one export at a time per org, and frees the lock on release', async () => {
    const lock = async (orgId: string) => {
      const held = await tryLockOrgExport(orgId);
      if (typeof held !== 'object') throw new Error(`not locked: ${held}`);
      return held;
    };
    const first = await lock(a);
    expect(await tryLockOrgExport(a)).toBe('org');
    const other = await lock(orgs[1]);
    await other.release();
    await first.release();
    await (await lock(a)).release();
  });
});
