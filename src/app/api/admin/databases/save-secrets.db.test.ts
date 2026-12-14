import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Settings → Databases' secret writes against a real, migrated Postgres: typed
 * secrets are stored in the org config save's transaction, so of two
 * concurrent adds of the same connection the loser stores nothing (and can't
 * delete the winner's secret), and an edit refused as stale rotates nothing.
 * Everything runs in an org of its own. The unit suite has no database, so
 * this runs only with DATABASES_SAVE_DB_TESTS=1 and DATABASE_URL.
 */

describe.runIf(process.env.DATABASES_SAVE_DB_TESTS === '1')('Settings → Databases secret writes against Postgres', async () => {
  const { NextResponse } = await import('next/server');
  const { db } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { auditEvents, orgConfigVersions, orgSecrets, organizations } = await import('@/lib/db/schema');
  const { addConnectionToOrgYaml, removeConnectionFromOrgYaml } = await import('@/lib/org-config/connection-yaml');
  const { deleteOrgSecret, listOrgSecretNames, resolveSecretRef } = await import('@/lib/org-config/secrets');
  const { getLatestOrgConfigVersion, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { saveEdit, saveWithSecrets } = await import('./shared');

  const ACTOR = `dbs-${crypto.randomUUID()}@example.test`;
  const createdOrgs: string[] = [];

  beforeEach(() => vi.stubEnv('ENCRYPTION_SECRET', 'dbs-test-secret-----------------'));
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (!createdOrgs.length) return;
    await db.delete(orgSecrets).where(inArray(orgSecrets.orgId, createdOrgs));
    await db.delete(auditEvents).where(inArray(auditEvents.orgId, createdOrgs));
    await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, createdOrgs));
    await db.delete(organizations).where(inArray(organizations.id, createdOrgs));
  });

  // Secret names are still unique across orgs (the name-only primary key, until step 2 drops it): an id of its own per test.
  const connectionId = () => `dbs_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const BASE_YAML = `org:
  allowedEmailDomains: [example.test]
connections:
  finance:
    type: snowflake
    label: Finance
    description: Revenue marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: secret:SF_TOKEN }
`;

  async function newOrg() {
    const [o] = await db.insert(organizations).values({ slug: `dbs-${crypto.randomUUID()}`, name: 'Databases save test' }).returning({ id: organizations.id });
    createdOrgs.push(o.id);
    await seedOrgConfigIfEmpty(o.id, { orgYaml: BASE_YAML, actor: ACTOR });
    return { orgId: o.id, row: (await getLatestOrgConfigVersion(o.id))! };
  }

  type Row = NonNullable<Awaited<ReturnType<typeof getLatestOrgConfigVersion>>>;

  /** Adds Postgres connection `id` from `row`, its password typed in, as POST /api/admin/databases saves it. */
  function add(orgId: string, row: Row, id: string, password: string) {
    const name = `DB_${id.toUpperCase()}_PASSWORD`;
    return saveWithSecrets(
      { orgId, email: ACTOR },
      row,
      id,
      [{ key: 'auth.secretRef', name, value: password }],
      (nameOf) =>
        addConnectionToOrgYaml(row.orgYaml, id, {
          type: 'postgres',
          label: 'App',
          description: 'App tables.',
          settings: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', schemas: ['public'], ssl: { mode: 'verify-full' }, auth: { mode: 'password', secretRef: `secret:${nameOf('auth.secretRef')}` } },
        }, false),
      { action: 'connection.create', target: id },
    );
  }

  it("two concurrent adds of one connection: one saves, the other stores nothing and leaves the winner's secret", async () => {
    const { orgId, row } = await newOrg();
    const id = connectionId();
    const results = await Promise.all([add(orgId, row, id, 'password-one'), add(orgId, row, id, 'password-two')]);
    const won = results.map((r) => !(r instanceof NextResponse));
    expect(won.filter(Boolean)).toHaveLength(1);
    const lost = results[won.indexOf(false)] as InstanceType<typeof NextResponse>;
    expect(lost.status).toBe(409);
    const winner = won[0] ? 'password-one' : 'password-two';
    expect(await resolveSecretRef(`secret:DB_${id.toUpperCase()}_PASSWORD`, orgId)).toBe(winner);
  });

  it('an edit refused as stale rotates no secret', async () => {
    const { orgId, row } = await newOrg();
    const id = connectionId();
    const name = `DB_${id.toUpperCase()}_PASSWORD`;
    expect(await add(orgId, row, id, 'first-password')).toMatchObject({ version: expect.any(Number) });
    // `row` is now stale: someone saved since.
    const stale = await add(orgId, row, id, 'rotated-password');
    expect((stale as InstanceType<typeof NextResponse>).status).toBe(409);
    expect(await resolveSecretRef(`secret:${name}`, orgId)).toBe('first-password');
  });

  /** Deletes connection `id` from `row` with its secrets, as DELETE /api/admin/databases/[id]?deleteSecrets=1 saves it. */
  function deleteWithSecrets(orgId: string, row: Row, id: string, names: string[]) {
    return saveEdit({ orgId, email: ACTOR }, row, removeConnectionFromOrgYaml(row.orgYaml, id), { action: 'connection.delete', target: id }, async (tx) => {
      for (const name of names) await deleteOrgSecret(orgId, name, ACTOR, { tx });
    });
  }

  it("a delete with its secrets deletes them in the save, audited; a stale one deletes none", async () => {
    const { orgId, row } = await newOrg();
    const id = connectionId();
    const name = `DB_${id.toUpperCase()}_PASSWORD`;
    await add(orgId, row, id, 'the-password');
    const added = (await getLatestOrgConfigVersion(orgId))!;
    await add(orgId, added, connectionId(), 'another-password');
    const latest = (await getLatestOrgConfigVersion(orgId))!;

    // `added` is stale: another add saved since. Nothing is deleted.
    expect(((await deleteWithSecrets(orgId, added, id, [name])) as InstanceType<typeof NextResponse>).status).toBe(409);
    expect(await resolveSecretRef(`secret:${name}`, orgId)).toBe('the-password');

    expect(await deleteWithSecrets(orgId, latest, id, [name])).toEqual({ version: latest.version + 1 });
    expect((await listOrgSecretNames(orgId)).map((s) => s.name)).not.toContain(name);
    const { and, eq } = await import('drizzle-orm');
    const audited = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, orgId), eq(auditEvents.action, 'org_secret.delete')));
    expect(audited.map((a) => a.target)).toEqual([name]);
  });

  it('a secret write that fails rolls the version back', async () => {
    const { orgId, row } = await newOrg();
    const id = connectionId();
    const refused = await saveWithSecrets(
      { orgId, email: ACTOR },
      row,
      id,
      // Passes settingsFromForm's checks in the route, but not the store's name rule.
      [{ key: 'auth.secretRef', name: 'not a valid name', value: 'x' }],
      () => addConnectionToOrgYaml(row.orgYaml, id, { type: 'postgres', label: 'App', description: 'App tables.', settings: { host: 'db.example.com', database: 'app', user: 'reader', schemas: ['public'], auth: { mode: 'password', secretRef: 'secret:SHARED_PG' } } }, false),
      { action: 'connection.create', target: id },
    );
    expect((refused as InstanceType<typeof NextResponse>).status).toBe(400);
    expect((await getLatestOrgConfigVersion(orgId))!.version).toBe(row.version);
  });
});
