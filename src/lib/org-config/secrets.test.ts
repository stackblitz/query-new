import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptSecret, type EncryptedSecret } from './secret-crypto';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

const ORG = SINGLE_ORG_ID;
const OTHER_ORG = 'org-b';

type Row = EncryptedSecret & { name: string; orgId: string };
/**
 * In-memory stand-in for app.org_secrets; the real table is exercised by the
 * migration (org-data-keys.db.test.ts). Keyed by (org_id, name), the upsert's
 * arbiter; a name still can't be in two orgs (the name-only primary key, until
 * step 2 drops it).
 */
const rows = new Map<string, Row>();
const keyOf = (orgId: unknown, name: unknown) => `${orgId}/${name}`;
const nameTaken = (name: string) => [...rows.values()].some((r) => r.name === name);
/** The unique key another org's row of the same name violates: the name-only primary key, until step 2 drops it. */
let nameKey = 'org_secrets_pkey';
/** What drizzle throws for a unique violation on that key. */
const pkeyViolation = () => Object.assign(new Error('Failed query'), { cause: { code: '23505', constraint: nameKey } });
const insertedValues: Row[] = [];
const audits: Record<string, unknown>[] = [];
/** The conflict target of each upsert, as column names. */
const upsertTargets: string[][] = [];
const render = (where: SQL) => new PgDialect().sqlToQuery(where);

vi.mock('@/lib/db', () => {
  const insert = () => ({
    values: (values: Record<string, unknown>) => {
      if ('action' in values) {
        audits.push(values);
        return Promise.resolve();
      }
      const secret = values as unknown as Row;
      insertedValues.push(secret);
      const saved = () => [{ name: secret.name, updatedAt: new Date('2026-10-23T00:00:00Z') }];
      return {
        onConflictDoUpdate: (config: { target: { name: string }[] }) => ({
          returning: async () => {
            upsertTargets.push(config.target.map((c) => c.name));
            // Not the arbiter, so the name-only key raises instead of updating.
            if (!rows.has(keyOf(secret.orgId, secret.name)) && nameTaken(secret.name)) throw pkeyViolation();
            rows.set(keyOf(secret.orgId, secret.name), secret);
            return saved();
          },
        }),
        onConflictDoNothing: () => ({
          returning: async () => {
            // No target: a conflict on either key does nothing.
            if (nameTaken(secret.name)) return [];
            rows.set(keyOf(secret.orgId, secret.name), secret);
            return saved();
          },
        }),
      };
    },
  });
  const select = () => ({
    from: () => ({
      // resolveSecretRef's lookup and setOrgSecret's own-name check: the org, then the name.
      where: async (where: SQL) => {
        const [orgId, name] = render(where).params;
        const row = rows.get(keyOf(orgId, name));
        return row ? [row] : [];
      },
    }),
  });
  const tx = { insert, select };
  return {
    db: {
      select,
      insert,
      transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});

// The data keys' SQL is covered by org-data-keys.db.test.ts; here, one fixed
// key stands in, to check the store's wiring with ORG_DATA_KEYS=on.
const dataKeys = vi.hoisted(() => ({ key: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', key: Buffer.alloc(32, 7) }, txs: [] as unknown[], rereads: 0 }));
vi.mock('./org-data-keys', async (importOriginal) => {
  const real = await importOriginal<typeof import('./org-data-keys')>();
  const crypto = await import('./secret-crypto');
  return {
    ...real,
    encryptForOrg: async (tx: unknown, orgId: string, name: string, plaintext: string) => {
      dataKeys.txs.push(tx);
      return crypto.encryptSecretWithDataKey(orgId, name, plaintext, dataKeys.key);
    },
    decryptOrgSecret: async (orgId: string, name: string, row: EncryptedSecret, reread: () => Promise<EncryptedSecret | undefined>) => {
      if (row.keyVersion !== crypto.DATA_KEY_VERSION) return real.decryptOrgSecret(orgId, name, row, reread);
      await reread();
      dataKeys.rereads++;
      return crypto.decryptSecretWithDataKey(orgId, name, row, dataKeys.key);
    },
  };
});

const { resolvePlatformEnvRef, resolveSecretRef, setOrgSecret, OrgSecretError, OrgSecretExistsError } = await import('./secrets');

beforeEach(() => {
  nameKey = 'org_secrets_pkey';
  rows.clear();
  insertedValues.length = 0;
  audits.length = 0;
  upsertTargets.length = 0;
  dataKeys.txs.length = 0;
  dataKeys.rereads = 0;
  vi.stubEnv('ENCRYPTION_SECRET', 'test-encryption-secret----------');
});

describe('with ORG_DATA_KEYS=on', () => {
  it("saves under the org's data key, inside the save's transaction, and resolves through it", async () => {
    vi.stubEnv('ORG_DATA_KEYS', 'on');
    await setOrgSecret(ORG, 'V2_TOKEN', 'v2-value', 'admin@example.com');
    expect(insertedValues[0]).toMatchObject({ orgId: ORG, name: 'V2_TOKEN', keyVersion: 2 });
    expect(JSON.stringify(insertedValues)).not.toContain('v2-value');
    // The transaction's own handle, so the key lock and the write commit together.
    expect(dataKeys.txs).toHaveLength(1);
    expect(dataKeys.txs[0]).toHaveProperty('insert');
    await expect(resolveSecretRef('secret:V2_TOKEN', ORG)).resolves.toBe('v2-value');
    // Handed a re-read of the row, for a rotation racing the read.
    expect(dataKeys.rereads).toBe(1);
  });

  it('still resolves v1 rows, and writes v1 again once it is off', async () => {
    rows.set(keyOf(ORG, 'OLD'), { orgId: ORG, name: 'OLD', ...encryptSecret('OLD', 'old-value') });
    vi.stubEnv('ORG_DATA_KEYS', 'on');
    await expect(resolveSecretRef('secret:OLD', ORG)).resolves.toBe('old-value');
    vi.stubEnv('ORG_DATA_KEYS', 'off');
    await setOrgSecret(ORG, 'OLD', 'newer', 'a');
    expect(rows.get(keyOf(ORG, 'OLD'))).toMatchObject({ keyVersion: 1 });
    expect(dataKeys.txs).toHaveLength(0);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('setOrgSecret', () => {
  it('does not raise the size limit for ordinary writes under a spreadsheet name', async () => {
    await expect(setOrgSecret(ORG, 'DB_ORDERS_SHEET', 'x'.repeat(65537), 'admin@example.com')).rejects.toThrow();
    expect(insertedValues).toHaveLength(0);
  });

  it('stores only ciphertext and returns no value', async () => {
    const result = await setOrgSecret(ORG, 'GITHUB_TOKEN', 'ghp_plaintext', 'admin@example.com');
    expect(result).toEqual({ name: 'GITHUB_TOKEN', updatedAt: expect.any(Date) });
    expect(JSON.stringify(insertedValues)).not.toContain('ghp_plaintext');
    expect(insertedValues[0]).toMatchObject({ orgId: ORG, name: 'GITHUB_TOKEN', keyVersion: 1, updatedBy: 'admin@example.com' });
  });

  it('audits who saved which name, never the value', async () => {
    await setOrgSecret(ORG, 'GITHUB_TOKEN', 'ghp_plaintext', 'admin@example.com');
    expect(audits).toEqual([{ orgId: ORG, actorEmail: 'admin@example.com', action: 'org_secret.set', target: 'GITHUB_TOKEN', metadata: null }]);
    expect(JSON.stringify(audits)).not.toContain('ghp_plaintext');
  });

  it('createOnly refuses an existing name instead of overwriting it', async () => {
    await setOrgSecret(ORG, 'SF_TOKEN', 'first', 'a');
    await expect(setOrgSecret(ORG, 'SF_TOKEN', 'second', 'b', { createOnly: true })).rejects.toThrow('Rotate it from the list');
    await expect(resolveSecretRef('secret:SF_TOKEN', ORG)).resolves.toBe('first');
    expect(audits).toHaveLength(1);
  });

  it('rotates the org\'s own secret', async () => {
    await setOrgSecret(ORG, 'SF_TOKEN', 'first', 'a');
    await setOrgSecret(ORG, 'SF_TOKEN', 'second', 'b');
    await expect(resolveSecretRef('secret:SF_TOKEN', ORG)).resolves.toBe('second');
    expect(audits).toHaveLength(2);
  });

  it('upserts on (org_id, name)', async () => {
    await setOrgSecret(ORG, 'SF_TOKEN', 'first', 'a');
    await setOrgSecret(ORG, 'SF_TOKEN', 'second', 'a');
    expect(upsertTargets).toEqual([['org_id', 'name'], ['org_id', 'name']]);
  });

  // Until step 2 of per-org secret names drops the name-only primary key.
  it("refuses a name another org holds, without saying another org has it, and leaves that org's secret alone", async () => {
    await setOrgSecret(ORG, 'SF_TOKEN', 'org-a value', 'a');
    for (const opts of [{}, { createOnly: true }]) {
      const refused = setOrgSecret(OTHER_ORG, 'SF_TOKEN', 'org-b value', 'b', opts);
      await expect(refused).rejects.toBeInstanceOf(OrgSecretExistsError);
      await expect(refused).rejects.toThrow("That name can't be used. Choose a different one.");
    }
    await expect(resolveSecretRef('secret:SF_TOKEN', ORG)).resolves.toBe('org-a value');
    await expect(resolveSecretRef('secret:SF_TOKEN', OTHER_ORG)).rejects.toThrow('no org secret named "SF_TOKEN"');
    expect(audits).toHaveLength(1);
  });

  // After step 2, another org's v1 row of the name trips org_secrets_v1_name_key instead.
  it("refuses a name another org holds as v1 once only org_secrets_v1_name_key stops it, the same way", async () => {
    nameKey = 'org_secrets_v1_name_key';
    await setOrgSecret(ORG, 'SF_TOKEN', 'org-a value', 'a');
    const refused = setOrgSecret(OTHER_ORG, 'SF_TOKEN', 'org-b value', 'b');
    await expect(refused).rejects.toBeInstanceOf(OrgSecretExistsError);
    await expect(refused).rejects.toThrow("That name can't be used. Choose a different one.");
    await expect(resolveSecretRef('secret:SF_TOKEN', ORG)).resolves.toBe('org-a value');
  });

  it('rejects invalid names and empty values', async () => {
    await expect(setOrgSecret(ORG, 'bad name', 'v', 'a')).rejects.toBeInstanceOf(OrgSecretError);
    await expect(setOrgSecret(ORG, 'OK', '', 'a')).rejects.toThrow(/must not be empty/);
    expect(insertedValues).toHaveLength(0);
  });
});

describe('resolveSecretRef', () => {
  it('resolves env: refs from process.env', async () => {
    vi.stubEnv('MY_TOKEN', 'from-env');
    await expect(resolveSecretRef('env:MY_TOKEN', ORG)).resolves.toBe('from-env');
  });

  it('throws naming the ref, not a value, when the env var is unset', async () => {
    vi.stubEnv('MISSING_VAR', '');
    await expect(resolveSecretRef('env:MISSING_VAR', ORG)).rejects.toThrow('environment variable MISSING_VAR is not set');
  });

  it("refuses another org's env: refs, naming the ref only, while its secret: refs resolve", async () => {
    vi.stubEnv('MY_TOKEN', 'from-env');
    const other = '00000000-0000-0000-0000-0000000000b2';
    const refused = resolveSecretRef('env:MY_TOKEN', other);
    await expect(refused).rejects.toBeInstanceOf(OrgSecretError);
    await expect(refused).rejects.toThrow('Secret reference "env:MY_TOKEN": only secret: references can be used in this organization');
    await expect(refused).rejects.not.toThrow('from-env');
    rows.set(keyOf(other, 'B_TOKEN'), { orgId: other, name: 'B_TOKEN', ...encryptSecret('B_TOKEN', 'b-value') });
    await expect(resolveSecretRef('secret:B_TOKEN', other)).resolves.toBe('b-value');
  });

  it("resolvePlatformEnvRef reads the env for the deployment's org, with the same checks", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'platform-key');
    expect(resolvePlatformEnvRef('env:ANTHROPIC_API_KEY', ORG)).toBe('platform-key');
    vi.stubEnv('AUTH_SECRET', 'deploy-secret-value');
    expect(() => resolvePlatformEnvRef('env:AUTH_SECRET', ORG)).toThrow("can't be referenced");
    expect(() => resolvePlatformEnvRef('secret:X', ORG)).toThrow(OrgSecretError);
  });

  it("resolvePlatformEnvRef refuses every other org, the LLM's default key included, naming the ref only", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'platform-key');
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'platform-bedrock-key');
    const other = '00000000-0000-0000-0000-0000000000b2';
    for (const ref of ['env:ANTHROPIC_API_KEY', 'env:AWS_BEARER_TOKEN_BEDROCK']) {
      const refuse = () => resolvePlatformEnvRef(ref, other);
      expect(refuse).toThrow(OrgSecretError);
      expect(refuse).toThrow(`Secret reference "${ref}": only secret: references can be used in this organization`);
      expect(refuse).not.toThrow('platform');
    }
  });

  it('decrypts secret: refs from the store', async () => {
    rows.set(keyOf(ORG, 'SF_TOKEN'), { orgId: ORG, name: 'SF_TOKEN', ...encryptSecret('SF_TOKEN', 'decrypted-value') });
    await expect(resolveSecretRef('secret:SF_TOKEN', ORG)).resolves.toBe('decrypted-value');
  });

  it('round-trips through setOrgSecret', async () => {
    await setOrgSecret(ORG, 'ROUND', 'trip', 'a');
    await expect(resolveSecretRef('secret:ROUND', ORG)).resolves.toBe('trip');
  });

  it('throws when the secret does not exist', async () => {
    await expect(resolveSecretRef('secret:NOPE', ORG)).rejects.toThrow('no org secret named "NOPE"');
  });

  it.each(['DATABASE_URL', 'DATABASE_PASSWORD', 'PGPASSWORD', 'ENCRYPTION_SECRET', 'APP_ENCRYPTION_KEY', 'AUTH_SECRET'])(
    'refuses env:%s even when it is set, without leaking the value',
    async (name) => {
      vi.stubEnv(name, 'deploy-secret-value');
      const result = resolveSecretRef(`env:${name}`, ORG);
      await expect(result).rejects.toBeInstanceOf(OrgSecretError);
      await expect(result).rejects.toThrow(`${name} is a deploy-level secret`);
      await expect(result).rejects.not.toThrow('deploy-secret-value');
    },
  );

  it('rejects malformed refs', async () => {
    await expect(resolveSecretRef('plaintext-password', ORG)).rejects.toBeInstanceOf(OrgSecretError);
    await expect(resolveSecretRef('vault:X', ORG)).rejects.toBeInstanceOf(OrgSecretError);
  });

  it('does not echo a malformed ref, which may be an inline secret', async () => {
    await expect(resolveSecretRef('sk-inline-secret', ORG)).rejects.not.toThrow('sk-inline-secret');
  });
});
