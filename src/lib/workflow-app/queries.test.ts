import { describe, expect, it } from 'vitest';
import { bindAppQuery, coerceParam, publicQueryView, validateAppQueryDefinition } from './queries';
import type { AppQuery } from './types';

const q: AppQuery = {
  sql: 'SELECT * FROM t WHERE d >= DATEADD(day, -:days, CURRENT_DATE) AND seg IN (:segs)',
  params: { days: { type: 'number', default: 30 }, segs: { type: 'string[]', default: ['a'] } },
};

describe('validateAppQueryDefinition', () => {
  it('accepts a SELECT with declared params', () => {
    expect(validateAppQueryDefinition('arrTrend', q)).toBeNull();
  });
  it('accepts a leading comment before WITH', () => {
    expect(validateAppQueryDefinition('x', { sql: '-- note\nWITH a AS (SELECT 1) SELECT * FROM a' })).toBeNull();
  });
  it.each([
    ['DELETE FROM t'],
    ['SHOW TABLES'],
    ['SELECT 1; DROP TABLE t'],
  ])('rejects %s', (sql) => {
    expect(validateAppQueryDefinition('x', { sql })).not.toBeNull();
  });
  it("checks the SQL by the dialect of its connection: Postgres's ->> reads a jsonb field, Snowflake's chains statements", () => {
    const sql = "SELECT payload->>'id' AS id FROM t";
    expect(validateAppQueryDefinition('p', { sql }, 'postgres')).toBeNull();
    expect(validateAppQueryDefinition('p', { sql }, 'snowflake')).toBe('Only read-only SELECT / WITH queries are allowed');
    // Snowflake unless told otherwise, as before.
    expect(validateAppQueryDefinition('p', { sql })).toBe('Only read-only SELECT / WITH queries are allowed');
    expect(validateAppQueryDefinition('p', { sql: 'DELETE FROM t' }, 'postgres')).toBe('Only read-only SELECT / WITH queries are allowed');
  });

  it('rejects bad names', () => {
    expect(validateAppQueryDefinition('1bad', { sql: 'SELECT 1' })).not.toBeNull();
    expect(validateAppQueryDefinition('ok', { sql: 'SELECT 1', params: { 'a-b': { type: 'string' } } })).not.toBeNull();
  });
});

describe('bindAppQuery', () => {
  it('uses defaults and positional binds', () => {
    expect(bindAppQuery(q)).toEqual({
      sql: 'SELECT * FROM t WHERE d >= DATEADD(day, -?, CURRENT_DATE) AND seg IN (?)',
      binds: [30, 'a'],
    });
  });
  it('expands arrays and coerces numeric strings', () => {
    expect(bindAppQuery(q, { days: '7', segs: ['x', 'y'] })).toEqual({
      sql: 'SELECT * FROM t WHERE d >= DATEADD(day, -?, CURRENT_DATE) AND seg IN (?, ?)',
      binds: [7, 'x', 'y'],
    });
  });
  it('rejects undeclared params', () => {
    expect(bindAppQuery(q, { evil: 1 })).toHaveProperty('error');
  });
  it('rejects wrong types instead of casting', () => {
    expect(bindAppQuery(q, { days: 'DROP' })).toHaveProperty('error');
    expect(bindAppQuery(q, { segs: 'a' })).toHaveProperty('error');
  });
  it('never interpolates values into SQL', () => {
    const bound = bindAppQuery({ sql: 'SELECT * FROM t WHERE n = :name', params: { name: { type: 'string' } } }, { name: "'; DROP TABLE t; --" });
    expect(bound).toEqual({ sql: 'SELECT * FROM t WHERE n = ?', binds: ["'; DROP TABLE t; --"] });
  });
});

describe('coerceParam', () => {
  it('validates dates', () => {
    expect(coerceParam('d', { type: 'date' }, '2026-01-31')).toBe('2026-01-31');
    expect(coerceParam('d', { type: 'date' }, 'yesterday')).toHaveProperty('error');
  });
  it('parses boolean strings', () => {
    expect(coerceParam('b', { type: 'boolean' }, 'true')).toBe(true);
  });
});

describe('publicQueryView', () => {
  it('hides SQL from viewers', () => {
    expect(publicQueryView({ a: { ...q, description: 'd' } }).a.sql).toBe('');
  });

  it('keeps the connection each query runs on, and adds none to a query saved without one', () => {
    const view = publicQueryView({ a: { ...q, connectionId: 'finance' }, b: q });
    expect(view.a).toEqual({ params: q.params, sql: '', connectionId: 'finance', description: undefined, columns: undefined });
    expect(view.b).not.toHaveProperty('connectionId');
  });
});
