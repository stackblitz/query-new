import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Step 2 of per-org secret names drops org_secrets' name-only primary key. After
 * that, org_secrets_v1_name_key is the only thing keeping a v1 name (bound to
 * its name alone, not its org) in one org. 0119 skips that index on a
 * database that already holds a v1 name in two orgs, so the migration that drops
 * the key must first build it unconditionally (CREATE UNIQUE INDEX IF NOT EXISTS
 * at top level, which fails while v1 duplicates exist) or refuse (RAISE
 * EXCEPTION) while any key_version = 1 row exists.
 */

const DROPS_NAME_KEY = /DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?"?org_secrets_pkey"?/i;
const BUILDS_V1_INDEX = /CREATE\s+UNIQUE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?org_secrets_v1_name_key"?[^;]*WHERE[^;]*key_version"?\s*=\s*1/i;
const V1_CHECK = /key_version"?\s*=\s*1/i;

const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, '');
/** Statements outside DO blocks: there a failure fails the migration instead of being skipped. */
const topLevel = (sql: string) => sql.replace(/DO\s+\$(\w*)\$[\s\S]*?\$\1\$/gi, '');

/** Whether a migration that drops the name-only key keeps v1 names unique across orgs first. */
function guardsV1Names(sql: string): boolean {
  const code = withoutComments(sql);
  const drop = code.search(DROPS_NAME_KEY);
  if (drop < 0) return true;
  const before = code.slice(0, drop);
  if (BUILDS_V1_INDEX.test(topLevel(before))) return true;
  return /RAISE\s+EXCEPTION/i.test(before) && V1_CHECK.test(before);
}

describe('dropping the name-only org_secrets key (step 2)', () => {
  const dir = new URL('../../../drizzle/', import.meta.url);

  it('every migration that drops it keeps v1 secret names unique across orgs first', () => {
    const sqlFiles = readdirSync(dir).filter((file) => file.endsWith('.sql'));
    expect(sqlFiles.filter((file) => !guardsV1Names(readFileSync(new URL(file, dir), 'utf8')))).toEqual([]);
  });

  const drop = 'ALTER TABLE "app"."org_secrets" DROP CONSTRAINT "org_secrets_pkey";';
  const build = 'CREATE UNIQUE INDEX IF NOT EXISTS "org_secrets_v1_name_key" ON "app"."org_secrets" USING btree ("name") WHERE "app"."org_secrets"."key_version" = 1;';

  it('refuses a drop with no guard, or with one that is skipped or comes after it', () => {
    expect(guardsV1Names(drop)).toBe(false);
    expect(guardsV1Names(`${drop}\n${build}`)).toBe(false);
    expect(guardsV1Names(`-- ${build}\n${drop}`)).toBe(false);
    // 0119's form: the index is skipped, with a warning, where v1 names already repeat.
    expect(guardsV1Names(`DO $$ BEGIN IF true THEN RAISE WARNING 'skip'; ELSE ${build} END IF; END $$;\n${drop}`)).toBe(false);
  });

  it('accepts a drop after an unconditional index build, or after a refusal while v1 rows exist', () => {
    expect(guardsV1Names(`${build}\n${drop}`)).toBe(true);
    expect(
      guardsV1Names(
        `DO $$ BEGIN IF EXISTS (SELECT 1 FROM "app"."org_secrets" WHERE key_version = 1) THEN RAISE EXCEPTION 'v1 rows left'; END IF; END $$;\n${drop}`,
      ),
    ).toBe(true);
  });
});
