import { describe, expect, it } from 'vitest';
import type { OrgConnection } from '@/lib/org-config/connections';
import { OrgYamlEditError } from '@/lib/org-config/warehouse-form';
import { answerSurfaceDatabase, schemaAdvice, withAnswerSurface } from './answer-surface';

const postgres = { id: 'app_db', type: 'postgres', label: 'App', default: true, enabled: true, settings: { database: 'shop', schemas: ['public'] } } as unknown as OrgConnection;
const bigquery = { id: 'bq', type: 'bigquery', label: 'BQ', default: true, enabled: true, settings: { projectId: 'acme-analytics' } } as unknown as OrgConnection;
const mysql = { id: 'app', type: 'mysql', label: 'MySQL', default: true, enabled: true, settings: { databases: ['shop'] } } as unknown as OrgConnection;
const snowflake = { type: 'snowflake' } as OrgConnection;

describe('schemaAdvice', () => {
  it('recommends reporting schemas and warns about raw, staging and sandbox ones, as the drafter judges them', () => {
    expect(schemaAdvice('analytics', postgres)).toBe('recommended');
    expect(schemaAdvice('MARTS', snowflake)).toBe('recommended');
    expect(schemaAdvice('raw_stripe', postgres)).toBe('raw');
    expect(schemaAdvice('staging', postgres)).toBe('raw');
    expect(schemaAdvice('dbt_alice', snowflake)).toBe('raw');
    expect(schemaAdvice('finance', postgres)).toBeNull();
  });

  it("leaves an application database's default schema alone, but not Snowflake's PUBLIC", () => {
    expect(schemaAdvice('public', postgres)).toBeNull();
    expect(schemaAdvice('PUBLIC', snowflake)).toBe('raw');
  });
});

describe('answerSurfaceDatabase', () => {
  it("takes the picked schemas' catalog, else the database the settings name, else the id", () => {
    expect(answerSurfaceDatabase(postgres)).toBe('shop');
    expect(answerSurfaceDatabase(postgres, 'other')).toBe('other');
    expect(answerSurfaceDatabase(bigquery)).toBe('acme-analytics');
    expect(answerSurfaceDatabase(mysql)).toBe('app');
  });
});

describe('withAnswerSurface', () => {
  it('sets the answer surface and, while the org has none, the starter questions, keeping the rest as written', () => {
    const before = 'org:\n  allowedEmailDomains: [acme.com] # who may sign in\n';
    expect(withAnswerSurface(before, { database: 'shop', schemas: ['analytics', 'marts'] }, ['Q1?', 'Q2?'])).toBe(
      'org:\n  allowedEmailDomains: [acme.com] # who may sign in\n  starterQuestions:\n    - Q1?\n    - Q2?\ncatalog:\n  answerSurface:\n    database: shop\n    schemas: [analytics, marts]\n',
    );
  });

  it("keeps the org's own starter questions, and a default schema only while it is still picked", () => {
    const before = 'org:\n  starterQuestions: [Mine?]\ncatalog:\n  answerSurface:\n    database: OLD\n    defaultSchema: marts\n    schemas: [marts]\n';
    const kept = withAnswerSurface(before, { database: 'NEW', schemas: ['marts', 'finance'] }, ['Q1?']);
    expect(kept).toContain('starterQuestions: [Mine?]');
    expect(kept).not.toContain('Q1?');
    expect(kept).toContain('defaultSchema: marts');
    expect(kept).toContain('database: NEW');
    expect(withAnswerSurface(before, { database: 'NEW', schemas: ['finance'] })).not.toContain('defaultSchema');
  });

  it('keeps an explicit empty starterQuestions: it means none shown', () => {
    expect(withAnswerSurface('org:\n  starterQuestions: []\n', { database: 'shop', schemas: ['analytics'] }, ['Q1?'])).not.toContain('Q1?');
  });

  it('re-picks reportingSchemas too, keeping the ones it lists beyond the old surface while the database is the same', () => {
    const before = 'catalog:\n  reportingSchemas: [marts, ops, metrics]\n  answerSurface:\n    database: shop\n    schemas: [marts, ops]\n';
    expect(withAnswerSurface(before, { database: 'shop', schemas: ['finance'] })).toContain('reportingSchemas: [finance, metrics]');
    expect(withAnswerSurface(before, { database: 'other', schemas: ['finance'] })).toContain('reportingSchemas: [finance]');
    expect(withAnswerSurface('catalog:\n  answerSurface:\n    database: shop\n    schemas: [marts]\n', { database: 'shop', schemas: ['finance'] })).not.toContain('reportingSchemas');
  });

  it('starts from an empty org.yaml, and refuses one it would edit through an alias', () => {
    expect(withAnswerSurface('', { database: 'shop', schemas: ['analytics'] })).toBe('catalog:\n  answerSurface:\n    database: shop\n    schemas: [analytics]\n');
    const aliased = 'base: &surface\n  database: X\n  schemas: [a]\ncatalog:\n  answerSurface: *surface\n';
    expect(() => withAnswerSurface(aliased, { database: 'shop', schemas: ['analytics'] })).toThrow(OrgYamlEditError);
  });
});
