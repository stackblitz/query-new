import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Demo orgs (DEMO_ORG_PACKS) against a real, migrated Postgres: the org is
 * created with no creator, its owner, config and secrets, all audited as the
 * pack; a re-run writes nothing; concurrent runs make one org; a changed env
 * value or pack file is applied, while an admin's config and the owners the
 * org has are kept; a user's org on the slug, a suspended demo org and an owner
 * the sign-in policy refuses are left alone. Each test uses its own scratch
 * pack, slug and secret names (secret names are still global).
 * Runs only with DEMO_ORG_DB_TESTS=1 and a database (DATABASE_URL or DATABASE_*).
 */
describe.runIf(process.env.DEMO_ORG_DB_TESTS === '1')('demo orgs against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, eq, inArray } = await import('drizzle-orm');
  const { auditEvents, organizations, orgConfigVersions, orgMemberships, orgSecrets, profiles } = await import('@/lib/db/schema');
  const { bootstrapDemoOrgs } = await import('./demo-orgs');
  const { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { resolveSecretRef, setOrgSecret } = await import('@/lib/org-config/secrets');
  const { PACK_ACTOR } = await import('@/lib/org-config/bootstrap');

  const acme = path.resolve(__dirname, '../../../packs/acme');
  const root = mkdtempSync(path.join(tmpdir(), 'demo-orgs-db-'));
  const run = crypto.randomUUID().slice(0, 8);
  const slugs: string[] = [];
  const emails: string[] = [];
  let n = 0;

  /** A scratch pack shaped like packs/acme/demo, with names of its own. */
  function pack(opts: { slug?: string } = {}) {
    const id = `${run}-${n++}`;
    const name = `demo-${id}`;
    const slug = opts.slug ?? name;
    const prefix = `DEMO_${id.replace('-', '_').toUpperCase()}_`;
    const owner = `owner-${id}@example.test`;
    const secrets = { token: `${prefix}SNOWFLAKE_TOKEN`, key: `${prefix}BEDROCK_API_KEY` };
    const dir = path.join(root, 'packs', name);
    mkdirSync(path.join(dir, 'demo'), { recursive: true });
    for (const file of ['org.yaml', 'semantic.yaml', 'knowledge.md']) writeFileSync(path.join(dir, file), readFileSync(path.join(acme, file)));
    const orgYaml = readFileSync(path.join(acme, 'demo/org.yaml'), 'utf8').replaceAll('ACME_DEMO_', prefix);
    writeFileSync(path.join(dir, 'demo/org.yaml'), orgYaml);
    writeFileSync(path.join(dir, 'demo/roles.yaml'), `owners: [${owner}]\n`);
    writeFileSync(path.join(dir, 'demo/demo.yaml'), `slug: ${slug}\nsecrets:\n  ${secrets.token}: TEST_TOKEN\n  ${secrets.key}: TEST_KEY\n`);
    slugs.push(slug);
    emails.push(owner);
    const env = { DEMO_ORG_PACKS: name, TEST_TOKEN: `token-${id}`, TEST_KEY: `key-${id}` } as Record<string, string | undefined>;
    const bootstrap = (overrides: { env?: Record<string, string | undefined>; admits?: (email: string) => boolean } = {}) =>
      bootstrapDemoOrgs({ cwd: root, env: overrides.env ?? env, admits: overrides.admits ?? (() => true) });
    return { name, slug, owner, secrets, env, dir, orgYaml, bootstrap };
  }

  async function orgBySlug(slug: string) {
    const [org] = await db.select().from(organizations).where(eq(organizations.slug, slug));
    return org;
  }
  async function owners(orgId: string) {
    const rows = await db
      .select({ email: profiles.email })
      .from(orgMemberships)
      .innerJoin(profiles, eq(profiles.id, orgMemberships.profileId))
      .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, 'owner')));
    return rows.map((r) => r.email).sort();
  }
  async function audit(orgId: string) {
    return db.select({ action: auditEvents.action, actor: auditEvents.actorEmail, target: auditEvents.target }).from(auditEvents).where(eq(auditEvents.orgId, orgId));
  }
  async function user(email: string) {
    emails.push(email);
    const [p] = await db.insert(profiles).values({ email }).returning({ id: profiles.id });
    return p.id;
  }

  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
    vi.stubEnv('ENCRYPTION_SECRET', 'demo-orgs-db-test-secret--------');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(async () => {
    const orgs = (await db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.slug, slugs))).map((o) => o.id);
    if (orgs.length) {
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgSecrets).where(inArray(orgSecrets.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(orgMemberships).where(inArray(orgMemberships.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    if (emails.length) await db.delete(profiles).where(inArray(profiles.email, emails));
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    await getPool().end();
    await getLockPool().end();
  });

  it('creates the org with no creator, its owner, its config and its secrets, audited as the pack', async () => {
    const p = pack();
    const [result] = (await p.bootstrap()) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(result).toMatchObject({
      pack: p.name,
      status: 'ready',
      created: true,
      membersAdded: [p.owner],
      config: 'seeded',
      secrets: { [p.secrets.token]: 'set', [p.secrets.key]: 'set' },
    });

    const org = await orgBySlug(p.slug);
    expect(org).toMatchObject({ name: 'Acme Freight', status: 'active', createdBy: null, demoPack: p.name });
    expect(await owners(org.id)).toEqual([p.owner]);
    const latest = await getLatestOrgConfigVersion(org.id);
    expect(latest).toMatchObject({ createdBy: PACK_ACTOR, note: `seeded from packs/${p.name}/demo`, orgYaml: p.orgYaml });
    expect(await resolveSecretRef(`secret:${p.secrets.token}`, org.id)).toBe(p.env.TEST_TOKEN);
    expect(await resolveSecretRef(`secret:${p.secrets.key}`, org.id)).toBe(p.env.TEST_KEY);
    expect((await audit(org.id)).map((a) => `${a.actor} ${a.action} ${a.target}`).sort()).toEqual(
      [`${PACK_ACTOR} org.create ${p.slug}`, `${PACK_ACTOR} org_secret.set ${p.secrets.key}`, `${PACK_ACTOR} org_secret.set ${p.secrets.token}`, `${PACK_ACTOR} user.add ${p.owner}`].sort(),
    );
  });

  it('writes nothing on a second run', async () => {
    const p = pack();
    await p.bootstrap();
    const org = await orgBySlug(p.slug);
    const before = { audit: (await audit(org.id)).length, version: (await getLatestOrgConfigVersion(org.id))?.version };

    const [again] = (await p.bootstrap()) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(again).toMatchObject({ status: 'ready', orgId: org.id, created: false, membersAdded: [], config: 'configured', secrets: { [p.secrets.token]: 'unchanged', [p.secrets.key]: 'unchanged' } });
    expect((await audit(org.id)).length).toBe(before.audit);
    expect((await getLatestOrgConfigVersion(org.id))?.version).toBe(before.version);
  });

  it('makes one org when replicas start together: one runs, the others skip or find it done', async () => {
    const p = pack();
    const results = await Promise.all([p.bootstrap(), p.bootstrap(), p.bootstrap()]);
    expect(results.filter((r) => r !== 'busy').length).toBeGreaterThanOrEqual(1);
    for (const r of results) if (r !== 'busy') expect(r).toEqual([expect.objectContaining({ status: 'ready' })]);
    const rows = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, p.slug));
    expect(rows).toHaveLength(1);
    expect(await owners(rows[0].id)).toEqual([p.owner]);
  });

  it('replaces a secret whose env value changed, and keeps one whose env var is unset', async () => {
    const p = pack();
    await p.bootstrap();
    const org = await orgBySlug(p.slug);
    const [result] = (await p.bootstrap({ env: { ...p.env, TEST_TOKEN: 'rotated', TEST_KEY: undefined } })) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(result).toMatchObject({ secrets: { [p.secrets.token]: 'replaced', [p.secrets.key]: 'unset' } });
    expect(await resolveSecretRef(`secret:${p.secrets.token}`, org.id)).toBe('rotated');
    expect(await resolveSecretRef(`secret:${p.secrets.key}`, org.id)).toBe(p.env.TEST_KEY);
  });

  it("keeps a secret an admin saved, whatever its env var holds", async () => {
    const p = pack();
    await p.bootstrap();
    const org = await orgBySlug(p.slug);
    await setOrgSecret(org.id, p.secrets.token, 'saved-by-admin', 'admin@example.test');
    const [result] = (await p.bootstrap({ env: { ...p.env, TEST_TOKEN: 'rotated' } })) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(result).toMatchObject({ secrets: { [p.secrets.token]: 'kept', [p.secrets.key]: 'unchanged' } });
    expect(await resolveSecretRef(`secret:${p.secrets.token}`, org.id)).toBe('saved-by-admin');
  });

  it("applies a changed pack over its own version, never over an admin's", async () => {
    const p = pack();
    await p.bootstrap();
    const org = await orgBySlug(p.slug);
    const file = path.join(p.dir, 'demo/org.yaml');
    writeFileSync(file, p.orgYaml.replace('starterQuestions:\n', 'starterQuestions:\n    - Which lanes grew fastest?\n'));
    const [updated] = (await p.bootstrap()) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(updated).toMatchObject({ config: 'updated' });
    const own = await getLatestOrgConfigVersion(org.id);
    expect(own).toMatchObject({ createdBy: PACK_ACTOR, note: `updated from packs/${p.name}/demo` });
    expect(own?.orgYaml).toContain('Which lanes grew fastest?');

    const admin = await saveOrgConfigIfLatest(org.id, { orgYaml: own!.orgYaml, semanticYaml: own!.semanticYaml, knowledgeMd: 'An admin wrote this.\n', actor: 'admin@example.test' }, own!.version);
    writeFileSync(file, p.orgYaml);
    const [kept] = (await p.bootstrap()) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(kept).toMatchObject({ status: 'ready', config: 'configured' });
    expect(await getLatestOrgConfigVersion(org.id)).toMatchObject({ version: admin!.version, createdBy: 'admin@example.test', knowledgeMd: 'An admin wrote this.\n' });
  });

  it('adds its owner back only when the org has no owner at all', async () => {
    const p = pack();
    await p.bootstrap();
    const org = await orgBySlug(p.slug);
    const other = `other-${run}-${n}@example.test`;
    await db.insert(orgMemberships).values({ orgId: org.id, profileId: await user(other), role: 'owner' });
    const [seeded] = await db.select({ id: profiles.id }).from(profiles).where(eq(profiles.email, p.owner));
    await db.delete(orgMemberships).where(and(eq(orgMemberships.orgId, org.id), eq(orgMemberships.profileId, seeded.id)));

    const [kept] = (await p.bootstrap()) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(kept).toMatchObject({ membersAdded: [] });
    expect(await owners(org.id)).toEqual([other]);

    await db.delete(orgMemberships).where(eq(orgMemberships.orgId, org.id));
    const [readded] = (await p.bootstrap()) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(readded).toMatchObject({ membersAdded: [p.owner] });
    expect(await owners(org.id)).toEqual([p.owner]);
  });

  it("leaves a user's org on the slug alone", async () => {
    const slug = `taken-${run}`;
    const creator = await user(`creator-${run}@example.test`);
    const [theirs] = await db.insert(organizations).values({ slug, name: 'Theirs', createdBy: creator }).returning({ id: organizations.id });
    const p = pack({ slug });
    expect(await p.bootstrap()).toEqual([{ pack: p.name, status: 'taken' }]);
    expect(await db.select().from(orgMemberships).where(eq(orgMemberships.orgId, theirs.id))).toEqual([]);
    expect(await getLatestOrgConfigVersion(theirs.id)).toBeNull();
    expect(await db.select().from(orgSecrets).where(eq(orgSecrets.orgId, theirs.id))).toEqual([]);
  });

  it('refuses a user org after its creator is deleted, preserving the remaining owner and config', async () => {
    const p = pack();
    const creator = await user(`deleted-creator-${run}@example.test`);
    const remainingEmail = `remaining-owner-${run}@example.test`;
    const remaining = await user(remainingEmail);
    const [org] = await db.insert(organizations).values({ slug: p.slug, name: 'Theirs', createdBy: creator }).returning({ id: organizations.id });
    await db.insert(orgMemberships).values([
      { orgId: org.id, profileId: creator, role: 'owner' },
      { orgId: org.id, profileId: remaining, role: 'owner' },
    ]);
    await seedOrgConfigIfEmpty(org.id, { orgYaml: p.orgYaml, semanticYaml: '', knowledgeMd: 'Owner-selected config', actor: remainingEmail });
    const config = await getLatestOrgConfigVersion(org.id);
    expect(config).not.toBeNull();
    // Exercise ON DELETE SET NULL; current self-deletion keeps a profile tombstone.
    await db.delete(profiles).where(eq(profiles.id, creator));
    expect(await orgBySlug(p.slug)).toMatchObject({ createdBy: null, demoPack: null });
    const before = await audit(org.id);

    expect(await p.bootstrap()).toEqual([{ pack: p.name, status: 'taken' }]);
    expect(await owners(org.id)).toEqual([remainingEmail]);
    expect(await db.select().from(orgMemberships).where(eq(orgMemberships.orgId, org.id))).toEqual([expect.objectContaining({ profileId: remaining, role: 'owner' })]);
    expect(await getLatestOrgConfigVersion(org.id)).toEqual(config);
    expect(await audit(org.id)).toEqual(before);
    expect(before.filter((a) => a.action === 'org.create' && a.actor === PACK_ACTOR)).toEqual([]);
    expect(await db.select().from(orgSecrets).where(eq(orgSecrets.orgId, org.id))).toEqual([]);
    expect(await db.select().from(profiles).where(eq(profiles.email, p.owner))).toEqual([]);
  });

  it('leaves a suspended demo org alone', async () => {
    const p = pack();
    await p.bootstrap();
    const org = await orgBySlug(p.slug);
    await db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, org.id));
    const before = (await audit(org.id)).length;
    expect(await p.bootstrap({ env: { ...p.env, TEST_TOKEN: 'rotated' } })).toEqual([{ pack: p.name, status: 'inactive' }]);
    expect((await audit(org.id)).length).toBe(before);
  });

  it('creates nothing for an owner the sign-in policy would never admit', async () => {
    const p = pack();
    const [result] = (await p.bootstrap({ admits: () => false })) as Exclude<Awaited<ReturnType<typeof bootstrapDemoOrgs>>, string>;
    expect(result).toMatchObject({ pack: p.name, status: 'failed' });
    expect(String((result as { error: unknown }).error)).toMatch(/roles\.yaml: .* could never sign in to this deployment/);
    expect(await orgBySlug(p.slug)).toBeUndefined();
  });

  it('does nothing without MULTI_TENANT', async () => {
    vi.stubEnv('MULTI_TENANT', '');
    const p = pack();
    expect(await p.bootstrap()).toBe('disabled');
    expect(await orgBySlug(p.slug)).toBeUndefined();
  });
});
