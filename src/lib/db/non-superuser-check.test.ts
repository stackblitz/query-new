import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dbTestFlags, roleUrl } from '../../../scripts/db/non-superuser-check.mjs';

// scripts/db/non-superuser-check.mjs. The migrate itself needs a
// database; see docs/DEBUGGING.md ("Migrating as a non-superuser").
describe('non-superuser migration check', () => {
  it('points the admin URL at the scratch database, as the given role', () => {
    const admin = 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
    expect(roleUrl(admin, 'scratch')).toBe('postgres://postgres:postgres@127.0.0.1:5432/scratch');
    expect(roleUrl(admin, 'scratch', 'query_owner')).toBe('postgres://query_owner:query_owner@127.0.0.1:5432/scratch');
  });

  it('sets every DB suite flag the suites read', () => {
    const files: Record<string, string> = {
      'a.db.test.ts': "describe.runIf(process.env.ORG_DB_TESTS === '1')",
      'b.db.test.ts': "process.env.ORG_DB_TESTS; process.env.MIGRATE_RERUN_DB_TESTS; process.env.DATABASE_URL",
    };
    expect(dbTestFlags(Object.keys(files), (file: string) => files[file])).toEqual({ MIGRATE_RERUN_DB_TESTS: '1', ORG_DB_TESTS: '1' });
  });

  it("never gives the stand-in for prod's role superuser or RLS bypass", () => {
    const sql = readFileSync('scripts/db/non-superuser-roles.sql', 'utf8').replace(/--.*$/gm, '');
    expect(sql).toMatch(/ALTER ROLE query_owner NOSUPERUSER .*NOBYPASSRLS/);
    expect(sql).not.toMatch(/\bSUPERUSER\b|(?<!NO)BYPASSRLS/);
  });
});
