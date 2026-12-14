import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Per-org data keys against a real, migrated Postgres: the round trip per org,
 * another org's ciphertext, v1 rows next to v2, the backfill, both rotations,
 * destroy, and two first uses of an org's key at once converging on one key.
 * Everything runs in orgs of its own. The unit suite has no database, so this
 * runs only with ORG_DATA_KEYS_DB_TESTS=1 and DATABASE_URL. --rewrap sweeps
 * every org's key: run it against a scratch database.
 */

describe.runIf(process.env.ORG_DATA_KEYS_DB_TESTS === '1')('org data keys against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { and, eq, inArray, sql } = await import('drizzle-orm');
  const { auditEvents, orgDataKeys, orgSecrets, organizations } = await import('@/lib/db/schema');
  const { deleteOrgSecret, resolveSecretRef, setOrgSecret } = await import('./secrets');
  const keys = await import('./org-data-keys');
  const { DATA_KEY_VERSION, dataKeyIdOf, decryptSecret, encryptSecret, KEY_VERSION } = await import('./secret-crypto');

  const ACTOR = `odk-${crypto.randomUUID()}@example.test`;
  const createdOrgs: string[] = [];

  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_SECRET', 'odk-test-secret-one-------------');
    vi.stubEnv('ORG_DATA_KEYS', 'on');
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (!createdOrgs.length) return;
    await db.delete(orgSecrets).where(inArray(orgSecrets.orgId, createdOrgs));
    await db.delete(auditEvents).where(inArray(auditEvents.orgId, createdOrgs));
    // Cascades to org_data_keys.
    await db.delete(organizations).where(inArray(organizations.id, createdOrgs));
  });

  async function newOrg(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `odk-${crypto.randomUUID()}`, name: 'Org data keys test' }).returning({ id: organizations.id });
    createdOrgs.push(o.id);
    return o.id;
  }
  // Names are still unique across orgs (the name-only primary key, until step 2 drops it).
  const secretName = () => `ODK_${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const rowOf = async (name: string) => (await db.select().from(orgSecrets).where(eq(orgSecrets.name, name)))[0];
  const keysOf = (orgId: string) => db.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, orgId));
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  /**
   * Step 2 of per-org secret names, where names can repeat across orgs: the
   * name-only primary key dropped, in a transaction rolled back afterwards.
   */
  async function afterStep2(run: (tx: Tx) => Promise<void>): Promise<void> {
    const rollback = new Error('rolled back');
    await db
      .transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE app.org_secrets DROP CONSTRAINT org_secrets_pkey`);
        await run(tx);
        throw rollback;
      })
      .catch((err) => {
        if (err !== rollback) throw err;
      });
  }
  /** A v1 row as a build from before v2 writes it. */
  const insertV1 = (orgId: string, name: string, value: string) => db.insert(orgSecrets).values({ orgId, name, ...encryptSecret(name, value), updatedBy: ACTOR });

  it('each org gets its own data key, and its secrets round-trip under it', async () => {
    const [a, b] = [await newOrg(), await newOrg()];
    const [na, nb] = [secretName(), secretName()];
    await setOrgSecret(a, na, 'value-a', ACTOR);
    await setOrgSecret(b, nb, 'value-b', ACTOR);
    expect(await resolveSecretRef(`secret:${na}`, a)).toBe('value-a');
    expect(await resolveSecretRef(`secret:${nb}`, b)).toBe('value-b');

    const [ra, rb] = [await rowOf(na), await rowOf(nb)];
    expect([ra.keyVersion, rb.keyVersion]).toEqual([DATA_KEY_VERSION, DATA_KEY_VERSION]);
    expect(ra.ciphertext.includes(Buffer.from('value-a'))).toBe(false);
    const [[ka], [kb]] = [await keysOf(a), await keysOf(b)];
    expect(dataKeyIdOf(na, ra)).toBe(ka.id);
    expect(dataKeyIdOf(nb, rb)).toBe(kb.id);
    expect(ka.id).not.toBe(kb.id);
    expect(ka.wrappedKey.length).toBe(60);
  });

  it("another org's ciphertext can't be decrypted in an org, even moved into its row", async () => {
    const [a, b] = [await newOrg(), await newOrg()];
    const [na, nb] = [secretName(), secretName()];
    await setOrgSecret(a, na, 'value-a', ACTOR);
    await setOrgSecret(b, nb, 'value-b', ACTOR);
    // B reading A's secret by name finds nothing: the lookup is by org.
    await expect(resolveSecretRef(`secret:${na}`, b)).rejects.toThrow(/no org secret named/);
    // A's ciphertext planted in B's row: A's key isn't B's to load.
    const ra = await rowOf(na);
    await db.update(orgSecrets).set({ ciphertext: ra.ciphertext, iv: ra.iv, authTag: ra.authTag }).where(eq(orgSecrets.name, nb));
    await expect(resolveSecretRef(`secret:${nb}`, b)).rejects.toThrow(/not this organization's/);
  });

  it('v1 rows stay readable, ORG_DATA_KEYS=off keeps writing v1, and a save with it on moves a secret to v2', async () => {
    const org = await newOrg();
    const [old, kept] = [secretName(), secretName()];
    await insertV1(org, old, 'old-value');
    vi.stubEnv('ORG_DATA_KEYS', 'off');
    await setOrgSecret(org, kept, 'kept-value', ACTOR);
    expect((await rowOf(kept)).keyVersion).toBe(KEY_VERSION);
    expect(await keysOf(org)).toEqual([]);

    vi.stubEnv('ORG_DATA_KEYS', 'on');
    expect(await resolveSecretRef(`secret:${old}`, org)).toBe('old-value');
    expect(await resolveSecretRef(`secret:${kept}`, org)).toBe('kept-value');
    await setOrgSecret(org, old, 'new-value', ACTOR);
    expect((await rowOf(old)).keyVersion).toBe(DATA_KEY_VERSION);
    expect(await resolveSecretRef(`secret:${old}`, org)).toBe('new-value');
    // And a build with it off still reads the v2 row.
    vi.stubEnv('ORG_DATA_KEYS', 'off');
    expect(await resolveSecretRef(`secret:${old}`, org)).toBe('new-value');
  });

  it('the backfill moves only v1 rows, is idempotent, and refuses while ORG_DATA_KEYS is off', async () => {
    const org = await newOrg();
    const names = [secretName(), secretName(), secretName()];
    for (const [i, n] of names.entries()) await insertV1(org, n, `value-${i}`);
    vi.stubEnv('ORG_DATA_KEYS', 'off');
    await expect(keys.backfillOrgSecrets(org)).rejects.toThrow(/ORG_DATA_KEYS=on/);
    expect((await rowOf(names[0])).keyVersion).toBe(KEY_VERSION);

    vi.stubEnv('ORG_DATA_KEYS', 'on');
    expect(await keys.orgsWithV1Secrets()).toContain(org);
    expect(await keys.backfillOrgSecrets(org)).toBe(3);
    expect(await keys.backfillOrgSecrets(org)).toBe(0);
    expect(await keys.orgsWithV1Secrets()).not.toContain(org);
    for (const [i, n] of names.entries()) {
      expect((await rowOf(n)).keyVersion).toBe(DATA_KEY_VERSION);
      expect(await resolveSecretRef(`secret:${n}`, org)).toBe(`value-${i}`);
    }
  });

  it('the backfill leaves an org whose v1 secret does not decrypt untouched', async () => {
    const org = await newOrg();
    const [good, bad] = [secretName(), secretName()];
    await insertV1(org, good, 'good');
    vi.stubEnv('ENCRYPTION_SECRET', 'some-other-secret---------------');
    await insertV1(org, bad, 'bad');
    vi.stubEnv('ENCRYPTION_SECRET', 'odk-test-secret-one-------------');
    await expect(keys.backfillOrgSecrets(org)).rejects.toThrow(new RegExp(`"${bad}" failed to decrypt`));
    expect((await rowOf(good)).keyVersion).toBe(KEY_VERSION);
    expect(await keysOf(org)).toEqual([]);
  });

  it("rotating an org's data key re-encrypts its secrets under a new key; a read from before it still resolves", async () => {
    const org = await newOrg();
    const [v2, v1] = [secretName(), secretName()];
    await setOrgSecret(org, v2, 'v2-value', ACTOR);
    await insertV1(org, v1, 'v1-value');
    const [before] = await keysOf(org);
    const stale = await rowOf(v2);

    const { dataKeyId, reencrypted } = await keys.rotateOrgDataKey(org);
    expect(reencrypted).toBe(2);
    expect(dataKeyId).not.toBe(before.id);
    expect((await keysOf(org)).map((k) => k.id)).toEqual([dataKeyId]);
    for (const n of [v2, v1]) expect(dataKeyIdOf(n, await rowOf(n))).toBe(dataKeyId);
    expect(await resolveSecretRef(`secret:${v2}`, org)).toBe('v2-value');
    expect(await resolveSecretRef(`secret:${v1}`, org)).toBe('v1-value');

    // A row read just before the rotation committed: its key is gone, so it is read again.
    expect(await keys.decryptOrgSecret(org, v2, stale, () => rowOf(v2))).toBe('v2-value');
    await expect(keys.decryptOrgSecret(org, v2, stale, async () => stale)).rejects.toThrow(/destroyed/);
  });

  it('a save during a rotation waits for it and lands under the new key', async () => {
    const org = await newOrg();
    const name = secretName();
    await setOrgSecret(org, name, 'first', ACTOR);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // Holds the org's key row the way rotateOrgDataKey does, while a save starts.
    const holder = db.transaction(async (tx) => {
      await tx.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, org)).for('update');
      locked();
      await held;
      await tx.delete(orgDataKeys).where(eq(orgDataKeys.orgId, org));
    });
    await isLocked;
    let saved = false;
    const save = setOrgSecret(org, name, 'second', ACTOR).then(() => (saved = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(saved).toBe(false);
    release();
    await holder;
    await save;
    // The old key was deleted under it: the save created a new one and used it.
    const [k] = await keysOf(org);
    expect(dataKeyIdOf(name, await rowOf(name))).toBe(k.id);
    expect(await resolveSecretRef(`secret:${name}`, org)).toBe('second');
  });

  it('rotating the master key: the secondary keeps keys readable, rewrap moves them, then it can go', async () => {
    const [org, lost] = [await newOrg(), await newOrg()];
    const [v2, v1] = [secretName(), secretName()];
    await setOrgSecret(org, v2, 'v2-value', ACTOR);
    await insertV1(org, v1, 'v1-value');
    const [before] = await keysOf(org);
    // A key under a master nobody configures any more: reported, and it holds up no other org.
    vi.stubEnv('ENCRYPTION_SECRET', 'odk-test-secret-lost------------');
    await setOrgSecret(lost, secretName(), 'lost-value', ACTOR);
    const [lostKey] = await keysOf(lost);

    vi.stubEnv('ENCRYPTION_SECRET', 'odk-test-secret-two-------------');
    vi.stubEnv('ENCRYPTION_SECRET_SECONDARY', 'odk-test-secret-one-------------');
    expect(await resolveSecretRef(`secret:${v2}`, org)).toBe('v2-value');
    expect(await resolveSecretRef(`secret:${v1}`, org)).toBe('v1-value');
    // The rewrap sweeps every org's key; other suites' orgs on this database have keys under masters set up here neither, and fail too.
    const ours = (result: Awaited<ReturnType<typeof keys.rewrapOrgDataKeys>>) => ({ ...result, failed: result.failed.filter((f) => createdOrgs.includes(f.orgId)) });
    const { remaining, failed } = ours(await keys.rewrapOrgDataKeys());
    expect(remaining).toBe(0);
    expect(failed).toEqual([{ orgId: lost, dataKeyId: lostKey.id, error: expect.stringMatching(/not configured/) }]);
    await keys.destroyOrgDataKey(lost);
    const [after] = await keysOf(org);
    expect(after.id).toBe(before.id);
    expect(after.masterKeyId).not.toBe(before.masterKeyId);
    expect(ours(await keys.rewrapOrgDataKeys())).toEqual({ rewrapped: 0, remaining: 0, failed: [] });
    expect(await keys.backfillOrgSecrets(org)).toBe(1);

    vi.stubEnv('ENCRYPTION_SECRET_SECONDARY', '');
    keys.forgetOrgDataKeys(org);
    expect(await resolveSecretRef(`secret:${v2}`, org)).toBe('v2-value');
    expect(await resolveSecretRef(`secret:${v1}`, org)).toBe('v1-value');
    // The old master alone can't unwrap the key any more.
    vi.stubEnv('ENCRYPTION_SECRET', 'odk-test-secret-one-------------');
    keys.forgetOrgDataKeys(org);
    await expect(resolveSecretRef(`secret:${v2}`, org)).rejects.toThrow(/not configured/);
  });

  it("destroying an org's data key makes its secrets unreadable, even from a warm cache, and leaves other orgs alone", async () => {
    const [org, other] = [await newOrg(), await newOrg()];
    const [v2, v1, others] = [secretName(), secretName(), secretName()];
    await setOrgSecret(org, v2, 'v2-value', ACTOR);
    await insertV1(org, v1, 'v1-value');
    await setOrgSecret(other, others, 'other-value', ACTOR);
    expect(await resolveSecretRef(`secret:${v2}`, org)).toBe('v2-value');

    vi.stubEnv('ORG_DATA_KEYS', 'off');
    expect(await keys.destroyOrgDataKey(org)).toEqual({ dataKeysDestroyed: 1, v1SecretsDeleted: 1 });
    await expect(resolveSecretRef(`secret:${v2}`, org)).rejects.toThrow(/destroyed/);
    await expect(resolveSecretRef(`secret:${v1}`, org)).rejects.toThrow(/no org secret named/);
    expect(await keysOf(org)).toEqual([]);
    expect(await resolveSecretRef(`secret:${others}`, other)).toBe('other-value');
    // Deleting an org drops its key too.
    await db.delete(orgSecrets).where(eq(orgSecrets.orgId, other));
    await db.delete(auditEvents).where(eq(auditEvents.orgId, other));
    await db.delete(organizations).where(eq(organizations.id, other));
    expect(await keysOf(other)).toEqual([]);
  });

  it('two first uses of an org key at once converge on one key', async () => {
    const org = await newOrg();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let created!: () => void;
    const firstCreated = new Promise<void>((r) => (created = r));
    const first = db.transaction(async (tx) => {
      const k = await keys.lockActiveDataKey(tx, org);
      created();
      await held;
      return k.id;
    });
    await firstCreated;
    let secondDone = false;
    const second = db.transaction(async (tx) => (await keys.lockActiveDataKey(tx, org)).id).finally(() => (secondDone = true));
    await new Promise((r) => setTimeout(r, 300));
    // Waiting on the first's uncommitted row, not racing past it.
    expect(secondDone).toBe(false);
    release();
    const ids = await Promise.all([first, second]);
    expect(ids[1]).toBe(ids[0]);
    expect((await keysOf(org)).map((k) => k.id)).toEqual([ids[0]]);
  });

  it('many first saves in a new org at once share one key and all decrypt', async () => {
    const org = await newOrg();
    const names = Array.from({ length: 8 }, secretName);
    await Promise.all(names.map((n, i) => setOrgSecret(org, n, `value-${i}`, ACTOR)));
    const [k, ...more] = await keysOf(org);
    expect(more).toEqual([]);
    for (const [i, n] of names.entries()) {
      expect(dataKeyIdOf(n, await rowOf(n))).toBe(k.id);
      expect(await resolveSecretRef(`secret:${n}`, org)).toBe(`value-${i}`);
    }
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(orgSecrets)
      .where(and(eq(orgSecrets.orgId, org), eq(orgSecrets.keyVersion, DATA_KEY_VERSION)));
    expect(n).toBe(8);
  });

  // Step 1 of per-org secret names: saves and lookups go by (org_id, name); the name-only key stays.
  it.each(['on', 'off'])("with ORG_DATA_KEYS=%s, a name another org holds is refused without saying so, and each org's saves touch its own row", async (dataKeys) => {
    vi.stubEnv('ORG_DATA_KEYS', dataKeys);
    const [a, b] = [await newOrg(), await newOrg()];
    const [name, own] = [secretName(), secretName()];
    await setOrgSecret(a, name, 'value-a', ACTOR, { createOnly: true });
    for (const opts of [{}, { createOnly: true }]) {
      const refused = setOrgSecret(b, name, 'value-b', ACTOR, opts);
      await expect(refused).rejects.toThrow("That name can't be used. Choose a different one.");
    }
    expect(await resolveSecretRef(`secret:${name}`, a)).toBe('value-a');
    await expect(resolveSecretRef(`secret:${name}`, b)).rejects.toThrow(/no org secret named/);
    expect(await deleteOrgSecret(b, name, ACTOR)).toBe(false);

    // The upsert on (org_id, name) adds, then rotates, b's own.
    await setOrgSecret(b, own, 'own-1', ACTOR);
    await setOrgSecret(b, own, 'own-2', ACTOR);
    expect(await resolveSecretRef(`secret:${own}`, b)).toBe('own-2');
    await expect(setOrgSecret(b, own, 'own-3', ACTOR, { createOnly: true })).rejects.toThrow('Rotate it from the list');
    expect(await resolveSecretRef(`secret:${name}`, a)).toBe('value-a');
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents).where(and(eq(auditEvents.orgId, b), eq(auditEvents.action, 'org_secret.set')));
    expect(n).toBe(2);
  });

  // A v1 ciphertext binds only the name, so after step 2 it must
  // still not be in two orgs' rows of that name.
  it("after step 2, another org's v1 ciphertext can't be put in an org's row of the same name, while v2 names repeat", async () => {
    const [a, b] = [await newOrg(), await newOrg()];
    const name = secretName();
    await afterStep2(async (tx) => {
      const rowIn = async (orgId: string) => (await tx.select().from(orgSecrets).where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name))))[0];
      vi.stubEnv('ORG_DATA_KEYS', 'off');
      await setOrgSecret(a, name, 'value-a', ACTOR, { tx });
      vi.stubEnv('ORG_DATA_KEYS', 'on');
      await setOrgSecret(b, name, 'value-b', ACTOR, { tx });
      const [ra, rb] = [await rowIn(a), await rowIn(b)];
      expect([ra.keyVersion, rb.keyVersion]).toEqual([KEY_VERSION, DATA_KEY_VERSION]);

      // A's bytes decrypt under the name alone, wherever they sit: so no row of B's may hold them.
      const copy = { ciphertext: ra.ciphertext, iv: ra.iv, authTag: ra.authTag, keyVersion: ra.keyVersion };
      expect(decryptSecret(name, copy)).toBe('value-a');
      const refused = (write: (sp: Tx) => Promise<unknown>) =>
        expect(tx.transaction(write)).rejects.toMatchObject({ cause: { code: '23505', constraint: 'org_secrets_v1_name_key' } });
      await refused((sp) => sp.update(orgSecrets).set(copy).where(and(eq(orgSecrets.orgId, b), eq(orgSecrets.name, name))));
      expect((await rowIn(b)).ciphertext).toEqual(rb.ciphertext);
      await tx.delete(orgSecrets).where(and(eq(orgSecrets.orgId, b), eq(orgSecrets.name, name)));
      await refused((sp) => sp.insert(orgSecrets).values({ orgId: b, name, ...copy, updatedBy: ACTOR }));
      expect(await rowIn(b)).toBeUndefined();

      // With ORG_DATA_KEYS off, B's save would be v1 too: refused like a name another org holds today.
      vi.stubEnv('ORG_DATA_KEYS', 'off');
      for (const opts of [{}, { createOnly: true }]) {
        await expect(tx.transaction((sp) => setOrgSecret(b, name, 'value-b', ACTOR, { ...opts, tx: sp }))).rejects.toThrow(
          "That name can't be used. Choose a different one.",
        );
      }
      expect(await rowIn(b)).toBeUndefined();
      expect(await keys.decryptOrgSecret(a, name, await rowIn(a), () => rowIn(a))).toBe('value-a');
    });
  });

  // The statements a build from before step 1 runs (secrets.ts as it was
  // then): they need the name-only primary key, which step 1 keeps.
  it("an older build's add and rotate (ON CONFLICT on name alone) still work", async () => {
    const [org, other] = [await newOrg(), await newOrg()];
    const name = secretName();
    const oldSave = (orgId: string, value: string) => {
      const enc = encryptSecret(name, value);
      return db.execute(sql`INSERT INTO app.org_secrets (org_id, name, ciphertext, iv, auth_tag, key_version, updated_by)
        VALUES (${orgId}, ${name}, ${enc.ciphertext}, ${enc.iv}, ${enc.authTag}, ${enc.keyVersion}, ${ACTOR})
        ON CONFLICT (name) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, auth_tag = excluded.auth_tag,
          key_version = excluded.key_version, updated_by = excluded.updated_by, updated_at = now()
        WHERE app.org_secrets.org_id = ${orgId}
        RETURNING name`);
    };
    const added = secretName();
    const enc = encryptSecret(added, 'added');
    const oldAdd = sql`INSERT INTO app.org_secrets (org_id, name, ciphertext, iv, auth_tag, key_version)
      VALUES (${org}, ${added}, ${enc.ciphertext}, ${enc.iv}, ${enc.authTag}, ${enc.keyVersion}) ON CONFLICT DO NOTHING RETURNING name`;
    expect((await db.execute(oldAdd)).rows).toHaveLength(1);
    expect(await resolveSecretRef(`secret:${added}`, org)).toBe('added');
    expect((await oldSave(org, 'v1')).rows).toHaveLength(1);
    expect((await oldSave(org, 'v2')).rows).toHaveLength(1);
    expect(await resolveSecretRef(`secret:${name}`, org)).toBe('v2');
    // Another org's old-build rotate still leaves it alone.
    expect((await oldSave(other, 'theirs')).rows).toHaveLength(0);
    expect(await resolveSecretRef(`secret:${name}`, org)).toBe('v2');
  });
});
